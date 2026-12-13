import type { KeyObject } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import {
  controlerEtiquette,
  controlerExtension,
  estExtensionAlignee,
  lireRacinePublique,
  MESSAGES_REFUS_EXTENSION,
} from '@souverainnet/contracts';
import type pg from 'pg';
import { auditer } from '../donnees/audit.js';
import type { Client } from '../donnees/base.js';
import { enregistrerEvenement } from '../donnees/evenements.js';
import { verifierConfigurationSignee } from './configuration-signee.js';
import { ErreurMetier } from './erreurs.js';
import type { Contexte } from './organisations.js';

/** Instantané IANA versionné (contracts/racine-publique.txt), lu une fois au démarrage. */
const RACINE = lireRacinePublique(
  readFileSync(createRequire(import.meta.url).resolve('@souverainnet/contracts/racine-publique.txt'), 'utf8'),
);

export interface Extension {
  readonly id: string;
  readonly nom: string;
  readonly etat: 'ACTIVE' | 'RETIREE';
  readonly creeLe: Date;
  readonly voisines: readonly string[];
}

/**
 * DNS-02, DNS-17, D1 : création par un super-administrateur ; règle du contrat, refus motivé (422) ou 409.
 * D34 (DNS-01) : SEULE voie de création, et seulement pour une extension de la dernière liste signée chargée.
 */
export async function creerExtension(c: Client, x: Contexte, brute: string, creePar: string): Promise<Extension> {
  const nom = brute.trim().toLowerCase().replace(/^\./, '');
  const existantes = new Set((await c.query<{ nom: string }>('SELECT nom FROM extensions')).rows.map((r) => r.nom));
  const v = controlerExtension(nom, RACINE, existantes);
  if (v.refus === 'EXISTE_DEJA') throw new ErreurMetier('EXTENSION_EXISTS', 409, 'cette extension existe déjà');
  if (v.refus !== null)
    throw new ErreurMetier('EXTENSION_REFUSED', 422, `extension refusée : ${MESSAGES_REFUS_EXTENSION[v.refus]}`);
  // Lue dans la transaction de la création : un chargement concurrent est vu entier ou pas du tout.
  const liste = (await c.query<{ extensions: string[] }>('SELECT extensions FROM configuration_extensions FOR SHARE'))
    .rows[0]?.extensions;
  if (liste?.includes(nom) !== true)
    throw new ErreurMetier('EXTENSION_NOT_AUTHORIZED', 422, 'extension absente de la dernière liste signée chargée');
  const r = await c
    .query<{ id: string; cree_le: Date }>(
      'INSERT INTO extensions (nom, cree_par) VALUES ($1, $2) RETURNING id, cree_le',
      [nom, creePar],
    )
    .catch((e: unknown) => {
      if ((e as { constraint?: string }).constraint === 'extensions_nom_key')
        throw new ErreurMetier('EXTENSION_EXISTS', 409, 'cette extension existe déjà');
      throw e;
    });
  const l = r.rows[0];
  if (!l) throw new Error('extension non créée');
  await enregistrerEvenement(c, {
    agregatType: 'extension',
    agregatId: l.id,
    version: 1,
    type: 'extension.creee',
    donnees: { nom, voisines: v.voisines },
    correlation: x.correlation,
  });
  await auditer(c, {
    auteur: x.auteur,
    action: 'extension.creer',
    ressource: `extension/${l.id}`,
    apres: { nom },
    ...(x.adresse ? { adresse: x.adresse } : {}),
  });
  return { id: l.id, nom, etat: 'ACTIVE', creeLe: l.cree_le, voisines: v.voisines };
}

/**
 * DNS-17 à DNS-19 : une extension est « alignée » si elle est à une lettre près d'une extension mondiale imitée
 * (`nete`, `orga`). Déduit de la racine publique versionnée : aucune liste codée en dur.
 */
export async function extensionAlignee(c: Client | pg.Pool, extensionId: string): Promise<boolean> {
  const nom = (await c.query<{ nom: string }>('SELECT nom FROM extensions WHERE id = $1', [extensionId])).rows[0]?.nom;
  return nom !== undefined && estExtensionAlignee(controlerExtension(nom, RACINE).voisines);
}

/**
 * DNS-18 (b) : noms des extensions alignées existantes, pour `certificatPublicInterdit(nomDns, extensionsAlignees)` de
 * contracts : un appelant qui demande un certificat de l'autorité publique pour un nom DNS refuse si l'extension du nom
 * est dans cet ensemble.
 */
export async function extensionsAlignees(c: Client | pg.Pool): Promise<ReadonlySet<string>> {
  const r = await c.query<{ nom: string }>('SELECT nom FROM extensions');
  return new Set(
    r.rows.map((l) => l.nom).filter((nom) => estExtensionAlignee(controlerExtension(nom, RACINE).voisines)),
  );
}

export async function listerExtensions(c: Client | pg.Pool): Promise<Extension[]> {
  const r = await c.query<{ id: string; nom: string; etat: 'ACTIVE' | 'RETIREE'; cree_le: Date }>(
    'SELECT id, nom, etat, cree_le FROM extensions ORDER BY nom',
  );
  return r.rows.map((l) => ({
    id: l.id,
    nom: l.nom,
    etat: l.etat,
    creeLe: l.cree_le,
    voisines: controlerExtension(l.nom, RACINE).voisines,
  }));
}

/**
 * INV-02 et E-13 : une extension libre aujourd'hui peut être déléguée demain sur Internet. Au rafraîchissement
 * de l'instantané, chaque extension existante est recontrôlée ; une collision est signalée (audit et alerte),
 * jamais corrigée d'office (retirer une extension est une décision humaine). Renvoie les extensions en collision.
 */
export async function recontrolerExtensions(
  pool: pg.Pool,
  racine: ReadonlySet<string> = RACINE,
  alerter: (nom: string) => void = () => undefined,
): Promise<string[]> {
  const r = await pool.query<{ nom: string }>("SELECT nom FROM extensions WHERE etat = 'ACTIVE' ORDER BY nom");
  const collisions = r.rows.map((l) => l.nom).filter((n) => racine.has(n));
  for (const nom of collisions) {
    alerter(nom);
    await pool.query(
      "INSERT INTO journal_audit (auteur, action, ressource, apres) VALUES ('systeme:extensions', 'extension.collision_publique', $1, $2)",
      [`extension/${nom}`, JSON.stringify({ nom })],
    );
  }
  return collisions;
}

/**
 * DNS-01 (D34) : la liste des extensions est une donnée de configuration SIGNÉE ; aucune extension n'est codée en
 * dur. Le fichier (`{"version":1,"extensions":[...]}`) n'est accepté que signé par une clé de confiance
 * (configuration-signee.ts) ; son empreinte, recalculée sur ses octets, est tracée avec la liste. Le chargement ne
 * crée AUCUNE extension : il remplace l'autorisation, que `creerExtension` consulte (une seule logique de création).
 * Une extension retirée de la liste n'est jamais supprimée d'office (le retrait suit son cycle). Idempotent.
 */
export async function chargerListeExtensions(
  c: Client,
  x: Contexte,
  configuration: { readonly contenu: Buffer; readonly signature: string; readonly cles: readonly KeyObject[] },
): Promise<{ readonly empreinte: string; readonly extensions: readonly string[] }> {
  const empreinte = verifierConfigurationSignee(configuration.contenu, configuration.signature, configuration.cles);
  const extensions = lireListeExtensions(configuration.contenu);
  const avant = (await c.query<{ empreinte: string }>('SELECT empreinte FROM configuration_extensions FOR UPDATE'))
    .rows[0]?.empreinte;
  if (avant === empreinte) return { empreinte, extensions };
  await c.query(
    `INSERT INTO configuration_extensions (empreinte, charge_par, extensions) VALUES ($1, $2, $3)
       ON CONFLICT (unique_ligne) DO UPDATE SET empreinte = $1, charge_par = $2, extensions = $3, charge_le = now()`,
    [empreinte, x.auteur, extensions],
  );
  await auditer(c, {
    auteur: x.auteur,
    action: 'extension.liste_chargee',
    ressource: 'configuration/extensions',
    apres: { empreinte, extensions },
    ...(x.adresse ? { adresse: x.adresse } : {}),
  });
  return { empreinte, extensions };
}

function lireListeExtensions(contenu: Buffer): string[] {
  let doc: unknown;
  try {
    doc = JSON.parse(contenu.toString('utf8'));
  } catch {
    doc = undefined;
  }
  const d = doc as { version?: unknown; extensions?: unknown } | undefined;
  const xs = d?.extensions;
  if (
    d?.version !== 1 ||
    !Array.isArray(xs) ||
    xs.length === 0 ||
    xs.length > 1000 ||
    Object.keys(d).length !== 2 ||
    !xs.every((e): e is string => typeof e === 'string' && controlerEtiquette(e) === null) ||
    new Set(xs).size !== xs.length
  )
    throw new ErreurMetier('CONFIG_INVALID', 422, 'liste des extensions invalide');
  return xs;
}
