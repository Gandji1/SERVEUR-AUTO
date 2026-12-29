import type pg from 'pg';
import { auditer } from '../donnees/audit.js';
import type { Client } from '../donnees/base.js';
import { releveConsommation, type Grandeur } from './consommation.js';
import { ErreurMetier } from './erreurs.js';
import {
  calculerTaxes,
  diviserArrondi,
  montantLigne,
  RESSOURCE_DE_GRANDEUR,
  UNITE_DE,
  type Ressource,
  type TaxeCalculee,
  type UnitePrix,
} from './facturation-montants.js';
import { parametresEnVigueur, planEnVigueur, serieLocale, type Classe, type Plan } from './facturation-tarifs.js';
import type { Contexte } from './organisations.js';

/**
 * FIN-02 — du relevé d'usage (ADM-09) à la facture numérotée SANS TROU.
 *
 * Émission : une transaction (lecture validée) lit le relevé clos du mois, le tarifie avec le plan de CHAQUE classe de
 * service en vigueur au début du mois, inscrit le relevé, puis la facture. Le numéro est attribué par la base à
 * l'insertion de la facture (migration 0096) ; il appartient à la même transaction que la facture : annulation, échec,
 * arrêt brutal du processus avant la validation défont le numéro. Une facture par locataire et par mois (UNIQUE sur le
 * relevé) : rejouer l'émission rend la facture déjà émise (INV-07).
 *
 * Sans tarif ou sans classe connue pour une application mesurée, ou sans paramètres, ou sans série pour la région
 * locale : refus (409), RIEN n'est écrit, aucun numéro n'est consommé (échec fermé, E-35).
 *
 * Une facture émise est immuable (déclencheurs) ; la correction est un avoir numéroté dans sa propre série.
 * Limites assumées (décisions du MOA, docs/suivi/coordination.md) : quantité facturée = moyenne arithmétique des
 * échantillons du mois (mémoire, processeur, stockage) ou cumul (trafic), sans prorata des mois partiels ; volume de
 * sauvegardes non mesuré donc non facturé ; mesures arrivées après l'émission non reprises (avoir ou régularisation).
 */

export interface LigneFacture {
  readonly rang: number;
  readonly application: string;
  readonly classe: Classe;
  readonly ressource: Ressource;
  readonly planVersion: number;
  readonly unite: UnitePrix;
  readonly mesure: number;
  readonly prixMicro: number;
  readonly montantHt: number;
  readonly libelle: string;
}
export interface LigneAvoir {
  readonly rang: number;
  readonly libelle: string;
  readonly montantHt: number;
}
export interface VueAvoir {
  readonly id: string;
  readonly numero: string;
  readonly motif: string;
  readonly emisLe: Date;
  readonly totalHt: number;
  readonly totalTaxes: number;
  readonly totalTtc: number;
  readonly taxes: readonly TaxeCalculee[];
  readonly lignes: readonly LigneAvoir[];
}
export interface VuePaiement {
  readonly id: string;
  readonly montant: number;
  readonly mode: string;
  readonly reference: string;
  readonly recuLe: string;
  readonly enregistrePar: string;
  readonly annulation: { readonly motif: string; readonly par: string; readonly le: Date } | null;
}
export type StatutFacture = 'creditee' | 'payee' | 'partiellement_payee' | 'impayee';
export interface VueFacture {
  readonly id: string;
  readonly organisationId: string;
  readonly numero: string;
  readonly periodeDebut: Date;
  readonly periodeFin: Date;
  readonly devise: string;
  readonly decimales: number;
  readonly parametresVersion: number;
  readonly taxes: readonly TaxeCalculee[];
  readonly mentions: readonly string[];
  readonly totalHt: number;
  readonly totalTaxes: number;
  readonly totalTtc: number;
  readonly echeanceLe: Date;
  readonly emiseLe: Date;
  readonly emisePar: string;
  readonly lignes: readonly LigneFacture[];
  readonly avoirs: readonly VueAvoir[];
  readonly paiements: readonly VuePaiement[];
  readonly credite: number;
  readonly paye: number;
  readonly solde: number;
  readonly statut: StatutFacture;
}

/** Verrou d'une facture : sérialise avoirs et paiements qui la visent (même clé que les déclencheurs de la base). */
export const verrouFacture = (c: Client, factureId: string): Promise<unknown> =>
  c.query("SELECT pg_advisory_xact_lock(hashtextextended('facture:' || $1::text, 0))", [factureId]);

/**
 * Transaction en LECTURE VALIDÉE (et non sérialisable) : l'attribution du numéro attend le verrou de la série puis relit
 * la valeur validée, sans conflit de sérialisation ; reprise bornée sur interblocage. Le numéro est dans la transaction.
 */
export async function transactionCommise<T>(
  pool: pg.Pool,
  travail: (c: Client) => Promise<T>,
  tentatives = 5,
): Promise<T> {
  for (let essai = 1; ; essai++) {
    const c = await pool.connect();
    let rompue = false;
    try {
      await c.query('BEGIN');
      const r = await travail(c);
      await c.query('COMMIT');
      return r;
    } catch (e) {
      await c.query('ROLLBACK').catch(() => {
        rompue = true;
      });
      const code = (e as { code?: string }).code ?? '';
      if ((code !== '40P01' && code !== '40001') || essai >= tentatives) throw e;
      await new Promise((ok) => setTimeout(ok, 5 * essai + Math.floor(Math.random() * 10)));
    } finally {
      c.release(rompue);
    }
  }
}

/** « 2026-03 » → [1er mars, 1er avril[ en UTC. */
export function periodeDuMois(mois: string): { debut: Date; fin: Date } {
  const m = /^(\d{4})-(0[1-9]|1[0-2])$/.exec(mois);
  if (m === null) throw new ErreurMetier('VALIDATION_FAILED', 400, 'mois attendu au format AAAA-MM');
  const a = Number(m[1]);
  const n = Number(m[2]);
  return { debut: new Date(Date.UTC(a, n - 1, 1)), fin: new Date(Date.UTC(a, n, 1)) };
}

export interface OptionsEmission {
  /** Instant courant (tests : jamais antérieur à la date réelle pour l'échéance, voir factures_echeance). */
  readonly maintenant?: Date;
  /**
   * Point d'arrêt d'essai : appelé APRÈS l'attribution du numéro et AVANT la validation. Sert aux essais d'arrêt brutal
   * du processus en cours d'émission (le numéro doit alors être rendu) ; inutilisé en production.
   */
  readonly apresNumero?: () => Promise<void>;
}

interface LigneFactureBrute {
  id: string;
  organisation_id: string;
  numero_texte: string;
  periode_debut: Date;
  periode_fin: Date;
  devise: string;
  decimales: number;
  parametres_version: number;
  taxes: TaxeCalculee[];
  mentions: string[];
  total_ht: string;
  total_taxes: string;
  total_ttc: string;
  echeance_le: Date;
  emise_le: Date;
  emise_par: string;
}

const COLONNES_FACTURE = `id, organisation_id, numero_texte, periode_debut, periode_fin, devise, decimales::int AS decimales,
  parametres_version, taxes, mentions, total_ht::text, total_taxes::text, total_ttc::text, echeance_le, emise_le, emise_par`;

export async function lireFacture(
  c: Client | pg.Pool,
  id: string,
  organisationId?: string,
): Promise<VueFacture | null> {
  const f = await c.query<LigneFactureBrute>(
    `SELECT ${COLONNES_FACTURE} FROM factures WHERE id = $1 AND ($2::uuid IS NULL OR organisation_id = $2)`,
    [id, organisationId ?? null],
  );
  const l = f.rows[0];
  if (l === undefined) return null;
  const lignes = await c.query<{
    rang: number;
    application: string;
    classe: Classe;
    ressource: Ressource;
    plan_version: number;
    unite: UnitePrix;
    mesure: string;
    prix_micro: string;
    montant_ht: string;
    libelle: string;
  }>(
    `SELECT rang, application, classe, ressource, plan_version, unite, mesure::text, prix_micro::text, montant_ht::text, libelle
       FROM factures_lignes WHERE facture_id = $1 ORDER BY rang`,
    [id],
  );
  const avoirs = await c.query<{
    id: string;
    numero_texte: string;
    motif: string;
    emis_le: Date;
    total_ht: string;
    total_taxes: string;
    total_ttc: string;
    taxes: TaxeCalculee[];
  }>(
    'SELECT id, numero_texte, motif, emis_le, total_ht::text, total_taxes::text, total_ttc::text, taxes FROM avoirs WHERE facture_id = $1 ORDER BY numero',
    [id],
  );
  const lignesAvoir = await c.query<{ avoir_id: string; rang: number; libelle: string; montant_ht: string }>(
    `SELECT avoir_id, rang, libelle, montant_ht::text FROM avoirs_lignes
      WHERE avoir_id IN (SELECT id FROM avoirs WHERE facture_id = $1) ORDER BY avoir_id, rang`,
    [id],
  );
  const paiements = await c.query<{
    id: string;
    montant: string;
    mode: string;
    reference: string;
    recu_le: string;
    enregistre_par: string;
    motif: string | null;
    annule_par: string | null;
    annule_le: Date | null;
  }>(
    `SELECT p.id, p.montant::text, p.mode, p.reference, to_char(p.recu_le, 'YYYY-MM-DD') AS recu_le, p.enregistre_par,
            a.motif, a.annule_par, a.cree_le AS annule_le
       FROM paiements p LEFT JOIN paiements_annulations a ON a.paiement_id = p.id
      WHERE p.facture_id = $1 ORDER BY p.id`,
    [id],
  );
  const vAvoirs: VueAvoir[] = avoirs.rows.map((a) => ({
    id: a.id,
    numero: a.numero_texte,
    motif: a.motif,
    emisLe: a.emis_le,
    totalHt: Number(a.total_ht),
    totalTaxes: Number(a.total_taxes),
    totalTtc: Number(a.total_ttc),
    taxes: a.taxes,
    lignes: lignesAvoir.rows
      .filter((x) => x.avoir_id === a.id)
      .map((x) => ({ rang: x.rang, libelle: x.libelle, montantHt: Number(x.montant_ht) })),
  }));
  const vPaiements: VuePaiement[] = paiements.rows.map((p) => ({
    id: p.id,
    montant: Number(p.montant),
    mode: p.mode,
    reference: p.reference,
    recuLe: p.recu_le,
    enregistrePar: p.enregistre_par,
    annulation:
      p.motif !== null && p.annule_par !== null && p.annule_le !== null
        ? { motif: p.motif, par: p.annule_par, le: p.annule_le }
        : null,
  }));
  const totalTtc = Number(l.total_ttc);
  const credite = vAvoirs.reduce((s, a) => s + a.totalTtc, 0);
  const paye = vPaiements.filter((p) => p.annulation === null).reduce((s, p) => s + p.montant, 0);
  const solde = totalTtc - credite - paye;
  const statut: StatutFacture =
    totalTtc - credite <= 0 && totalTtc > 0
      ? 'creditee'
      : solde === 0
        ? 'payee'
        : paye > 0
          ? 'partiellement_payee'
          : 'impayee';
  return {
    id: l.id,
    organisationId: l.organisation_id,
    numero: l.numero_texte,
    periodeDebut: l.periode_debut,
    periodeFin: l.periode_fin,
    devise: l.devise,
    decimales: l.decimales,
    parametresVersion: l.parametres_version,
    taxes: l.taxes,
    mentions: l.mentions,
    totalHt: Number(l.total_ht),
    totalTaxes: Number(l.total_taxes),
    totalTtc,
    echeanceLe: l.echeance_le,
    emiseLe: l.emise_le,
    emisePar: l.emise_par,
    lignes: lignes.rows.map((g) => ({
      rang: g.rang,
      application: g.application,
      classe: g.classe,
      ressource: g.ressource,
      planVersion: g.plan_version,
      unite: g.unite,
      mesure: Number(g.mesure),
      prixMicro: Number(g.prix_micro),
      montantHt: Number(g.montant_ht),
      libelle: g.libelle,
    })),
    avoirs: vAvoirs,
    paiements: vPaiements,
    credite,
    paye,
    solde,
    statut,
  };
}

export interface ResumeFacture {
  readonly id: string;
  readonly organisationId: string;
  readonly numero: string;
  readonly periodeDebut: Date;
  readonly periodeFin: Date;
  readonly devise: string;
  readonly totalTtc: number;
  readonly solde: number;
  readonly echeanceLe: Date;
  readonly emiseLe: Date;
}

/** Liste paginée par identifiant décroissant (UUID v7 : ordre d'émission). `organisationId` : cloisonnement du locataire. */
export async function listerFactures(
  c: Client | pg.Pool,
  o: { organisationId: string | null; apres: string | null; limite: number; impayeesSeulement?: boolean },
): Promise<ResumeFacture[]> {
  const r = await c.query<{
    id: string;
    organisation_id: string;
    numero_texte: string;
    periode_debut: Date;
    periode_fin: Date;
    devise: string;
    total_ttc: string;
    solde: string;
    echeance_le: Date;
    emise_le: Date;
  }>(
    `SELECT f.id, f.organisation_id, f.numero_texte, f.periode_debut, f.periode_fin, f.devise, f.total_ttc::text, f.echeance_le, f.emise_le,
            (f.total_ttc - coalesce((SELECT sum(a.total_ttc) FROM avoirs a WHERE a.facture_id = f.id), 0)
              - coalesce((SELECT sum(p.montant) FROM paiements p WHERE p.facture_id = f.id
                           AND NOT EXISTS (SELECT 1 FROM paiements_annulations n WHERE n.paiement_id = p.id)), 0))::text AS solde
       FROM factures f
      WHERE ($1::uuid IS NULL OR f.organisation_id = $1) AND ($2::uuid IS NULL OR f.id < $2)
      ORDER BY f.id DESC LIMIT $3`,
    [o.organisationId, o.apres, o.limite],
  );
  const lignes = r.rows.map((l) => ({
    id: l.id,
    organisationId: l.organisation_id,
    numero: l.numero_texte,
    periodeDebut: l.periode_debut,
    periodeFin: l.periode_fin,
    devise: l.devise,
    totalTtc: Number(l.total_ttc),
    solde: Number(l.solde),
    echeanceLe: l.echeance_le,
    emiseLe: l.emise_le,
  }));
  return o.impayeesSeulement === true ? lignes.filter((l) => l.solde > 0) : lignes;
}

/** Facture déjà émise pour ce locataire et ce mois, ou `null`. */
async function factureDuMois(c: Client, organisationId: string, debut: Date): Promise<string | null> {
  const r = await c.query<{ id: string }>(
    `SELECT f.id FROM factures f JOIN releves_usage r ON r.id = f.releve_id
      WHERE r.organisation_id = $1 AND r.periode_debut = $2`,
    [organisationId, debut],
  );
  return r.rows[0]?.id ?? null;
}

const lisible = (grandeur: Grandeur, v: number): string =>
  grandeur === 'processeur' ? `${String(v)} millicœurs` : `${String(v)} octets`;

/**
 * Émet la facture du locataire pour le mois clos `mois` (AAAA-MM, UTC). Rend la facture et `creee` (faux : déjà émise,
 * rejeu sans effet). Voir l'en-tête du fichier pour les refus.
 */
export async function emettreFacture(
  pool: pg.Pool,
  x: Contexte,
  organisationId: string,
  mois: string,
  o: OptionsEmission = {},
): Promise<{ facture: VueFacture; creee: boolean }> {
  const { debut, fin } = periodeDuMois(mois);
  const maintenant = o.maintenant ?? new Date();
  if (fin.getTime() > maintenant.getTime())
    throw new ErreurMetier('BILLING_PERIOD_OPEN', 409, 'le mois n’est pas clos : aucune facture avant sa fin');
  const id = await transactionCommise(pool, async (c) => {
    const org = await c.query('SELECT 1 FROM organisations WHERE id = $1', [organisationId]);
    if (org.rowCount !== 1) throw new ErreurMetier('ORGANIZATION_NOT_FOUND', 404, 'organisation introuvable');
    const deja = await factureDuMois(c, organisationId, debut);
    if (deja !== null) return { id: deja, creee: false };

    const params = await parametresEnVigueur(c, maintenant);
    if (params === null)
      throw new ErreurMetier(
        'BILLING_NOT_CONFIGURED',
        409,
        'paramètres de facturation non publiés (devise, taxes, échéances)',
      );
    const serie = await serieLocale(c, 'facture');
    if (serie === null)
      throw new ErreurMetier(
        'BILLING_SERIES_MISSING',
        409,
        'aucune série de numérotation des factures pour la région locale : facturation suspendue (E-35)',
      );
    const releve = await releveConsommation(c as unknown as pg.Pool, organisationId, debut, fin);
    if (releve.length === 0)
      throw new ErreurMetier('BILLING_NO_USAGE', 409, 'aucune mesure sur ce mois pour ce locataire');

    // Classe de chaque application mesurée : la plus récente de ce nom créée avant la fin du mois (un nom libéré puis repris
    // ne change pas la classe des mois passés) ; à défaut, la plus ancienne de ce nom. Puis plan en vigueur.
    const noms = [...new Set(releve.map((l) => l.application))];
    const classes = await c.query<{ nom: string; classe: Classe }>(
      `SELECT DISTINCT ON (nom) nom, classe FROM applications
        WHERE organisation_id = $1 AND nom = ANY($2::text[])
        ORDER BY nom, (cree_le >= $3), CASE WHEN cree_le < $3 THEN -extract(epoch FROM cree_le) ELSE extract(epoch FROM cree_le) END`,
      [organisationId, noms, fin],
    );
    const classeDe = new Map(classes.rows.map((l) => [l.nom, l.classe]));
    const plans = new Map<Classe, Plan>();
    const impossibles: { application: string; raison: string }[] = [];
    for (const nom of noms) {
      const classe = classeDe.get(nom);
      if (classe === undefined) {
        impossibles.push({ application: nom, raison: 'classe de service inconnue' });
        continue;
      }
      if (!plans.has(classe)) {
        const plan = await planEnVigueur(c, classe, debut);
        if (plan !== null) plans.set(classe, plan);
      }
      if (!plans.has(classe))
        impossibles.push({ application: nom, raison: `aucun plan tarifaire « ${classe} » en vigueur` });
    }
    if (impossibles.length > 0)
      throw new ErreurMetier(
        'BILLING_UNPRICEABLE',
        409,
        'usage non tarifable : rien n’est émis ni numéroté',
        impossibles.map((i) => ({ chemin: i.application, code: 'UNPRICEABLE', message: i.raison })),
      );

    const lignes: Omit<LigneFacture, 'rang'>[] = [];
    for (const l of releve) {
      const classe = classeDe.get(l.application) as Classe;
      const plan = plans.get(classe) as Plan;
      const ressource = RESSOURCE_DE_GRANDEUR[l.grandeur];
      const mesure = l.grandeur === 'trafic' ? l.somme : l.moyenne;
      const prix = plan.prix[ressource];
      lignes.push({
        application: l.application,
        classe,
        ressource,
        planVersion: plan.version,
        unite: UNITE_DE[ressource],
        mesure,
        prixMicro: prix,
        montantHt: Number(montantLigne(ressource, BigInt(mesure), BigInt(prix), params.decimales)),
        libelle: `${l.application} : ${ressource} (${l.grandeur === 'trafic' ? 'cumul' : 'moyenne'} ${lisible(l.grandeur, mesure)})`,
      });
    }
    const totalHt = lignes.reduce((s, g) => s + g.montantHt, 0);
    const taxes = calculerTaxes(BigInt(totalHt), params.taxes);
    const totalTaxes = taxes.reduce((s, t) => s + t.montant, 0);

    // Le relevé d'abord : un émetteur concurrent du même mois attend ici, puis rend la facture du premier (aucun numéro
    // n'est encore pris). JAMAIS d'ON CONFLICT sur la facture : le déclencheur de numérotation s'exécute avant le conflit.
    const rel = await c.query<{ id: string }>(
      `INSERT INTO releves_usage (organisation_id, periode_debut, periode_fin) VALUES ($1, $2, $3)
       ON CONFLICT (organisation_id, periode_debut) DO NOTHING RETURNING id`,
      [organisationId, debut, fin],
    );
    const releveId = rel.rows[0]?.id;
    if (releveId === undefined) {
      const autre = await factureDuMois(c, organisationId, debut);
      if (autre === null) throw new ErreurMetier('CONFLICT_RETRY', 409, 'émission concurrente : réessayer');
      return { id: autre, creee: false };
    }
    for (const l of releve)
      await c.query(
        `INSERT INTO releves_usage_lignes (releve_id, application, grandeur, unite, echantillons, somme, moyenne, maximum)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
        [releveId, l.application, l.grandeur, l.unite, l.echantillons, l.somme, l.moyenne, l.maximum],
      );
    const echeance = new Date(Date.now() + params.echeanceJours * 86_400_000);
    const f = await c.query<{ id: string; numero_texte: string }>(
      `INSERT INTO factures (organisation_id, releve_id, serie, periode_debut, periode_fin, devise, decimales, parametres_version,
         taxes, mentions, total_ht, total_taxes, total_ttc, echeance_le, emise_par)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15) RETURNING id, numero_texte`,
      [
        organisationId,
        releveId,
        serie,
        debut,
        fin,
        params.devise,
        params.decimales,
        params.version,
        JSON.stringify(taxes),
        JSON.stringify(params.mentions),
        totalHt,
        totalTaxes,
        totalHt + totalTaxes,
        echeance,
        x.auteur,
      ],
    );
    const facture = f.rows[0];
    if (facture === undefined) throw new Error('facture non insérée');
    await o.apresNumero?.();
    let rang = 0;
    for (const g of lignes)
      await c.query(
        `INSERT INTO factures_lignes (facture_id, rang, application, classe, ressource, plan_version, unite, mesure, prix_micro, montant_ht, libelle)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
        [
          facture.id,
          ++rang,
          g.application,
          g.classe,
          g.ressource,
          g.planVersion,
          g.unite,
          g.mesure,
          g.prixMicro,
          g.montantHt,
          g.libelle,
        ],
      );
    await auditer(c, {
      auteur: x.auteur,
      action: 'facture.emettre',
      ressource: `facture/${facture.id}`,
      apres: { numero: facture.numero_texte, organisationId, mois, totalHt, totalTaxes, devise: params.devise },
      ...(x.adresse ? { adresse: x.adresse } : {}),
    });
    return { id: facture.id, creee: true };
  });
  const vue = await lireFacture(pool, id.id);
  if (vue === null) throw new Error('facture émise introuvable');
  return { facture: vue, creee: id.creee };
}

/**
 * Émission de fin de mois pour tous les locataires mesurés (tâche planifiée : un CronJob appelle la route). Chaque
 * locataire a sa transaction : l'échec de l'un n'empêche ni n'annule les autres, et le rejeu est sans effet (INV-07).
 */
export async function emettreFacturesDuMois(
  pool: pg.Pool,
  x: Contexte,
  mois: string,
  o: OptionsEmission = {},
): Promise<{
  emises: string[];
  dejaEmises: string[];
  refusees: { organisationId: string; code: string }[];
}> {
  const { debut, fin } = periodeDuMois(mois);
  const orgs = await pool.query<{ organisation_id: string }>(
    'SELECT DISTINCT organisation_id FROM mesures_consommation WHERE periode_fin > $1 AND periode_fin <= $2 ORDER BY 1',
    [debut, fin],
  );
  const bilan = {
    emises: [] as string[],
    dejaEmises: [] as string[],
    refusees: [] as { organisationId: string; code: string }[],
  };
  for (const { organisation_id } of orgs.rows)
    try {
      const r = await emettreFacture(pool, x, organisation_id, mois, o);
      (r.creee ? bilan.emises : bilan.dejaEmises).push(r.facture.id);
    } catch (e) {
      if (e instanceof ErreurMetier && e.code !== 'CONFLICT_RETRY') {
        bilan.refusees.push({ organisationId: organisation_id, code: e.code });
        continue;
      }
      throw e;
    }
  return bilan;
}

/* ───────────────────────────── Avoirs ───────────────────────────── */

export type DemandeAvoir =
  | { readonly motif: string; readonly total: true }
  | { readonly motif: string; readonly lignes: readonly { readonly libelle: string; readonly montantHt: number }[] };

export function validerAvoir(corps: unknown): DemandeAvoir {
  const e = (chemin: string, message: string): ErreurMetier =>
    new ErreurMetier('VALIDATION_FAILED', 400, 'corps de requête invalide', [
      { chemin, code: 'INVALID_VALUE', message },
    ]);
  if (typeof corps !== 'object' || corps === null) throw e('/', 'objet attendu');
  const o = corps as Record<string, unknown>;
  for (const k of Object.keys(o)) if (!['motif', 'total', 'lignes'].includes(k)) throw e(`/${k}`, 'champ inconnu');
  const motif = o['motif'];
  if (typeof motif !== 'string' || motif.length < 1 || motif.length > 500) throw e('/motif', 'texte de 1 à 500');
  if ((o['total'] === true) === (o['lignes'] !== undefined)) throw e('/', 'total: true OU lignes, pas les deux');
  if (o['total'] === true) return { motif, total: true };
  if (!Array.isArray(o['lignes']) || o['lignes'].length < 1 || o['lignes'].length > 100)
    throw e('/lignes', '1 à 100 lignes');
  return {
    motif,
    lignes: o['lignes'].map((l: unknown, i) => {
      const g = (typeof l === 'object' && l !== null ? l : {}) as Record<string, unknown>;
      const libelle = g['libelle'];
      const m = g['montantHt'];
      if (typeof libelle !== 'string' || libelle.length < 1 || libelle.length > 300)
        throw e(`/lignes/${String(i)}/libelle`, 'texte');
      if (typeof m !== 'number' || !Number.isSafeInteger(m) || m < 1)
        throw e(`/lignes/${String(i)}/montantHt`, 'entier ≥ 1');
      return { libelle, montantHt: m };
    }),
  };
}

/**
 * Émet un avoir sur une facture (correction : la facture reste intacte, FIN-02). `total` rend exactement le reliquat de
 * la facture (hors taxes et taxe par taxe) ; `lignes` crédite un montant hors taxes avec les taux de la facture.
 * Plafond : la somme des avoirs ne dépasse jamais la facture (verrou de la facture, puis déclencheur de la base).
 */
export async function emettreAvoir(
  c: Client,
  x: Contexte,
  factureId: string,
  d: DemandeAvoir,
  organisationId?: string,
): Promise<VueAvoir> {
  await verrouFacture(c, factureId);
  const f = await lireFacture(c, factureId, organisationId);
  if (f === null) throw new ErreurMetier('INVOICE_NOT_FOUND', 404, 'facture introuvable');
  const serie = await serieLocale(c, 'avoir');
  if (serie === null)
    throw new ErreurMetier(
      'BILLING_SERIES_MISSING',
      409,
      'aucune série de numérotation des avoirs pour la région locale',
    );
  let lignes: { libelle: string; montantHt: number }[];
  let taxes: TaxeCalculee[];
  if ('total' in d) {
    const reste = f.totalHt - f.avoirs.reduce((s, a) => s + a.totalHt, 0);
    if (reste <= 0) throw new ErreurMetier('BILLING_ALREADY_CREDITED', 409, 'la facture est déjà entièrement créditée');
    taxes = f.taxes.map((t) => ({
      ...t,
      base: reste,
      montant: t.montant - f.avoirs.reduce((s, a) => s + (a.taxes.find((u) => u.code === t.code)?.montant ?? 0), 0),
    }));
    lignes = [{ libelle: `Annulation de la facture ${f.numero}`, montantHt: reste }];
  } else {
    lignes = d.lignes.map((l) => ({ ...l }));
    const ht = lignes.reduce((s, l) => s + l.montantHt, 0);
    taxes = f.taxes.map((t) => ({
      ...t,
      base: ht,
      montant: Number(diviserArrondi(BigInt(ht) * BigInt(t.taux_pb), 10_000n)),
    }));
  }
  const totalHt = lignes.reduce((s, l) => s + l.montantHt, 0);
  const totalTaxes = taxes.reduce((s, t) => s + t.montant, 0);
  if (
    totalHt > f.totalHt - f.avoirs.reduce((s, a) => s + a.totalHt, 0) ||
    totalHt + totalTaxes > f.totalTtc - f.credite
  )
    throw new ErreurMetier('CREDIT_EXCEEDS_INVOICE', 409, 'les avoirs dépasseraient la facture');
  const a = await c.query<{ id: string; numero_texte: string; emis_le: Date }>(
    `INSERT INTO avoirs (facture_id, organisation_id, serie, motif, taxes, total_ht, total_taxes, total_ttc, emis_par)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING id, numero_texte, emis_le`,
    [
      factureId,
      f.organisationId,
      serie,
      d.motif,
      JSON.stringify(taxes),
      totalHt,
      totalTaxes,
      totalHt + totalTaxes,
      x.auteur,
    ],
  );
  const av = a.rows[0];
  if (av === undefined) throw new Error('avoir non inséré');
  let rang = 0;
  for (const l of lignes)
    await c.query('INSERT INTO avoirs_lignes (avoir_id, rang, libelle, montant_ht) VALUES ($1, $2, $3, $4)', [
      av.id,
      ++rang,
      l.libelle,
      l.montantHt,
    ]);
  await auditer(c, {
    auteur: x.auteur,
    action: 'avoir.emettre',
    ressource: `avoir/${av.id}`,
    apres: { numero: av.numero_texte, facture: f.numero, motif: d.motif, totalHt, totalTaxes },
    ...(x.adresse ? { adresse: x.adresse } : {}),
  });
  return {
    id: av.id,
    numero: av.numero_texte,
    motif: d.motif,
    emisLe: av.emis_le,
    totalHt,
    totalTaxes,
    totalTtc: totalHt + totalTaxes,
    taxes,
    lignes: lignes.map((l, i) => ({ rang: i + 1, ...l })),
  };
}
