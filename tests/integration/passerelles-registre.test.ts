/**
 * T2-05 — registre des passerelles sur la VRAIE base (migrations 0026 et 0029) : la configuration est générée depuis le
 * registre seul (PKI-07, E-14 §1), et les dérogations du pare-feu sont datées et approuvées (SEC-10).
 */
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { genererConfiguration, lireRegistrePasserelle } from '../../apps/api/src/domaine/passerelles.js';
import { baseDeTest } from './base.js';

let pool: pg.Pool;
let proprietaire: pg.Pool;
let fermer: () => Promise<void>;

beforeAll(async () => {
  const b = await baseDeTest();
  ({ pool, proprietaire, fermer } = b);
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
  repertoiresAcmeInternes: new Set(['https://ca.region-b.bni:9000/acme/acme/directory']),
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

  it('PKI-07 / E-14 : la base refuse les amonts en boucle locale, métadonnées, liaison locale, ULA, 6to4, y compris sous forme IPv6 mappée ou NAT64', async () => {
    const refuses = [
      '[::ffff:7f00:1]:80',
      '[::ffff:a9fe:a9fe]:80',
      '[0:0:0:0:0:ffff:7f00:1]:80',
      '[::7f00:1]:80',
      '[::1]:80',
      '[::]:80',
      '[fe80::1]:80',
      '[fc00::1]:80',
      '[fd00::7]:80',
      '[ff02::1]:80',
      '[64:ff9b::7f00:1]:80',
      '[64:ff9b::a9fe:a9fe]:80',
      '[2002:7f00:1::1]:80',
      '0.0.0.0:80',
      '127.0.0.1:80',
      '127.8.9.10:80',
      '169.254.169.254:80',
      '224.0.0.1:80',
      '300.1.1.1:80',
    ];
    for (const amont of refuses)
      await expect(
        pool.query("INSERT INTO routes_passerelle (nom, region, amont) VALUES ('refus.bni', 'region-b', $1)", [amont]),
        amont,
      ).rejects.toThrow(/violates check constraint/);
    for (const [i, amont] of ['[::ffff:0a2a:7]:80', '[2001:db8::7]:80', '172.16.0.1:80'].entries())
      await pool.query("INSERT INTO routes_passerelle (nom, region, amont) VALUES ($1, 'region-z', $2)", [
        `ok${String(i)}.bni`,
        amont,
      ]);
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
  const route = async (): Promise<string> =>
    (
      (await pool.query<{ id: string }>("SELECT id FROM routes_passerelle WHERE nom = 'boutique.bni'")).rows[0] as {
        id: string;
      }
    ).id;
  const approuver = async (demandeur: string, approbateur: string, role = 'super_administrateur'): Promise<string> =>
    (
      await pool.query<{ id: string }>(
        `INSERT INTO approbations_derogation (route_id, demandee_par, approuvee_par, role_approbateur, approuvee_le)
         VALUES ($1, $2, $3, $4, now() - interval '1 day') RETURNING id`,
        [await route(), demandeur, approbateur, role],
      )
    ).rows[0]?.id ?? '';
  const inserer = async (o: { appr?: string | null; fin?: string; motif?: string; niveau?: number; par?: string }) =>
    pool.query(
      `INSERT INTO derogations_waf (route_id, niveau_bloquant_max, motif, approuvee_par, approuvee_le, valable_jusqu, approbation_id)
       SELECT id, $1, $2, $3, now() - interval '1 day', ${o.fin ?? "now() + interval '10 days'"}, $4
         FROM routes_passerelle WHERE nom = 'boutique.bni'`,
      [o.niveau ?? 1, o.motif ?? 'faux positifs du formulaire de commande', o.par ?? 'texte libre', o.appr ?? null],
    );

  it('SEC-10 : sans motif, sans fin postérieure à l’approbation, niveau hors 1 à 3 ou fin absente : refusé par la base', async () => {
    const appr = await approuver('demandeur-1', 'approbateur-1');
    await expect(inserer({ appr, motif: 'court' })).rejects.toThrow(/violates check constraint/);
    await expect(inserer({ appr, fin: "now() - interval '2 days'" })).rejects.toThrow(/violates check constraint/);
    await expect(inserer({ appr, niveau: 4 })).rejects.toThrow(/violates check constraint/);
    await expect(
      pool.query(
        "INSERT INTO derogations_waf (route_id, niveau_bloquant_max, motif, approuvee_par, approuvee_le, valable_jusqu, approbation_id) SELECT id, 1, 'motif suffisant', 'x', now(), NULL, $1 FROM routes_passerelle LIMIT 1",
        [appr],
      ),
    ).rejects.toThrow(/null value/);
  });

  it('SEC-10 : une dérogation sans approbation enregistrée, ou liée à une approbation inexistante, est refusée ; le texte libre approuvee_par n’est jamais cru', async () => {
    await expect(inserer({ par: 'moi-meme' })).rejects.toThrow(/approbation/);
    await expect(inserer({ appr: '00000000-0000-7000-8000-000000000000' })).rejects.toThrow(/approbation/);
    const appr = await approuver('demandeur-2', 'approbateur-2');
    await inserer({ appr, par: 'texte-libre-ignoré' });
    const l = await pool.query<{ approuvee_par: string }>(
      'SELECT approuvee_par FROM derogations_waf WHERE approbation_id = $1',
      [appr],
    );
    expect(l.rows[0]?.approuvee_par).toBe('approbateur-2');
    await proprietaire.query('DELETE FROM derogations_waf');
  });

  it('SEC-10 : l’approbation vient d’une autre personne que le demandeur, et du rôle super_administrateur (droits.yaml : derogation.approuver)', async () => {
    await expect(approuver('Alice', ' alice ')).rejects.toThrow(/approbations_derogation_distincte/);
    await expect(approuver('alice', 'bruno', 'support')).rejects.toThrow(/violates check constraint/);
    await expect(approuver('alice', '')).rejects.toThrow(/violates check constraint/);
  });

  it('SEC-10 : l’application ne peut ni remettre en_ligne_le à zéro ni baisser niveau_crs (colonnes hors privilège) ; elle règle le reste', async () => {
    await expect(
      pool.query("UPDATE routes_passerelle SET en_ligne_le = now() WHERE nom = 'boutique.bni'"),
    ).rejects.toThrow('permission denied');
    await expect(pool.query("UPDATE routes_passerelle SET niveau_crs = 1 WHERE nom = 'boutique.bni'")).rejects.toThrow(
      'permission denied',
    );
    await expect(
      pool.query("UPDATE routes_passerelle SET nom = 'autre.bni' WHERE nom = 'boutique.bni'"),
    ).rejects.toThrow('permission denied');
    await pool.query(
      "UPDATE routes_passerelle SET debit_par_minute = 91, version = version + 1 WHERE nom = 'boutique.bni'",
    );
    await pool.query("UPDATE routes_passerelle SET debit_par_minute = 90 WHERE nom = 'boutique.bni'");
  });

  it('SEC-10 : une dérogation valable maintient le blocage au niveau 1 dans la configuration générée ; elle ne se modifie pas, elle se révoque, et la révocation est définitive', async () => {
    await inserer({ appr: await approuver('demandeur-3', 'approbateur-3') });
    const { routes, derogations } = await lireRegistrePasserelle(pool, 'region-b');
    expect(derogations).toHaveLength(1);
    expect(derogations[0]).toMatchObject({ approuveePar: 'approbateur-3', demandeePar: 'demandeur-3' });
    const maintenant = new Date(Date.now() + 1000);
    const c = genererConfiguration(routes, derogations, options(maintenant));
    expect(c.caddyfile).toContain('setvar:tx.blocking_paranoia_level=1"');
    expect(c.niveaux.get('boutique.bni')?.raison).toBe('derogation');
    await expect(pool.query("UPDATE derogations_waf SET valable_jusqu = now() + interval '900 days'")).rejects.toThrow(
      'permission denied',
    );
    await pool.query('UPDATE derogations_waf SET revoquee_le = now()');
    // Réactivation interdite : retour à NULL, ou nouvelle date.
    await expect(pool.query('UPDATE derogations_waf SET revoquee_le = NULL')).rejects.toThrow(
      /révocation est définitive/,
    );
    await expect(pool.query("UPDATE derogations_waf SET revoquee_le = now() + interval '30 days'")).rejects.toThrow(
      /révocation est définitive/,
    );
    const apres = await lireRegistrePasserelle(pool, 'region-b');
    const c2 = genererConfiguration(apres.routes, apres.derogations, options(new Date(Date.now() + 5000)));
    expect(c2.caddyfile).toContain('setvar:tx.blocking_paranoia_level=2"');
  });
});
