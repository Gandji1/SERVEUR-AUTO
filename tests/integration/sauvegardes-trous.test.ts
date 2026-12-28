/**
 * T3-04 — trous de test relevés par les vérificateurs (BAK-06, BAK-03, ADM-01). Valeurs attendues écrites en LITTÉRAL.
 *  - un exercice de restauration ne touche JAMAIS à la donnée d'origine : espace isolé réellement créé puis retiré,
 *    base d'origine inchangée (PostgreSQL 18.6 RÉEL en conteneur, pg_dump/pg_restore et age RÉELS) ;
 *  - le résultat d'un exercice de perte de site ne dit jamais plus que la mesure : `reussi:false` dans le RTO = ECHEC ;
 *  - alerte « aucun exercice n'a jamais tourné » : détectée à 8 jours, pas à 6 jours ;
 *  - restauration d'application complète et enregistrement de la perte de site : droit `sauvegarde.restaurer`
 *    (un opérateur passe, un propriétaire de locataire est refusé 403).
 * NON VÉRIFIÉ : la reconstruction d'un site sur machines vierges (TST-22, matériel).
 */
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ChiffreurAge } from '../../apps/api/src/domaine/sauvegardes-chiffrement.js';
import { sauvegarder, type MoteurSauvegardes, type Sujet } from '../../apps/api/src/domaine/sauvegardes.js';
import {
  alerterManques,
  enregistrerExercicePerteDeSite,
  executerExercice,
  type MoteurExercices,
} from '../../apps/api/src/domaine/sauvegardes-exercices.js';
import {
  sourcePostgresqlVerifiable,
  type SourceVerifiable,
} from '../../apps/api/src/domaine/sauvegardes-restauration.js';
import { executerLocal, type Executeur } from '../../apps/api/src/domaine/sauvegardes-sources.js';
import { ouvrirSession } from '../../apps/api/src/domaine/sessions.js';
import { banc, requete, type Banc } from './api-base.js';
import { creerApplication } from './application-essai.js';
import { baseDeTest } from './base.js';
import { provisionnerCompte } from './comptes-plateforme.js';
import {
  creerApplicationEtat,
  DepotMemoire,
  genererCles,
  octets,
  SourceMemoire,
  SourcesMemoire,
} from './sauvegardes-banc.js';
import { pause, retirer } from './sauvegardes-restauration-banc.js';

const PG = `h18-trous-${String(process.pid)}-pg`;
const verrou = readFileSync(new URL('../../versions.lock', import.meta.url), 'utf8');
const section = /\[postgresql\][^[]*?image = (\S+)\s+empreinte = (\S+)/.exec(verrou);
const IMAGE_PG = `${section?.[1] ?? ''}@${section?.[2] ?? ''}`;
const cles = genererCles();

const pgExec: Executeur = {
  executer: (argv, entree) => executerLocal(['docker', 'exec', '-i', '-e', 'PGUSER=postgres', PG, ...argv], entree),
};
const sql = async (base: string, requete: string): Promise<string> =>
  new TextDecoder().decode(await pgExec.executer(['psql', '-X', '-qAt', '-d', base, '-c', requete])).trim();
const basesIso = async (): Promise<string[]> =>
  (await sql('postgres', "SELECT datname FROM pg_database WHERE datname LIKE 'iso_%'")).split('\n').filter(Boolean);
const empreinte = (): Promise<string> =>
  sql('app_t', "SELECT count(*) || ':' || md5(string_agg(id || '=' || v, ',' ORDER BY id)) FROM t");

describe('BAK-06 — exercices de restauration : base réelle, espace isolé, jamais l’origine', () => {
  let pool: pg.Pool;
  let proprietaire: pg.Pool;
  let fermer: () => Promise<void>;
  let horloge = new Date('2026-03-02T08:00:00Z');
  const alertes: string[] = [];
  const depot = new DepotMemoire();
  const sources = new SourcesMemoire();
  const restaurations: { cible: unknown; isoPendant: string[] }[] = [];
  let sujet: Sujet;
  let sauvegardeId: string;

  const moteur = (): MoteurExercices => ({
    pool,
    depot,
    chiffreur: new ChiffreurAge(),
    destinataire: cles.destinataire,
    identite: () => Promise.resolve(cles.identite),
    sources,
    maintenant: () => horloge,
    alerter: (_niveau, message) => alertes.push(message),
    verifiables: {
      pour: (s) => {
        const v = sources.parSujet.get(s) as SourceVerifiable | undefined;
        if (v === undefined) return Promise.resolve(undefined);
        // Espion : chaque restauration est enregistrée avec sa cible ET les bases isolées existantes à cet instant.
        return Promise.resolve<SourceVerifiable>({
          ...v,
          restaurer: async (e, o, c) => {
            await v.restaurer(e, o, c);
            restaurations.push({ cible: c, isoPendant: await basesIso() });
          },
        });
      },
    },
  });

  beforeAll(async () => {
    ({ pool, proprietaire, fermer } = await baseDeTest());
    retirer(PG);
    execFileSync('docker', [
      'run',
      '-d',
      '--rm',
      '--name',
      PG,
      IMAGE_PG,
      'bash',
      '-c',
      'initdb -D /tmp/d -U postgres --auth=trust --encoding=UTF8 --locale=C >/dev/null && exec postgres -D /tmp/d -c listen_addresses=localhost',
    ]);
    for (let i = 0; i < 60; i++) {
      try {
        await pgExec.executer(['pg_isready', '-h', 'localhost']);
        break;
      } catch {
        await pause(1000);
      }
    }
    const id = await creerApplicationEtat(proprietaire, 'EN_SERVICE');
    sujet = `application:${id}` as Sujet;
    await sql('postgres', 'CREATE DATABASE app_t');
    await sql('app_t', 'CREATE TABLE t (id int PRIMARY KEY, v text)');
    await sql('app_t', "INSERT INTO t SELECT g, 'v-' || g FROM generate_series(1, 50) g");
    const v = sourcePostgresqlVerifiable(pgExec, ['app_t']);
    sources.parSujet.set(sujet, v);
    sauvegardeId = (await sauvegarder(moteur(), sujet, { declencheur: 'manuelle', auteur: 'essai:trous' })).id;
  }, 240_000);
  afterAll(async () => {
    retirer(PG);
    await fermer();
  });

  it('BAK-06 : le système tourne depuis 8 jours sans AUCUN exercice : alerte ; à 6 jours : aucune alerte (seuil d’une semaine)', async () => {
    // Première sauvegarde réussie : 2026-03-02T08:00Z. Aucun exercice n'existe encore dans la base.
    const m = moteur();
    horloge = new Date('2026-03-08T08:00:00Z'); // 6 jours
    expect(await alerterManques(m)).toEqual([]);
    expect(alertes).toEqual([]);
    horloge = new Date('2026-03-10T08:00:00Z'); // 8 jours
    expect(await alerterManques(m)).toEqual(['exercice_manque:jamais_execute:2026-W11']);
    expect(alertes).toHaveLength(1);
    expect(alertes[0]).toMatch(/aucun exercice de restauration n'a jamais tourné/);
    alertes.length = 0;
  });

  it('BAK-06 : un exercice restaure dans un espace isolé réellement créé, jamais sur l’origine, qui reste inchangée ; l’espace est retiré ensuite', async () => {
    // La donnée EN SERVICE évolue après la sauvegarde : une restauration sur l'origine l'écraserait.
    await sql('app_t', "UPDATE t SET v = 'modifie-apres-sauvegarde' WHERE id = 1");
    await sql('app_t', "INSERT INTO t VALUES (1000, 'ajout-apres-sauvegarde')");
    const avant = await empreinte();
    expect(avant).toMatch(/^51:/);
    horloge = new Date('2026-03-11T09:00:00Z');
    restaurations.length = 0;
    const b1 = await executerExercice(moteur(), {
      type: 'echantillon_hebdomadaire',
      periode: '2026-W11',
      sujet,
      sauvegardeId,
    });
    const b2 = await executerExercice(moteur(), {
      type: 'echantillon_hebdomadaire',
      periode: '2026-W12',
      sujet,
      sauvegardeId,
    });
    expect([b1.etat, b2.etat]).toEqual(['REUSSI', 'REUSSI']);
    // Aucune restauration sur l'origine ; chaque exercice a SON espace isolé.
    expect(restaurations).toHaveLength(2);
    const espaces = restaurations.map((r) => {
      const c = r.cible as { lieu: string; espace?: string };
      expect(c.lieu).toBe('isole');
      expect(c.espace).toMatch(/^ex[0-9a-f]{12}$/);
      return c.espace ?? '';
    });
    expect(new Set(espaces).size).toBe(2);
    // L'espace isolé existait réellement pendant la restauration, sous son nom propre.
    restaurations.forEach((r, i) => {
      expect(r.isoPendant).toEqual([`iso_${espaces[i] ?? ''}_app_t`]);
    });
    // La donnée d'origine n'a pas bougé (la modification postérieure à la sauvegarde est toujours là) ; rien ne traîne.
    expect(await empreinte()).toBe(avant);
    expect(await sql('app_t', 'SELECT v FROM t WHERE id = 1')).toBe('modifie-apres-sauvegarde');
    expect(await sql('app_t', 'SELECT count(*) FROM t WHERE id = 1000')).toBe('1');
    expect(await basesIso()).toEqual([]);
  }, 300_000);

  describe('perte de site : l’enregistrement ne dit jamais plus que la mesure', () => {
    const base = (site: string, o: Partial<Parameters<typeof enregistrerExercicePerteDeSite>[1]> = {}) => ({
      site,
      debut: new Date('2026-09-03T08:00:00Z'),
      fin: new Date('2026-09-03T20:00:00Z'), // 12 h
      rtoSecondes: 86_400, // RTO de 24 h : tenu
      preuve: `preuves/exercice-${site}-2026-s2.sig`,
      reussi: true,
      auteur: 'essai:trous',
      ...o,
    });
    const ligne = async (id: string): Promise<{ etat: string; erreur_code: string | null }> =>
      (
        await proprietaire.query<{ etat: string; erreur_code: string | null }>(
          'SELECT etat, erreur_code FROM exercices_restauration WHERE id = $1',
          [id],
        )
      ).rows[0] as never;

    it('BAK-06 : `reussi:false` dans le RTO est un ÉCHEC alerté (EXERCICE_NON_REUSSI) ; `reussi:true` dans le RTO est un succès', async () => {
      alertes.length = 0;
      const m = moteur();
      const non = await enregistrerExercicePerteDeSite(m, base('lille', { reussi: false }));
      expect(non.etat).toBe('ECHEC');
      expect(await ligne(non.id)).toEqual({ etat: 'ECHEC', erreur_code: 'EXERCICE_NON_REUSSI' });
      expect(alertes.filter((a) => /perte du site lille non réussi/.test(a))).toHaveLength(1);
      const oui = await enregistrerExercicePerteDeSite(m, base('nantes'));
      expect(oui.etat).toBe('REUSSI');
      expect(await ligne(oui.id)).toEqual({ etat: 'REUSSI', erreur_code: null });
      expect(alertes.filter((a) => /nantes/.test(a))).toEqual([]);
    });

    it('BAK-06 : hors RTO, même déclaré réussi, c’est un ÉCHEC (RTO_DEPASSE) ; exactement au RTO, c’est tenu', async () => {
      const m = moteur();
      const trop = await enregistrerExercicePerteDeSite(m, base('brest', { rtoSecondes: 43_199 }));
      expect(await ligne(trop.id)).toEqual({ etat: 'ECHEC', erreur_code: 'RTO_DEPASSE' });
      const juste = await enregistrerExercicePerteDeSite(m, base('metz', { rtoSecondes: 43_200 }));
      expect(await ligne(juste.id)).toEqual({ etat: 'REUSSI', erreur_code: null });
    });
  });
});

describe('BAK-03 BAK-06 ADM-01 — restauration d’application et perte de site : droit sauvegarde.restaurer', () => {
  let b: Banc;
  const cles2 = genererCles();
  const depot = new DepotMemoire();
  const sources = new SourcesMemoire();
  const ORIGINE = 'https://admin.souverain.invalid';
  let moteur: MoteurSauvegardes;

  beforeAll(async () => {
    b = await banc({
      config: {
        connexion: { issuer: `${ORIGINE}/realms/p`, client: 'panneau', redirection: `${ORIGINE}/r`, origine: ORIGINE },
      },
    });
    moteur = {
      pool: b.pool,
      depot,
      chiffreur: new ChiffreurAge(),
      destinataire: cles2.destinataire,
      identite: () => Promise.resolve(cles2.identite),
      sources,
    };
    (b.config as { sauvegardes?: MoteurSauvegardes }).sauvegardes = moteur;
  }, 180_000);
  afterAll(async () => b.fermer(), 60_000);

  const temoin = async (roles: readonly string[]): Promise<{ entetes: Record<string, string> }> => {
    const sujet = `pf-${randomBytes(5).toString('hex')}`;
    const id = await provisionnerCompte(b.pool, sujet, roles);
    const t = await ouvrirSession(b.pool, id, sujet, '127.0.0.1', undefined, new Date());
    return { entetes: { cookie: `__Host-souverain-session=${t}`, origin: ORIGINE } };
  };
  /** Session du panneau portée par le PROPRIÉTAIRE d'un locataire (compte du realm des locataires, jamais de la plateforme). */
  const temoinProprietaire = async (l: { utilisateurId: string }): Promise<{ entetes: Record<string, string> }> => {
    const u = await b.proprietaire.query<{ sujet_oidc: string }>('SELECT sujet_oidc FROM utilisateurs WHERE id = $1', [
      l.utilisateurId,
    ]);
    const t = await ouvrirSession(
      b.pool,
      l.utilisateurId,
      u.rows[0]?.sujet_oidc ?? '',
      '127.0.0.1',
      undefined,
      new Date(),
    );
    return { entetes: { cookie: `__Host-souverain-session=${t}`, origin: ORIGINE } };
  };
  const urlRestaurer = (app: string, sauv: string): string =>
    `/api/v1/applications/${app}/backups/${sauv}/actions/restaurer`;
  const PERTE = '/api/v1/exercices/perte-de-site';
  const corpsPerte = (site: string): Record<string, unknown> => ({
    site,
    debut: '2026-09-03T08:00:00Z',
    fin: '2026-09-03T20:00:00Z',
    rtoSecondes: 86_400,
    preuve: `preuves/exercice-${site}-2026-s2.sig`,
    reussi: true,
  });

  it('BAK-03 ADM-01 : restauration d’application complète : un opérateur passe (200, conforme) ; un propriétaire de locataire (session du panneau) est refusé 403, un support aussi (droit nommé), sans restauration', async () => {
    const l = await b.locataire();
    const app = await creerApplication(b, l);
    const source = new SourceMemoire(new Map([['base_a', octets('contenu-A')]]));
    const verifiable: SourceVerifiable = {
      lister: () => source.lister(),
      exporter: (e) => source.exporter(e),
      restaurer: (e, o, c) => source.restaurer(e, o, c),
      verifier: (e) => Promise.resolve({ element: e.nom, conforme: true, detail: 'identique' }),
    };
    sources.parSujet.set(`application:${app.id}`, verifiable);
    const sauv = (
      await sauvegarder(moteur, `application:${app.id}`, { declencheur: 'manuelle', auteur: 'essai:trous' })
    ).id;
    const corps = { application: true, cible: { lieu: 'isole', espace: 'essai18' } };

    const proprio = await requete(b.serveur, 'POST', urlRestaurer(app.id, sauv), {
      ...(await temoinProprietaire(l)),
      corps,
    });
    expect(proprio.statut, JSON.stringify(proprio.corps)).toBe(403);
    expect(source.restaurations).toHaveLength(0);
    // Un support est refusé par le DROIT lui-même : le message nomme l'action exigée.
    const support = await requete(b.serveur, 'POST', urlRestaurer(app.id, sauv), {
      ...(await temoin(['support'])),
      corps,
    });
    expect(support.statut, JSON.stringify(support.corps)).toBe(403);
    expect(support.corps['code']).toBe('FORBIDDEN');
    expect(JSON.stringify(support.corps)).toContain('droit requis : sauvegarde.restaurer');
    expect(source.restaurations).toHaveLength(0);

    const op = await requete(b.serveur, 'POST', urlRestaurer(app.id, sauv), {
      ...(await temoin(['operateur'])),
      corps,
    });
    expect(op.statut, JSON.stringify(op.corps)).toBe(200);
    expect(op.corps).toMatchObject({ restaures: ['base_a'], conforme: true });
    expect(source.restaurations).toHaveLength(1);
    expect(source.restaurations[0]).toMatchObject({ nom: 'base_a', cible: { lieu: 'isole', espace: 'essai18' } });
  });

  it('BAK-06 ADM-01 : enregistrement de la perte de site : un opérateur passe (200) ; un propriétaire de locataire est refusé 403, un support aussi (droit nommé) ; un jeton de locataire n’est pas admis', async () => {
    const l = await b.locataire();
    const proprio = await requete(b.serveur, 'POST', PERTE, {
      ...(await temoinProprietaire(l)),
      corps: corpsPerte('toulouse'),
    });
    expect(proprio.statut, JSON.stringify(proprio.corps)).toBe(403);
    const support = await requete(b.serveur, 'POST', PERTE, {
      ...(await temoin(['support'])),
      corps: corpsPerte('toulouse'),
    });
    expect(support.statut, JSON.stringify(support.corps)).toBe(403);
    expect(support.corps['code']).toBe('FORBIDDEN');
    expect(JSON.stringify(support.corps)).toContain('droit requis : sauvegarde.restaurer');
    const jeton = await requete(b.serveur, 'POST', PERTE, { jeton: l.jeton, corps: corpsPerte('toulouse') });
    expect(jeton.statut).toBe(401);
    expect((await b.pool.query("SELECT 1 FROM exercices_restauration WHERE sujet = 'site:toulouse'")).rowCount).toBe(0);

    const op = await requete(b.serveur, 'POST', PERTE, {
      ...(await temoin(['operateur'])),
      corps: corpsPerte('toulouse'),
    });
    expect(op.statut, JSON.stringify(op.corps)).toBe(200);
    expect(op.corps).toMatchObject({ etat: 'REUSSI' });
    expect(
      (await b.pool.query("SELECT 1 FROM exercices_restauration WHERE sujet = 'site:toulouse' AND etat = 'REUSSI'"))
        .rowCount,
    ).toBe(1);
  });
});
