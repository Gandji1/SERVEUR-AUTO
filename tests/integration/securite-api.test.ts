/**
 * T1-08 — non-régression de la relecture de sécurité (S2-1, S2-2, S3-2, S3-3, S4) : jetons qui ne valent jamais
 * plus que leur parent ni que le rôle de leur créateur, flux temps réel fermé à la révocation, plafonds, en-têtes,
 * identifiants mal formés, curseurs liés à l'opération.
 */
import { randomUUID } from 'node:crypto';
import { POLITIQUES } from '../../apps/api/src/http/debit.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { JETONS_ACTIFS_MAX } from '../../apps/api/src/domaine/jetons-api.js';
import { changerEtatOrganisation } from '../../apps/api/src/domaine/organisations.js';
import { transaction } from '../../apps/api/src/donnees/base.js';
import { cleAdresse } from '../../apps/api/src/http/serveur.js';
import { adresseAdmise, politiqueSortie } from '../../apps/api/src/http/sortie.js';
import { FLUX_PAR_JETON } from '../../apps/api/src/http/temps-reel.js';
import { banc, requete, type Banc, type Locataire } from './api-base.js';

let b: Banc;
let adresse = '';
beforeAll(async () => {
  b = await banc({ config: { battementTempsReel: 150 } });
  await b.serveur.app.listen(0, '127.0.0.1');
  adresse = (await b.serveur.app.getUrl()).replace('http', 'ws');
}, 120_000);
afterAll(async () => b.fermer(), 60_000);

const jetons = (l: Locataire) => `/api/v1/organizations/${l.organisationId}/api-tokens`;
const creerEnfant = (l: Locataire, jeton: string, portees: string[], dureeJours = 30) =>
  requete(b.serveur, 'POST', jetons(l), { jeton, corps: { nom: 'enfant', portees, dureeJours } });

describe('S2-1 — un jeton ne vaut jamais plus que son parent ni que le rôle de son créateur', () => {
  it('API-05 : un jeton ne crée pas de jeton à portée plus large que la sienne (403)', async () => {
    const l = await b.locataire();
    const restreint = await b.jetonDe(l, ['jetons:gerer']);
    const r = await creerEnfant(l, restreint, ['crochets:gerer']);
    expect(r).toMatchObject({ statut: 403, corps: { code: 'SCOPE_INSUFFICIENT' } });
    expect((await creerEnfant(l, restreint, ['jetons:gerer'])).statut).toBe(201);
  });

  it('API-05 : l’échéance d’un enfant ne dépasse pas celle de son parent', async () => {
    const l = await b.locataire();
    const parent = await b.jetonDe(l, ['jetons:gerer', 'taches:lire'], 2);
    const r = await creerEnfant(l, parent, ['taches:lire'], 366);
    expect(r.statut).toBe(201);
    const p = await b.pool.query<{ expire_le: Date }>(
      'SELECT expire_le FROM jetons_api WHERE organisation_id = $1 ORDER BY id LIMIT 2 OFFSET 1',
      [l.organisationId],
    );
    expect(new Date(String(r.corps['expireLe'])).getTime()).toBeLessThanOrEqual(p.rows[0]?.expire_le.getTime() ?? 0);
    expect(new Date(String(r.corps['expireLe'])).getTime() - Date.now()).toBeLessThan(2.1 * 86_400_000);
  });

  it('API-05 : révoquer un jeton révoque toute sa descendance, à la requête suivante', async () => {
    const l = await b.locataire();
    const enfant = await creerEnfant(l, l.jeton, ['jetons:gerer', 'taches:lire']);
    const petit = await creerEnfant(l, String(enfant.corps['jeton']), ['taches:lire']);
    const jetonPetit = String(petit.corps['jeton']);
    expect((await requete(b.serveur, 'GET', '/api/v1/jobs', { jeton: jetonPetit })).statut).toBe(200);
    const r = await requete(b.serveur, 'POST', `${jetons(l)}/${String(enfant.corps['id'])}/actions/revoquer`, {
      jeton: l.jeton,
    });
    expect(r.statut).toBe(200);
    expect((await requete(b.serveur, 'GET', '/api/v1/jobs', { jeton: jetonPetit })).corps['code']).toBe(
      'TOKEN_INVALID',
    );
    const ev = await b.pool.query(
      "SELECT 1 FROM evenements_sortants WHERE agregat_id = $1 AND type = 'acces.jeton_revoque' AND donnees->>'cascadeDe' = $2",
      [petit.corps['id'], enfant.corps['id']],
    );
    expect(ev.rowCount).toBe(1);
    // Le parent, lui, reste valide.
    expect((await requete(b.serveur, 'GET', '/api/v1/jobs', { jeton: l.jeton })).statut).toBe(200);
  });

  it('ADM-01 : un développeur ne peut pas obtenir la gestion des jetons ; une portée perdue par le rôle cesse de valoir', async () => {
    const l = await b.locataire();
    // Le créateur devient développeur : ses jetons perdent jetons:gerer et crochets:gerer (rôle propriétaire seul).
    const j = await b.jetonDe(l, ['jetons:gerer', 'taches:lire']);
    await transaction(b.pool, async (c) => {
      await c.query('UPDATE utilisateurs SET version = version + 1 WHERE id = $1', [l.utilisateurId]);
      await c.query(
        "INSERT INTO evenements_sortants (agregat_type, agregat_id, sequence, type, donnees, correlation) VALUES ('utilisateur', $1, 2, 'utilisateur.role', '{}', 'x')",
        [l.utilisateurId],
      );
      await c.query(
        "UPDATE appartenances SET supprime_le = now() WHERE utilisateur_id = $1 AND role = 'proprietaire'",
        [l.utilisateurId],
      );
      await c.query(
        "INSERT INTO appartenances (utilisateur_id, organisation_id, role) VALUES ($1, $2, 'developpeur')",
        [l.utilisateurId, l.organisationId],
      );
    });
    expect((await requete(b.serveur, 'GET', jetons(l), { jeton: j })).corps['code']).toBe('SCOPE_INSUFFICIENT');
    expect((await requete(b.serveur, 'GET', '/api/v1/jobs', { jeton: j })).statut).toBe(200);
    await expect(b.jetonDe(l, ['jetons:gerer'])).rejects.toMatchObject({ code: 'SCOPE_INSUFFICIENT' });
  });

  it('S3-3 : au plus 100 jetons actifs par organisation', async () => {
    const l = await b.locataire(['taches:lire']);
    for (let i = 1; i < JETONS_ACTIFS_MAX; i++) await b.jetonDe(l, ['taches:lire']);
    await expect(b.jetonDe(l, ['taches:lire'])).rejects.toMatchObject({ code: 'TOKEN_QUOTA_EXCEEDED', statut: 409 });
  });

  it('S3-3 : les jetons d’une même organisation partagent un seau de débit commun', async () => {
    await b.viderDebit();
    const l = await b.locataire(['taches:lire']);
    const tous = [l.jeton, ...(await Promise.all([1, 2, 3].map(() => b.jetonDe(l, ['taches:lire']))))];
    // 4 jetons × 100 (rafale par jeton) = 400 lectures ; le seau de l'organisation n'en laisse passer que ≈ 300.
    const debut = Date.now();
    const r = await Promise.all(
      tous.flatMap((j) => Array.from({ length: 100 }, () => requete(b.serveur, 'GET', '/api/v1/jobs', { jeton: j }))),
    );
    const duree = (Date.now() - debut) / 1000;
    const ok = r.filter((x) => x.statut === 200).length;
    expect(ok).toBeGreaterThanOrEqual(300);
    // Borne haute : la rafale de l'organisation (300) plus ce que son seau a rendu pendant la mesure (60 par
    // seconde) — jamais la somme des rafales des jetons (400).
    expect(ok).toBeLessThanOrEqual(300 + Math.ceil(60 * duree) + 1);
    expect(ok).toBeLessThan(400);
    expect(r.filter((x) => x.statut === 429).every((x) => x.corps['code'] === 'RATE_LIMITED')).toBe(true);
  });
});

describe('S2-2 et S3-2 — flux temps réel', () => {
  const ouvrir = (jeton: string): Promise<WebSocket> =>
    new Promise((ok, ko) => {
      const ws = new WebSocket(`${adresse}/api/v1/events`, { headers: { authorization: `Bearer ${jeton}` } });
      ws.once('open', () => {
        ok(ws);
      });
      ws.once('unexpected-response', (_q, rep) => {
        ko(Object.assign(new Error('refus'), { statut: rep.statusCode }));
      });
      ws.once('error', ko);
    });
  const fermeture = (ws: WebSocket): Promise<number> => new Promise((ok) => ws.once('close', ok));

  it('API-05 : un flux ouvert est fermé (1008) en moins d’un battement après la révocation de son jeton', async () => {
    const l = await b.locataire();
    const cree = await creerEnfant(l, l.jeton, ['evenements:lire']);
    const ws = await ouvrir(String(cree.corps['jeton']));
    const ferme = fermeture(ws);
    await requete(b.serveur, 'POST', `${jetons(l)}/${String(cree.corps['id'])}/actions/revoquer`, { jeton: l.jeton });
    const debut = Date.now();
    expect(await ferme).toBe(1008);
    expect(Date.now() - debut).toBeLessThan(1000);
  });

  it('ADM-08 : la suspension de l’organisation ferme ses flux ouverts', async () => {
    const l = await b.locataire();
    const ws = await ouvrir(l.jeton);
    const ferme = fermeture(ws);
    await transaction(b.pool, (c) =>
      changerEtatOrganisation(c, { auteur: 'op', correlation: 'x' }, l.organisationId, 'SUSPENDUE'),
    );
    expect(await ferme).toBe(1008);
  });

  it('S3-2 : au plus 5 flux simultanés par jeton (429 au-delà), libérés à la fermeture', async () => {
    const l = await b.locataire();
    const ouverts = await Promise.all(Array.from({ length: FLUX_PAR_JETON }, () => ouvrir(l.jeton)));
    await expect(ouvrir(l.jeton)).rejects.toMatchObject({ statut: 429 });
    const f = fermeture(ouverts[0] as WebSocket);
    ouverts[0]?.close();
    await f;
    await new Promise((r) => setTimeout(r, 50));
    const encore = await ouvrir(l.jeton);
    for (const ws of [...ouverts.slice(1), encore]) ws.close();
  });
});

describe('S4 — durcissements', () => {
  it('S4-4 : des jetons forgés au bon format sont bornés par adresse avant toute lecture en base', async () => {
    await b.viderDebit();
    const { fabriquerJeton } = await import('../../apps/api/src/domaine/jetons-api.js');
    const N = 1500;
    const debut = performance.now();
    const r = await Promise.all(
      Array.from({ length: N }, () => requete(b.serveur, 'GET', '/api/v1/jobs', { jeton: fabriquerJeton() })),
    );
    const dureeS = (performance.now() - debut) / 1000;
    // Refusées par le seau de pré-authentification (1000 en rafale, 200 par seconde), donc sans requête à la
    // base. Borne exacte, indépendante de la vitesse de la machine : au plus 1000 + 200 × durée admises.
    const avantBase = r.filter(
      (x) => x.statut === 429 && String(x.entetes['ratelimit-policy']).startsWith('"pre-authentification"'),
    );
    const admisesMax =
      POLITIQUES.preAuthentification.capacite + Math.ceil(POLITIQUES.preAuthentification.parSeconde * dureeS);
    expect(N - avantBase.length).toBeLessThanOrEqual(admisesMax);
    expect(avantBase.length).toBeGreaterThan(0);
    expect(r.every((x) => x.statut === 401 || x.statut === 429)).toBe(true);
    await b.viderDebit();
  });

  it('S4-3 : un identifiant mal formé répond 404, jamais 500', async () => {
    const l = await b.locataire();
    for (const url of [
      `/api/v1/organizations/pas-un-uuid`,
      `${jetons(l)}/xx/actions/revoquer`,
      '/api/v1/webhooks/xx/actions/essayer',
      '/api/v1/jobs/xx',
    ]) {
      const r = await requete(b.serveur, url.includes('actions') ? 'POST' : 'GET', url, { jeton: l.jeton });
      expect({ url, statut: r.statut }).toEqual({ url, statut: 404 });
    }
  });

  it('S4-5 : un curseur d’une liste n’est pas accepté par une autre liste', async () => {
    const l = await b.locataire();
    for (let i = 0; i < 2; i++) await b.jetonDe(l, ['taches:lire']);
    const p = await requete(b.serveur, 'GET', `${jetons(l)}?limite=1`, { jeton: l.jeton });
    const autre = await requete(b.serveur, 'GET', `/api/v1/webhooks?curseur=${String(p.corps['suivant'])}`, {
      jeton: l.jeton,
    });
    expect(autre).toMatchObject({ statut: 400, corps: { code: 'CURSOR_INVALID' } });
  });

  it('S4-8 et S4-9 : en-têtes de sécurité sur toute réponse ; HEAD n’exige pas de clé d’idempotence', async () => {
    const l = await b.locataire();
    const r = await requete(b.serveur, 'GET', '/api/v1/jobs', { jeton: l.jeton });
    expect(r.entetes).toMatchObject({
      'content-security-policy': "default-src 'none'; frame-ancestors 'none'",
      'x-content-type-options': 'nosniff',
      'cache-control': 'no-store',
    });
    const h = await b.serveur.app
      .getHttpAdapter()
      .getInstance()
      .inject({ method: 'HEAD', url: '/api/v1/jobs', headers: { authorization: `Bearer ${l.jeton}` } });
    expect(h.statusCode).toBe(200);
  });

  it('S4-4 : l’anonyme est limité par adresse IPv4 entière, par /64 en IPv6', () => {
    expect(cleAdresse('203.0.113.7')).toBe('203.0.113.7');
    expect(cleAdresse('::ffff:203.0.113.7')).toBe('203.0.113.7');
    expect(cleAdresse('2001:db8:1:2:3:4:5:6')).toBe('2001:db8:1:2::/64');
    expect(cleAdresse('2001:db8:1:2::9')).toBe(cleAdresse('2001:db8:1:2:ffff::1'));
    expect(cleAdresse('2001:db8::1')).toBe('2001:db8:0:0::/64');
    expect(cleAdresse('2001:db8:1:3::1')).not.toBe(cleAdresse('2001:db8:1:2::1'));
  });

  it('S4-1 : IPv4 compatible, SIIT, SRv6 et préfixe de documentation refusés', () => {
    const p = politiqueSortie(['10.0.0.0/8']);
    for (const a of ['::7f00:1', '::127.0.0.1', '::ffff:0:7f00:1', '5f00::1', '3fff::1'])
      expect(adresseAdmise(a, p), a).toBe(false);
    expect(adresseAdmise('2a00:1450:4007:80e::200e', p)).toBe(true);
  });

  it('API-04 : une clé d’idempotence réutilisée après conflit de sérialisation rejoue proprement', async () => {
    const l = await b.locataire();
    const cle = randomUUID();
    const r1 = await requete(b.serveur, 'POST', jetons(l), {
      jeton: l.jeton,
      cle,
      corps: { nom: 'x', portees: ['taches:lire'], dureeJours: 1 },
    });
    const r2 = await requete(b.serveur, 'POST', jetons(l), {
      jeton: l.jeton,
      cle,
      corps: { nom: 'x', portees: ['taches:lire'], dureeJours: 1 },
    });
    expect([r1.statut, r2.statut]).toEqual([201, 201]);
    expect(r2.entetes['idempotent-replayed']).toBe('true');
  });
});
