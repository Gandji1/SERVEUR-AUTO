/**
 * APP-03, APP-05, APP-06, APP-09 — construction d'une image depuis un paquet de sources (BuildKit sans privilèges, rien d'autre)
 * et import d'une base : enveloppe d'isolation du Job (aucun secret), constructeur absent refusé, avancement idempotent,
 * échec, publication, et paire (code, base) de l'import. PostgreSQL réel ; la grappe et le registre sont simulés.
 */
import { createHash, randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { AnalyseurFlux } from '../../apps/api/src/domaine/analyse-flux.js';
import {
  avancerConstruction,
  configBuildkitDeLEnvironnement,
  etiquettePaquet,
  objetJobBuildkit,
  type ConfigBuildkit,
  type PorteConstructionSources,
} from '../../apps/api/src/domaine/construction-sources.js';
import {
  demanderDepotSources,
  finaliserDepotSources,
  verifierDepotSources,
  type PorteDepots,
} from '../../apps/api/src/domaine/depots-sources.js';
import {
  appliquerBase,
  configImportBaseDeLEnvironnement,
  objetJobImportBase,
  type PorteImportBase,
} from '../../apps/api/src/domaine/import-base.js';
import type { EtatJob, PorteJobs } from '../../apps/api/src/domaine/migration-application.js';
import { REGLAGES_DEPOT_DEFAUT } from '../../apps/api/src/domaine/limites-depot.js';
import { creerOrganisation } from '../../apps/api/src/domaine/organisations.js';
import { activerPaire, ouvrirPaire, paireActive } from '../../apps/api/src/domaine/paire-code-base.js';
import type { ObjetKube } from '../../apps/api/src/domaine/deploiement.js';
import { transaction } from '../../apps/api/src/donnees/base.js';
import { enregistrerEvenement } from '../../apps/api/src/donnees/evenements.js';
import { reserver } from '../../apps/api/src/domaine/noms.js';
import { baseDeTest } from '../integration/base.js';
import { tar, tgz } from './outils-paquet.js';
import { StockageMemoire } from './outils-stockage.js';

const PART = 5 * 1024 * 1024;
const D = `sha256:${'d'.repeat(64)}`;
const IMAGE_BK = `docker.io/moby/buildkit@sha256:${'b'.repeat(64)}`;
const REG = 'registre.interne:5000';
const ctx = { auteur: 'essai:h44', correlation: 'c' };
const T0 = new Date('2026-12-29T10:00:00Z');
const config: ConfigBuildkit = {
  image: IMAGE_BK,
  espace: 'construction-sources',
  compte: 'constructeur',
  delaiS: 600,
  memoire: '2Gi',
  processeur: '2',
  disque: '10Gi',
};
let b: Awaited<ReturnType<typeof baseDeTest>>;
let st: StockageMemoire;
let org = '';
let identifiant = '';
beforeAll(async () => {
  b = await baseDeTest();
  st = new StockageMemoire();
  identifiant = `org-${randomBytes(4).toString('hex')}`;
  org = await transaction(b.pool, (c) => creerOrganisation(c, ctx, identifiant, identifiant));
}, 120_000);
afterAll(async () => {
  await b.fermer();
});
const saine: AnalyseurFlux = {
  ouvrir: () => ({
    ecrire: () => Promise.resolve(),
    terminer: () => Promise.resolve({ etat: 'sain' as const }),
    annuler: () => undefined,
  }),
};
const porte = (): PorteDepots => ({
  stockage: st,
  reglages: { ...REGLAGES_DEPOT_DEFAUT, partOctets: PART },
  analyseur: saine,
});

class JobsSimules implements PorteJobs {
  readonly crees: ObjetKube[] = [];
  etat: EtatJob | undefined;
  raison: string | undefined;
  lire(): Promise<{ etat: EtatJob; raison?: string } | undefined> {
    if (this.crees.length === 0) return Promise.resolve(undefined);
    return Promise.resolve(
      this.etat === undefined
        ? undefined
        : { etat: this.etat, ...(this.raison !== undefined ? { raison: this.raison } : {}) },
    );
  }
  creer(o: ObjetKube): Promise<void> {
    this.crees.push(o);
    this.etat = 'en-cours';
    return Promise.resolve();
  }
}

/** Dépose, vérifie et rend un dépôt de code ou de base (VERIFIE). */
async function deposer(nature: 'code' | 'base', format: string, contenu: Buffer): Promise<string> {
  const sha = createHash('sha256').update(contenu).digest('hex');
  const d = await transaction(b.pool, (c) =>
    demanderDepotSources(c, ctx, porte(), {
      organisationId: org,
      nature,
      format: format as 'tar.gz',
      sha256: sha,
      taille: contenu.length,
      maintenant: T0,
      quotaOctets: 2 ** 40,
    }),
  );
  const up =
    (await b.pool.query<{ upload_id: string }>('SELECT upload_id FROM depots_sources WHERE id = $1', [d.id])).rows[0]
      ?.upload_id ?? '';
  st.deposerTout(up, contenu, PART);
  await finaliserDepotSources(b.pool, porte(), ctx, org, d.id, T0);
  await verifierDepotSources(b.pool, porte(), ctx, org, d.id, T0);
  return d.id;
}
const paquetAvecDockerfile = (): Buffer =>
  tgz(
    tar([
      { nom: 'Dockerfile', donnees: Buffer.from(`FROM scratch\n# ${randomBytes(6).toString('hex')}\n`) },
      { nom: 'app.txt', donnees: Buffer.from('x') },
    ]),
  );
const paquetSansDockerfile = (): Buffer =>
  tgz(tar([{ nom: 'index.php', donnees: Buffer.from(`<?php echo "${randomBytes(6).toString('hex')}";`) }]));

const demandeConstruction = {
  identifiantOrganisation: 'acme',
  depotImage: 'acme/app',
  sha256: 'a'.repeat(64),
  format: 'tar.gz' as const,
  racine: '',
  dockerfile: 'Dockerfile',
  urlSource: 'http://garage/q/sources/x?X-Amz-Signature=abc',
  tentative: 1,
};

describe('APP-05 — enveloppe d’isolation du Job BuildKit', () => {
  const job = objetJobBuildkit(demandeConstruction, config, REG);
  const texte = JSON.stringify(job);
  const pod = (job['spec'] as { template: { spec: Record<string, unknown> } }).template.spec;
  const conteneur = (pod['containers'] as Record<string, unknown>[])[0] as Record<string, unknown>;

  it('APP-05 : AUCUN secret — ni envFrom, ni secretKeyRef, ni volume de secret, ni jeton de compte de service', () => {
    expect(conteneur['envFrom']).toBeUndefined();
    expect(texte).not.toMatch(/secretKeyRef|secretRef|"secret":|projected/i);
    expect(pod['automountServiceAccountToken']).toBe(false);
    const noms = (conteneur['env'] as { name: string }[]).map((e) => e.name);
    expect(noms.filter((n) => /SECRET|TOKEN|PASSWORD|PASSWD|CLE|KEY/i.test(n))).toEqual([]);
  });
  it('APP-05 : image du constructeur par empreinte, jamais privilégié, limites posées, gVisor sauf banc', () => {
    expect(conteneur['image']).toBe(IMAGE_BK);
    const sc = conteneur['securityContext'] as { privileged: boolean; capabilities: { drop: string[]; add: string[] } };
    expect(sc.privileged).toBe(false);
    expect(sc.capabilities.drop).toEqual(['ALL']);
    expect(sc.capabilities.add.sort()).toEqual(['SETGID', 'SETUID']);
    expect(pod['runtimeClassName']).toBe('gvisor');
    expect(objetJobBuildkit(demandeConstruction, config, REG, { bancSansGvisor: true })['spec']).not.toMatchObject({
      template: { spec: { runtimeClassName: 'gvisor' } },
    });
    expect(conteneur['resources']).toMatchObject({ limits: { cpu: '2', memory: '2Gi', 'ephemeral-storage': '10Gi' } });
    expect(job['spec']).toMatchObject({ backoffLimit: 0, activeDeadlineSeconds: 600 });
  });
  it('APP-05 : une image de constructeur sans empreinte est refusée', () => {
    expect(() =>
      objetJobBuildkit(demandeConstruction, { ...config, image: 'docker.io/moby/buildkit:rootless' }, REG),
    ).toThrow(/empreinte/);
    expect(() =>
      configBuildkitDeLEnvironnement({ SOUVERAIN_BUILDKIT_IMAGE: 'docker.io/moby/buildkit:rootless' }),
    ).toThrow(/empreinte/);
  });
  it('APP-05 : sans SOUVERAIN_BUILDKIT_IMAGE, le constructeur n’est pas configuré (aucune valeur par défaut)', () => {
    expect(configBuildkitDeLEnvironnement({})).toBeUndefined();
    expect(configBuildkitDeLEnvironnement({ SOUVERAIN_BUILDKIT_IMAGE: IMAGE_BK })).toMatchObject({
      image: IMAGE_BK,
      espace: 'construction-sources',
    });
  });
  it('APP-03 : l’image construite est dans le dépôt de l’organisation, jamais celui d’un autre', () => {
    expect(() => objetJobBuildkit({ ...demandeConstruction, depotImage: 'autre/app' }, config, REG)).toThrow(
      /dépôt de l’organisation/,
    );
    expect(() => objetJobBuildkit({ ...demandeConstruction, depotImage: 'acme/../x' }, config, REG)).toThrow();
  });
  it('APP-09 : un modèle technique inconnu est refusé ; node et php ont un gabarit', () => {
    const { dockerfile, ...sans } = demandeConstruction;
    expect(dockerfile).toBe('Dockerfile');
    expect(() => objetJobBuildkit({ ...sans, modele: 'cobol' }, config, REG)).toThrow(/modèle technique inconnu/);
    expect(JSON.stringify(objetJobBuildkit({ ...sans, modele: 'php' }, config, REG))).toContain('php:8.4-cli');
  });
});

describe('APP-05 — avancement de la construction (Job simulé, registre simulé)', () => {
  const registre = (present: boolean): PorteConstructionSources['registre'] => ({
    manifeste: () =>
      Promise.resolve(present ? Buffer.from(JSON.stringify({ schemaVersion: 2, layers: [] })) : undefined),
  });
  const pc = (jobs: PorteJobs, present = true): PorteConstructionSources => ({
    config,
    jobs,
    registre: registre(present),
    registreInterne: REG,
  });
  const avancer = (id: string, p: PorteConstructionSources | undefined, o: Record<string, unknown> = {}) =>
    avancerConstruction(b.pool, porte(), p, ctx, { organisationId: org, id, maintenant: T0, auteur: 'essai', ...o });

  it('APP-05 : constructeur non configuré — 501 « version à figer par le MOA »', async () => {
    const id = await deposer('code', 'tar.gz', paquetAvecDockerfile());
    await expect(avancer(id, undefined)).rejects.toMatchObject({
      code: 'BUILDER_NOT_CONFIGURED',
      statut: 501,
      message: expect.stringMatching(/figer par le MOA/) as string,
    });
  });
  it('APP-05 : un dépôt non vérifié ne se construit pas', async () => {
    const x = paquetAvecDockerfile();
    const sha = createHash('sha256').update(x).digest('hex');
    const d = await transaction(b.pool, (c) =>
      demanderDepotSources(c, ctx, porte(), {
        organisationId: org,
        nature: 'code',
        format: 'tar.gz',
        sha256: sha,
        taille: x.length,
        maintenant: T0,
        quotaOctets: 2 ** 40,
      }),
    );
    await expect(avancer(d.id, pc(new JobsSimules()))).rejects.toMatchObject({ code: 'SOURCE_NOT_VERIFIED' });
  });
  it('APP-05 : un dépôt de base ne se construit pas', async () => {
    const id = await deposer('base', 'sql', Buffer.from('CREATE TABLE t (a int);\n'));
    await expect(avancer(id, pc(new JobsSimules()))).rejects.toMatchObject({ code: 'SOURCE_NOT_CODE' });
  });
  it('APP-09 : ni Dockerfile ni modèle — refus clair ; avec un modèle, le Job part', async () => {
    const id = await deposer('code', 'tar.gz', paquetSansDockerfile());
    const jobs = new JobsSimules();
    await expect(avancer(id, pc(jobs))).rejects.toMatchObject({ code: 'BUILD_NO_DOCKERFILE' });
    expect(jobs.crees).toHaveLength(0);
    expect((await avancer(id, pc(jobs), { modele: 'php' })).etat).toBe('EN_COURS');
  });
  it('APP-05, INV-07 : Job créé UNE fois, rejouer l’étape ne crée pas de second Job', async () => {
    const id = await deposer('code', 'tar.gz', paquetAvecDockerfile());
    const jobs = new JobsSimules();
    expect((await avancer(id, pc(jobs))).etat).toBe('EN_COURS');
    expect((await avancer(id, pc(jobs))).etat).toBe('EN_COURS');
    expect(jobs.crees).toHaveLength(1);
  });
  it('APP-05 : un Job en échec refuse (BUILD_FAILED), sans image, et ne se relance pas seul', async () => {
    const id = await deposer('code', 'tar.gz', paquetAvecDockerfile());
    const jobs = new JobsSimules();
    await avancer(id, pc(jobs));
    jobs.etat = 'echec';
    jobs.raison = 'étape RUN en erreur';
    await expect(avancer(id, pc(jobs))).rejects.toMatchObject({
      code: 'BUILD_FAILED',
      message: expect.stringMatching(/étape RUN/) as string,
    });
    expect(jobs.crees).toHaveLength(1);
  });
  it('APP-05 : un Job réussi sans image dans le registre est refusé', async () => {
    const id = await deposer('code', 'tar.gz', paquetAvecDockerfile());
    const jobs = new JobsSimules();
    await avancer(id, pc(jobs, false));
    jobs.etat = 'reussi';
    await expect(avancer(id, pc(jobs, false))).rejects.toMatchObject({ code: 'BUILD_NO_IMAGE' });
  });
  it('APP-05 : Job réussi sans clé de publication — « A_PUBLIER » avec la commande de l’opérateur ; clé présente et image publiée — PRETE, par empreinte', async () => {
    const id = await deposer('code', 'tar.gz', paquetAvecDockerfile());
    const jobs = new JobsSimules();
    await avancer(id, pc(jobs));
    jobs.etat = 'reussi';
    const r = await avancer(id, pc(jobs));
    expect(r.etat).toBe('A_PUBLIER');
    expect(r.commande).toContain('publier-image.js');
    expect(r.image?.reference).toMatch(new RegExp(`^${REG}/${identifiant}/app@sha256:[0-9a-f]{64}$`));
    // L'opérateur publie (analyse, signature) : on simule le journal des publications.
    await b.pool.query(
      `INSERT INTO images_publiees (organisation_id, depot, empreinte, sbom_sha256, resultat_analyse, cle_signature, publie_par)
       VALUES ($1, $2, $3, $4, '{"composants":0}', $5, 'essai')`,
      [org, r.image?.depot, r.image?.empreinte, 'e'.repeat(64), 'f'.repeat(64)],
    );
    const fini = await avancer(id, pc(jobs));
    expect(fini.etat).toBe('PRETE');
    expect(fini.depot.image).toEqual({ depot: r.image?.depot, empreinte: r.image?.empreinte });
    expect(etiquettePaquet('abc')).toBe('src-abc');
    // Rejouer : rien ne repart.
    expect((await avancer(id, pc(jobs))).etat).toBe('PRETE');
    expect(jobs.crees).toHaveLength(1);
  });
});

describe('APP-06, BAK-02 — import d’une base : paire (code inchangé, nouveau schéma)', () => {
  const DB = { image: `docker.io/library/postgres@sha256:${'c'.repeat(64)}` };
  const cfg = configImportBaseDeLEnvironnement({ SOUVERAIN_IMPORT_BASE_IMAGE_POSTGRESQL: DB.image }) as NonNullable<
    ReturnType<typeof configImportBaseDeLEnvironnement>
  >;
  async function application(moteur = 'postgresql'): Promise<{ id: string; technique: string }> {
    const technique = `app-${randomBytes(4).toString('hex')}`;
    const id = await transaction(b.pool, async (c) => {
      const ident = `essai-${randomBytes(4).toString('hex')}`;
      const u = await c.query<{ id: string }>(
        "INSERT INTO utilisateurs (sujet_oidc, realm) VALUES ($1, 'plateforme') RETURNING id",
        [ident],
      );
      const uid = u.rows[0]?.id ?? '';
      await enregistrerEvenement(c, {
        agregatType: 'utilisateur',
        agregatId: uid,
        version: 1,
        type: 'utilisateur.cree',
        donnees: {},
        correlation: ident,
      });
      const e = await c.query<{ id: string }>('INSERT INTO extensions (nom, cree_par) VALUES ($1, $2) RETURNING id', [
        `x${randomBytes(4).toString('hex')}`,
        uid,
      ]);
      const eid = e.rows[0]?.id ?? '';
      await enregistrerEvenement(c, {
        agregatType: 'extension',
        agregatId: eid,
        version: 1,
        type: 'extension.creee',
        donnees: {},
        correlation: ident,
      });
      const nom = await reserver(c, ctx, `m${randomBytes(4).toString('hex')}`, eid);
      const r = await c.query<{ id: string }>(
        `INSERT INTO applications (organisation_id, nom_id, identifiant_technique, nom, domaine, classe, manifeste)
         VALUES ($1, $2, $3, 'a', 'a.b', 'bronze', $4) RETURNING id`,
        [org, nom.id, technique, JSON.stringify({ spec: { services: { database: { engine: moteur } } } })],
      );
      const aid = r.rows[0]?.id ?? '';
      await enregistrerEvenement(c, {
        agregatType: 'application',
        agregatId: aid,
        version: 1,
        type: 'application.brouillon',
        donnees: {},
        correlation: ident,
        organisationId: org,
      });
      return aid;
    });
    return { id, technique };
  }
  const monde = (sondeOk = true) => {
    const jobs = new JobsSimules();
    const m = { sauvegardes: 0, restaurations: [] as string[], jobs };
    const pi: PorteImportBase = {
      config: cfg,
      jobs,
      pasMs: 1,
      options: { bancSansGvisor: true },
      donnees: {
        sauvegarder: () => {
          m.sauvegardes += 1;
          return Promise.resolve({ id: '0192f3a0-0000-7000-8000-0000000000aa' });
        },
        restaurer: (_t, s) => {
          m.restaurations.push(s);
          return Promise.resolve();
        },
      },
      sonde: () => Promise.resolve(sondeOk),
    };
    return { m, pi };
  };
  const reussir = (jobs: JobsSimules) => {
    const t = setInterval(() => {
      if (jobs.crees.length > 0) jobs.etat = jobs.raison === 'ko' ? 'echec' : 'reussi';
    }, 2);
    return () => {
      clearInterval(t);
    };
  };
  const appliquer = (id: string, app: string, pi: PorteImportBase | undefined) =>
    appliquerBase(b.pool, porte(), pi, ctx, { organisationId: org, id, applicationId: app, maintenant: T0 });
  async function avecCode(app: { id: string }): Promise<void> {
    const p = await ouvrirPaire(b.pool, { organisationId: org, applicationId: app.id }, { code: D, schema: '0001' });
    await activerPaire(b.pool, { applicationId: app.id }, p.id);
  }

  it('APP-06 : outils non figés — 501 « version à figer par le MOA » ; Job sans image de moteur refusé', async () => {
    const a = await application();
    const id = await deposer('base', 'sql', Buffer.from(`SELECT ${String(Math.random())};\n`));
    await expect(appliquer(id, a.id, undefined)).rejects.toMatchObject({
      code: 'BASE_IMPORT_NOT_CONFIGURED',
      statut: 501,
    });
    expect(() => objetJobImportBase(a.technique, 'mariadb', 'sql', 'a'.repeat(64), 'http://x', cfg)).toThrow(
      /figer par le MOA/,
    );
    expect(configImportBaseDeLEnvironnement({})).toBeUndefined();
  });
  it('APP-06 : la base ne change que SOUS un code en service — jamais de base orpheline', async () => {
    const a = await application();
    const id = await deposer('base', 'sql', Buffer.from(`SELECT ${String(Math.random())};\n`));
    await expect(appliquer(id, a.id, monde().pi)).rejects.toMatchObject({ code: 'NO_ACTIVE_CODE' });
  });
  it('APP-06 : sauvegarde avant import, Job isolé, nouvelle paire ACTIVE du MÊME code, dépôt LIE ; rejouer ne relance rien', async () => {
    const a = await application();
    await avecCode(a);
    const id = await deposer('base', 'sql', Buffer.from(`INSERT INTO t VALUES (${String(Math.random())});\n`));
    const w = monde();
    const stop = reussir(w.m.jobs);
    const r = await appliquer(id, a.id, w.pi);
    stop();
    expect(r).toMatchObject({ paire: 2, dejaAppliquee: false, depot: { etat: 'LIE' } });
    expect(w.m.sauvegardes).toBe(1);
    expect(w.m.jobs.crees).toHaveLength(1);
    const job = JSON.stringify(w.m.jobs.crees[0]);
    expect(job).toContain('"secretRef":{"name":"services","optional":true}');
    expect(job).toContain('--single-transaction');
    expect(job).not.toMatch(/PGPASSWORD=|MYSQL_PWD=[^$]/);
    const active = await paireActive(b.pool, { applicationId: a.id });
    expect(active).toMatchObject({ code: D, numero: 2 });
    expect(active?.schema).toMatch(/^import:[0-9a-f]{64}$/);
    const encore = await appliquer(id, a.id, w.pi);
    expect(encore.dejaAppliquee).toBe(true);
    expect(w.m.jobs.crees).toHaveLength(1);
  });
  it('APP-06 : sonde en échec après l’import — la base revient à la sauvegarde, la paire précédente reste en service', async () => {
    const a = await application();
    await avecCode(a);
    const id = await deposer('base', 'sql', Buffer.from(`SELECT ${String(Math.random())};\n`));
    const w = monde(false);
    const stop = reussir(w.m.jobs);
    await expect(appliquer(id, a.id, w.pi)).rejects.toMatchObject({ code: 'HEALTH_FAILED' });
    stop();
    expect(w.m.restaurations).toEqual(['0192f3a0-0000-7000-8000-0000000000aa']);
    expect(await paireActive(b.pool, { applicationId: a.id })).toMatchObject({ numero: 1, schema: '0001' });
  });
  it('APP-06 : import en échec — la paire précédente reste en service, sans restauration (une seule transaction)', async () => {
    const a = await application();
    await avecCode(a);
    const id = await deposer('base', 'sql', Buffer.from(`SELECT ${String(Math.random())};\n`));
    const w = monde();
    w.m.jobs.raison = 'ko';
    const stop = reussir(w.m.jobs);
    await expect(appliquer(id, a.id, w.pi)).rejects.toMatchObject({ code: 'MIGRATION_FAILED' });
    stop();
    expect(w.m.restaurations).toEqual([]);
    expect((await paireActive(b.pool, { applicationId: a.id }))?.numero).toBe(1);
  });
  it('APP-06 : MariaDB refuse un vidage binaire ; une application sans base déclarée est refusée', async () => {
    const m = await application('mariadb');
    await avecCode(m);
    const sans = await application('aucun');
    const id = await deposer('base', 'sql', Buffer.from(`SELECT ${String(Math.random())};\n`));
    await expect(appliquer(id, sans.id, monde().pi)).rejects.toMatchObject({ code: 'BASE_REFUSED' });
    const dump = await deposer('base', 'dump', Buffer.concat([Buffer.from('PGDMP'), randomBytes(200)]));
    await expect(appliquer(dump, m.id, monde().pi)).rejects.toMatchObject({ code: 'BASE_REFUSED' });
  });
});
