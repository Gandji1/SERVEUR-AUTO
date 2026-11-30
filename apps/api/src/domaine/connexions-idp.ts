import type pg from 'pg';
import { auditer } from '../donnees/audit.js';
import { transaction } from '../donnees/base.js';

/**
 * ADM-06 — journal des connexions : les événements de connexion de Keycloak (LOGIN, LOGIN_ERROR, LOGOUT) sont
 * lus par un client de service en lecture seule (rôle view-events) et recopiés dans le journal d'audit scellé,
 * une seule fois chacun. Pour un échec, l'identifiant SAISI n'est jamais recopié (on y trouve parfois un mot de
 * passe tapé au mauvais endroit) : seuls le compte s'il existe, le code d'erreur et l'adresse le sont.
 */
export interface ConfigCollecte {
  /** Base de Keycloak (ex. https://id.<domaine>), sans /realms. */
  readonly base: string;
  readonly realm: string;
  readonly client: string;
  readonly secret: string;
  /** Recul de lecture : les événements de cette fenêtre sont relus (dédoublonnés par identifiant). */
  readonly reculJours?: number;
}

interface EvenementIdp {
  readonly id: string;
  readonly time: number;
  readonly type: string;
  readonly userId?: string;
  readonly ipAddress?: string;
  readonly clientId?: string;
  readonly error?: string;
}

const ACTIONS: Readonly<Record<string, string>> = {
  LOGIN: 'connexion.reussie',
  LOGIN_ERROR: 'connexion.echec',
  LOGOUT: 'deconnexion',
};

async function jetonService(c: ConfigCollecte): Promise<string> {
  const r = await fetch(`${c.base}/realms/${c.realm}/protocol/openid-connect/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'client_credentials', client_id: c.client, client_secret: c.secret }),
    redirect: 'error',
    signal: AbortSignal.timeout(5000),
  });
  if (!r.ok) throw new Error(`collecte des connexions : jeton refusé (${String(r.status)})`);
  return ((await r.json()) as { access_token: string }).access_token;
}

/** Recopie les connexions récentes non encore journalisées ; renvoie le nombre recopié. */
export async function collecterConnexions(pool: pg.Pool, c: ConfigCollecte, max = 500): Promise<number> {
  const jeton = await jetonService(c);
  const depuis = new Date(Date.now() - (c.reculJours ?? 1) * 86_400_000).toISOString().slice(0, 10);
  const q = new URLSearchParams({ dateFrom: depuis, max: String(max) });
  for (const t of Object.keys(ACTIONS)) q.append('type', t);
  const r = await fetch(`${c.base}/admin/realms/${c.realm}/events?${q.toString()}`, {
    headers: { authorization: `Bearer ${jeton}` },
    redirect: 'error',
    signal: AbortSignal.timeout(10_000),
  });
  if (!r.ok) throw new Error(`collecte des connexions : lecture refusée (${String(r.status)})`);
  const evenements = ((await r.json()) as EvenementIdp[]).sort((a, b) => a.time - b.time);
  let n = 0;
  for (const e of evenements) {
    const action = ACTIONS[e.type];
    if (action === undefined || !/^[0-9a-f-]{36}$/.test(e.id)) continue;
    const nouveau = await transaction(pool, async (tx) => {
      const v = await tx.query(
        'INSERT INTO connexions_idp_vues (id, realm, survenue_le) VALUES ($1, $2, to_timestamp($3 / 1000.0)) ON CONFLICT (id) DO NOTHING',
        [e.id, c.realm, e.time],
      );
      if (v.rowCount !== 1) return false;
      await auditer(tx, {
        auteur: `idp:${c.realm}`,
        action,
        ressource: `utilisateur/${e.userId ?? 'inconnu'}`,
        apres: {
          survenueLe: new Date(e.time).toISOString(),
          ...(e.clientId !== undefined ? { client: e.clientId } : {}),
          ...(e.error !== undefined ? { erreur: e.error } : {}),
        },
        ...(e.ipAddress !== undefined ? { adresse: e.ipAddress } : {}),
      });
      return true;
    });
    if (nouveau) n++;
  }
  return n;
}
