import type pg from 'pg';
import { auditer } from '../donnees/audit.js';
import type { Client } from '../donnees/base.js';
import { ErreurMetier } from './erreurs.js';
import type { Contexte } from './organisations.js';

/**
 * T5-02, SVC-01 — annuaire et moteur de recherche interne des sites actifs (PostgreSQL, ADR-26).
 *
 * - Par nom, catégorie et mots-clés DÉCLARÉS par le locataire : le contenu d'un site n'est jamais lu.
 * - Aucune indexation sans le consentement du locataire : une ligne n'existe qu'après son consentement explicite ;
 *   le retrait (à tout moment) SUPPRIME la ligne, donc tout ce qui était indexé.
 * - Seuls les sites ACTIFS sont servis : application en service ou dégradée, organisation active. Un site arrêté,
 *   suspendu, supprimé ou dont l'organisation est suspendue disparaît des résultats sans autre action.
 * - Texte intégral : to_tsvector('simple') sur titre, catégorie, mots-clés, accents repliés ; requête sûre
 *   (websearch_to_tsquery : aucune syntaxe de requête n'est exécutée), longueur bornée.
 */
export const MOTS_MAX = 10;
export const REQUETE_MAX = 100;
const MOT = /^[^\p{Cc},]{2,30}$/u;
const CATEGORIE = /^[a-z][a-z0-9-]{1,39}$/;
/** États d'application dont le site est servi. */
const ETATS_ACTIFS = ['EN_SERVICE', 'DEGRADEE'];

export interface DeclarationAnnuaire {
  readonly titre: string;
  readonly categorie: string;
  readonly motsCles: readonly string[];
}

export interface EntreeAnnuaire {
  readonly applicationId: string;
  readonly titre: string;
  readonly categorie: string;
  readonly motsCles: readonly string[];
  readonly nom: string;
  readonly domaine: string;
}

export interface VueDeclaration extends DeclarationAnnuaire {
  readonly applicationId: string;
  readonly consentiPar: string;
  readonly consentiLe: Date;
  /** Vrai si le site est servi par la recherche à cet instant (application active, organisation active). */
  readonly indexe: boolean;
}

const erreur = (code: string, statut: number, message: string): ErreurMetier =>
  new ErreurMetier(code, statut, message);

/** Valeurs normalisées ; toute valeur hors forme est refusée (aucune correction silencieuse). */
export function validerDeclaration(d: DeclarationAnnuaire): DeclarationAnnuaire {
  const titre = d.titre.trim();
  if (titre.length < 2 || titre.length > 100 || /\p{Cc}/u.test(titre))
    throw erreur('VALIDATION_FAILED', 400, 'titre : 2 à 100 caractères, sans caractère de contrôle');
  if (!CATEGORIE.test(d.categorie)) throw erreur('VALIDATION_FAILED', 400, 'catégorie : minuscules, chiffres, tirets');
  if (d.motsCles.length > MOTS_MAX) throw erreur('VALIDATION_FAILED', 400, `au plus ${String(MOTS_MAX)} mots-clés`);
  const mots = d.motsCles.map((m) => m.trim().toLowerCase());
  if (mots.some((m) => !MOT.test(m)))
    throw erreur('VALIDATION_FAILED', 400, 'mot-clé : 2 à 30 caractères, ni virgule ni caractère de contrôle');
  return { titre, categorie: d.categorie, motsCles: [...new Set(mots)] };
}

async function applicationDeLOrganisation(
  c: Client | pg.Pool,
  applicationId: string,
  organisationId: string,
): Promise<{ etat: string }> {
  const r = await c.query<{ etat: string; organisation_id: string }>(
    'SELECT etat, organisation_id FROM applications WHERE id = $1',
    [applicationId],
  );
  const a = r.rows[0];
  // 404 identique pour « inconnue » et « d'une autre organisation » : aucune fuite d'existence.
  if (a?.organisation_id !== organisationId || ['SUPPRESSION', 'RETENTION', 'SUPPRIMEE'].includes(a.etat))
    throw erreur('APPLICATION_NOT_FOUND', 404, 'application introuvable');
  return { etat: a.etat };
}

/**
 * Consentement à l'indexation (création ou mise à jour de la déclaration). Le consentement est un acte du locataire :
 * `x.auteur` est l'identité qui l'a donné, conservée avec la date.
 */
export async function consentirAnnuaire(
  c: Client,
  x: Contexte,
  organisationId: string,
  applicationId: string,
  declaration: DeclarationAnnuaire,
): Promise<VueDeclaration> {
  const d = validerDeclaration(declaration);
  const a = await applicationDeLOrganisation(c, applicationId, organisationId);
  const r = await c.query<{ consenti_le: Date; consenti_par: string }>(
    `INSERT INTO annuaire_sites (application_id, titre, categorie, mots_cles, consenti_par)
     VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (application_id) DO UPDATE SET titre = $2, categorie = $3, mots_cles = $4, maj_le = now()
     RETURNING consenti_le, consenti_par`,
    [applicationId, d.titre, d.categorie, d.motsCles, x.auteur],
  );
  await auditer(c, {
    auteur: x.auteur,
    action: 'annuaire.consentement',
    ressource: `application/${applicationId}`,
    apres: d,
    ...(x.adresse !== undefined ? { adresse: x.adresse } : {}),
  });
  const l = r.rows[0];
  return {
    applicationId,
    ...d,
    consentiPar: l?.consenti_par ?? x.auteur,
    consentiLe: l?.consenti_le ?? new Date(),
    indexe: ETATS_ACTIFS.includes(a.etat),
  };
}

/** Retrait à tout moment : la ligne (et donc l'index) disparaît ; vrai s'il y avait quelque chose à retirer. */
export async function retirerAnnuaire(
  c: Client,
  x: Contexte,
  organisationId: string,
  applicationId: string,
): Promise<boolean> {
  await applicationDeLOrganisation(c, applicationId, organisationId);
  const r = await c.query('DELETE FROM annuaire_sites WHERE application_id = $1', [applicationId]);
  if ((r.rowCount ?? 0) > 0)
    await auditer(c, {
      auteur: x.auteur,
      action: 'annuaire.retrait',
      ressource: `application/${applicationId}`,
      ...(x.adresse !== undefined ? { adresse: x.adresse } : {}),
    });
  return (r.rowCount ?? 0) > 0;
}

export async function lireDeclaration(
  pool: pg.Pool,
  organisationId: string,
  applicationId: string,
): Promise<VueDeclaration | null> {
  const a = await applicationDeLOrganisation(pool, applicationId, organisationId);
  const r = await pool.query<{
    titre: string;
    categorie: string;
    mots_cles: string[];
    consenti_par: string;
    consenti_le: Date;
  }>('SELECT titre, categorie, mots_cles, consenti_par, consenti_le FROM annuaire_sites WHERE application_id = $1', [
    applicationId,
  ]);
  const l = r.rows[0];
  if (l === undefined) return null;
  return {
    applicationId,
    titre: l.titre,
    categorie: l.categorie,
    motsCles: l.mots_cles,
    consentiPar: l.consenti_par,
    consentiLe: l.consenti_le,
    indexe: ETATS_ACTIFS.includes(a.etat),
  };
}

export interface RechercheAnnuaire {
  readonly q?: string;
  readonly categorie?: string;
  readonly limite: number;
  /** Position après laquelle reprendre : [rang, identifiant] du dernier résultat de la page précédente. */
  readonly apres?: readonly [string, string];
}

export interface ResultatRecherche extends EntreeAnnuaire {
  readonly rang: string;
}

/**
 * Recherche publique. Sans `q` : tous les sites consentants et actifs, par titre. Avec `q` : par pertinence
 * (titre avant catégorie et mots-clés), correspondance de préfixe pour le dernier terme.
 */
export async function rechercherAnnuaire(pool: pg.Pool, r: RechercheAnnuaire): Promise<ResultatRecherche[]> {
  const q = (r.q ?? '').trim();
  if (q.length > REQUETE_MAX) throw erreur('VALIDATION_FAILED', 400, `requête : ${String(REQUETE_MAX)} caractères au plus`);
  if (r.categorie !== undefined && !CATEGORIE.test(r.categorie))
    throw erreur('VALIDATION_FAILED', 400, 'catégorie : forme invalide');
  const params: unknown[] = [ETATS_ACTIFS];
  const cond: string[] = [
    's.application_id = a.id',
    'a.etat = ANY ($1)',
    "o.etat = 'ACTIVE'",
    'o.supprime_le IS NULL',
  ];
  let rang = '0::real';
  if (q !== '') {
    params.push(q);
    // Préfixe sur le dernier terme (saisie au fil de la frappe) : « ecol » trouve « école ».
    const tsq = `to_tsquery('simple', regexp_replace(websearch_to_tsquery('simple', annuaire_normaliser($${String(params.length)}))::text, '''$', ''':*'))`;
    cond.push(`s.vecteur @@ ${tsq}`);
    rang = `ts_rank(s.vecteur, ${tsq})`;
  }
  if (r.categorie !== undefined) {
    params.push(r.categorie);
    cond.push(`s.categorie = $${String(params.length)}`);
  }
  let reprise = '';
  if (r.apres !== undefined) {
    params.push(r.apres[0], r.apres[1]);
    const n = params.length;
    reprise = `WHERE (rang < $${String(n - 1)}::real OR (rang = $${String(n - 1)}::real AND application_id > $${String(n)}::uuid))`;
  }
  params.push(r.limite);
  const res = await pool.query<{
    application_id: string;
    titre: string;
    categorie: string;
    mots_cles: string[];
    nom: string;
    domaine: string;
    rang: string;
  }>(
    `SELECT * FROM (
       SELECT s.application_id, s.titre, s.categorie, s.mots_cles, a.nom, a.domaine, ${rang} AS rang
         FROM annuaire_sites s, applications a, organisations o
        WHERE ${cond.join(' AND ')} AND o.id = a.organisation_id
     ) t ${reprise}
     ORDER BY rang DESC, application_id ASC LIMIT $${String(params.length)}`,
    params,
  );
  return res.rows.map((l) => ({
    applicationId: l.application_id,
    titre: l.titre,
    categorie: l.categorie,
    motsCles: l.mots_cles,
    nom: l.nom,
    domaine: l.domaine,
    rang: String(l.rang),
  }));
}

/** SVC-13 (T5-01) : le service n'est servi aux visiteurs que s'il est ACTIF dans la région (essais réussis). */
export async function serviceActif(pool: pg.Pool, code: string): Promise<boolean> {
  const r = await pool.query(
    "SELECT 1 FROM services_transverses WHERE code = $1 AND region = region_locale() AND etat = 'ACTIF'",
    [code],
  );
  return (r.rowCount ?? 0) > 0;
}
