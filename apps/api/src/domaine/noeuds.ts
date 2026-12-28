import { createHash, randomBytes } from 'node:crypto';
import {
  appliquer,
  evaluerRetrait,
  MACHINES,
  repliquesReconstruites,
  type EtatGrappe,
  type RefusRetrait,
} from '@souverainnet/contracts';
import type pg from 'pg';
import { auditer } from '../donnees/audit.js';
import { transaction, type Client } from '../donnees/base.js';
import { enregistrerEvenement } from '../donnees/evenements.js';
import { ErreurMetier } from './erreurs.js';
import type { Contexte } from './organisations.js';
import type { Executant, Tache } from './taches.js';

/**
 * CLU-04, CLU-07, CLU-08 et E-20 — inscription, admission et quarantaine des nœuds, suivant la machine
 * contracts/machines/noeud.json (aucune autre table de transitions, INV-05).
 *
 * 1. Un administrateur crée un jeton d'INSCRIPTION (usage unique, 1 h, région et rôles fixés).
 * 2. La machine s'inscrit avec ce jeton et l'empreinte de la clé d'endossement de son TPM ; elle reçoit une
 *    identité d'agent (montrée une fois). Jeton rejoué, expiré ou d'un autre nœud : refus uniforme, audité.
 * 3. Le super-administrateur approuve en recopiant l'empreinte lue sur la machine : elle doit être identique.
 * 4. Seulement alors, l'agent obtient UNE fois le jeton d'amorçage de la grappe (1 h) ; il rejoint avec la
 *    teinte souverain.internal/non-admis, levée quand le nœud est prêt (admission).
 * 5. Signal de vie toutes les 10 s ; sans signal depuis 60 s : injoignable ; 7 jours injoignable, décision
 *    humaine ou signal de sécurité : quarantaine — identité révoquée, nœud retiré de la grappe, secrets exposés
 *    marqués à renouveler.
 */
export const SIGNAL_S = 10;
export const INJOIGNABLE_S = 60;
export const PERDU_JOURS = 7;
export const JETON_INSCRIPTION_MS = 3_600_000;
export const JETON_AMORCAGE_S = 3_600;
export const TEINTE_NON_ADMIS = 'souverain.internal/non-admis';
export const TEINTE_QUARANTAINE = 'souverain.internal/quarantaine';
export const ETIQUETTE_NOEUD = 'souverain.internal/noeud';

/** Accès à la grappe de la région : jetons d'amorçage (Secrets bootstrap.kubernetes.io/token) et nœuds. */
export interface PorteGrappe {
  /** Crée un jeton d'amorçage propre au nœud, expirant après `ttlS` ; renvoie « <id>.<secret> ». */
  creerJetonAmorcage(noeudId: string, ttlS: number): Promise<string>;
  supprimerJetonAmorcage(noeudId: string): Promise<void>;
  /** Le nœud Kubernetes de ce nom : présent, prêt, et l'identifiant porté par son étiquette. */
  etatNoeud(nomHote: string): Promise<{ present: boolean; pret: boolean; noeudId?: string }>;
  leverTeinte(nomHote: string): Promise<void>;
  /**
   * Retire le nœud : isolé (teinte de quarantaine NoExecute, non ordonnançable), puis supprimé avec son mot de
   * passe de nœud k3s. Un kubelet qui garde son certificat peut se réenregistrer : le réconciliateur le retire de
   * nouveau à chaque cycle ; la révocation du certificat relève des identités courtes d'E-18.
   */
  retirerNoeud(nomHote: string): Promise<void>;
  /** Tous les nœuds de la grappe : nom, étiquette d'identité (si présente), serveur de contrôle ou non. */
  listerNoeudsGrappe(): Promise<{ nom: string; noeudId?: string; serveur: boolean }[]>;
  /**
   * CLU-08 : impose à la grappe la liste ENTIÈRE des identités de nœuds révoquées (nom d'hôte et motif).
   * Kubernetes n'a pas de liste de révocation de certificats : la politique d'admission refuse toute écriture
   * faite par ces identités, et le retrait de l'objet Node leur ôte toute lecture (autorisateur de nœuds).
   * La base du plan de contrôle est la source de vérité (INV-05) : la liste est réécrite, jamais complétée,
   * donc une réhabilitation la retire.
   */
  revoquerIdentites(revoquees: readonly { nom: string; motif: string }[]): Promise<void>;
}

type EtatNoeud = keyof typeof MACHINES.noeud.etats;
const empreinte = (s: string): Buffer => createHash('sha256').update(s).digest();
const secret = (prefixe: string): string => `${prefixe}${randomBytes(32).toString('base64url')}`;

interface LigneNoeud {
  id: string;
  etat: EtatNoeud;
  region: string;
  roles: string[];
  empreinte_ek: string | null;
  nom_hote: string | null;
  identite_revoquee_le: Date | null;
  adhesion_remise_le: Date | null;
  renouvellement_requis: boolean;
  version: string;
}

/** Applique un événement de la machine « noeud » sous verrou, avec son événement et son audit (ADM-13). */
async function changer(
  c: Client,
  x: Contexte,
  id: string,
  evenement: string,
  maj: Readonly<Record<string, unknown>> = {},
  verifier?: (n: LigneNoeud) => void,
): Promise<LigneNoeud> {
  const n = (await c.query<LigneNoeud>('SELECT * FROM noeuds WHERE id = $1 FOR UPDATE', [id])).rows[0];
  if (n === undefined) throw new ErreurMetier('NODE_NOT_FOUND', 404, 'nœud introuvable');
  const r = appliquer(MACHINES.noeud, n.etat, evenement);
  if (!r.ok) throw new ErreurMetier('TRANSITION_FORBIDDEN', 409, r.detail);
  verifier?.(n);
  const colonnes = Object.keys(maj);
  const u = await c.query<LigneNoeud>(
    `UPDATE noeuds SET etat = $2, version = version + 1${colonnes.map((k, i) => `, ${k} = $${String(i + 3)}`).join('')}
      WHERE id = $1 RETURNING *`,
    [id, r.etat, ...colonnes.map((k) => maj[k])],
  );
  const apres = u.rows[0];
  if (apres === undefined) throw new Error('nœud non mis à jour');
  await enregistrerEvenement(c, {
    agregatType: 'noeud',
    agregatId: id,
    version: Number(apres.version),
    type: `noeud.${r.etat.toLowerCase()}`,
    donnees: { avant: n.etat, apres: r.etat, evenement },
    correlation: x.correlation,
  });
  await auditer(c, {
    auteur: x.auteur,
    action: `noeud.${evenement}`,
    ressource: `noeud/${id}`,
    avant: { etat: n.etat },
    apres: { etat: r.etat },
    ...(x.adresse ? { adresse: x.adresse } : {}),
  });
  return apres;
}

/** §7.2 : jeton d'inscription (montré une seule fois) et nœud EN_ATTENTE qui lui est lié. */
export async function creerJetonInscription(
  c: Client,
  x: Contexte,
  region: string,
  roles: readonly string[],
): Promise<{ jeton: string; expireLe: Date; noeudId: string }> {
  const jeton = secret('nod_ins_');
  const j = await c.query<{ id: string; expire_le: Date }>(
    `INSERT INTO jetons_inscription (jeton_empreinte, region, roles, expire_le)
     VALUES ($1, $2, $3, now() + make_interval(secs => $4)) RETURNING id, expire_le`,
    [empreinte(jeton), region, roles, JETON_INSCRIPTION_MS / 1000],
  );
  const jl = j.rows[0];
  if (jl === undefined) throw new Error('jeton non créé');
  await enregistrerEvenement(c, {
    agregatType: 'jeton',
    agregatId: jl.id,
    version: 1,
    type: 'jeton.cree',
    donnees: { region, roles },
    correlation: x.correlation,
  });
  const n = await c.query<{ id: string }>(
    'INSERT INTO noeuds (inscription_ref, region, roles) VALUES ($1, $2, $3) RETURNING id',
    [jl.id, region, roles],
  );
  const noeudId = n.rows[0]?.id ?? '';
  await enregistrerEvenement(c, {
    agregatType: 'noeud',
    agregatId: noeudId,
    version: 1,
    type: 'noeud.en_attente',
    donnees: { region, roles },
    correlation: x.correlation,
  });
  await auditer(c, {
    auteur: x.auteur,
    action: 'jeton_noeud.creer',
    ressource: `noeud/${noeudId}`,
    apres: { region, roles, jeton: jl.id },
    ...(x.adresse ? { adresse: x.adresse } : {}),
  });
  return { jeton, expireLe: jl.expire_le, noeudId };
}

const REFUS_INSCRIPTION = (): ErreurMetier =>
  new ErreurMetier('ENROLLMENT_REFUSED', 401, 'inscription refusée : jeton invalide, expiré ou déjà utilisé');

/**
 * CLU-04 / E-20 : inscription de la machine. Tout refus est uniforme (aucun indice sur la cause) et audité avec
 * sa cause réelle ; l'identité d'agent n'est remise qu'une fois.
 */
export async function inscrire(
  pool: pg.Pool,
  x: Contexte,
  n: { jeton: string; empreinteEk: string; nomHote: string },
): Promise<{ noeudId: string; jetonAgent: string }> {
  const motif = await transaction(pool, async (c) => {
    const j = (
      await c.query<{ id: string; expire: boolean; consomme_le: Date | null }>(
        'SELECT id, expire_le <= now() AS expire, consomme_le FROM jetons_inscription WHERE jeton_empreinte = $1 FOR UPDATE',
        [empreinte(n.jeton)],
      )
    ).rows[0];
    if (j === undefined) return 'jeton inconnu';
    if (j.consomme_le !== null) return `jeton ${j.id} déjà utilisé`;
    if (j.expire) return `jeton ${j.id} expiré`;
    const noeud = (
      await c.query<{ id: string; etat: string }>('SELECT id, etat FROM noeuds WHERE inscription_ref = $1', [j.id])
    ).rows[0];
    if (noeud?.etat !== 'EN_ATTENTE') return `jeton ${j.id} sans nœud en attente`;
    return { jetonId: j.id, noeudId: noeud.id };
  });
  if (typeof motif === 'string') {
    await transaction(pool, (c) =>
      auditer(c, {
        auteur: x.auteur,
        action: 'noeud.inscription_refusee',
        ressource: 'noeud/inconnu',
        apres: { motif, nomHote: n.nomHote },
        ...(x.adresse ? { adresse: x.adresse } : {}),
      }),
    );
    throw REFUS_INSCRIPTION();
  }
  const identite = secret('nod_');
  await transaction(pool, async (c) => {
    // Revérifié sous verrou : deux inscriptions concurrentes avec le même jeton, une seule réussit.
    const u = await c.query(
      'UPDATE jetons_inscription SET consomme_le = now(), version = version + 1 WHERE id = $1 AND consomme_le IS NULL AND expire_le > now() RETURNING version',
      [motif.jetonId],
    );
    if (u.rowCount !== 1) throw REFUS_INSCRIPTION();
    await enregistrerEvenement(c, {
      agregatType: 'jeton',
      agregatId: motif.jetonId,
      version: Number((u.rows[0] as { version: string }).version),
      type: 'jeton.consomme',
      donnees: {},
      correlation: x.correlation,
    });
    await changer(c, x, motif.noeudId, 'inscrire', {
      empreinte_ek: n.empreinteEk,
      nom_hote: n.nomHote,
      identite_empreinte: empreinte(identite),
    });
  });
  return { noeudId: motif.noeudId, jetonAgent: identite };
}

/** Identité d'agent : refusée si inconnue ou révoquée (quarantaine). */
export async function authentifierAgent(c: Client, brut: string | undefined): Promise<LigneNoeud> {
  if (brut === undefined || !/^nod_[A-Za-z0-9_-]{43}$/.test(brut))
    throw new ErreurMetier('UNAUTHENTICATED', 401, 'identité de nœud requise');
  const n = (
    await c.query<LigneNoeud>('SELECT * FROM noeuds WHERE identite_empreinte = $1 AND identite_revoquee_le IS NULL', [
      empreinte(brut),
    ])
  ).rows[0];
  if (n === undefined) throw new ErreurMetier('UNAUTHENTICATED', 401, 'identité de nœud inconnue ou révoquée');
  return n;
}

/** CLU-07 : signal de vie (et inventaire, chaque heure) ; un nœud injoignable qui revient est cordonné. */
export async function signaler(
  pool: pg.Pool,
  x: Contexte,
  brut: string | undefined,
  inventaire?: Readonly<Record<string, unknown>>,
  empreinteEk?: string,
): Promise<{ etat: string }> {
  return transaction(pool, async (c) => {
    const n = await authentifierAgent(c, brut);
    // E-20 : signal de sécurité — empreinte TPM différente de celle de l'inscription : quarantaine immédiate.
    if (empreinteEk !== undefined && empreinteEk !== n.empreinte_ek) {
      await quarantaine(c, x, n.id, 'empreinte TPM changée (signal de sécurité)');
      return { etat: 'QUARANTAINE' };
    }
    await c.query(
      `INSERT INTO signaux_noeuds (noeud_id, dernier_signal, inventaire, inventaire_le)
         VALUES ($1, now(), $2, CASE WHEN $2::jsonb IS NULL THEN NULL ELSE now() END)
       ON CONFLICT (noeud_id) DO UPDATE SET dernier_signal = now(),
         inventaire = coalesce(EXCLUDED.inventaire, signaux_noeuds.inventaire),
         inventaire_le = coalesce(EXCLUDED.inventaire_le, signaux_noeuds.inventaire_le)`,
      [n.id, inventaire === undefined ? null : JSON.stringify(inventaire)],
    );
    if (n.etat === 'INJOIGNABLE') return { etat: (await changer(c, x, n.id, 'retrouver_signal')).etat };
    return { etat: n.etat };
  });
}

/**
 * CLU-04 / E-20 : jeton d'amorçage de la grappe, remis UNE fois, à un nœud approuvé (en admission) seulement.
 * Toute autre demande : 403, auditée ; aucun secret n'est remis.
 */
export async function adhesion(
  pool: pg.Pool,
  x: Contexte,
  brut: string | undefined,
  grappe: PorteGrappe,
): Promise<{ jeton: string; nomHote: string; teinte: string; etiquette: string }> {
  return transaction(pool, async (c) => {
    const n = await authentifierAgent(c, brut);
    const verrou = (await c.query<LigneNoeud>('SELECT * FROM noeuds WHERE id = $1 FOR UPDATE', [n.id])).rows[0];
    if (verrou?.etat !== 'ADMISSION' || verrou.adhesion_remise_le !== null || verrou.nom_hote === null) {
      await auditer(c, {
        auteur: x.auteur,
        action: 'noeud.adhesion_refusee',
        ressource: `noeud/${n.id}`,
        apres: { etat: verrou?.etat ?? n.etat, dejaRemise: verrou?.adhesion_remise_le !== null },
      });
      throw new ErreurMetier('ADMISSION_REFUSED', 403, 'adhésion refusée : nœud non approuvé ou jeton déjà remis');
    }
    const jeton = await grappe.creerJetonAmorcage(n.id, JETON_AMORCAGE_S);
    const u = await c.query<{ version: string }>(
      'UPDATE noeuds SET adhesion_remise_le = now(), version = version + 1 WHERE id = $1 RETURNING version',
      [n.id],
    );
    await enregistrerEvenement(c, {
      agregatType: 'noeud',
      agregatId: n.id,
      version: Number(u.rows[0]?.version),
      type: 'noeud.jeton_amorcage_remis',
      donnees: { expireDansS: JETON_AMORCAGE_S },
      correlation: x.correlation,
    });
    await auditer(c, { auteur: x.auteur, action: 'noeud.adhesion', ressource: `noeud/${n.id}` });
    return {
      jeton,
      nomHote: verrou.nom_hote,
      teinte: `${TEINTE_NON_ADMIS}=true:NoExecute`,
      etiquette: `${ETIQUETTE_NOEUD}=${n.id}`,
    };
  });
}

/** CLU-08 : quarantaine — identité révoquée, nœud retiré de la grappe, secrets exposés à renouveler. */
/**
 * CLU-08 : quarantaine — l'identité est révoquée dans la transaction, quoi qu'il arrive à la grappe ; le retrait de
 * la grappe (nœud isolé, supprimé, jeton d'amorçage effacé) est fait par le réconciliateur, hors transaction, et
 * répété à chaque cycle tant que le nœud y apparaît (une API Kubernetes indisponible ne bloque pas la révocation).
 */
async function quarantaine(c: Client, x: Contexte, id: string, motif: string): Promise<void> {
  await changer(c, x, id, 'mettre_en_quarantaine', {
    identite_revoquee_le: new Date(),
    renouvellement_requis: true,
  });
  await auditer(c, { auteur: x.auteur, action: 'noeud.quarantaine_motif', ressource: `noeud/${id}`, apres: { motif } });
}

/** Actions d'administration (tâches 202, ADM-08) ; l'approbation enchaîne l'admission (E-20). */
export const ACTIONS_NOEUD = {
  approuver: 'noeud.approuver',
  rejeter: 'noeud.approuver',
  cordonner: 'noeud.maintenance',
  decordonner: 'noeud.maintenance',
  vidanger: 'noeud.maintenance',
  terminer_vidange: 'noeud.maintenance',
  annuler: 'noeud.maintenance',
  retirer: 'noeud.retirer',
  mettre_en_quarantaine: 'noeud.approuver',
  reinstaller: 'noeud.approuver',
} as const;
export type ActionNoeud = keyof typeof ACTIONS_NOEUD;

/**
 * CLU-05 : état de la grappe au moment de la décision (nœuds, membres etcd, répliques, réserve), lu par
 * l'exploitation (kubectl, apps/api/src/infra/maintenance-kubectl.ts). Sans lui, une vidange ou un retrait est
 * refusé par prudence : on ne décide pas sans voir le quorum.
 */
export interface GardeMaintenance {
  etatGrappe(): Promise<EtatGrappe>;
}

const detail = (r: readonly RefusRetrait[]): string => r.map((x) => `${x.code} : ${x.detail}`).join(' ; ');

/**
 * CLU-05 — garde `quorum_et_reserve_preserves` (vidange) et `repliques_reconstruites` (retrait d'un nœud en
 * maintenance). Un nœud en quarantaine (perdu, volé) se retire sans condition : il est déjà hors de service.
 */
async function verifierMaintenance(
  c: Client,
  garde: GardeMaintenance | undefined,
  id: string,
  evenement: 'vidanger' | 'retirer',
): Promise<void> {
  const n = (
    await c.query<{ etat: string; nom_hote: string | null }>('SELECT etat, nom_hote FROM noeuds WHERE id = $1', [id])
  ).rows[0];
  if (n === undefined || (evenement === 'retirer' && n.etat !== 'MAINTENANCE')) return; // transition refusée par la machine, ou quarantaine
  const indisponible = (): ErreurMetier =>
    new ErreurMetier(
      'CLUSTER_STATE_UNAVAILABLE',
      503,
      'état de la grappe illisible : décision refusée par prudence (CLU-05)',
    );
  if (garde === undefined || n.nom_hote === null) throw indisponible();
  const etat = await garde.etatGrappe().catch(() => {
    throw indisponible();
  });
  const present = etat.noeuds.some((x) => x.nom === n.nom_hote);
  const refus = present ? evaluerRetrait(etat, n.nom_hote, evenement === 'vidanger' ? 'vidange' : 'retrait') : [];
  if (evenement === 'vidanger') {
    if (refus.length > 0) throw new ErreurMetier('DRAIN_REFUSED', 409, `vidange refusée — ${detail(refus)}`);
    return;
  }
  if (refus.length > 0) throw new ErreurMetier('REMOVAL_REFUSED', 409, `retrait refusé — ${detail(refus)}`);
  if (!repliquesReconstruites(etat, n.nom_hote))
    throw new ErreurMetier('REMOVAL_REFUSED', 409, 'retrait refusé — répliques non reconstruites (CLU-05)');
}

export function executantsNoeuds(garde?: GardeMaintenance): Readonly<Record<string, Executant>> {
  const executer =
    (evenement: ActionNoeud) =>
    async (c: Client, x: Contexte, t: Tache, p: Record<string, unknown>): Promise<void> => {
      const id = t.ressourceId ?? '';
      if (evenement === 'vidanger' || evenement === 'retirer') await verifierMaintenance(c, garde, id, evenement);
      if (evenement === 'approuver') {
        await changer(c, x, id, 'approuver', {}, (n) => {
          if (typeof p['empreinteComparee'] !== 'string' || p['empreinteComparee'] !== n.empreinte_ek)
            throw new ErreurMetier('FINGERPRINT_MISMATCH', 422, 'empreinte TPM différente de celle de l’inscription');
        });
        await changer(c, x, id, 'admettre');
      } else if (evenement === 'mettre_en_quarantaine') {
        await quarantaine(c, x, id, typeof p['motif'] === 'string' ? p['motif'] : 'décision humaine');
      } else if (evenement === 'reinstaller') {
        // E-20 : réinstallation complète — nouvelle clé, nouveau jeton et nouvelle approbation obligatoires.
        await changer(c, x, id, 'reinstaller', {
          empreinte_ek: null,
          identite_empreinte: null,
          adhesion_remise_le: null,
        });
      } else {
        await changer(c, x, id, evenement); // un nœud retiré est enlevé de la grappe par le réconciliateur
      }
    };
  return Object.fromEntries(
    (Object.keys(ACTIONS_NOEUD) as ActionNoeud[]).map((e) => [`noeud.${e}`, { executer: executer(e) }]),
  );
}

/** Inventaire considéré périmé au-delà de 2 h (CLU-07 : actualisé chaque heure). */
export const INVENTAIRE_PERIME_S = 7_200;
const VERROU_RECONCILIATION = 0x736f7576; // un seul réconciliateur à la fois, quel que soit le nombre d'instances

/**
 * Réconciliateur (CLU-04, CLU-07, CLU-08, E-20), un seul à la fois (verrou consultatif) :
 * - injoignable après 60 s sans signal ; quarantaine après 7 jours injoignable (30 min ne révoquent rien) ;
 * - admission réussie quand le nœud a rejoint sous son identité ET est prêt ; usurpation de nom : quarantaine ;
 * - tout nœud de la grappe, étiqueté ou non, qui n'est ni un serveur de contrôle ni une machine approuvée sous ce
 *   nom et cette identité (jeton rejoué, nœud en quarantaine ou retiré) est isolé et retiré, à chaque cycle.
 * Renvoie les nœuds en service dont l'inventaire est périmé (alerte).
 */
export async function reconcilierNoeuds(pool: pg.Pool, grappe: PorteGrappe): Promise<{ inventairesPerimes: string[] }> {
  const verrou = await pool.connect();
  try {
    const pris = await verrou.query<{ ok: boolean }>('SELECT pg_try_advisory_lock($1) AS ok', [VERROU_RECONCILIATION]);
    if (pris.rows[0]?.ok !== true) return { inventairesPerimes: [] };
    try {
      return await reconcilier(pool, grappe);
    } finally {
      await verrou.query('SELECT pg_advisory_unlock($1)', [VERROU_RECONCILIATION]);
    }
  } finally {
    verrou.release();
  }
}

async function reconcilier(pool: pg.Pool, grappe: PorteGrappe): Promise<{ inventairesPerimes: string[] }> {
  const x: Contexte = {
    auteur: 'reconciliateur:noeuds',
    correlation: `reconciliation-${randomBytes(6).toString('hex')}`,
  };
  const perdus = await pool.query<{ id: string }>(
    `SELECT n.id FROM noeuds n LEFT JOIN signaux_noeuds s ON s.noeud_id = n.id
      WHERE n.etat IN ('ACTIF', 'CORDONNE', 'VIDANGE')
        AND coalesce(s.dernier_signal, '-infinity') < now() - make_interval(secs => $1)`,
    [INJOIGNABLE_S],
  );
  for (const { id } of perdus.rows) await transaction(pool, (c) => changer(c, x, id, 'perdre_signal'));
  const voles = await pool.query<{ id: string }>(
    `SELECT n.id FROM noeuds n LEFT JOIN signaux_noeuds s ON s.noeud_id = n.id
      WHERE n.etat = 'INJOIGNABLE' AND coalesce(s.dernier_signal, '-infinity') < now() - make_interval(days => $1)`,
    [PERDU_JOURS],
  );
  for (const { id } of voles.rows)
    await transaction(pool, (c) => quarantaine(c, x, id, `injoignable depuis plus de ${String(PERDU_JOURS)} jours`));
  const admissions = await pool.query<{ id: string; nom_hote: string }>(
    "SELECT id, nom_hote FROM noeuds WHERE etat = 'ADMISSION' AND adhesion_remise_le IS NOT NULL",
  );
  for (const n of admissions.rows) {
    const e = await grappe.etatNoeud(n.nom_hote);
    if (!e.present) continue;
    // Un nœud qui se présente sous ce nom avec une autre identité : usurpation, quarantaine.
    if (e.noeudId !== n.id) {
      await transaction(pool, (c) => quarantaine(c, x, n.id, 'étiquette de nœud différente'));
      continue;
    }
    if (!e.pret) continue;
    await grappe.supprimerJetonAmorcage(n.id); // usage unique : le jeton disparaît dès l'adhésion
    await grappe.leverTeinte(n.nom_hote);
    await transaction(pool, (c) => changer(c, x, n.id, 'reussir_admission'));
  }
  // Usage unique du jeton d'amorçage (E-20) : k3s accepte encore un jeton DÉJÀ utilisé après la suppression de son
  // Secret, et un nœud supprimé se réenregistre avec son certificat (constats T1-06). La politique d'admission
  // (infra/grappe/admission-noeuds.yaml) impose la teinte de non-admission à tout enregistrement ; ici, tout nœud
  // qui n'est pas attendu est isolé et retiré.
  const connus = await pool.query<{ id: string; nom_hote: string }>(
    `SELECT id, nom_hote FROM noeuds WHERE nom_hote IS NOT NULL
        AND etat IN ('ADMISSION', 'ACTIF', 'CORDONNE', 'VIDANGE', 'MAINTENANCE', 'INJOIGNABLE')`,
  );
  const attendus = new Set(connus.rows.map((r) => `${r.nom_hote}|${r.id}`));
  for (const k of await grappe.listerNoeudsGrappe()) {
    if (k.serveur || attendus.has(`${k.nom}|${k.noeudId ?? ''}`)) continue;
    await grappe.retirerNoeud(k.nom);
    await transaction(pool, (c) =>
      auditer(c, {
        auteur: x.auteur,
        action: 'noeud.intrus_retire',
        ressource: `noeud/${k.noeudId ?? 'sans-identite'}`,
        apres: { nom: k.nom },
      }),
    );
  }
  // Jetons d'amorçage des nœuds en quarantaine ou retirés : effacés (idempotent).
  const fermes = await pool.query<{ id: string }>(
    "SELECT id FROM noeuds WHERE etat IN ('QUARANTAINE', 'RETIRE') AND adhesion_remise_le IS NOT NULL",
  );
  for (const { id } of fermes.rows) await grappe.supprimerJetonAmorcage(id);
  // CLU-08 : identités révoquées, imposées à la grappe. La liste entière est réécrite à chaque cycle depuis
  // la base, qui est la source de vérité (INV-05) : une réhabilitation retire l'identité de la liste. Sans
  // elle, un kubelet qui garde son certificat se réenregistre aussitôt après chaque retrait (constat T1-06).
  const revoques = await pool.query<{ nom_hote: string; etat: string }>(
    `SELECT nom_hote, etat FROM noeuds
      WHERE etat IN ('QUARANTAINE', 'RETIRE') AND nom_hote IS NOT NULL ORDER BY nom_hote`,
  );
  await grappe.revoquerIdentites(
    revoques.rows.map((r) => ({ nom: r.nom_hote, motif: r.etat === 'QUARANTAINE' ? 'quarantaine' : 'retire' })),
  );
  const perimes = await pool.query<{ id: string }>(
    `SELECT n.id FROM noeuds n LEFT JOIN signaux_noeuds s ON s.noeud_id = n.id
      WHERE n.etat IN ('ACTIF', 'CORDONNE', 'VIDANGE')
        AND coalesce(s.inventaire_le, '-infinity') < now() - make_interval(secs => $1)`,
    [INVENTAIRE_PERIME_S],
  );
  return { inventairesPerimes: perimes.rows.map((r) => r.id) };
}

/** Liste pour le panneau et l'API (noeud.lire). */
export async function listerNoeuds(pool: pg.Pool): Promise<
  {
    id: string;
    etat: string;
    region: string;
    roles: string[];
    nomHote: string | null;
    dernierSignal: Date | null;
    secretsARenouveler: boolean;
  }[]
> {
  const r = await pool.query<{
    id: string;
    etat: string;
    region: string;
    roles: string[];
    nom_hote: string | null;
    dernier_signal: Date | null;
    renouvellement_requis: boolean;
  }>(
    `SELECT n.id, n.etat, n.region, n.roles, n.nom_hote, s.dernier_signal, n.renouvellement_requis
       FROM noeuds n LEFT JOIN signaux_noeuds s ON s.noeud_id = n.id ORDER BY n.cree_le`,
  );
  return r.rows.map((l) => ({
    id: l.id,
    etat: l.etat,
    region: l.region,
    roles: l.roles,
    nomHote: l.nom_hote,
    dernierSignal: l.dernier_signal,
    secretsARenouveler: l.renouvellement_requis,
  }));
}
