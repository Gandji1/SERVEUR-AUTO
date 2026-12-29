/**
 * APP-06, BAK-02, INV-07 — PAIRE (version du code, version du schéma de base) : PRIMITIVE RÉUTILISABLE.
 *
 * Décision de l'utilisateur du 2026-12-29 (à signer par le MOA) : « le code et la base sont liés systématiquement ».
 * Un déploiement est donc une PAIRE, enregistrée AVANT toute action (table paires_deploiement, migration 0115), jamais deux
 * versions indépendantes. Cette primitive ne connaît NI Kubernetes, NI les applications de locataire : tout ce qui touche au
 * monde réel lui est INJECTÉ (`EtapesPaire`). Elle sert donc aux applications de locataire (applications.ts) ET, au maillon 6,
 * au déploiement progressif de l'API et du panneau de la plateforme (cible `{ composant: 'api' }`).
 *
 * Séquence de `deployerPaire` (rejouable à tout point : INV-07) :
 *   1. ouvrir la paire (PREPAREE) ; une paire inachevée de mêmes versions est REPRISE, jamais dupliquée ;
 *   2. sauvegarde AVANT migration (BAK-02), si le schéma change ;
 *   3. migration (Job isolé injecté) → MIGREE ;
 *   4. démarrage du code, sonde, puis contrôle de COHÉRENCE : la version qui répond doit être celle de la paire (sinon la
 *      paire est désynchronisée : PAIR_DESYNC) ;
 *   5. succès : la paire devient ACTIVE et la précédente REMPLACEE, dans UNE transaction (une seule active par cible) ;
 *      échec à l'étape 4 : RETOUR_EN_COURS, puis le code ET la base reviennent à la paire précédente, puis ECHEC.
 * Le retour arrière de la base (`retablirBase`) est : la migration inverse (`db/*.down.sql`) si le paquet en a, sinon la
 * restauration de la sauvegarde faite à l'étape 2. RISQUE (INV-04), à décider par le MOA : une restauration perd les
 * écritures faites depuis la sauvegarde ; la migration inverse ne les perd pas mais ne sait défaire que ce qu'elle décrit.
 */
import type pg from 'pg';
import { transaction } from '../donnees/base.js';
import { ErreurMetier } from './erreurs.js';

export interface CiblePaire {
  readonly organisationId?: string;
  /** Application de locataire. Exclusif avec `composant`. */
  readonly applicationId?: string;
  /** Composant de la plateforme (« api », « panneau »). Exclusif avec `applicationId`. */
  readonly composant?: string;
}

export interface VersionsPaire {
  /** Empreinte `sha256:…` de l'image ou de l'archive. */
  readonly code: string;
  /** Dernière migration jouée, ou empreinte de l'export importé ; « aucune » sans base. */
  readonly schema: string;
}

export type EtatPaire = 'PREPAREE' | 'MIGREE' | 'ACTIVE' | 'REMPLACEE' | 'ECHEC' | 'RETOUR_EN_COURS';

export interface Paire extends VersionsPaire {
  readonly id: string;
  readonly numero: number;
  readonly etat: EtatPaire;
  readonly sauvegardeId: string | null;
  readonly deploiementNumero: number | null;
  readonly echecCode: string | null;
}

/** Ce que la primitive demande au monde réel. Chaque étape doit être idempotente (INV-07). */
export interface EtapesPaire {
  /** BAK-02 : sauvegarde AVANT migration. Absente : refusée si le schéma change (voir `options.sansSauvegarde`). */
  sauvegarder?: () => Promise<{ readonly id: string }>;
  /** Migration du schéma (Job isolé). Inutile si `versions.schema` ne change pas. */
  migrer: () => Promise<void>;
  /** Démarre la nouvelle version du code et rend le contrôle quand elle est prête à être sondée. */
  demarrer: () => Promise<void>;
  /** Sonde de santé de la nouvelle version : `true` si elle répond. */
  sonde: () => Promise<boolean>;
  /** Version RÉELLEMENT en service (lue sur la charge, pas dans la base de la plateforme) ; contrôle de cohérence. */
  observer?: () => Promise<string>;
  /** Remet le code de la paire précédente. */
  retablirCode: (precedente: VersionsPaire) => Promise<void>;
  /** Remet la base à la paire précédente : migration inverse, sinon restauration de `sauvegardeId`. */
  retablirBase: (precedente: VersionsPaire, sauvegardeId: string | null) => Promise<void>;
}

export interface OptionsPaire {
  /** Vrai (défaut) : la migration est atomique (un Job `psql -1`) ; son échec ne touche pas la base, pas de restauration. */
  readonly migrationAtomique?: boolean;
  /** Deux déploiements du même couple ne se rejouent pas : numéro du déploiement porté par la paire. */
  readonly deploiementNumero?: number;
  readonly depotCodeId?: string;
  readonly depotBaseId?: string;
}

export interface ResultatPaire {
  readonly paire: Paire;
  readonly precedente: Paire | undefined;
  /** Vrai si la paire était déjà ACTIVE (rien rejoué). */
  readonly dejaActive: boolean;
}

interface LignePaire {
  id: string;
  numero: number;
  etat: EtatPaire;
  version_code: string;
  version_schema: string;
  sauvegarde_id: string | null;
  deploiement_numero: number | null;
  echec_code: string | null;
}
const enPaire = (l: LignePaire): Paire => ({
  id: l.id,
  numero: l.numero,
  etat: l.etat,
  code: l.version_code,
  schema: l.version_schema,
  sauvegardeId: l.sauvegarde_id,
  deploiementNumero: l.deploiement_numero,
  echecCode: l.echec_code,
});

const COLONNES = 'id, numero, etat, version_code, version_schema, sauvegarde_id, deploiement_numero, echec_code';

function filtre(c: CiblePaire): { sql: string; valeur: string } {
  if ((c.applicationId === undefined) === (c.composant === undefined))
    throw new ErreurMetier('PAIR_TARGET_INVALID', 422, 'APP-06 : la cible est une application OU un composant');
  return c.applicationId !== undefined
    ? { sql: 'application_id = $1', valeur: c.applicationId }
    : { sql: 'composant = $1', valeur: c.composant ?? '' };
}

/** Paire EN SERVICE de la cible (celle dont le code ET la base répondent aujourd'hui), `undefined` si aucune. */
export async function paireActive(pool: Pick<pg.Pool, 'query'>, c: CiblePaire): Promise<Paire | undefined> {
  const f = filtre(c);
  const r = await pool.query<LignePaire>(
    `SELECT ${COLONNES} FROM paires_deploiement WHERE ${f.sql} AND etat = 'ACTIVE'`,
    [f.valeur],
  );
  const l = r.rows[0];
  return l === undefined ? undefined : enPaire(l);
}

export async function pairesDe(pool: Pick<pg.Pool, 'query'>, c: CiblePaire): Promise<readonly Paire[]> {
  const f = filtre(c);
  const r = await pool.query<LignePaire>(
    `SELECT ${COLONNES} FROM paires_deploiement WHERE ${f.sql} ORDER BY numero DESC`,
    [f.valeur],
  );
  return r.rows.map(enPaire);
}

/**
 * Ouvre la paire (PREPAREE) ou REPREND la paire inachevée de mêmes versions. Une paire déjà ACTIVE de mêmes versions est
 * rendue telle quelle. Verrou consultatif par cible : deux déploiements concurrents de la même cible se sérialisent.
 */
export async function ouvrirPaire(
  pool: pg.Pool,
  cible: CiblePaire,
  v: VersionsPaire,
  o: OptionsPaire = {},
): Promise<Paire> {
  const f = filtre(cible);
  return transaction(pool, async (cx) => {
    await cx.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`paire:${f.valeur}`]);
    const meme = await cx.query<LignePaire>(
      `SELECT ${COLONNES} FROM paires_deploiement
        WHERE ${f.sql} AND version_code = $2 AND version_schema = $3 AND etat IN ('PREPAREE', 'MIGREE', 'RETOUR_EN_COURS', 'ACTIVE')
        ORDER BY numero DESC LIMIT 1`,
      [f.valeur, v.code, v.schema],
    );
    const existante = meme.rows[0];
    if (existante !== undefined) return enPaire(existante);
    const n = await cx.query<{ n: number }>(
      `SELECT coalesce(max(numero), 0) + 1 AS n FROM paires_deploiement WHERE ${f.sql}`,
      [f.valeur],
    );
    const numero = n.rows[0]?.n ?? 1;
    const r = await cx.query<LignePaire>(
      `INSERT INTO paires_deploiement (organisation_id, application_id, composant, numero, deploiement_numero, version_code,
         version_schema, depot_code_id, depot_base_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING ${COLONNES}`,
      [
        cible.organisationId ?? null,
        cible.applicationId ?? null,
        cible.composant ?? null,
        numero,
        o.deploiementNumero ?? null,
        v.code,
        v.schema,
        o.depotCodeId ?? null,
        o.depotBaseId ?? null,
      ],
    );
    const l = r.rows[0];
    if (l === undefined) throw new Error('paire non insérée');
    return enPaire(l);
  });
}

async function marquer(
  pool: Pick<pg.Pool, 'query'>,
  id: string,
  etat: EtatPaire,
  extra: { sauvegardeId?: string; echecCode?: string } = {},
): Promise<void> {
  await pool.query(
    `UPDATE paires_deploiement SET etat = $2::text, sauvegarde_id = coalesce($3::uuid, sauvegarde_id),
       echec_code = CASE WHEN $2::text = 'ECHEC' THEN $4 ELSE echec_code END, maj_le = now() WHERE id = $1`,
    [id, etat, extra.sauvegardeId ?? null, extra.echecCode ?? null],
  );
}

/** Bascule ATOMIQUE : la précédente ACTIVE devient REMPLACEE et celle-ci ACTIVE (l'index unique interdit deux actives). */
export async function activerPaire(pool: pg.Pool, cible: CiblePaire, id: string): Promise<void> {
  const f = filtre(cible);
  await transaction(pool, async (cx) => {
    await cx.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`paire:${f.valeur}`]);
    await cx.query(
      `UPDATE paires_deploiement SET etat = 'REMPLACEE', maj_le = now() WHERE ${f.sql} AND etat = 'ACTIVE' AND id <> $2`,
      [f.valeur, id],
    );
    await cx.query(`UPDATE paires_deploiement SET etat = 'ACTIVE', echec_code = NULL, maj_le = now() WHERE id = $1`, [
      id,
    ]);
  });
}

const echec = (code: string, statut: number, message: string): ErreurMetier => new ErreurMetier(code, statut, message);

/** Défait la paire `p` : code d'abord, base ensuite, puis ECHEC. Rejouable (état RETOUR_EN_COURS). */
async function retourArriere(
  pool: pg.Pool,
  p: Paire,
  precedente: Paire | undefined,
  e: EtapesPaire,
  code: string,
  baseTouchee: boolean,
): Promise<void> {
  await marquer(pool, p.id, 'RETOUR_EN_COURS');
  if (precedente !== undefined) {
    await e.retablirCode(precedente);
    // La base ne revient en arrière que si le schéma a été touché : sinon restaurer ne ferait que perdre des écritures.
    if (baseTouchee && precedente.schema !== p.schema) await e.retablirBase(precedente, p.sauvegardeId);
    await marquer(pool, precedente.id, 'ACTIVE');
  }
  await marquer(pool, p.id, 'ECHEC', { echecCode: code });
}

/**
 * Déploie la paire `v` sur `cible`. Voir l'en-tête pour la séquence. Rejette avec une ErreurMetier de code :
 * BACKUP_FAILED (rien n'a bougé), MIGRATION_FAILED (base intacte si migration atomique), HEALTH_FAILED (code et base
 * remis à la paire précédente), PAIR_DESYNC (la version qui répond n'est pas celle de la paire : retour arrière).
 */
export async function deployerPaire(
  pool: pg.Pool,
  cible: CiblePaire,
  v: VersionsPaire,
  e: EtapesPaire,
  o: OptionsPaire = {},
): Promise<ResultatPaire> {
  const precedenteActive = await paireActive(pool, cible);
  let p = await ouvrirPaire(pool, cible, v, o);
  const precedente = precedenteActive !== undefined && precedenteActive.id !== p.id ? precedenteActive : undefined;
  if (p.etat === 'ACTIVE') return { paire: p, precedente: undefined, dejaActive: true };
  if (p.etat === 'ECHEC')
    throw echec('PAIR_FAILED', 409, `APP-06 : la paire ${String(p.numero)} a échoué (${p.echecCode ?? ''})`);
  const schemaChange = precedente === undefined || precedente.schema !== p.schema;

  // Retour arrière commencé puis interrompu (arrêt du plan de contrôle) : on le termine, on ne repart pas de zéro.
  if (p.etat === 'RETOUR_EN_COURS') {
    await retourArriere(pool, p, precedente, e, 'HEALTH_FAILED', schemaChange);
    throw echec('HEALTH_FAILED', 422, 'APP-06 : retour arrière terminé ; la paire précédente est remise en service');
  }

  if (p.etat === 'PREPAREE') {
    if (schemaChange) {
      // BAK-02 : pas de migration sans sauvegarde préalable.
      if (e.sauvegarder === undefined)
        throw echec('BACKUP_FAILED', 503, 'BAK-02 : aucune sauvegarde possible avant la migration ; migration refusée');
      let sauvegarde: { readonly id: string };
      try {
        sauvegarde = await e.sauvegarder();
      } catch (err) {
        await marquer(pool, p.id, 'ECHEC', { echecCode: 'BACKUP_FAILED' });
        throw echec(
          'BACKUP_FAILED',
          503,
          `BAK-02 : sauvegarde avant migration impossible, rien n'a changé (${msg(err)})`,
        );
      }
      await marquer(pool, p.id, 'PREPAREE', { sauvegardeId: sauvegarde.id });
      p = { ...p, sauvegardeId: sauvegarde.id };
      try {
        await e.migrer();
      } catch (err) {
        if (o.migrationAtomique === false) await e.retablirBase(precedente ?? v, sauvegarde.id).catch(() => undefined);
        await marquer(pool, p.id, 'ECHEC', { echecCode: 'MIGRATION_FAILED' });
        throw echec(
          'MIGRATION_FAILED',
          422,
          `APP-06 : la migration a échoué, la paire précédente reste en service (${msg(err)})`,
        );
      }
    }
    await marquer(pool, p.id, 'MIGREE');
    p = { ...p, etat: 'MIGREE' };
  }

  // MIGREE : démarrage, sonde, cohérence.
  let motif: 'HEALTH_FAILED' | 'PAIR_DESYNC' | undefined;
  try {
    await e.demarrer();
    if (!(await e.sonde())) motif = 'HEALTH_FAILED';
    else if (e.observer !== undefined && (await e.observer()) !== v.code) motif = 'PAIR_DESYNC';
  } catch {
    motif = 'HEALTH_FAILED';
  }
  if (motif !== undefined) {
    await retourArriere(pool, p, precedente, e, motif, schemaChange);
    throw echec(
      motif,
      422,
      motif === 'PAIR_DESYNC'
        ? 'APP-06 : la version qui répond n’est pas celle de la paire ; code et base remis à la paire précédente'
        : 'APP-06 : la sonde de la nouvelle version a échoué ; code et base remis à la paire précédente',
    );
  }
  await activerPaire(pool, cible, p.id);
  return { paire: { ...p, etat: 'ACTIVE' }, precedente, dejaActive: false };
}

const msg = (e: unknown): string => (e instanceof Error ? e.message : String(e));
