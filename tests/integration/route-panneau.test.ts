/**
 * Route de passerelle du panneau (infra/passerelle/route-panneau.sql) sur la VRAIE base : la route entre dans le
 * registre par le rôle propriétaire, la configuration de la passerelle en est GÉNÉRÉE (PKI-07, E-14 §1 : jamais écrite à
 * la main), et un amont qui n'est pas une adresse IP littérale est refusé.
 * Non vérifié : la joignabilité du Service du panneau depuis une passerelle réelle (aucune passerelle n'est démarrée ici).
 */
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { genererConfiguration, lireRegistrePasserelle } from '../../apps/api/src/domaine/passerelles.js';
import { baseDeTest } from './base.js';

const SQL = join(new URL('../../', import.meta.url).pathname, 'infra/passerelle/route-panneau.sql');
let pool: pg.Pool;
let proprietaire: pg.Pool;
let url: string;
let fermer: () => Promise<void>;

beforeAll(async () => {
  ({ pool, proprietaire, url, fermer } = await baseDeTest());
}, 120_000);
afterAll(async () => {
  await fermer();
});

const poser = (nom: string, amont: string, region = 'region-b') =>
  spawnSync(
    'psql',
    [url, '-v', 'ON_ERROR_STOP=1', '-v', `nom=${nom}`, '-v', `amont=${amont}`, '-v', `region=${region}`, '-f', SQL],
    { encoding: 'utf8' },
  );

describe('PKI-07 — la route du panneau vient du registre', () => {
  it('PKI-07 : le propriétaire pose la route, rejouable ; la configuration générée la sert avec WebSocket, TLS et pare-feu', async () => {
    const a = poser('admin.exemple.org', '10.43.0.12:8080');
    expect(a.status, a.stderr).toBe(0);
    const b = poser('admin.exemple.org', '10.43.0.99:8080'); // rejeu : sans effet, n'écrase pas
    expect(b.status, b.stderr).toBe(0);
    const n = await proprietaire.query<{ amont: string; websocket: boolean }>(
      "SELECT amont, websocket FROM routes_passerelle WHERE nom = 'admin.exemple.org'",
    );
    expect(n.rows).toEqual([{ amont: '10.43.0.12:8080', websocket: true }]);

    const { routes, derogations } = await lireRegistrePasserelle(pool, 'region-b');
    const c = genererConfiguration(routes, derogations, {
      maintenant: new Date(),
      socketAdmin: '/run/passerelle/admin.sock',
      dossierJournal: '/var/log/passerelle',
      dossierDonnees: '/data',
      acme: { repertoire: 'https://ca.region-b.bni:9000/acme/acme/directory', racine: '/conf/racine.pem', eab: false },
      repertoiresAcmeInternes: new Set(['https://ca.region-b.bni:9000/acme/acme/directory']),
    });
    expect(c.anomalies).toEqual([]);
    expect(c.caddyfile).toContain('admin.exemple.org {');
    expect(c.caddyfile).toContain('reverse_proxy 10.43.0.12:8080');
    expect(c.caddyfile).toContain('coraza_waf');
    expect(c.caddyfile).toContain('Strict-Transport-Security');
    expect(c.caddyfile).not.toContain('WebSocket non déclaré'); // WebSocket déclaré : les notifications passent
  });

  it('PKI-07 / E-14 §1 : un amont qui est un nom est refusé par le registre, et rien n’est inséré', async () => {
    const r = poser('admin2.exemple.org', 'souverain-panneau.souverain-controle.svc:8080');
    expect(r.status).not.toBe(0);
    expect(r.stderr).toMatch(/violates check constraint/);
    const n = await proprietaire.query("SELECT 1 FROM routes_passerelle WHERE nom = 'admin2.exemple.org'");
    expect(n.rowCount).toBe(0);
  });
});
