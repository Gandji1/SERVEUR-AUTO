/**
 * SEC-07 et E-31 §5 — compte de secours scellé : partage de Shamir 3 sur 5, activation sans Keycloak (aucun
 * vérificateur OIDC configuré), session de super-administration de 1 h, chaque usage audité, alerte émise.
 */
import { randomBytes, randomUUID } from 'node:crypto';
import fc from 'fast-check';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { partager, partDepuisTexte, partEnTexte, reconstituer, sceller } from '../../apps/api/src/domaine/secours.js';
import { banc, requete, type Banc } from './api-base.js';

const graine = Number(process.env['FC_SEED']);
let b: Banc;
let parts: string[] = [];
const alertes: string[] = [];

beforeAll(async () => {
  // Keycloak « arrêté » : l'API n'a aucun vérificateur de jetons d'identité.
  b = await banc({
    config: {
      journal: (niveau, message) => {
        if (niveau === 'alerte') alertes.push(message);
      },
    },
  });
  parts = await sceller(b.proprietaire);
}, 120_000);
afterAll(async () => b.fermer());

const activer = (p: string[]) =>
  requete(b.serveur, 'POST', '/api/v1/secours/activation', { corps: { parts: p }, cle: randomUUID() });

describe('SEC-07 — partage de Shamir (3 parts sur 5)', () => {
  it('SEC-07 : toute combinaison de 3, 4 ou 5 parts reconstitue le secret ; 2 parts ne le donnent pas', () => {
    fc.assert(
      fc.property(
        fc.uint8Array({ minLength: 1, maxLength: 64 }),
        fc.subarray([0, 1, 2, 3, 4], { minLength: 3 }),
        (octets, choix) => {
          const secret = Buffer.from(octets);
          const p = partager(secret);
          expect(reconstituer(choix.map((i) => p[i] as Buffer))).toEqual(secret);
          // Deux parts : une interpolation de degré 1 ne retombe sur le secret que par hasard (1/256 par octet).
          const deux = reconstituer([p[0] as Buffer, p[1] as Buffer]);
          if (secret.length >= 8) expect(deux.equals(secret)).toBe(false);
        },
      ),
      { seed: graine, numRuns: 200 },
    );
    expect(() => reconstituer([partager(Buffer.from('x'))[0] as Buffer])).toThrow('parts invalides');
    const p = partager(randomBytes(32));
    expect(() => reconstituer([p[0] as Buffer, p[0] as Buffer, p[1] as Buffer])).toThrow('parts invalides');
    expect(partDepuisTexte(partEnTexte(p[2] as Buffer))).toEqual(p[2]);
  });
});

describe('SEC-07 et E-31 — activation sans fournisseur d’identité', () => {
  it('SEC-07 : 3 parts ouvrent une session de 1 h qui administre ; l’alerte est émise ; chaque usage est audité', async () => {
    const r = await activer([parts[4] ?? '', parts[0] ?? '', parts[2] ?? '']);
    expect(r.statut).toBe(201);
    const jeton = String(r.corps['jeton']);
    expect(jeton).toMatch(/^sec_[0-9a-f]{64}$/);
    const duree = new Date(String(r.corps['expireLe'])).getTime() - Date.now();
    expect(duree).toBeGreaterThan(3_500_000);
    expect(duree).toBeLessThanOrEqual(3_600_000);
    expect(alertes.some((a) => a.includes('compte de secours ACTIVÉ'))).toBe(true);
    const nom = `secours${randomBytes(3).toString('hex')}`;
    const c = await requete(b.serveur, 'POST', '/api/v1/extensions', { jeton, corps: { nom } });
    expect(c.statut).toBe(201);
    const u = await b.pool.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM journal_audit WHERE action = 'secours.utilisation' AND ressource = 'POST /api/v1/extensions'",
    );
    expect(u.rows[0]?.n).toBe(1);
    const a = await b.pool.query<{ auteur: string }>(
      "SELECT auteur FROM journal_audit WHERE action = 'extension.creer' AND apres->>'nom' = $1",
      [nom],
    );
    expect(a.rows[0]?.auteur).toMatch(/^oidc:secours-[0-9a-f-]{36}$/);
    expect(
      (await b.pool.query("SELECT 1 FROM evenements_sortants WHERE type = 'secours.active'")).rowCount,
    ).toBeGreaterThanOrEqual(1);
    // La double approbation reste exigée, même en secours.
    const o = await requete(b.serveur, 'POST', '/api/v1/organizations', {
      jeton,
      corps: { nom: 'Client secours', identifiant: `sec-${randomBytes(3).toString('hex')}` },
    });
    expect(
      (
        await requete(b.serveur, 'POST', `/api/v1/organizations/${String(o.corps['id'])}/actions/supprimer`, {
          jeton,
          corps: {},
        })
      ).corps['code'],
    ).toBe('APPROVAL_REQUIRED');
  });

  it('SEC-07 : 2 parts, une part altérée ou une part dupliquée — refus non motivé, audité, alerte', async () => {
    await b.viderDebit();
    const avant = alertes.length;
    const alteree = (parts[1] ?? '').replace(/.$/, (c) => (c === 'A' ? 'B' : 'A'));
    for (const p of [
      [parts[0] ?? '', parts[1] ?? ''],
      [parts[0] ?? '', alteree, parts[3] ?? ''],
      ['secours-1-x', parts[1] ?? '', parts[2] ?? ''],
    ]) {
      const r = await activer(p);
      expect([400, 403]).toContain(r.statut);
      if (r.statut === 403)
        expect(r.corps).toMatchObject({ code: 'RECOVERY_REFUSED', detail: 'activation de secours refusée' });
    }
    expect(alertes.length).toBeGreaterThan(avant);
    const refus = await b.pool.query("SELECT 1 FROM journal_audit WHERE action = 'secours.activation_refusee'");
    expect(refus.rowCount).toBeGreaterThanOrEqual(2);
  });

  it('SEC-07 : l’activation est limitée à 5 essais puis 1 par minute et par adresse', async () => {
    await b.viderDebit();
    const r: number[] = [];
    for (let i = 0; i < 7; i++) r.push((await activer([parts[0] ?? '', parts[1] ?? ''])).statut);
    expect(r.filter((s) => s === 429).length).toBeGreaterThanOrEqual(2);
  });

  it('SEC-07 : une session expirée ou inconnue est refusée ; la session ne vaut que sur les routes de la plateforme', async () => {
    await b.viderDebit();
    const r = await activer([parts[1] ?? '', parts[2] ?? '', parts[3] ?? '']);
    const jeton = String(r.corps['jeton']);
    expect((await requete(b.serveur, 'GET', '/api/v1/extensions', { jeton })).statut).toBe(200);
    // Routes de locataires : un jeton de secours n'est pas un jeton d'API.
    expect((await requete(b.serveur, 'GET', '/api/v1/webhooks', { jeton })).statut).toBe(401);
    const { transaction } = await import('../../apps/api/src/donnees/base.js');
    await transaction(b.proprietaire, async (c) => {
      await c.query(
        "UPDATE sessions_secours SET expire_le = cree_le + interval '1 millisecond', version = version + 1",
      );
      await c.query(
        "INSERT INTO evenements_sortants (agregat_type, agregat_id, sequence, type, donnees, correlation) SELECT 'secours', id, version, 'secours.expire', '{}', 'x' FROM sessions_secours",
      );
    });
    expect((await requete(b.serveur, 'GET', '/api/v1/extensions', { jeton })).statut).toBe(401);
    expect((await requete(b.serveur, 'GET', '/api/v1/extensions', { jeton: `sec_${'0'.repeat(64)}` })).statut).toBe(
      401,
    );
  });
});
