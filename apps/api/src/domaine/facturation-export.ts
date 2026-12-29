import type pg from 'pg';
import { ErreurMetier } from './erreurs.js';
import { formaterMontant } from './facturation-montants.js';

/**
 * FIN-06 — export comptable (CSV, RFC 4180, fin de ligne CRLF) des factures, avoirs et paiements d'une période.
 *
 * Une ligne par pièce : journal VENTES (factures positives, avoirs négatifs) ou BANQUE (paiements positifs, annulations
 * négatives). Montants décimaux selon les décimales de la facture, point décimal. Tout texte libre est neutralisé
 * contre l'injection de formule d'un tableur (une cellule qui commence par = + - @ ou une tabulation est préfixée d'une
 * apostrophe) : le nom d'un locataire ou la référence d'un paiement viennent d'un tiers.
 */
export const COLONNES_COMPTABLES = [
  'date',
  'journal',
  'type',
  'piece',
  'reference',
  'organisation',
  'libelle',
  'montant_ht',
  'montant_taxes',
  'montant_ttc',
  'devise',
] as const;

/** Neutralise une cellule de TEXTE puis la met entre guillemets si besoin (jamais appliquée aux montants). */
export function cellule(v: string): string {
  const sure = /^[=+\-@\t\r]/.test(v) ? `'${v}` : v;
  return /[",\n\r]/.test(sure) ? `"${sure.replaceAll('"', '""')}"` : sure;
}
const montant = (m: string): string => m;

export const LIGNES_EXPORT_COMPTABLE_MAX = 50_000;

interface PieceBrute {
  date: string;
  journal: 'VENTES' | 'BANQUE';
  type: string;
  piece: string;
  reference: string;
  organisation: string;
  libelle: string;
  ht: string | null;
  taxes: string | null;
  ttc: string;
  devise: string;
  decimales: number;
}

/** Pièces dont la date comptable est dans [du, au[ (UTC), triées par date puis par pièce. */
export async function exportComptableCsv(
  pool: pg.Pool,
  du: Date,
  au: Date,
  organisationId: string | null = null,
): Promise<string> {
  if (!(au.getTime() > du.getTime())) throw new ErreurMetier('VALIDATION_FAILED', 400, 'période vide');
  const r = await pool.query<PieceBrute>(
    `SELECT * FROM (
       SELECT to_char(f.emise_le AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS date, 'VENTES' AS journal, 'FACTURE' AS type, f.numero_texte AS piece,
              '' AS reference, o.identifiant || ' ' || o.nom AS organisation, 'Facture ' || to_char(f.periode_debut AT TIME ZONE 'UTC', 'YYYY-MM') AS libelle,
              f.total_ht::text AS ht, f.total_taxes::text AS taxes, f.total_ttc::text AS ttc, f.devise, f.decimales::int AS decimales, f.emise_le AS instant
         FROM factures f JOIN organisations o ON o.id = f.organisation_id
        WHERE f.emise_le >= $1 AND f.emise_le < $2 AND ($3::uuid IS NULL OR f.organisation_id = $3)
       UNION ALL
       SELECT to_char(a.emis_le AT TIME ZONE 'UTC', 'YYYY-MM-DD'), 'VENTES', 'AVOIR', a.numero_texte, f.numero_texte,
              o.identifiant || ' ' || o.nom, a.motif, (-a.total_ht)::text, (-a.total_taxes)::text, (-a.total_ttc)::text, f.devise, f.decimales::int, a.emis_le
         FROM avoirs a JOIN factures f ON f.id = a.facture_id JOIN organisations o ON o.id = a.organisation_id
        WHERE a.emis_le >= $1 AND a.emis_le < $2 AND ($3::uuid IS NULL OR a.organisation_id = $3)
       UNION ALL
       SELECT to_char(p.recu_le, 'YYYY-MM-DD'), 'BANQUE', 'PAIEMENT', f.numero_texte, p.mode || ':' || p.reference,
              o.identifiant || ' ' || o.nom, 'Paiement ' || p.mode, NULL, NULL, p.montant::text, f.devise, f.decimales::int, p.recu_le::timestamptz
         FROM paiements p JOIN factures f ON f.id = p.facture_id JOIN organisations o ON o.id = p.organisation_id
        WHERE p.recu_le >= ($1 AT TIME ZONE 'UTC')::date AND p.recu_le < ($2 AT TIME ZONE 'UTC')::date AND ($3::uuid IS NULL OR p.organisation_id = $3)
       UNION ALL
       SELECT to_char(n.cree_le AT TIME ZONE 'UTC', 'YYYY-MM-DD'), 'BANQUE', 'ANNULATION_PAIEMENT', f.numero_texte, p.mode || ':' || p.reference,
              o.identifiant || ' ' || o.nom, n.motif, NULL, NULL, (-p.montant)::text, f.devise, f.decimales::int, n.cree_le
         FROM paiements_annulations n JOIN paiements p ON p.id = n.paiement_id JOIN factures f ON f.id = p.facture_id
         JOIN organisations o ON o.id = p.organisation_id
        WHERE n.cree_le >= $1 AND n.cree_le < $2 AND ($3::uuid IS NULL OR p.organisation_id = $3)
     ) t ORDER BY instant, type, piece LIMIT $4`,
    [du, au, organisationId, LIGNES_EXPORT_COMPTABLE_MAX + 1],
  );
  if (r.rows.length > LIGNES_EXPORT_COMPTABLE_MAX)
    throw new ErreurMetier('EXPORT_TOO_LARGE', 413, 'trop de pièces : réduire la période');
  const lignes = r.rows.map((l) =>
    [
      l.date,
      l.journal,
      l.type,
      cellule(l.piece),
      cellule(l.reference),
      cellule(l.organisation),
      cellule(l.libelle),
      l.ht === null ? '' : montant(formaterMontant(BigInt(l.ht), l.decimales)),
      l.taxes === null ? '' : montant(formaterMontant(BigInt(l.taxes), l.decimales)),
      montant(formaterMontant(BigInt(l.ttc), l.decimales)),
      l.devise,
    ].join(','),
  );
  return `${[COLONNES_COMPTABLES.join(','), ...lignes].join('\r\n')}\r\n`;
}
