/**
 * T2-05 — registre des passerelles sur la VRAIE base (migrations 0026 et 0029) : la configuration est générée depuis le
 * registre seul (PKI-07, E-14 §1), et les dérogations du pare-feu sont datées et approuvées (SEC-10).
 */
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { transaction } from '../../apps/api/src/donnees/base.js';
import { enregistrerEvenement } from '../../apps/api/src/donnees/evenements.js';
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
    // Le rôle applicatif ne pose pas en_ligne_le (la base le fait) : un site ancien est installé par le propriétaire.
    await proprietaire.query(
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
      '[::ffff:0:7f00:1]:80', // IPv4 « traduite » (::ffff:0:0:0/96) vers 127.0.0.1
      '[::ffff:0:a9fe:a9fe]:80',
      '[0:0:0:0:ffff:0:7f00:1]:80',
      '[64:ff9b:1::7f00:1]:80', // NAT64 à usage local (64:ff9b:1::/48)
      '[64:ff9b:1:0:0:0:7f00:1]:80',
      '[2001:0:4136:e378:8000:63bf:3fff:fdd2]:80', // Teredo
      '[fec0::1]:80',
      '[100::1]:80',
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

describe('SEC-10 — dérogations : approbation réelle, horodatage par la base', () => {
  let n = 0;
  const route = async (): Promise<string> =>
    (
      (await pool.query<{ id: string }>("SELECT id FROM routes_passerelle WHERE nom = 'boutique.bni'")).rows[0] as {
        id: string;
      }
    ).id;
  /** Compte de la plateforme et, le cas échéant, son rôle (propriétaire des tables : provisionnement hors application). */
  const compte = async (role: string | null, realm = 'plateforme', etat = 'ACTIF'): Promise<string> => {
    n++;
    return transaction(proprietaire, async (c) => {
      const u = (
        await c.query<{ id: string }>(
          'INSERT INTO utilisateurs (sujet_oidc, realm, etat) VALUES ($1, $2, $3) RETURNING id',
          [`sujet-essai-${String(n)}`, realm, etat],
        )
      ).rows[0]?.id as string;
      await enregistrerEvenement(c, {
        agregatType: 'utilisateur',
        agregatId: u,
        version: 1,
        type: 'utilisateur.cree',
        donnees: {},
        correlation: 'essai',
      });
      if (role !== null) await c.query('INSERT INTO appartenances (utilisateur_id, role) VALUES ($1, $2)', [u, role]);
      return u;
    });
  };
  const demander = async (
    demandeur: string,
    o: { niveau?: number; duree?: number; motif?: string } = {},
  ): Promise<string> =>
    (
      await pool.query<{ id: string }>(
        `INSERT INTO demandes_derogation (route_id, demandeur_id, niveau_bloquant_max, duree_secondes, motif)
         VALUES ($1, $2, $3, $4, $5) RETURNING id`,
        [
          await route(),
          demandeur,
          o.niveau ?? 1,
          o.duree ?? 86_400 * 10,
          o.motif ?? 'faux positifs du formulaire de commande',
        ],
      )
    ).rows[0]?.id as string;
  const approuver = (demande: string, approbateur: string) =>
    pool.query<{ id: string }>('SELECT approuver_derogation($1, $2) AS id', [demande, approbateur]);
  const plafond = (secondes: number | null) =>
    secondes === null
      ? proprietaire.query('DELETE FROM parametres_derogation')
      : proprietaire.query(
          "INSERT INTO parametres_derogation (cle, valeur) VALUES ('duree_max_secondes', $1) ON CONFLICT (cle) DO UPDATE SET valeur = $1",
          [secondes],
        );

  it('SEC-10 : sans plafond de durée configuré (aucun défaut inventé), aucune dérogation ne peut être approuvée ; au-delà du plafond, refus', async () => {
    const [d, a] = [await compte(null), await compte('super_administrateur')];
    const demande = await demander(d, { duree: 86_400 * 10 });
    await plafond(null);
    await expect(approuver(demande, a)).rejects.toThrow(/plafond de durée non configuré/);
    await plafond(86_400 * 5);
    await expect(approuver(demande, a)).rejects.toThrow(/au-delà du plafond/);
    await plafond(86_400 * 30);
    const r = await approuver(demande, a);
    expect(r.rows[0]?.id).toBeDefined();
    await proprietaire.query('DELETE FROM derogations_waf');
  });

  it('SEC-10 : le rôle applicatif ne peut insérer NI approbation NI dérogation directement : noms en texte libre, approbation antidatée, durée et niveau de son choix sont refusés par la base', async () => {
    await plafond(86_400 * 30);
    const id = await route();
    await expect(
      pool.query(
        `INSERT INTO approbations_derogation (route_id, demandee_par, approuvee_par, role_approbateur, approuvee_le)
         VALUES ($1, 'moi', 'toi', 'super_administrateur', '2000-01-01')`,
        [id],
      ),
    ).rejects.toThrow('permission denied');
    await expect(
      pool.query(
        `INSERT INTO derogations_waf (route_id, niveau_bloquant_max, motif, approuvee_par, approuvee_le, valable_jusqu)
         VALUES ($1, 1, 'dérogation de mon choix', 'texte libre', '2000-01-01', '2099-01-01')`,
        [id],
      ),
    ).rejects.toThrow('permission denied');
    await expect(
      pool.query(
        `INSERT INTO demandes_derogation (route_id, demandeur_id, niveau_bloquant_max, duree_secondes, motif, cree_le)
         VALUES ($1, $2, 1, 100, 'demande antidatée à dessein', '2000-01-01')`,
        [id, await compte(null)],
      ),
    ).rejects.toThrow('permission denied');
    await expect(
      approuver('00000000-0000-7000-8000-000000000000', await compte('super_administrateur')),
    ).rejects.toThrow(/demande inconnue/);
    // Même le propriétaire ne peut pas faire croire à une approbation : tout est repris de la demande par la base.
    await expect(
      proprietaire.query(
        `INSERT INTO derogations_waf (route_id, niveau_bloquant_max, motif, approuvee_par, approuvee_le, valable_jusqu, approbation_id)
         VALUES ($1, 1, 'sans approbation réelle', 'x', now(), now() + interval '1 day', NULL)`,
        [id],
      ),
    ).rejects.toThrow(/approbation/);
  });

  it('SEC-10 : l’approbation vient d’un AUTRE compte actif de la plateforme, du rôle super_administrateur (droits.yaml : derogation.approuver)', async () => {
    const demandeur = await compte('super_administrateur');
    const demande = await demander(demandeur);
    await expect(approuver(demande, demandeur)).rejects.toThrow(/distinct du demandeur/);
    await expect(approuver(demande, await compte('operateur'))).rejects.toThrow(/derogation\.approuver/);
    await expect(approuver(demande, await compte(null))).rejects.toThrow(/derogation\.approuver/);
    await expect(approuver(demande, await compte('super_administrateur', 'plateforme', 'SUSPENDU'))).rejects.toThrow(
      /compte actif/,
    );
    await expect(approuver(demande, await compte(null, 'locataires'))).rejects.toThrow(/compte actif/);
    await expect(approuver(demande, '00000000-0000-7000-8000-000000000001')).rejects.toThrow(
      /compte actif|foreign key/,
    );
    // Le demandeur lui-même doit être un compte actif de la plateforme.
    await expect(demander(await compte(null, 'locataires'))).rejects.toThrow(/demandeur/);
    const r = await approuver(demande, await compte('super_administrateur'));
    expect(r.rows[0]?.id).toBeDefined();
    await proprietaire.query('DELETE FROM derogations_waf');
  });

  it('SEC-10 : le droit derogation.approuver de contracts/droits.yaml n’est accordé qu’à super_administrateur, avec approbation distincte (la base le reprend)', async () => {
    const { lireTable } = await import('@souverainnet/contracts');
    const { readFileSync } = await import('node:fs');
    const t = lireTable(readFileSync(new URL('../../contracts/droits.yaml', import.meta.url), 'utf8'));
    const regles = t.actions.get('derogation.approuver');
    expect([...(regles?.keys() ?? [])]).toEqual(['super_administrateur']);
    expect(regles?.get('super_administrateur')?.conditions).toEqual(['approbation_distincte']);
  });

  it('SEC-10 : la dérogation reprend de l’approbation le niveau et la durée EXACTS de la demande ; la date est celle de la base ; une approbation, une dérogation', async () => {
    await plafond(86_400 * 30);
    const demande = await demander(await compte(null), { niveau: 2, duree: 86_400 * 7 + 3600 });
    const avant = Date.now();
    const dId = (await approuver(demande, await compte('super_administrateur'))).rows[0]?.id as string;
    const l = (
      await proprietaire.query<{
        niveau_bloquant_max: number;
        approuvee_le: Date;
        valable_jusqu: Date;
        approuvee_par: string;
        approbation_id: string;
        duree_secondes: string;
      }>(
        `SELECT d.niveau_bloquant_max, d.approuvee_le, d.valable_jusqu, d.approuvee_par, d.approbation_id, a.duree_secondes
           FROM derogations_waf d JOIN approbations_derogation a ON a.id = d.approbation_id WHERE d.id = $1`,
        [dId],
      )
    ).rows[0];
    expect(l?.niveau_bloquant_max).toBe(2);
    expect(Number(l?.duree_secondes)).toBe(86_400 * 7 + 3600);
    expect((l?.valable_jusqu.getTime() ?? 0) - (l?.approuvee_le.getTime() ?? 0)).toBe((86_400 * 7 + 3600) * 1000);
    expect(Math.abs((l?.approuvee_le.getTime() ?? 0) - avant)).toBeLessThan(60_000);
    expect(l?.approuvee_par).toMatch(/^sujet-essai-/);
    // Une demande ne s'approuve qu'une fois ; une approbation ne vaut que pour une dérogation, même par le propriétaire.
    await expect(approuver(demande, await compte('super_administrateur'))).rejects.toThrow(/duplicate key/);
    await expect(
      proprietaire.query(
        `INSERT INTO derogations_waf (route_id, niveau_bloquant_max, motif, approuvee_par, approuvee_le, valable_jusqu, approbation_id)
         SELECT route_id, 1, 'une seconde dérogation sur la même approbation', 'x', now(), now() + interval '1 day', $1
           FROM derogations_waf WHERE id = $2`,
        [l?.approbation_id, dId],
      ),
    ).rejects.toThrow(/derogations_waf_une_par_approbation/);
    // Antidatage : même une approbation insérée par le propriétaire reçoit la date de la base, jamais celle qu'il fournit.
    const a = (
      await proprietaire.query<{ approuvee_le: Date }>(
        `INSERT INTO approbations_derogation (demande_id, approbateur_id, route_id, demandee_par, approuvee_par, role_approbateur, approuvee_le)
         VALUES ($1, $2, $3, 'x', 'x', 'super_administrateur', '2000-01-01') RETURNING approuvee_le`,
        [await demander(await compte(null)), await compte('super_administrateur'), await route()],
      )
    ).rows[0];
    expect(a?.approuvee_le.getFullYear()).toBeGreaterThan(2020);
    await proprietaire.query('DELETE FROM derogations_waf');
  });

  it('SEC-10 : une route naît « en ligne maintenant » ; ni le rôle applicatif ni personne ne peut la dater dans le futur ni en fixer le niveau', async () => {
    await expect(
      pool.query(
        "INSERT INTO routes_passerelle (nom, region, amont, en_ligne_le) VALUES ('futur.bni', 'region-b', '10.0.0.5:80', '2100-01-01')",
      ),
    ).rejects.toThrow('permission denied');
    await expect(
      pool.query(
        "INSERT INTO routes_passerelle (nom, region, amont, niveau_crs) VALUES ('faible.bni', 'region-b', '10.0.0.5:80', 1)",
      ),
    ).rejects.toThrow('permission denied');
    await expect(
      proprietaire.query(
        "INSERT INTO routes_passerelle (nom, region, amont, en_ligne_le) VALUES ('futur.bni', 'region-b', '10.0.0.5:80', now() + interval '1 minute')",
      ),
    ).rejects.toThrow(/dans le futur/);
    await expect(
      proprietaire.query(
        "INSERT INTO routes_passerelle (nom, region, amont, niveau_crs) VALUES ('faible.bni', 'region-b', '10.0.0.5:80', 1)",
      ),
    ).rejects.toThrow(/routes_passerelle_niveau_cible/);
    await expect(
      proprietaire.query(
        "UPDATE routes_passerelle SET en_ligne_le = now() + interval '1 day' WHERE nom = 'boutique.bni'",
      ),
    ).rejects.toThrow(/dans le futur/);
    const r = await pool.query<{ en_ligne_le: Date; niveau_crs: number }>(
      "INSERT INTO routes_passerelle (nom, region, amont) VALUES ('neuve.bni', 'region-b', '10.0.0.6:80') RETURNING en_ligne_le, niveau_crs",
    );
    expect(Math.abs((r.rows[0]?.en_ligne_le.getTime() ?? 0) - Date.now())).toBeLessThan(60_000);
    expect(r.rows[0]?.niveau_crs).toBe(2);
    await proprietaire.query("DELETE FROM routes_passerelle WHERE nom = 'neuve.bni'");
  });

  it('PKI-07 : le rôle applicatif insère toujours la route d’un site statique (hote_amont, statique) et celle d’une application (application_id), requêtes de applications.ts ; en_ligne_le et niveau_crs lui restent interdits', async () => {
    // Même requête que le publieur de sites statiques (T2-13) : régression de 0040 corrigée par 0044.
    const sql = `INSERT INTO routes_passerelle (nom, region, amont, hote_amont, statique, websocket, actif)
           VALUES ($1, $2, $3, $4, true, false, true)
         ON CONFLICT (nom) DO UPDATE SET amont = $3, hote_amont = $4, statique = true, actif = true, version = routes_passerelle.version + 1
           WHERE NOT routes_passerelle.actif`;
    await pool.query(sql, ['statique.bni', 'region-b', '10.0.0.8:3902', 'statique.web.garage']);
    const l = (
      await pool.query<{ statique: boolean; hote_amont: string; niveau_crs: number; en_ligne_le: Date }>(
        "SELECT statique, hote_amont, niveau_crs, en_ligne_le FROM routes_passerelle WHERE nom = 'statique.bni'",
      )
    ).rows[0];
    expect(l).toMatchObject({ statique: true, hote_amont: 'statique.web.garage', niveau_crs: 2 });
    expect(Math.abs((l?.en_ligne_le.getTime() ?? 0) - Date.now())).toBeLessThan(60_000);
    for (const colonne of ['application_id', 'hote_amont', 'statique'])
      expect(
        (
          await pool.query<{ ok: boolean }>(
            "SELECT has_column_privilege('souverain_app', 'routes_passerelle', $1, 'INSERT') AS ok",
            [colonne],
          )
        ).rows[0]?.ok,
        colonne,
      ).toBe(true);
    for (const colonne of ['en_ligne_le', 'niveau_crs', 'id', 'cree_le'])
      expect(
        (
          await pool.query<{ ok: boolean }>(
            "SELECT has_column_privilege('souverain_app', 'routes_passerelle', $1, 'INSERT') AS ok",
            [colonne],
          )
        ).rows[0]?.ok,
        colonne,
      ).toBe(false);
    await proprietaire.query("DELETE FROM routes_passerelle WHERE nom = 'statique.bni'");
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

  it('SEC-10 : une dérogation valable maintient le blocage au niveau 1 dans la configuration générée ; elle se révoque (à now(), jamais au futur), et la révocation est définitive', async () => {
    await plafond(86_400 * 30);
    const dem = await compte(null);
    const demande = await demander(dem);
    const dId = (await approuver(demande, await compte('super_administrateur'))).rows[0]?.id as string;
    const { routes, derogations } = await lireRegistrePasserelle(pool, 'region-b');
    expect(derogations).toHaveLength(1);
    expect(derogations[0]).toMatchObject({ approuveePar: expect.stringMatching(/^sujet-essai-/) as string });
    expect(derogations[0]?.demandeePar).toMatch(/^sujet-essai-/);
    expect(derogations[0]?.demandeePar).not.toBe(derogations[0]?.approuveePar);
    const maintenant = new Date(Date.now() + 1000);
    const c = genererConfiguration(routes, derogations, options(maintenant));
    expect(c.caddyfile).toContain('setvar:tx.blocking_paranoia_level=1"');
    expect(c.niveaux.get('boutique.bni')?.raison).toBe('derogation');
    await expect(pool.query("UPDATE derogations_waf SET valable_jusqu = now() + interval '900 days'")).rejects.toThrow(
      'permission denied',
    );
    // La révocation prend effet maintenant : une date future est refusée ; toute autre est remplacée par l'instant de la base.
    await expect(
      pool.query("UPDATE derogations_waf SET revoquee_le = now() + interval '30 days' WHERE id = $1", [dId]),
    ).rejects.toThrow(/prend effet maintenant/);
    await pool.query("UPDATE derogations_waf SET revoquee_le = '2000-01-01' WHERE id = $1", [dId]);
    const rev = (
      await pool.query<{ revoquee_le: Date }>('SELECT revoquee_le FROM derogations_waf WHERE id = $1', [dId])
    ).rows[0];
    expect(Math.abs((rev?.revoquee_le.getTime() ?? 0) - Date.now())).toBeLessThan(60_000);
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
