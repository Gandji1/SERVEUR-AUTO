/**
 * APP-03, APP-05, SEC-11, APP-14 — source Git : validation, Job de construction isolé (enveloppe prouvée), analyse puis
 * signature de l'image construite, correspondance commit → empreinte, résolution d'une source `git` en image par le moteur.
 * Registre : le vrai Zot ; SBOM : le vrai syft ; base : PostgreSQL réelle ; docker construit l'image « construite par le Job ».
 * NON VÉRIFIÉ : le CONSTRUCTEUR lui-même (BuildKit, Kaniko… : composant non fixé, ENG-11) — ici, le Job est SIMULÉ par un
 * double qui pousse une image au Zot à l'étiquette du commit ; l'exécution du Job sur une grappe est dans
 * tests/grappe/construction-git.test.ts (enveloppe d'isolation, avec un processus neutre) ; Forgejo réel ; l'analyse réelle
 * d'osv-scanner (réseau) ; l'exécution sous gVisor.
 */
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse } from 'yaml';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { demanderCreation, demanderMiseAJour, type Moteur } from '../../apps/api/src/domaine/applications.js';
import { sbomSyft, type ChaineConstruction } from '../../apps/api/src/domaine/construction.js';
import {
  construireDepuisGit,
  constructionsEnBase,
  etiquetteCommit,
  lireSourceGit,
  nomJobConstruction,
  objetJobConstruction,
  type ConfigConstruction,
  type ConfigConstructeur,
} from '../../apps/api/src/domaine/construction-git.js';
import { ErreurMetier } from '../../apps/api/src/domaine/erreurs.js';
import type { ObjetKube } from '../../apps/api/src/domaine/deploiement.js';
import type { PorteJobs } from '../../apps/api/src/domaine/migration-application.js';
import { signataireCle } from '../../apps/api/src/domaine/publication-image.js';
import { verifierSignatureImage } from '../../apps/api/src/domaine/signature-image.js';
import { transaction } from '../../apps/api/src/donnees/base.js';
import { enregistrerEvenement } from '../../apps/api/src/donnees/evenements.js';
import { registreHttpEcriture } from '../../apps/api/src/infra/registre-oci-ecriture.js';
import { lireArguments, lireConstructeur } from '../../apps/api/src/outils/construire-depuis-git.js';
import type { Manifeste } from '../../contracts/src/manifeste.js';
import { banc, type Banc, type Locataire } from './api-base.js';
import { attendreZot, cleEphemere, construireEtPousser, demarrerZot, type ZotEssai } from './outils/registre-essai.js';

const RACINE = new URL('../../', import.meta.url).pathname;
const COMMIT = 'a'.repeat(39) + '1';
const COMMIT2 = 'b'.repeat(39) + '2';
const D = `sha256:${'c'.repeat(64)}`;
let api: Banc;
let zot: ZotEssai;
let loc: Locataire;
let autre: Locataire;
let org = '';
let extension = '';
const publication = cleEphemere();
const signataire = signataireCle(publication.privee.export({ type: 'pkcs8', format: 'pem' }));
const ctx = () => ({ auteur: 'essai:h39', correlation: randomBytes(16).toString('hex') });
const code = async (p: Promise<unknown>): Promise<string> =>
  p.then(
    () => 'accepte',
    (e: unknown) => (e instanceof ErreurMetier ? e.code : String(e)),
  );
const codeSync = (f: () => unknown): string => {
  try {
    f();
    return 'accepte';
  } catch (e) {
    return e instanceof ErreurMetier ? e.code : String(e);
  }
};

const CONSTRUCTEUR: ConfigConstructeur = {
  image: `registre.interne:5000/plateforme/constructeur@${D}`,
  commande: ['/usr/bin/constructeur', '--rootless'],
  espace: 'construction',
  compte: 'construction',
  urlGit: 'http://forgejo.interne:3000/',
  delaiS: 900,
  memoire: '4Gi',
  processeur: '2',
  disque: '10Gi',
};

/** Double du plan Kubernetes : « construit » en poussant l'image au Zot quand le Job est créé. */
function jobsSimules(
  comportement: 'ok' | 'echec' | 'sans-image' = 'ok',
): PorteJobs & { crees: number; noms: string[] } {
  const etats = new Map<string, 'reussi' | 'echec'>();
  const j = {
    crees: 0,
    noms: [] as string[],
    lire: (_e: string, nom: string) => {
      const e = etats.get(nom);
      return Promise.resolve(
        e === undefined
          ? undefined
          : e === 'reussi'
            ? { etat: 'reussi' as const }
            : { etat: 'echec' as const, raison: 'BackoffLimitExceeded' },
      );
    },
    creer: (job: ObjetKube) => {
      j.crees++;
      j.noms.push(job.metadata.name);
      const gabarit = job['spec'] as {
        template: { spec: { containers: { env: { name: string; value: string }[] }[] } };
      };
      const env = Object.fromEntries(gabarit.template.spec.containers[0]?.env.map((v) => [v.name, v.value]) ?? []);
      if (comportement === 'ok') {
        const cible = env['SOUVERAIN_IMAGE_CIBLE'] ?? '';
        const [, depot = '', etiquette = ''] = /^[^/]+\/(.+):(.+)$/.exec(cible) ?? [];
        // Le « constructeur » : une image dont le contenu dépend du commit, poussée à l'étiquette demandée.
        const dockerfile = `FROM mirror.gcr.io/library/busybox:1.37.0\nLABEL commit=${env['SOUVERAIN_GIT_COMMIT'] ?? ''}\nUSER 65532\nCMD ["sleep","3600"]\n`;
        construireEtPousser(zot, depot, etiquette, dockerfile);
      }
      etats.set(job.metadata.name, comportement === 'echec' ? 'echec' : 'reussi');
      return Promise.resolve();
    },
  };
  return j;
}

const chaine = (): ChaineConstruction => ({
  registre: registreHttpEcriture(`http://${zot.adresse}`),
  adresseRegistre: zot.adresse,
  cles: [{ pem: signataire.clePublique }],
  sbom: sbomSyft(join(RACINE, '.outils/bin/syft'), true),
  analyse: { analyser: () => Promise.resolve({ outil: 'injecte', failles: [] }) },
});
const config = (jobs: PorteJobs): ConfigConstruction => ({
  pool: api.pool,
  jobs,
  constructeur: CONSTRUCTEUR,
  publication: {
    registre: registreHttpEcriture(`http://${zot.adresse}`),
    chaine: { adresseRegistre: zot.adresse, sbom: chaine().sbom, analyse: chaine().analyse },
    signataire,
    registreInterne: zot.adresse,
  },
  options: { bancSansGvisor: true },
  pasMs: 10,
});
const moteur = (
  avecResolveur: boolean,
): Pick<Moteur, 'quotas' | 'registreInterne' | 'statique' | 'archives' | 'constructions'> => ({
  quotas: { memoireOctets: 2 ** 40, processeurMillicoeurs: 10 ** 6, disqueOctets: 2 ** 50 },
  registreInterne: zot.adresse,
  ...(avecResolveur ? { constructions: constructionsEnBase(api.pool) } : {}),
});
const manifeste = (commit: string, nom = `h39${randomBytes(3).toString('hex')}`): Manifeste => {
  const m = (
    parse(readFileSync(join(RACINE, 'modeles/techniques/web-avec-base.yaml'), 'utf8')) as { manifeste: Manifeste }
  ).manifeste;
  return {
    ...m,
    metadata: { name: nom, organization: org },
    spec: {
      ...m.spec,
      domain: `${nom}.${extension}`,
      region: 'mere',
      source: { git: { repository: `${org}/depot`, commit } },
    },
  };
};

beforeAll(async () => {
  api = await banc();
  loc = await api.locataire();
  autre = await api.locataire();
  const id = async (l: Locataire): Promise<string> =>
    (
      await api.pool.query<{ identifiant: string }>('SELECT identifiant FROM organisations WHERE id = $1', [
        l.organisationId,
      ])
    ).rows[0]?.identifiant ?? '';
  org = await id(loc);
  extension = `h39g${randomBytes(3).toString('hex')}`;
  await transaction(api.pool, async (c) => {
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
      extension,
      uid,
    ]);
    await enregistrerEvenement(c, {
      agregatType: 'extension',
      agregatId: e.rows[0]?.id ?? '',
      version: 1,
      type: 'extension.creee',
      donnees: {},
      correlation: ident,
    });
  });
  zot = demarrerZot(`${process.env['SOUVERAIN_AGENT'] ?? 'a6'}-zot-git`);
  await attendreZot(zot);
}, 300_000);
afterAll(async () => {
  zot.arreter();
  await api.fermer();
});

describe('APP-03 — source Git : validation', () => {
  it('APP-03 : dépôt de l’organisation, commit complet et fichier relatif sont exigés', () => {
    const ok = lireSourceGit({ git: { repository: 'acme/boutique', commit: COMMIT } }, 'acme');
    expect(ok).toEqual({ repository: 'acme/boutique', commit: COMMIT, buildFile: 'Containerfile' });
    expect(
      lireSourceGit({ git: { repository: 'acme/b', commit: COMMIT, buildFile: 'docker/Containerfile.prod' } }, 'acme')
        .buildFile,
    ).toBe('docker/Containerfile.prod');
    const refus = (g: object, o = 'acme'): string => codeSync(() => lireSourceGit({ git: g }, o));
    expect(refus({ repository: 'autre/boutique', commit: COMMIT })).toBe('GIT_REPOSITORY_NOT_OWNED');
    expect(refus({ repository: 'boutique', commit: COMMIT })).toBe('SOURCE_INVALID');
    expect(refus({ repository: 'acme/a/b', commit: COMMIT })).toBe('SOURCE_INVALID');
    expect(refus({ repository: 'acme/../x', commit: COMMIT })).toBe('SOURCE_INVALID');
    for (const c of ['main', 'v1.0', COMMIT.slice(0, 7), COMMIT.toUpperCase(), `${COMMIT}0`, 42])
      expect(refus({ repository: 'acme/b', commit: c }), String(c)).toBe('SOURCE_INVALID');
    for (const f of ['../secret', 'a/../b', '/etc/passwd', 'a//b', './x', 'a/./b', 'a b', '', 'x'.repeat(201), 3])
      expect(refus({ repository: 'acme/b', commit: COMMIT, buildFile: f }), String(f)).toBe('SOURCE_INVALID');
    expect(codeSync(() => lireSourceGit({ image: 'x' }, 'acme'))).toBe('SOURCE_INVALID');
    expect(codeSync(() => lireSourceGit({ git: null }, 'acme'))).toBe('SOURCE_INVALID');
  });
});

describe('APP-05 — Job de construction : enveloppe d’isolation', () => {
  const s = { repository: 'acme/boutique', commit: COMMIT, buildFile: 'Containerfile' };
  const job = (o = {}): ReturnType<typeof objetJobConstruction> =>
    objetJobConstruction('acme', s, CONSTRUCTEUR, 'registre.interne:5000', o);
  type Pod = {
    automountServiceAccountToken: boolean;
    runtimeClassName?: string;
    volumes: Record<string, unknown>[];
    containers: {
      env: { name: string; value?: string; valueFrom?: unknown }[];
      envFrom?: unknown;
      securityContext: Record<string, unknown>;
      resources: { limits: Record<string, string> };
    }[];
    securityContext: Record<string, unknown>;
    hostNetwork?: unknown;
  };
  const pod = (j = job()): Pod => (j['spec'] as { template: { spec: Pod } }).template.spec;

  it('APP-05 : sans secret, sans jeton, profil restreint, gVisor, limites et durée imposées', () => {
    const j = job();
    const p = pod(j);
    expect(j.metadata.namespace).toBe('construction');
    expect(p.automountServiceAccountToken).toBe(false);
    expect(p.runtimeClassName).toBe('gvisor');
    expect(p.securityContext).toMatchObject({ runAsNonRoot: true, seccompProfile: { type: 'RuntimeDefault' } });
    const c = p.containers[0];
    expect(c?.securityContext).toEqual({
      allowPrivilegeEscalation: false,
      readOnlyRootFilesystem: true,
      capabilities: { drop: ['ALL'] },
    });
    // Aucun secret : ni envFrom, ni valueFrom, ni volume de secret ou de chemin de l'hôte.
    expect(c?.envFrom).toBeUndefined();
    expect(c?.env.some((e) => e.valueFrom !== undefined)).toBe(false);
    expect(p.volumes.every((v) => Object.keys(v).sort().join() === 'emptyDir,name')).toBe(true);
    expect(JSON.stringify(j)).not.toMatch(/secret|hostPath|hostNetwork|privileged/i);
    expect(c?.resources.limits).toEqual({ cpu: '2', memory: '4Gi', 'ephemeral-storage': '10Gi' });
    expect(j['spec']).toMatchObject({ backoffLimit: 0, activeDeadlineSeconds: 900 });
  });
  it('APP-05 : le constructeur ne reçoit que des désignations (dépôt, commit, fichier, image cible)', () => {
    const env = Object.fromEntries(pod().containers[0]?.env.map((e) => [e.name, e.value]) ?? []);
    expect(env).toEqual({
      SOUVERAIN_GIT_URL: 'http://forgejo.interne:3000/acme/boutique.git',
      SOUVERAIN_GIT_COMMIT: COMMIT,
      SOUVERAIN_BUILD_FILE: 'Containerfile',
      SOUVERAIN_IMAGE_CIBLE: `registre.interne:5000/acme/boutique:${etiquetteCommit(COMMIT)}`,
      HOME: '/tmp',
    });
  });
  it('APP-14 : le banc sans gVisor est explicite ; en production la classe gVisor est exigée', () => {
    expect(pod(job({ bancSansGvisor: true })).runtimeClassName).toBeUndefined();
  });
  it('APP-05, SEC-11 : image du constructeur par empreinte exigée, commande requise ; nom du Job déterministe', () => {
    expect(
      codeSync(() =>
        objetJobConstruction('acme', s, { ...CONSTRUCTEUR, image: 'registre.interne:5000/x:latest' }, 'r'),
      ),
    ).toBe('IMAGE_NOT_BY_DIGEST');
    expect(() => objetJobConstruction('acme', s, { ...CONSTRUCTEUR, commande: [] }, 'r')).toThrow(/composant non fixé/);
    expect(nomJobConstruction('acme', s)).toBe(nomJobConstruction('acme', { ...s }));
    expect(nomJobConstruction('acme', s)).not.toBe(nomJobConstruction('acme', { ...s, commit: COMMIT2 }));
    expect(nomJobConstruction('acme', s)).not.toBe(nomJobConstruction('autre', s));
    expect(nomJobConstruction('acme', s)).toMatch(/^construction-[0-9a-f]{16}$/);
  });
  it('APP-05 : le fichier d’espace ferme le réseau (sortie : DNS, dépôt Git, registre), sans secret, restreint', () => {
    const docs = readFileSync(join(RACINE, 'infra/platform/construction/espace-construction.yaml'), 'utf8')
      .split(/^---$/m)
      .map(
        (d) =>
          parse(d) as {
            kind: string;
            metadata: { name: string; labels?: Record<string, string> };
            spec?: {
              podSelector?: object;
              policyTypes?: string[];
              egress?: { to: { namespaceSelector: { matchLabels: Record<string, string> } }[] }[];
            };
            automountServiceAccountToken?: boolean;
          },
      )
      .filter((d) => typeof d === 'object');
    const ns = docs.find((d) => d.kind === 'Namespace');
    expect(ns?.metadata.labels?.['pod-security.kubernetes.io/enforce']).toBe('restricted');
    expect(ns?.metadata.labels?.['souverain.internal/locataire']).toBeUndefined();
    expect(docs.find((d) => d.kind === 'ServiceAccount')?.automountServiceAccountToken).toBe(false);
    const fermeture = docs.find((d) => d.metadata.name === 'refus-par-defaut');
    expect(fermeture?.spec).toEqual({ podSelector: {}, policyTypes: ['Ingress', 'Egress'] });
    const sorties = docs.find((d) => d.metadata.name === 'sorties-de-construction')?.spec?.egress ?? [];
    const roles = sorties.flatMap((e) =>
      e.to.map(
        (t) =>
          t.namespaceSelector.matchLabels['souverain.internal/role'] ??
          t.namespaceSelector.matchLabels['kubernetes.io/metadata.name'],
      ),
    );
    expect(roles.sort()).toEqual(['depot-git', 'kube-system', 'registre']);
    expect(JSON.stringify(docs)).not.toMatch(/0\.0\.0\.0|ipBlock/);
  });
});

describe('APP-03, APP-05 — construction, publication, résolution par le moteur', () => {
  it('APP-03 : sans résolveur, une source git reste refusée (501) — rien n’est accepté en silence', async () => {
    const r = await transaction(api.pool, (c) =>
      demanderCreation(c, ctx(), moteur(false), loc.organisationId, manifeste(COMMIT)).then(
        () => 'accepte',
        (e: unknown) => (e instanceof ErreurMetier ? `${e.code}:${String(e.statut)}` : String(e)),
      ),
    );
    expect(r).toBe('SOURCE_GIT_NOT_VERIFIED:501');
  });

  it('APP-03 : avec résolveur mais sans construction du commit : BUILD_NOT_FOUND (jamais de construction déclenchée par un déploiement)', async () => {
    const r = await transaction(api.pool, (c) =>
      demanderCreation(c, ctx(), moteur(true), loc.organisationId, manifeste(COMMIT)).then(
        () => 'accepte',
        (e: unknown) => (e instanceof ErreurMetier ? e.code : String(e)),
      ),
    );
    expect(r).toBe('BUILD_NOT_FOUND');
  });

  it('APP-05 : un commit est construit (Job isolé), l’image est analysée puis signée, le commit est inscrit ; rejouer ne reconstruit pas', async () => {
    const jobs = jobsSimules();
    const c = await construireDepuisGit(config(jobs), {
      organisationId: loc.organisationId,
      identifiantOrganisation: org,
      source: { git: { repository: `${org}/depot`, commit: COMMIT } },
      auteur: 'essai:h39',
    });
    expect(c.dejaConstruite).toBe(false);
    expect(c.depot).toBe(`${org}/depot`);
    expect(c.empreinte).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(jobs.crees).toBe(1);
    expect(jobs.noms[0]).toBe(
      nomJobConstruction(org, { repository: `${org}/depot`, commit: COMMIT, buildFile: 'Containerfile' }),
    );
    await verifierSignatureImage(registreHttpEcriture(`http://${zot.adresse}`), c.depot, c.empreinte, [
      { pem: signataire.clePublique },
    ]);
    const rejeu = await construireDepuisGit(config(jobs), {
      organisationId: loc.organisationId,
      identifiantOrganisation: org,
      source: { git: { repository: `${org}/depot`, commit: COMMIT } },
      auteur: 'essai:h39',
    });
    expect(rejeu).toEqual({ depot: c.depot, empreinte: c.empreinte, dejaConstruite: true });
    expect(jobs.crees).toBe(1);
    expect(
      (await api.pool.query('SELECT 1 FROM constructions WHERE organisation_id = $1', [loc.organisationId])).rowCount,
    ).toBe(1);
  }, 180_000);

  it('APP-03 : avec la construction inscrite, la création résout git en IMAGE par empreinte (manifeste et version enregistrés)', async () => {
    const m = manifeste(COMMIT);
    const r = await transaction(api.pool, (c) => demanderCreation(c, ctx(), moteur(true), loc.organisationId, m));
    const stocke = (
      await api.pool.query<{ manifeste: Manifeste }>('SELECT manifeste FROM applications WHERE id = $1', [
        r.applicationId,
      ])
    ).rows[0]?.manifeste;
    const attendue = (
      await api.pool.query<{ depot: string; empreinte: string }>(
        'SELECT depot, empreinte FROM constructions WHERE commit_git = $1',
        [COMMIT],
      )
    ).rows[0];
    expect(stocke?.spec['source']).toEqual({
      image: `${zot.adresse}/${attendue?.depot ?? ''}@${attendue?.empreinte ?? ''}`,
    });
    const d = (
      await api.pool.query<{ image: string; empreinte_image: string }>(
        'SELECT image, empreinte_image FROM deploiements WHERE application_id = $1',
        [r.applicationId],
      )
    ).rows[0];
    expect(d).toEqual({
      image: `${zot.adresse}/${attendue?.depot ?? ''}@${attendue?.empreinte ?? ''}`,
      empreinte_image: attendue?.empreinte,
    });
    expect(
      await code(
        transaction(api.pool, (c) => demanderCreation(c, ctx(), moteur(true), loc.organisationId, manifeste(COMMIT2))),
      ),
    ).toBe('BUILD_NOT_FOUND');
  }, 120_000);

  it('APP-03, APP-06 : une mise à jour par un nouveau commit construit est résolue ; un commit non construit est refusé', async () => {
    const app =
      (
        await api.pool.query<{ id: string }>('SELECT id FROM applications WHERE organisation_id = $1 LIMIT 1', [
          loc.organisationId,
        ])
      ).rows[0]?.id ?? '';
    // L'application n'est pas EN_SERVICE (aucun moteur ici) : la mise à jour est refusée APRÈS résolution, par l'état.
    expect(
      await code(
        transaction(api.pool, (c) =>
          demanderMiseAJour(c, ctx(), moteur(true), app, {
            source: { git: { repository: `${org}/depot`, commit: COMMIT2 } },
          }),
        ),
      ),
    ).toBe('BUILD_NOT_FOUND');
    const jobs = jobsSimules();
    await construireDepuisGit(config(jobs), {
      organisationId: loc.organisationId,
      identifiantOrganisation: org,
      source: { git: { repository: `${org}/depot`, commit: COMMIT2 } },
      auteur: 'essai:h39',
    });
    const suite = await code(
      transaction(api.pool, (c) =>
        demanderMiseAJour(c, ctx(), moteur(true), app, {
          source: { git: { repository: `${org}/depot`, commit: COMMIT2 } },
        }),
      ),
    );
    expect(suite).not.toBe('BUILD_NOT_FOUND');
    expect(suite).not.toBe('SOURCE_GIT_NOT_VERIFIED');
  }, 180_000);

  it('APP-05 : construction en échec ou sans image : aucune image signée, aucune inscription', async () => {
    const commit = 'd'.repeat(40);
    const src = { git: { repository: `${org}/depot`, commit } };
    expect(
      await code(
        construireDepuisGit(config(jobsSimules('echec')), {
          organisationId: loc.organisationId,
          identifiantOrganisation: org,
          source: src,
          auteur: 'essai:h39',
        }),
      ),
    ).toBe('BUILD_FAILED');
    expect(
      await code(
        construireDepuisGit(config(jobsSimules('sans-image')), {
          organisationId: loc.organisationId,
          identifiantOrganisation: org,
          source: src,
          auteur: 'essai:h39',
        }),
      ),
    ).toBe('BUILD_NO_IMAGE');
    expect((await api.pool.query('SELECT 1 FROM constructions WHERE commit_git = $1', [commit])).rowCount).toBe(0);
  }, 60_000);

  it('APP-03, SEC-11 : le dépôt Git d’une autre organisation n’est ni construit ni résolu', async () => {
    const jobs = jobsSimules();
    const src = { git: { repository: 'autre/depot', commit: COMMIT } };
    expect(
      await code(
        construireDepuisGit(config(jobs), {
          organisationId: loc.organisationId,
          identifiantOrganisation: org,
          source: src,
          auteur: 'essai:h39',
        }),
      ),
    ).toBe('GIT_REPOSITORY_NOT_OWNED');
    expect(jobs.crees).toBe(0);
    const m = manifeste(COMMIT);
    const detourne = { ...m, spec: { ...m.spec, source: src } } as unknown as Manifeste;
    expect(
      await code(transaction(api.pool, (c) => demanderCreation(c, ctx(), moteur(true), loc.organisationId, detourne))),
    ).toBe('GIT_REPOSITORY_NOT_OWNED');
    // Une construction inscrite pour une organisation n'est pas visible d'une autre.
    const vue = await constructionsEnBase(api.pool).resoudre({
      organisationId: autre.organisationId,
      repository: `${org}/depot`,
      commit: COMMIT,
      buildFile: 'Containerfile',
    });
    expect(vue).toBeUndefined();
  });

  it('APP-05, ADM-12 : la table des constructions est en ajout seul', async () => {
    for (const sql of [
      "UPDATE constructions SET construit_par = 'x'",
      'DELETE FROM constructions',
      'TRUNCATE constructions',
    ])
      await expect(api.pool.query(sql), sql).rejects.toThrow();
  });
});

describe('APP-05 — outil en ligne de commande', () => {
  it('APP-05 : arguments et configuration du constructeur validés ; sans constructeur configuré, rien ne démarre', () => {
    expect(lireArguments(['--organisation', 'a', '--depot', 'a/b', '--commit', COMMIT])).toEqual({
      organisation: 'a',
      depot: 'a/b',
      commit: COMMIT,
      fichier: 'Containerfile',
    });
    expect(
      lireArguments(['--organisation', 'a', '--depot', 'a/b', '--commit', COMMIT, '--fichier', 'x/y']),
    ).toMatchObject({ fichier: 'x/y' });
    expect(() => lireArguments(['--organisation', 'a', '--depot', 'a/b'])).toThrow(/usage/);
    expect(() => lireArguments(['--organisation', 'a', '--depot', 'a/b', '--commit', COMMIT, '--jeton', 't'])).toThrow(
      /usage/,
    );
    expect(lireConstructeur(JSON.stringify(CONSTRUCTEUR)).espace).toBe('construction');
    for (const k of Object.keys(CONSTRUCTEUR)) {
      const sans = Object.fromEntries(Object.entries(CONSTRUCTEUR).filter(([n]) => n !== k));
      expect(() => lireConstructeur(JSON.stringify(sans)), k).toThrow(/constructeur/);
    }
    expect(() => lireConstructeur(JSON.stringify({ ...CONSTRUCTEUR, delaiS: 5 }))).toThrow(/delaiS/);
  });
});
