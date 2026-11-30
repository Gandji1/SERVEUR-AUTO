import { createHash, createHmac, randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';
import type pg from 'pg';
import { auditer } from '../donnees/audit.js';
import { transaction, type Client } from '../donnees/base.js';
import { enregistrerEvenement } from '../donnees/evenements.js';
import { ErreurMetier } from './erreurs.js';

/**
 * SEC-07 et E-31 §5 — compte de secours scellé : administrer quand Keycloak est indisponible. Le secret de
 * 32 octets est partagé en 5 parts dont 3 suffisent (partage de Shamir sur GF(2⁸)) ; la base ne garde que son
 * empreinte scrypt. L'activation délivre une session de 1 h, chaque usage est audité et une alerte est émise.
 * Les parts sont remises à cinq personnes distinctes lors d'une cérémonie (procédure docs/securite/secours.md).
 */
export const PARTS = 5;
export const SEUIL = 3;
export const DUREE_SESSION_S = 3600;
/** Sujet réservé : jamais un identifiant Keycloak (toujours un UUID), donc aucune confusion possible. */
export const SUJET_SECOURS = 'secours:compte-de-secours';

// Table de GF(2⁸), polynôme 0x11b, générateur 3.
const EXP = new Uint8Array(512);
const LOG = new Uint8Array(256);
{
  let x = 1;
  for (let i = 0; i < 255; i++) {
    EXP[i] = x;
    LOG[x] = i;
    x ^= (x << 1) ^ (x & 0x80 ? 0x11b : 0);
    x &= 0xff;
  }
  for (let i = 255; i < 512; i++) EXP[i] = EXP[i - 255] ?? 0;
}
const mul = (a: number, b: number): number => (a === 0 || b === 0 ? 0 : (EXP[(LOG[a] ?? 0) + (LOG[b] ?? 0)] ?? 0));
const div = (a: number, b: number): number => {
  if (b === 0) throw new Error('division par zéro');
  return a === 0 ? 0 : (EXP[(LOG[a] ?? 0) + 255 - (LOG[b] ?? 0)] ?? 0);
};

/** Partage de Shamir : n parts, k suffisent ; une part = [abscisse 1..n][octets]. */
export function partager(secret: Buffer, n = PARTS, k = SEUIL): Buffer[] {
  if (!(k >= 2 && k <= n && n <= 255)) throw new Error('paramètres de partage invalides');
  const parts = Array.from({ length: n }, (_v, i) => {
    const p = Buffer.alloc(secret.length + 1);
    p[0] = i + 1;
    return p;
  });
  for (let o = 0; o < secret.length; o++) {
    const coef = [secret[o] ?? 0, ...randomBytes(k - 1)];
    for (const p of parts) {
      const x = p[0] ?? 0;
      let y = 0;
      for (let d = coef.length - 1; d >= 0; d--) y = mul(y, x) ^ (coef[d] ?? 0);
      p[o + 1] = y;
    }
  }
  return parts;
}

/** Reconstitution par interpolation de Lagrange en 0 ; parts distinctes et de même longueur exigées. */
export function reconstituer(parts: readonly Buffer[]): Buffer {
  const xs = parts.map((p) => p[0] ?? 0);
  if (parts.length < 2 || new Set(xs).size !== xs.length || xs.includes(0)) throw new Error('parts invalides');
  const longueur = (parts[0]?.length ?? 1) - 1;
  if (parts.some((p) => p.length !== longueur + 1)) throw new Error('parts de longueurs différentes');
  const secret = Buffer.alloc(longueur);
  for (let o = 0; o < longueur; o++) {
    let s = 0;
    for (let j = 0; j < parts.length; j++) {
      let l = 1;
      for (let m = 0; m < parts.length; m++) if (m !== j) l = mul(l, div(xs[m] ?? 0, (xs[m] ?? 0) ^ (xs[j] ?? 0)));
      s ^= mul(parts[j]?.[o + 1] ?? 0, l);
    }
    secret[o] = s;
  }
  return secret;
}

/** Forme lisible d'une part : « secours-<abscisse>-<base64url> ». */
export const partEnTexte = (p: Buffer): string => `secours-${String(p[0] ?? 0)}-${p.subarray(1).toString('base64url')}`;
export function partDepuisTexte(t: string): Buffer {
  const m = /^secours-([1-9]\d{0,2})-([A-Za-z0-9_-]{43})$/.exec(t.trim());
  if (!m?.[1] || !m[2]) throw new ErreurMetier('RECOVERY_REFUSED', 403, 'activation de secours refusée');
  return Buffer.concat([Buffer.from([Number(m[1])]), Buffer.from(m[2], 'base64url')]);
}

const empreinteScrypt = (secret: Buffer, sel: Buffer): Buffer =>
  scryptSync(secret, sel, 32, { N: 1 << 15, r: 8, p: 1, maxmem: 64 * 1024 * 1024 });

/** Preuve d'activation : n'existe que si le secret a été reconstitué ; la base n'en garde que le SHA-256. */
const preuveActivation = (secret: Buffer): Buffer =>
  createHmac('sha256', secret).update('souverainnet/secours/activation').digest();

/**
 * Scellement (dans la transaction de la cérémonie, connexion du PROPRIÉTAIRE) : tire le secret, en garde
 * l'empreinte scrypt et l'empreinte de la preuve d'activation, renvoie les 5 parts. Le secret n'est jamais écrit.
 */
async function sceller(c: Client): Promise<string[]> {
  const secret = randomBytes(32);
  const sel = randomBytes(16);
  await c.query(
    `INSERT INTO compte_secours (id, sel, empreinte, preuve_empreinte) VALUES (1, $1, $2, $3)
     ON CONFLICT (id) DO UPDATE SET sel = EXCLUDED.sel, empreinte = EXCLUDED.empreinte,
       preuve_empreinte = EXCLUDED.preuve_empreinte, scelle_le = now()`,
    [sel, empreinteScrypt(secret, sel), createHash('sha256').update(preuveActivation(secret)).digest()],
  );
  // Identité du compte de secours (auteur de ses actes) : créée une fois, rôle super_administrateur.
  const u = await c.query<{ id: string }>(
    "INSERT INTO utilisateurs (sujet_oidc, realm) VALUES ($1, 'plateforme') ON CONFLICT (sujet_oidc) DO NOTHING RETURNING id",
    [SUJET_SECOURS],
  );
  const id = u.rows[0]?.id;
  if (id !== undefined) {
    await enregistrerEvenement(c, {
      agregatType: 'utilisateur',
      agregatId: id,
      version: 1,
      type: 'utilisateur.cree',
      donnees: { secours: true },
      correlation: id.replaceAll('-', ''),
    });
    await c.query("INSERT INTO appartenances (utilisateur_id, role) VALUES ($1, 'super_administrateur')", [id]);
  }
  const parts = partager(secret).map(partEnTexte);
  secret.fill(0);
  return parts;
}

/**
 * Cérémonie complète (docs/securite/secours.md) : 5 détenteurs distincts ; nouveau scellement (les anciennes parts
 * cessent de valoir) ; toute session de secours ouverte est révoquée ; chaque part est remise à SON détenteur
 * par `remettre`, puis oubliée ; la cérémonie est auditée (nombre et libellés des détenteurs, jamais les parts).
 */
export async function ceremonie(
  proprietaire: pg.Pool,
  detenteurs: readonly string[],
  remettre: (detenteur: string, part: string, rang: number) => Promise<void>,
): Promise<void> {
  const noms = detenteurs.map((d) => d.trim());
  if (noms.length !== PARTS || new Set(noms).size !== PARTS || noms.some((d) => !/^[\p{L}\p{N} ._'-]{2,80}$/u.test(d)))
    throw new Error(`cérémonie : ${String(PARTS)} détenteurs distincts requis (libellés de 2 à 80 caractères)`);
  // Une seule transaction : nouveau scellement, révocation des sessions ouvertes et audit — tout ou rien.
  const parts = await transaction(proprietaire, async (c) => {
    const nouvelles = await sceller(c);
    const ouvertes = await c.query<{ id: string; version: string }>(
      'SELECT id, version FROM sessions_secours WHERE revoque_le IS NULL FOR UPDATE',
    );
    for (const o of ouvertes.rows) {
      const version = Number(o.version) + 1;
      await c.query('UPDATE sessions_secours SET revoque_le = now(), version = $2 WHERE id = $1', [o.id, version]);
      await enregistrerEvenement(c, {
        agregatType: 'secours',
        agregatId: o.id,
        version,
        type: 'secours.revoque',
        donnees: { motif: 'nouveau scellement' },
        correlation: o.id.replaceAll('-', ''),
      });
    }
    await auditer(c, {
      auteur: 'ceremonie',
      action: 'secours.scelle',
      ressource: 'compte_secours',
      apres: { detenteurs: noms, seuil: SEUIL, sessionsRevoquees: ouvertes.rowCount ?? 0 },
    });
    return nouvelles;
  });
  for (const [i, d] of noms.entries()) {
    await remettre(d, parts[i] ?? '', i + 1);
    parts[i] = '';
  }
}

const empreinteSession = (j: string): Buffer => createHash('sha256').update(j, 'utf8').digest();

/**
 * Activation : au moins 3 parts → secret reconstitué → comparaison en temps constant avec l'empreinte. Succès :
 * session « sec_ » de 1 h, audit, événement de plateforme et alerte. Échec : audit, motif non divulgué.
 */
export async function activer(
  pool: pg.Pool,
  partsTexte: readonly string[],
  adresse: string,
  alerter: (message: string) => void,
): Promise<{ jeton: string; expireLe: Date }> {
  const refus = async (motif: string): Promise<never> => {
    await transaction(pool, (c) =>
      auditer(c, {
        auteur: 'secours',
        action: 'secours.activation_refusee',
        ressource: 'compte_secours',
        apres: { motif },
        adresse,
      }),
    );
    alerter(`tentative d’activation du compte de secours refusée (${motif})`);
    throw new ErreurMetier('RECOVERY_REFUSED', 403, 'activation de secours refusée');
  };
  if (partsTexte.length < SEUIL || partsTexte.length > PARTS) return refus('nombre de parts');
  let secret: Buffer;
  try {
    secret = reconstituer(partsTexte.map(partDepuisTexte));
  } catch {
    return refus('parts illisibles');
  }
  const r = await pool.query<{ sel: Buffer; empreinte: Buffer }>(
    'SELECT sel, empreinte FROM compte_secours WHERE id = 1',
  );
  const l = r.rows[0];
  if (!l) return refus('compte non scellé');
  const ok = timingSafeEqual(empreinteScrypt(secret, l.sel), l.empreinte);
  const preuve = preuveActivation(secret);
  secret.fill(0);
  if (!ok) return refus('secret incorrect');
  const jeton = `sec_${randomBytes(32).toString('hex')}`;
  const abscisses = partsTexte.map((t) => partDepuisTexte(t)[0] ?? 0);
  // SEC-07 : la session n'est ouverte que par la fonction de la base (droits du propriétaire), sur preuve du
  // secret reconstitué ; session, événement et audit (avec les abscisses des parts) dans la même transaction.
  let s: { session_id: string; expire_le: Date } | undefined;
  try {
    const r = await pool.query<{ session_id: string; expire_le: Date }>(
      'SELECT session_id, expire_le FROM activer_secours($1, $2, $3, $4, $5)',
      [preuve, empreinteSession(jeton), DUREE_SESSION_S, adresse, abscisses],
    );
    s = r.rows[0];
  } catch {
    s = undefined;
  }
  if (s === undefined) return refus('preuve refusée');
  alerter('compte de secours ACTIVÉ : une session de super-administration de 1 h est ouverte');
  return { jeton, expireLe: s.expire_le };
}

/** Session de secours valide (non expirée, non révoquée) ; renvoie son identifiant ou lève 401. */
export async function sessionSecours(
  pool: pg.Pool,
  jeton: string,
): Promise<{ session: string; utilisateurId: string }> {
  if (!/^sec_[0-9a-f]{64}$/.test(jeton)) throw new ErreurMetier('UNAUTHENTICATED', 401, 'session de secours invalide');
  const r = await pool.query<{ id: string }>(
    'SELECT id FROM sessions_secours WHERE empreinte = $1 AND revoque_le IS NULL AND expire_le > now()',
    [empreinteSession(jeton)],
  );
  const id = r.rows[0]?.id;
  if (id === undefined) throw new ErreurMetier('UNAUTHENTICATED', 401, 'session de secours invalide ou expirée');
  const u = await pool.query<{ id: string }>(
    "SELECT u.id FROM utilisateurs u JOIN appartenances a ON a.utilisateur_id = u.id AND a.role = 'super_administrateur' AND a.organisation_id IS NULL AND a.supprime_le IS NULL WHERE u.sujet_oidc = $1 AND u.etat = 'ACTIF'",
    [SUJET_SECOURS],
  );
  const utilisateurId = u.rows[0]?.id;
  if (utilisateurId === undefined) throw new ErreurMetier('UNAUTHENTICATED', 401, 'compte de secours absent');
  return { session: id, utilisateurId };
}
