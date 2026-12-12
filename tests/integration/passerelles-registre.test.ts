/**
 * T2-05 — registre des passerelles sur la VRAIE base (migration 0026) : la configuration est générée depuis le
 * registre seul (PKI-07, E-14 §1), et les dérogations du pare-feu sont datées et approuvées (SEC-10).
 */
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { genererConfiguration, lireRegistrePasserelle } from '../../apps/api/src/domaine/passerelles.js';
import { baseDeTest } from './base.js';

let pool: pg.Pool;
let fermer: () => Promise<void>;

beforeAll(async () => {
  const b = await baseDeTest();
  ({ pool, fermer } = b);
}, 120_000);
afterAll(async () => {
  await fermer();
});

const options = (maintenant: Date) => ({
  maintenant,
  socketAdmin: '/run/passerelle/admin.sock',
  dossierJournal: '/var/log/passerelle',
  dossierDonnees: '/data',
  acme: { repertoire: 'https://ca.region-b.bni:9000/acme/acme/directory', racine: '/conf/racine.pem', eab: false },
});

describe('PKI-07 — la configuration vient du registre seul', () => {
  it('PKI-07 : routes et dérogations lues en base produisent la configuration ; une autre région n’y figure pas', async () => {
    await pool.query(
      `INSERT INTO routes_passerelle (nom, region, amont, en_ligne_le, niveau_crs, websocket, debit_par_minute)
       VALUES ('boutique.bni', 'region-b', '10.42.0.7:8080', now() - interval '20 days', 2, true, 90),
              ('ailleurs.bni', 'region-c', '10.43.0.7:8080', now(), 2, false, 90)`,
    );
    const { routes, derogations } = await lireRegistrePasserelle(pool, 'region-b');
    expect(routes.map((r) => r.nom)).toEqual(['boutique.bni']);
    const c = genererConfiguration(routes, derogations, options(new Date()));
    expect(c.anomalies).toEqual([]);
    expect(c.caddyfile).toContain('reverse_proxy 10.42.0.7:8080');
    expect(c.caddyfile).toContain('events 90');
    expect(c.caddyfile).not.toContain('ailleurs.bni');
  });

  it('PKI-07 / E-14 §1 : le registre refuse un amont qui n’est pas une adresse IP littérale, et un nom mal formé', async () => {
    for (const [nom, amont] of [
      ['x1.bni', 'locataire.example:80'],
      ['x2.bni', '10.0.0.1'],
      ['x3.bni', '10.0.0.1:80\n}'],
      ['X4.bni', '10.0.0.1:80'],
      ['x5.bni {\n}', '10.0.0.1:80'],
    ])
      await expect(
        pool.query("INSERT INTO routes_passerelle (nom, region, amont) VALUES ($1, 'region-b', $2)", [nom, amont]),
      ).rejects.toThrow(/violates check constraint/);
  });

  it('PKI-07 : un nom n’a qu’une route (unicité par la base)', async () => {
    await expect(
      pool.query(
        "INSERT INTO routes_passerelle (nom, region, amont) VALUES ('boutique.bni', 'region-b', '10.0.0.9:80')",
      ),
    ).rejects.toThrow(/duplicate key/);
  });
});

describe('SEC-10 — dérogations datées et approuvées, en base', () => {
  const inserer = (o: { par?: string; fin?: string; motif?: string; niveau?: number }) =>
    pool.query(
      `INSERT INTO derogations_waf (route_id, niveau_bloquant_max, motif, approuvee_par, approuvee_le, valable_jusqu)
       SELECT id, $1, $2, $3, now() - interval '1 day', ${o.fin ?? "now() + interval '10 days'"}
         FROM routes_passerelle WHERE nom = 'boutique.bni'`,
      [o.niveau ?? 1, o.motif ?? 'faux positifs du formulaire de commande', o.par ?? 'approbateur du banc'],
    );

  it('SEC-10 : une dérogation sans approbateur, sans motif ou sans fin postérieure à l’approbation est refusée par la base', async () => {
    await expect(inserer({ par: '' })).rejects.toThrow(/violates check constraint/);
    await expect(inserer({ motif: 'court' })).rejects.toThrow(/violates check constraint/);
    await expect(inserer({ fin: "now() - interval '2 days'" })).rejects.toThrow(/violates check constraint/);
    await expect(inserer({ niveau: 4 })).rejects.toThrow(/violates check constraint/);
    await expect(
      pool.query(
        "INSERT INTO derogations_waf (route_id, niveau_bloquant_max, motif, approuvee_par, approuvee_le, valable_jusqu) SELECT id, 1, 'motif suffisant', 'x', now(), NULL FROM routes_passerelle LIMIT 1",
      ),
    ).rejects.toThrow(/null value/);
  });

  it('SEC-10 : une dérogation valable maintient le blocage au niveau 1 dans la configuration générée ; elle ne se modifie pas, elle se révoque', async () => {
    await inserer({});
    const { routes, derogations } = await lireRegistrePasserelle(pool, 'region-b');
    expect(derogations).toHaveLength(1);
    const maintenant = new Date(Date.now() + 1000);
    const c = genererConfiguration(routes, derogations, options(maintenant));
    expect(c.caddyfile).toContain('setvar:tx.blocking_paranoia_level=1"');
    expect(c.niveaux.get('boutique.bni')?.raison).toBe('derogation');
    await expect(pool.query("UPDATE derogations_waf SET valable_jusqu = now() + interval '900 days'")).rejects.toThrow(
      'permission denied',
    );
    await pool.query('UPDATE derogations_waf SET revoquee_le = now()');
    const apres = await lireRegistrePasserelle(pool, 'region-b');
    const c2 = genererConfiguration(apres.routes, apres.derogations, options(new Date(Date.now() + 5000)));
    expect(c2.caddyfile).toContain('setvar:tx.blocking_paranoia_level=2"');
  });
});
