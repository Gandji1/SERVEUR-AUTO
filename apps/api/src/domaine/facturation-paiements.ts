import type pg from 'pg';
import { auditer } from '../donnees/audit.js';
import type { Client } from '../donnees/base.js';
import { ErreurMetier } from './erreurs.js';
import { lireFacture, transactionCommise, verrouFacture, type VueFacture } from './facturation.js';
import { parametresEnVigueur } from './facturation-tarifs.js';
import { changerEtatOrganisation, type Contexte } from './organisations.js';
import { suspendreApplications } from './suspension-locataire.js';

/**
 * FIN-03, FIN-04 — paiements saisis à la main, annulations, relances graduées.
 *
 * FIN-04 : la facturation fonctionne sans Internet ; le paiement en ligne n'est qu'un POINT D'EXTENSION, absent par
 * défaut (aucun prestataire, aucune clé) : `exigerConnecteur` refuse tant que l'exploitation n'en a pas fourni un,
 * et un connecteur passerait par le proxy de sortie (SVC-11, T5-01, non livré). Aucune dépendance externe n'est
 * appliquée par délégation : choix du prestataire = décision du MOA.
 *
 * FIN-03 : étapes rappel → préavis → limitation → suspension, aux délais PARAMÉTRÉS (jours après l'échéance). Une étape
 * n'est franchie que si la précédente a été RÉELLEMENT enregistrée depuis l'intervalle prévu : après une interruption
 * du traitement, on ne saute pas d'un coup à la suspension. La suspension est celle d'ADM-08 (sans destruction) ; rien
 * ici ne supprime quoi que ce soit : `suppressionPermise` n'est qu'une garde que toute suppression pour impayé devra
 * franchir (délai contractuel, JUR-07).
 */
export interface ConnecteurPaiement {
  readonly nom: string;
  /** Démarre un paiement en ligne et rend l'adresse où le payeur doit se rendre. */
  demander(facture: VueFacture): Promise<{ readonly url: string }>;
}
export function exigerConnecteur(c: ConnecteurPaiement | undefined): ConnecteurPaiement {
  if (c === undefined)
    throw new ErreurMetier(
      'PAYMENT_CONNECTOR_DISABLED',
      501,
      'FIN-04 : aucun connecteur de paiement en ligne n’est configuré (désactivé par défaut) ; enregistrer le paiement à la main',
    );
  return c;
}

export const MODES_PAIEMENT = ['virement', 'paiement_mobile', 'especes', 'autre'] as const;
export type ModePaiement = (typeof MODES_PAIEMENT)[number];
export interface NouveauPaiement {
  readonly montant: number;
  readonly mode: ModePaiement;
  readonly reference: string;
  /** Date de réception des fonds (AAAA-MM-JJ). */
  readonly recuLe: string;
}

export function validerPaiement(corps: unknown): NouveauPaiement {
  const e = (chemin: string, message: string): ErreurMetier =>
    new ErreurMetier('VALIDATION_FAILED', 400, 'corps de requête invalide', [
      { chemin, code: 'INVALID_VALUE', message },
    ]);
  if (typeof corps !== 'object' || corps === null) throw e('/', 'objet attendu');
  const o = corps as Record<string, unknown>;
  for (const k of Object.keys(o))
    if (!['montant', 'mode', 'reference', 'recuLe'].includes(k)) throw e(`/${k}`, 'champ inconnu');
  if (typeof o['montant'] !== 'number' || !Number.isSafeInteger(o['montant']) || o['montant'] < 1)
    throw e('/montant', 'entier ≥ 1 (plus petite unité de la devise)');
  if (typeof o['mode'] !== 'string' || !(MODES_PAIEMENT as readonly string[]).includes(o['mode']))
    throw e('/mode', MODES_PAIEMENT.join(', '));
  if (typeof o['reference'] !== 'string' || o['reference'].length < 1 || o['reference'].length > 120)
    throw e('/reference', 'texte de 1 à 120');
  const d = o['recuLe'];
  if (
    typeof d !== 'string' ||
    !/^\d{4}-\d{2}-\d{2}$/.test(d) ||
    new Date(`${d}T00:00:00Z`).toISOString().slice(0, 10) !== d
  )
    throw e('/recuLe', 'date AAAA-MM-JJ');
  return { montant: o['montant'], mode: o['mode'] as ModePaiement, reference: o['reference'], recuLe: d };
}

export async function enregistrerPaiement(
  c: Client,
  x: Contexte,
  factureId: string,
  p: NouveauPaiement,
  organisationId?: string,
): Promise<{ id: string; solde: number }> {
  await verrouFacture(c, factureId);
  const f = await lireFacture(c, factureId, organisationId);
  if (f === null) throw new ErreurMetier('INVOICE_NOT_FOUND', 404, 'facture introuvable');
  if (p.montant > f.solde)
    throw new ErreurMetier(
      'PAYMENT_EXCEEDS_BALANCE',
      409,
      `le paiement dépasse le solde de la facture (${String(f.solde)})`,
    );
  const r = await c
    .query<{ id: string }>(
      `INSERT INTO paiements (facture_id, organisation_id, montant, mode, reference, recu_le, enregistre_par)
       VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id`,
      [factureId, f.organisationId, p.montant, p.mode, p.reference, p.recuLe, x.auteur],
    )
    .catch((err: unknown) => {
      if ((err as { constraint?: string }).constraint === 'paiements_reference_unique')
        throw new ErreurMetier(
          'PAYMENT_DUPLICATE',
          409,
          'ce paiement (mode et référence) est déjà enregistré pour cette facture',
        );
      throw err;
    });
  const id = r.rows[0]?.id ?? '';
  await auditer(c, {
    auteur: x.auteur,
    action: 'paiement.enregistrer',
    ressource: `paiement/${id}`,
    apres: { facture: f.numero, montant: p.montant, mode: p.mode, reference: p.reference, recuLe: p.recuLe },
    ...(x.adresse ? { adresse: x.adresse } : {}),
  });
  return { id, solde: f.solde - p.montant };
}

/** Annule une saisie erronée (ligne d'annulation datée et motivée) ; le paiement lui-même reste dans l'historique. */
export async function annulerPaiement(
  c: Client,
  x: Contexte,
  paiementId: string,
  motif: string,
): Promise<{ factureId: string }> {
  if (motif.length < 1 || motif.length > 500)
    throw new ErreurMetier('VALIDATION_FAILED', 400, 'corps de requête invalide', [
      { chemin: '/motif', code: 'INVALID_VALUE', message: 'texte de 1 à 500' },
    ]);
  const p = await c.query<{ facture_id: string; montant: string; reference: string }>(
    'SELECT facture_id, montant::text, reference FROM paiements WHERE id = $1',
    [paiementId],
  );
  const l = p.rows[0];
  if (l === undefined) throw new ErreurMetier('PAYMENT_NOT_FOUND', 404, 'paiement introuvable');
  await verrouFacture(c, l.facture_id);
  await c
    .query('INSERT INTO paiements_annulations (paiement_id, motif, annule_par) VALUES ($1, $2, $3)', [
      paiementId,
      motif,
      x.auteur,
    ])
    .catch((err: unknown) => {
      if ((err as { code?: string }).code === '23505')
        throw new ErreurMetier('PAYMENT_ALREADY_CANCELLED', 409, 'ce paiement est déjà annulé');
      throw err;
    });
  await auditer(c, {
    auteur: x.auteur,
    action: 'paiement.annuler',
    ressource: `paiement/${paiementId}`,
    apres: { facture: l.facture_id, montant: Number(l.montant), motif },
    ...(x.adresse ? { adresse: x.adresse } : {}),
  });
  return { factureId: l.facture_id };
}

/* ───────────────────────────── Relances graduées (FIN-03) ───────────────────────────── */

export const ETAPES = ['rappel', 'preavis', 'limitation', 'suspension'] as const;
export type Etape = (typeof ETAPES)[number];
export type EffetRelance =
  'enregistree' | 'suspension_appliquee' | 'suspension_deja_en_cours' | 'limitation_non_disponible';

export interface Relance {
  readonly id: string;
  readonly factureId: string;
  readonly organisationId: string;
  readonly etape: Etape;
  readonly dueLe: Date;
  readonly effet: EffetRelance;
  readonly evalueLe: Date;
}

const JOUR_MS = 86_400_000;

/** Suspension d'un locataire pour impayé : celle d'ADM-08 (non destructive), dans la transaction de la relance. */
async function suspendrePourImpaye(
  c: Client,
  x: Contexte,
  organisationId: string,
  facture: string,
): Promise<EffetRelance> {
  const o = await c.query<{ etat: string }>('SELECT etat FROM organisations WHERE id = $1 FOR UPDATE', [
    organisationId,
  ]);
  if (o.rows[0]?.etat !== 'ACTIVE') return 'suspension_deja_en_cours';
  await changerEtatOrganisation(c, x, organisationId, 'SUSPENDUE');
  await suspendreApplications(c, x, organisationId, `impayé : facture ${facture}`);
  return 'suspension_appliquee';
}

/**
 * Évalue toutes les factures impayées à l'instant `maintenant` et enregistre au plus ce qui est dû ET permis par
 * l'enchaînement. Rejouable : une étape déjà enregistrée n'est jamais refaite (UNIQUE facture + étape).
 */
export async function executerRelances(
  pool: pg.Pool,
  x: Contexte,
  maintenant: Date = new Date(),
): Promise<{ enregistrees: Relance[] }> {
  const params = await parametresEnVigueur(pool, maintenant);
  if (params === null) throw new ErreurMetier('BILLING_NOT_CONFIGURED', 409, 'paramètres de facturation non publiés');
  const delais: Readonly<Record<Etape, number>> = {
    rappel: params.rappelJours,
    preavis: params.preavisJours,
    limitation: params.limitationJours,
    suspension: params.suspensionJours,
  };
  const candidates = await pool.query<{ id: string }>(
    `SELECT f.id FROM factures f
      WHERE f.echeance_le + make_interval(days => $2) <= $1
        AND f.total_ttc > coalesce((SELECT sum(a.total_ttc) FROM avoirs a WHERE a.facture_id = f.id), 0)
              + coalesce((SELECT sum(p.montant) FROM paiements p WHERE p.facture_id = f.id
                           AND NOT EXISTS (SELECT 1 FROM paiements_annulations n WHERE n.paiement_id = p.id)), 0)
      ORDER BY f.id`,
    [maintenant, params.rappelJours],
  );
  const enregistrees: Relance[] = [];
  for (const { id } of candidates.rows) {
    const faites = await transactionCommise(pool, async (c) => {
      await verrouFacture(c, id);
      const f = await lireFacture(c, id);
      if (f === null || f.solde <= 0) return [];
      const deja = await c.query<{ etape: Etape; evalue_le: Date }>(
        'SELECT etape, evalue_le FROM relances WHERE facture_id = $1',
        [id],
      );
      const evaluee = new Map(deja.rows.map((r) => [r.etape, r.evalue_le]));
      const sorties: Relance[] = [];
      let precedente: Etape | null = null;
      for (const etape of ETAPES) {
        const due = new Date(f.echeanceLe.getTime() + delais[etape] * JOUR_MS);
        if (evaluee.has(etape)) {
          precedente = etape;
          continue;
        }
        if (due.getTime() > maintenant.getTime()) break;
        if (precedente !== null) {
          const prevEval = evaluee.get(precedente);
          const ecart = delais[etape] - delais[precedente];
          if (prevEval === undefined || prevEval.getTime() + ecart * JOUR_MS > maintenant.getTime()) break;
        }
        const effet: EffetRelance =
          etape === 'suspension'
            ? await suspendrePourImpaye(c, x, f.organisationId, f.numero)
            : etape === 'limitation'
              ? 'limitation_non_disponible'
              : 'enregistree';
        const r = await c.query<{ id: string }>(
          'INSERT INTO relances (facture_id, organisation_id, etape, due_le, evalue_le, effet) VALUES ($1, $2, $3, $4, $5, $6) RETURNING id',
          [id, f.organisationId, etape, due, maintenant, effet],
        );
        evaluee.set(etape, maintenant);
        precedente = etape;
        const rel: Relance = {
          id: r.rows[0]?.id ?? '',
          factureId: id,
          organisationId: f.organisationId,
          etape,
          dueLe: due,
          effet,
          evalueLe: maintenant,
        };
        sorties.push(rel);
        await auditer(c, {
          auteur: x.auteur,
          action: `relance.${etape}`,
          ressource: `facture/${id}`,
          apres: { facture: f.numero, etape, effet, solde: f.solde },
          ...(x.adresse ? { adresse: x.adresse } : {}),
        });
      }
      return sorties;
    });
    enregistrees.push(...faites);
  }
  return { enregistrees };
}

export async function listerRelances(
  c: Client | pg.Pool,
  o: { organisationId: string | null; limite: number },
): Promise<Relance[]> {
  const r = await c.query<{
    id: string;
    facture_id: string;
    organisation_id: string;
    etape: Etape;
    due_le: Date;
    effet: EffetRelance;
    evalue_le: Date;
  }>(
    `SELECT id, facture_id, organisation_id, etape, due_le, effet, evalue_le FROM relances
      WHERE ($1::uuid IS NULL OR organisation_id = $1) ORDER BY id DESC LIMIT $2`,
    [o.organisationId, o.limite],
  );
  return r.rows.map((l) => ({
    id: l.id,
    factureId: l.facture_id,
    organisationId: l.organisation_id,
    etape: l.etape,
    dueLe: l.due_le,
    effet: l.effet,
    evalueLe: l.evalue_le,
  }));
}

/**
 * JUR-07, FIN-03 : une suppression pour impayé est interdite avant le délai contractuel (paramètre `suppressionJours`,
 * décompté depuis le début de la suspension) ET tant que le locataire n'est pas suspendu pour une facture encore due.
 * Garde sans effet de bord : aucune suppression n'est câblée sur elle dans cette livraison.
 */
export async function suppressionPermise(pool: pg.Pool, organisationId: string, maintenant: Date): Promise<boolean> {
  const params = await parametresEnVigueur(pool, maintenant);
  if (params === null) return false;
  const s = await pool.query<{ cree_le: Date }>(
    'SELECT cree_le FROM suspensions_locataire WHERE organisation_id = $1 AND reactivee_le IS NULL',
    [organisationId],
  );
  const depuis = s.rows[0]?.cree_le;
  if (depuis === undefined) return false;
  const du = await pool.query<{ n: string }>(
    `SELECT count(*)::text AS n FROM factures f WHERE f.organisation_id = $1
        AND f.total_ttc > coalesce((SELECT sum(a.total_ttc) FROM avoirs a WHERE a.facture_id = f.id), 0)
              + coalesce((SELECT sum(p.montant) FROM paiements p WHERE p.facture_id = f.id
                           AND NOT EXISTS (SELECT 1 FROM paiements_annulations n WHERE n.paiement_id = p.id)), 0)`,
    [organisationId],
  );
  if (Number(du.rows[0]?.n) === 0) return false;
  return maintenant.getTime() >= depuis.getTime() + params.suppressionJours * JOUR_MS;
}
