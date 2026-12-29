/**
 * T4-01, T4-02 — côté serveur de l'accès sans installation : configuration signée des domaines publics, décision
 * d'ouverture d'un site (CLI-05 : aucune redirection ouverte), amorçages de repli (CLI-03), mesures d'expiration
 * (AUT-16, PKI-11). Lectures sur le registre ; aucune valeur d'extension ou de domaine n'est codée en dur.
 */
import type { KeyObject } from 'node:crypto';
import {
  analyserNomAcces,
  domainesActifs,
  estNomAcces,
  evaluerAmorcage,
  hoteAcces,
  hoteOrigineN0,
  hoteSonde,
  lireConfigurationDomaines,
  rolesContenusPour,
  suffixesPsl,
  ConfigurationDomainesInvalide,
  type ConfigurationDomaines,
  type EcartAmorcage,
  type NomAcces,
  type RefusNomAcces,
} from '@souverainnet/contracts';
import type pg from 'pg';
import { auditer } from '../donnees/audit.js';
import type { Client } from '../donnees/base.js';
import { verifierConfigurationSignee } from './configuration-signee.js';
import { ErreurMetier } from './erreurs.js';
import { extensionsAlignees } from './extensions.js';
import type { Contexte } from './organisations.js';

export interface ConfigurationChargee {
  readonly configuration: ConfigurationDomaines;
  /** Octets exacts signés par le MOA : servis tels quels comme fichier d'amorçage (CLI-03). */
  readonly contenu: string;
  readonly signature: string;
  readonly empreinte: string;
  readonly serie: number;
  readonly chargeLe: Date;
}

/** Extensions déclarées du registre (jamais une liste codée en dur). */
export async function extensionsDeclarees(db: pg.Pool | pg.PoolClient): Promise<ReadonlySet<string>> {
  const r = await db.query<{ nom: string }>("SELECT nom FROM extensions WHERE etat = 'ACTIVE'");
  return new Set(r.rows.map((l) => l.nom));
}

/**
 * Charge la configuration signée des domaines publics. Seule voie d'écriture : signature Ed25519 d'une clé de confiance
 * (configuration-signee.ts), forme stricte (contracts : lireConfigurationDomaines), série strictement croissante. Le même
 * fichier rechargé est sans effet (idempotent) ; un contenu différent à série égale ou plus ancienne est refusé (409).
 * Les écarts à AUT-16 et PKI-11 sont rendus, jamais bloquants : un pilote démarre avec un seul domaine.
 */
export async function chargerConfigurationDomaines(
  c: Client,
  x: Contexte,
  entree: {
    readonly contenu: Buffer;
    readonly signature: string;
    readonly cles: readonly KeyObject[];
    readonly maintenant: Date;
  },
): Promise<{ empreinte: string; serie: number; ecarts: readonly EcartAmorcage[]; inchangee: boolean }> {
  const empreinte = verifierConfigurationSignee(entree.contenu, entree.signature, entree.cles);
  let configuration: ConfigurationDomaines;
  try {
    configuration = lireConfigurationDomaines(entree.contenu, await extensionsDeclarees(c));
  } catch (e) {
    if (e instanceof ConfigurationDomainesInvalide)
      throw new ErreurMetier('CONFIG_INVALID', 422, `configuration des domaines invalide : ${e.message}`);
    throw e;
  }
  const ecarts = evaluerAmorcage(configuration, entree.maintenant);
  const avant = (
    await c.query<{ empreinte: string; serie: number }>(
      'SELECT empreinte, serie FROM configuration_domaines FOR UPDATE',
    )
  ).rows[0];
  if (avant?.empreinte === empreinte) return { empreinte, serie: configuration.serie, ecarts, inchangee: true };
  if (avant !== undefined && configuration.serie <= avant.serie)
    throw new ErreurMetier(
      'CONFIG_ROLLBACK',
      409,
      `la série ${String(configuration.serie)} n’est pas postérieure à la série chargée (${String(avant.serie)})`,
    );
  await c.query(
    `INSERT INTO configuration_domaines (serie, empreinte, contenu, signature, charge_par) VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (unique_ligne) DO UPDATE SET serie = $1, empreinte = $2, contenu = $3, signature = $4, charge_par = $5,
         charge_le = now()`,
    [configuration.serie, empreinte, entree.contenu.toString('utf8'), entree.signature, x.auteur],
  );
  await auditer(c, {
    auteur: x.auteur,
    action: 'domaines_publics.configuration_chargee',
    ressource: 'configuration/domaines',
    ...(avant !== undefined ? { avant: { serie: avant.serie, empreinte: avant.empreinte } } : {}),
    apres: { serie: configuration.serie, empreinte, ecarts },
    ...(x.adresse ? { adresse: x.adresse } : {}),
  });
  return { empreinte, serie: configuration.serie, ecarts, inchangee: false };
}

/** Configuration active, ou null tant qu'aucune n'est chargée. */
export async function lireConfigurationActive(
  db: pg.Pool | pg.PoolClient,
  extensions?: ReadonlySet<string>,
): Promise<ConfigurationChargee | null> {
  const r = await db.query<{ serie: number; empreinte: string; contenu: string; signature: string; charge_le: Date }>(
    'SELECT serie, empreinte, contenu, signature, charge_le FROM configuration_domaines',
  );
  const l = r.rows[0];
  if (l === undefined) return null;
  // Relue avec les extensions d'aujourd'hui : une extension déclarée depuis le chargement ne rend pas un domaine public souverain.
  const configuration = lireConfigurationDomaines(l.contenu, extensions ?? (await extensionsDeclarees(db)));
  return {
    configuration,
    contenu: l.contenu,
    signature: l.signature,
    empreinte: l.empreinte,
    serie: l.serie,
    chargeLe: l.charge_le,
  };
}

/** Généalogie d'un nom du registre servi : génération courante, ou null si le nom n'est pas servi. */
export async function generationServie(db: pg.Pool | pg.PoolClient, nom: NomAcces): Promise<number | null> {
  // Le nom enregistré est les deux dernières étiquettes ; les étiquettes précédentes sont des sous-domaines du titulaire.
  const etiquette = nom.etiquettes[nom.etiquettes.length - 1];
  const r = await db.query<{ generation: number }>(
    `SELECT n.generation FROM noms n JOIN extensions e ON e.id = n.extension_id
      WHERE n.etiquette = $1 AND e.nom = $2 AND e.etat = 'ACTIVE' AND n.generation >= 1
        AND n.etat IN ('ACTIF', 'EXPIRATION_PROCHE', 'GRACE', 'SUSPENDU', 'GRACE_SUSPENDUE', 'TRANSFERT_EN_ATTENTE')`,
    [etiquette, nom.extension],
  );
  return r.rows[0]?.generation ?? null;
}

export interface CibleN0 {
  /** Hôte de sonde de la passerelle de contenus et adresse d'ouverture du site sous le MÊME domaine de contenus. */
  readonly sonde: string;
  readonly cible: string;
}

export interface OuvertureSite {
  readonly nom: NomAcces;
  readonly generation: number;
  /** Un couple (sonde, cible) par domaine de contenus actif qui sert ce nom, principal d'abord, secours ensuite. */
  readonly cibles: readonly CibleN0[];
  /** Hôtes d'amorçage actifs (le domaine perdu n'y figure plus : CLI-21). */
  readonly hotesAmorcage: readonly string[];
  readonly configuration: ConfigurationChargee;
}

export type RefusOuverture =
  | { readonly refus: RefusNomAcces }
  | { readonly refus: 'NOM_INCONNU' }
  | { readonly refus: 'NON_CONFIGURE' }
  | { readonly refus: 'N0_INDISPONIBLE' };

/**
 * CLI-05 : décide l'ouverture d'un site. Le nom doit être valide, d'une extension déclarée ET servi par le registre ;
 * les adresses de sortie sont BÂTIES ici (domaine de contenus de la configuration signée + forme aplatie validée), jamais
 * copiées de la requête : aucune redirection ouverte.
 */
export async function decisionOuverture(
  db: pg.Pool | pg.PoolClient,
  brut: string,
): Promise<OuvertureSite | RefusOuverture> {
  const extensions = await extensionsDeclarees(db);
  const nom = analyserNomAcces(brut, extensions);
  if (!estNomAcces(nom)) return { refus: nom };
  const configuration = await lireConfigurationActive(db, extensions);
  if (configuration === null) return { refus: 'NON_CONFIGURE' };
  const generation = await generationServie(db, nom);
  if (generation === null) return { refus: 'NOM_INCONNU' };
  const alignees = await extensionsAlignees(db);
  const cibles: CibleN0[] = [];
  for (const d of domainesActifs(configuration.configuration, ...rolesContenusPour(nom.extension, alignees))) {
    const hote = hoteOrigineN0(nom.nom, generation, d.domaine, extensions);
    if (hote !== null) cibles.push({ sonde: `https://${hoteSonde(d.domaine)}/`, cible: `https://${hote}/` });
  }
  if (cibles.length === 0) return { refus: 'N0_INDISPONIBLE' };
  return {
    nom,
    generation,
    cibles,
    hotesAmorcage: domainesActifs(configuration.configuration, 'amorcage').map((d) => hoteAcces(d.domaine)),
    configuration,
  };
}

/**
 * AUT-16, PKI-11 : mesures lues par la supervision (noms de métriques des règles `alertes.yml`). Texte Prometheus ;
 * aucune valeur secrète : noms de domaines et dates. Un domaine perdu n'est plus mesuré.
 */
export function metriquesAmorcage(c: ConfigurationChargee | null, maintenant: Date): string {
  const lignes: string[] = [
    '# TYPE domaine_amorcage_expiration_timestamp_secondes gauge',
    '# TYPE certificat_amorcage_expiration_timestamp_secondes gauge',
    '# TYPE amorcage_conforme gauge',
    '# TYPE amorcage_ecart gauge',
    '# TYPE domaines_psl_a_inscrire gauge',
  ];
  if (c === null) {
    lignes.push('amorcage_conforme 0', 'amorcage_configure 0');
    return `${lignes.join('\n')}\n`;
  }
  const ts = (iso: string): string => String(Math.floor(Date.parse(iso) / 1000));
  for (const d of c.configuration.domaines) {
    if (d.etat !== 'actif') continue;
    const l = `ressource="${d.domaine}",role="${d.role}"`;
    lignes.push(`domaine_amorcage_expiration_timestamp_secondes{${l}} ${ts(d.expireLe)}`);
    lignes.push(`certificat_amorcage_expiration_timestamp_secondes{${l}} ${ts(d.certificatExpireLe)}`);
  }
  const ecarts = evaluerAmorcage(c.configuration, maintenant);
  lignes.push(`amorcage_configure 1`, `amorcage_conforme ${ecarts.length === 0 ? '1' : '0'}`);
  for (const e of ecarts) lignes.push(`amorcage_ecart{ecart="${e}"} 1`);
  const aInscrire = c.configuration.domaines.filter(
    (d) => d.etat === 'actif' && d.role.startsWith('contenus') && d.psl !== 'inscrite',
  ).length;
  lignes.push(`domaines_psl_a_inscrire ${String(aInscrire)}`);
  return `${lignes.join('\n')}\n`;
}

export { suffixesPsl };
