/**
 * T5-02 (SVC-02, JUR-07) — adaptateur d'administration de Keycloak : chemins, jeton de compte de service, statuts. Éprouvé
 * contre un serveur d'administration de TEST local qui reproduit les chemins documentés de l'API REST d'administration ;
 * Keycloak lui-même reste « non vérifié » (quay.io bloqué).
 */
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { representationClient } from '../../apps/api/src/domaine/identite-visiteurs.js';
import { AdminKeycloakHttp } from '../../apps/api/src/infra/admin-keycloak.js';

const vues: { methode: string; url: string; auth: string | undefined; corps: string }[] = [];
const clients = new Map<string, { id: string; clientId: string; redirectUris: string[] }>();
const utilisateurs = new Set(['u-1']);
let serveur: Server;
let base = '';
let jetons = 0;
let tokenStatut = 200;

beforeAll(async () => {
  serveur = createServer((req, rep) => {
    const morceaux: Buffer[] = [];
    req.on('data', (d: Buffer) => morceaux.push(d));
    req.on('end', () => {
      const corps = Buffer.concat(morceaux).toString('utf8');
      const url = req.url ?? '';
      vues.push({ methode: req.method ?? '', url, auth: req.headers.authorization, corps });
      const json = (s: number, o?: unknown) => {
        rep.statusCode = s;
        rep.setHeader('content-type', 'application/json');
        rep.end(o === undefined ? '' : JSON.stringify(o));
      };
      if (url === '/realms/visiteurs/protocol/openid-connect/token') {
        jetons++;
        if (tokenStatut === 200) json(200, { access_token: `jeton-${String(jetons)}`, expires_in: 60 });
        else json(tokenStatut);
        return;
      }
      if (req.headers.authorization === undefined) {
        json(401);
        return;
      }
      const m = /^\/admin\/realms\/visiteurs\/clients(?:\/([^/?]+))?(?:\?(.*))?$/.exec(url);
      if (m !== null) {
        const [, id, q] = m;
        const cid = new URLSearchParams(q).get('clientId');
        if (req.method === 'GET' && id === undefined) {
          json(
            200,
            [...clients.values()].filter((c) => cid === null || c.clientId === cid),
          );
          return;
        }
        if (req.method === 'POST') {
          const c = JSON.parse(corps) as { clientId: string; redirectUris: string[] };
          clients.set(c.clientId, { id: `id-${c.clientId}`, ...c });
          json(201);
          return;
        }
        if (req.method === 'PUT' && id !== undefined) {
          const c = JSON.parse(corps) as { clientId: string; redirectUris: string[] };
          clients.set(c.clientId, { id, ...c });
          json(204);
          return;
        }
        if (req.method === 'DELETE' && id !== undefined) {
          for (const [k, v] of clients) if (v.id === id) clients.delete(k);
          json(204);
          return;
        }
      }
      const u = /^\/admin\/realms\/visiteurs\/users\/([^/]+)(\/consents)?$/.exec(url);
      if (u !== null) {
        const id = decodeURIComponent(u[1] ?? '');
        if (req.method === 'GET' && u[2] === undefined) {
          if (utilisateurs.has(id)) json(200, { id, username: 'x' });
          else json(404);
          return;
        }
        if (req.method === 'GET') {
          json(200, [{ clientId: 'visiteur-a' }]);
          return;
        }
        if (req.method === 'DELETE') {
          if (utilisateurs.delete(id)) json(204);
          else json(404);
          return;
        }
      }
      json(404);
    });
  });
  await new Promise<void>((ok) => serveur.listen(0, '127.0.0.1', ok));
  base = `http://127.0.0.1:${String((serveur.address() as AddressInfo).port)}`;
});
afterAll(async () => {
  await new Promise<void>((ok) =>
    serveur.close(() => {
      ok();
    }),
  );
});
let t = 0;
beforeEach(() => {
  vues.length = 0;
  clients.clear();
  utilisateurs.clear();
  utilisateurs.add('u-1');
  tokenStatut = 200;
  t = 0;
});
const admin = () =>
  new AdminKeycloakHttp({
    base,
    realm: 'visiteurs',
    client: 'souverain-admin-visiteurs',
    secret: () => 'secret-de-fichier',
    horloge: () => (t += 1000),
  });

describe('SVC-02 — administration des clients', () => {
  it('SVC-02 : crée puis met à jour (même identifiant interne), liste, supprime ; jeton de compte de service réutilisé', async () => {
    const a = admin();
    await a.enregistrerClient(representationClient('visiteur-a-0a0a0a0a', ['https://a.b/1']));
    await a.enregistrerClient(representationClient('visiteur-a-0a0a0a0a', ['https://a.b/2']));
    expect(await a.listerClients()).toEqual([{ clientId: 'visiteur-a-0a0a0a0a', redirectUris: ['https://a.b/2'] }]);
    expect(vues.map((v) => v.methode)).toContain('PUT');
    await a.supprimerClient('visiteur-a-0a0a0a0a');
    await a.supprimerClient('visiteur-a-0a0a0a0a');
    expect(await a.listerClients()).toEqual([]);
    expect(vues.filter((v) => v.url.endsWith('/token'))).toHaveLength(1);
    const jeton = vues.find((v) => v.url.endsWith('/token'));
    expect(new URLSearchParams(jeton?.corps).get('grant_type')).toBe('client_credentials');
    expect(vues.filter((v) => v.url.startsWith('/admin')).every((v) => v.auth === 'Bearer jeton-1')).toBe(true);
    // Le client envoyé est le client strict.
    const envoye = vues.find((v) => v.methode === 'POST' && v.url.endsWith('/clients'));
    expect(JSON.parse(envoye?.corps ?? '{}')).toMatchObject({ publicClient: true, implicitFlowEnabled: false });
  });
  it('SVC-02 : jeton refusé ou serveur en erreur : échec explicite (jamais un succès silencieux)', async () => {
    tokenStatut = 401;
    await expect(admin().listerClients()).rejects.toThrow(/jeton 401/);
    tokenStatut = 200;
    await expect(
      admin().enregistrerClient(representationClient('visiteur-a-0a0a0a0a', ['https://a.b/1'])),
    ).resolves.toBeUndefined();
  });
});

describe('JUR-07 — lecture et suppression d’un compte', () => {
  it('JUR-07 : lecture (profil et consentements), absent = null ; suppression idempotente (404 = déjà supprimé)', async () => {
    const a = admin();
    expect(await a.lireUtilisateur('u-1')).toEqual({
      profil: { id: 'u-1', username: 'x' },
      consentements: [{ clientId: 'visiteur-a' }],
    });
    expect(await a.lireUtilisateur('absent')).toBeNull();
    await a.supprimerUtilisateur('u-1');
    await a.supprimerUtilisateur('u-1');
    expect(utilisateurs.has('u-1')).toBe(false);
  });
  it('JUR-07 : un sujet qui ressemble à un chemin ou une requête n’atteint jamais le serveur', async () => {
    const a = admin();
    for (const s of ['../clients', 'u/../x', 'a b', 'x?y=1', '']) {
      await expect(a.supprimerUtilisateur(s), s).rejects.toThrow(/sujet invalide/);
      await expect(a.lireUtilisateur(s), s).rejects.toThrow(/sujet invalide/);
    }
    expect(vues.filter((v) => v.url.includes('/users'))).toHaveLength(0);
  });
  it('JUR-07 : l’origine et le realm de la configuration sont contrôlés', () => {
    const o = { client: 'c', secret: () => 's' };
    expect(() => new AdminKeycloakHttp({ ...o, base: 'http://h/chemin', realm: 'visiteurs' })).toThrow();
    expect(() => new AdminKeycloakHttp({ ...o, base: 'http://h', realm: '../x' })).toThrow();
  });
});
