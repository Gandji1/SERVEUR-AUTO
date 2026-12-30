/**
 * Banc des tests de l'API (T1-08) : serveur NestJS réel sur PostgreSQL 18.6 et Valkey 9.2.1 réels, connecté
 * sous le rôle applicatif. Les jetons sont créés par le code de production (creerJeton), jamais insérés à la main.
 */
import { randomBytes } from 'node:crypto';
import { Redis } from 'iovalkey';
import type pg from 'pg';
import { inject } from 'vitest';
import { creerJeton, PORTEES, type Portee } from '../../apps/api/src/domaine/jetons-api.js';
import { creerOrganisation } from '../../apps/api/src/domaine/organisations.js';
import { transaction } from '../../apps/api/src/donnees/base.js';
import { enregistrerEvenement } from '../../apps/api/src/donnees/evenements.js';
import { creerServeur, type ConfigApi, type Serveur } from '../../apps/api/src/http/serveur.js';
import { politiqueSortie, type PolitiqueSortie, type Resolveur } from '../../apps/api/src/http/sortie.js';
import { baseDeTest } from './base.js';

export interface Locataire {
  readonly organisationId: string;
  readonly utilisateurId: string;
  readonly jeton: string;
}

export interface Banc {
  readonly pool: pg.Pool;
  readonly proprietaire: pg.Pool;
  readonly valkey: Redis;
  readonly serveur: Serveur;
  readonly config: ConfigApi;
  /** Espace Valkey propre à ce banc : les fichiers de test en parallèle ne partagent aucun seau ni canal. */
  readonly espace: string;
  /** Remet à zéro les seaux de débit de ce banc seulement. */
  viderDebit(): Promise<void>;
  locataire(portees?: readonly Portee[]): Promise<Locataire>;
  jetonDe(l: Locataire, portees: readonly Portee[], dureeJours?: number): Promise<string>;
  fermer(): Promise<void>;
}

const ctx = () => ({ auteur: 'essai:banc', correlation: randomBytes(16).toString('hex') });

export async function banc(
  options: { politique?: PolitiqueSortie; resoudre?: Resolveur; config?: Partial<ConfigApi> } = {},
): Promise<Banc> {
  const b = await baseDeTest();
  const valkey = new Redis(inject('valkeyUrl'), { lazyConnect: false, maxRetriesPerRequest: 1 });
  const abonne = new Redis(inject('valkeyUrl'), { lazyConnect: false });
  const espace = `essai-${randomBytes(6).toString('hex')}`;
  const config: ConfigApi = {
    profil: 'dev',
    espaceValkey: espace,
    pool: b.pool,
    valkey,
    abonneValkey: abonne,
    curseurs: { courante: { id: 'k1', cle: randomBytes(32) } },
    crochets: {
      cleMaitresse: randomBytes(32),
      journal: b.pool,
      politique: options.politique ?? politiqueSortie([]),
      ...(options.resoudre !== undefined ? { resoudre: options.resoudre } : {}),
    },
    ...options.config,
  };
  const serveur = await creerServeur(config);

  const jetonDe = async (l: Locataire, portees: readonly Portee[], dureeJours = 30): Promise<string> =>
    transaction(b.pool, async (c) => {
      const r = await creerJeton(c, ctx(), {
        organisationId: l.organisationId,
        creePar: l.utilisateurId,
        nom: 'essai',
        portees,
        dureeJours,
      });
      return r.jeton;
    });

  const locataire = async (portees: readonly Portee[] = PORTEES): Promise<Locataire> => {
    const ident = `loc-${randomBytes(5).toString('hex')}`;
    const ids = await transaction(b.pool, async (c) => {
      const organisationId = await creerOrganisation(c, ctx(), ident, ident);
      const u = await c.query<{ id: string }>(
        "INSERT INTO utilisateurs (sujet_oidc, realm) VALUES ($1, 'locataires') RETURNING id",
        [ident],
      );
      const utilisateurId = u.rows[0]?.id ?? '';
      await enregistrerEvenement(c, {
        agregatType: 'utilisateur',
        agregatId: utilisateurId,
        version: 1,
        type: 'utilisateur.cree',
        donnees: {},
        correlation: 'banc',
      });
      await c.query(
        "INSERT INTO appartenances (utilisateur_id, organisation_id, role) VALUES ($1, $2, 'proprietaire')",
        [utilisateurId, organisationId],
      );
      return { organisationId, utilisateurId };
    });
    return { ...ids, jeton: await jetonDe({ ...ids, jeton: '' }, portees) };
  };

  return {
    pool: b.pool,
    proprietaire: b.proprietaire,
    valkey,
    serveur,
    config,
    espace,
    viderDebit: async () => {
      const cles = await valkey.keys(`${espace}:debit:*`);
      if (cles.length > 0) await valkey.del(...cles);
    },
    locataire,
    jetonDe,
    fermer: async () => {
      await serveur.fermer();
      valkey.disconnect();
      abonne.disconnect();
      await b.fermer();
    },
  };
}

/** Injection HTTP sans port ouvert (Fastify inject). */
export async function requete(
  s: Serveur,
  methode: 'GET' | 'POST' | 'PUT',
  url: string,
  o: { jeton?: string; corps?: unknown; entetes?: Record<string, string>; cle?: string | null } = {},
): Promise<{
  statut: number;
  corps: Record<string, unknown>;
  entetes: Record<string, string | string[] | number | undefined>;
}> {
  const entetes: Record<string, string> = { ...o.entetes };
  if (o.jeton !== undefined) entetes['authorization'] = `Bearer ${o.jeton}`;
  if (methode !== 'GET' && o.cle !== null) entetes['idempotency-key'] = o.cle ?? crypto.randomUUID();
  if (o.corps !== undefined) entetes['content-type'] ??= 'application/json';
  const r = await s.app
    .getHttpAdapter()
    .getInstance()
    .inject({
      method: methode,
      url,
      headers: entetes,
      ...(o.corps !== undefined ? { payload: typeof o.corps === 'string' ? o.corps : JSON.stringify(o.corps) } : {}),
    });
  let corps: Record<string, unknown> = {};
  try {
    corps = r.json<Record<string, unknown>>();
  } catch {
    /* corps vide */
  }
  return { statut: r.statusCode, corps, entetes: r.headers };
}
