/**
 * APP-06, APP-14, APP-12, SEC-11 — migration d'application par Job : spécification (profil restreint, sans jeton, même
 * commande que le manifeste, mêmes variables de service), idempotence, échec, délai. Base : PostgreSQL réelle (lecture de
 * la version en préparation). Le Job tourne en vrai sur la grappe : tests/grappe/modeles-dynamiques.test.ts (NON VÉRIFIÉ ici,
 * grappe incomplète au moment de l'écriture).
 */
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse } from 'yaml';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { demanderCreation } from '../../apps/api/src/domaine/applications.js';
import { envFrom, SECRET_SERVICES, type ObjetKube } from '../../apps/api/src/domaine/deploiement.js';
import { ErreurMetier } from '../../apps/api/src/domaine/erreurs.js';
import {
  DELAI_MIGRATION_S,
  migrationParJob,
  nomJobMigration,
  objetJobMigration,
  type EtatJob,
  type PorteJobs,
} from '../../apps/api/src/domaine/migration-application.js';
import { transaction } from '../../apps/api/src/donnees/base.js';
import { enregistrerEvenement } from '../../apps/api/src/donnees/evenements.js';
import type { Manifeste } from '../../contracts/src/manifeste.js';
import { banc, type Banc, type Locataire } from './api-base.js';

const RACINE = new URL('../../', import.meta.url).pathname;
const REG = 'registre.interne:5000';
const IMAGE = `${REG}/org/app@sha256:${'e'.repeat(64)}`;
let api: Banc;
let loc: Locataire;
let org = '';
let extension = '';

const modele = (nom: string): Manifeste =>
  (parse(readFileSync(join(RACINE, 'modeles/techniques', `${nom}.yaml`), 'utf8')) as { manifeste: Manifeste })
    .manifeste;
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
type Conteneur = {
  command: string[];
  env: { name: string; value: string }[];
  envFrom?: { secretRef?: { name: string; optional: boolean } }[];
  securityContext: Record<string, unknown>;
  image: string;
};
type PodJob = {
  automountServiceAccountToken: boolean;
  runtimeClassName?: string;
  serviceAccountName: string;
  securityContext: Record<string, unknown>;
  containers: Conteneur[];
};
const podDe = (j: ObjetKube): PodJob => (j['spec'] as { template: { spec: PodJob } }).template.spec;

/** PorteJobs en mémoire : le Job « réussit » ou « échoue » après `lectures` lectures. */
function jobsEnMemoire(sortie: EtatJob, lectures = 0): PorteJobs & { crees: ObjetKube[]; lues: number } {
  const crees: ObjetKube[] = [];
  const j = {
    crees,
    lues: 0,
    lire: (_e: string, nom: string) => {
      j.lues++;
      if (!crees.some((c) => c.metadata.name === nom)) return Promise.resolve(undefined);
      return Promise.resolve({ etat: j.lues > lectures ? sortie : ('en-cours' as const) });
    },
    creer: (job: ObjetKube) => {
      crees.push(job);
      return Promise.resolve();
    },
  };
  return j;
}

beforeAll(async () => {
  api = await banc();
  loc = await api.locataire();
  org =
    (
      await api.pool.query<{ identifiant: string }>('SELECT identifiant FROM organisations WHERE id = $1', [
        loc.organisationId,
      ])
    ).rows[0]?.identifiant ?? '';
  extension = `h39m${randomBytes(3).toString('hex')}`;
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
});
afterAll(async () => {
  await api.fermer();
});

describe('APP-06 — Job de migration : spécification', () => {
  const m = modele('web-avec-base');
  const job = (o = {}, man: Manifeste = m): ObjetKube => objetJobMigration('boutique', man, IMAGE, 3, '002_auteur', o);

  it('APP-06 : exécute la commande du manifeste avec l’image de la NOUVELLE version, une seule fois, avec délai', () => {
    const j = job();
    const c = podDe(j).containers[0];
    expect(c?.command).toEqual(['migrations/appliquer']);
    expect(c?.image).toBe(IMAGE);
    expect(c?.env).toEqual([{ name: 'SOUVERAIN_MIGRATION', value: '002_auteur' }]);
    expect(j['spec']).toMatchObject({ backoffLimit: 0, activeDeadlineSeconds: DELAI_MIGRATION_S });
    expect(j.metadata).toMatchObject({ name: nomJobMigration(3, '002_auteur'), namespace: 't-boutique' });
    expect(nomJobMigration(3, '002_auteur')).toMatch(/^migration-3-[0-9a-f]{12}$/);
    expect(nomJobMigration(3, '002_auteur')).not.toBe(nomJobMigration(4, '002_auteur'));
    expect(nomJobMigration(3, '002_auteur')).not.toBe(nomJobMigration(3, '003_index_date'));
  });
  it('APP-06, APP-13 : profil restreint, sans jeton, classe gVisor (APP-14) sauf banc', () => {
    const p = podDe(job());
    expect(p.automountServiceAccountToken).toBe(false);
    expect(p.runtimeClassName).toBe('gvisor');
    expect(p.serviceAccountName).toBe('app-boutique');
    expect(p.securityContext).toMatchObject({ runAsNonRoot: true, runAsUser: 65532 });
    expect(p.containers[0]?.securityContext).toEqual({
      allowPrivilegeEscalation: false,
      readOnlyRootFilesystem: true,
      capabilities: { drop: ['ALL'] },
    });
    expect(podDe(job({ bancSansGvisor: true })).runtimeClassName).toBeUndefined();
  });
  it('APP-06 : mêmes variables de service que l’application (Secret services, facultatif), jamais en clair dans le Job', () => {
    expect(podDe(job()).containers[0]?.envFrom).toEqual([{ secretRef: { name: SECRET_SERVICES, optional: true } }]);
    expect(envFrom(m, false)).toEqual([{ secretRef: { name: 'services', optional: true } }]);
    expect(JSON.stringify(job())).not.toMatch(/postgresql:\/\/|mysql:\/\/|password/i);
  });
  it('APP-06 : sans commande déclarée ou image sans empreinte : refus', () => {
    const sans = { ...m, spec: { ...m.spec, release: undefined } } as unknown as Manifeste;
    expect(codeSync(() => job({}, sans))).toBe('MIGRATION_NOT_DECLARED');
    expect(codeSync(() => objetJobMigration('boutique', m, `${REG}/org/app:latest`, 1, 'x'))).toBe(
      'IMAGE_NOT_BY_DIGEST',
    );
  });
  it('APP-06 : les six modèles non statiques déclarent leur commande de migration, qui existe dans leur exemple', () => {
    for (const n of ['web-avec-base', 'php-mariadb', 'api-taches', 'temps-reel', 'media', 'donnees-sensibles']) {
      const cmd = (modele(n).spec['release'] as { migrate?: string[] } | undefined)?.migrate;
      expect(cmd, n).toEqual(['migrations/appliquer']);
      expect(readFileSync(join(RACINE, 'modeles/techniques/exemples', n, 'migrations/appliquer'), 'utf8'), n).toMatch(
        /^#!\/bin\/sh\nexec /,
      );
    }
  });
});

describe('APP-06 — exécution de la migration par le moteur', () => {
  /** Crée une application (version 1 PREPARE) et rend son identifiant technique. */
  async function appPreparee(): Promise<string> {
    const nom = `h39${randomBytes(3).toString('hex')}`;
    const man = {
      ...modele('web-avec-base'),
      metadata: { name: nom, organization: org },
      spec: {
        ...modele('web-avec-base').spec,
        domain: `${nom}.${extension}`,
        region: 'mere',
        source: { image: IMAGE.replace('org/', `${org}/`) },
      },
    } as unknown as Manifeste;
    const r = await transaction(api.pool, (c) =>
      demanderCreation(
        c,
        { auteur: 'essai:h39', correlation: randomBytes(16).toString('hex') },
        {
          quotas: { memoireOctets: 2 ** 40, processeurMillicoeurs: 10 ** 6, disqueOctets: 2 ** 50 },
          registreInterne: REG,
        },
        loc.organisationId,
        man,
      ),
    );
    return (
      (
        await api.pool.query<{ identifiant_technique: string }>(
          'SELECT identifiant_technique FROM applications WHERE id = $1',
          [r.applicationId],
        )
      ).rows[0]?.identifiant_technique ?? ''
    );
  }

  it('APP-06 : le Job est créé une fois, attendu, et la migration réussit', async () => {
    const id = await appPreparee();
    const jobs = jobsEnMemoire('reussi', 2);
    await migrationParJob({ pool: api.pool, jobs, options: { bancSansGvisor: true }, pasMs: 1 })(id, '002_auteur');
    expect(jobs.crees).toHaveLength(1);
    expect(jobs.crees[0]?.metadata.namespace).toBe(`t-${id}`);
    expect(podDe(jobs.crees[0] as ObjetKube).containers[0]?.image).toBe(IMAGE.replace('org/', `${org}/`));
  });
  it('APP-06, INV-07 : rejouer l’étape après un arrêt retrouve le Job (réussi : rien à refaire, jamais de second Job)', async () => {
    const id = await appPreparee();
    const jobs = jobsEnMemoire('reussi');
    const migrer = migrationParJob({ pool: api.pool, jobs, pasMs: 1 });
    await migrer(id, '002_auteur');
    await migrer(id, '002_auteur');
    expect(jobs.crees).toHaveLength(1);
  });
  it('APP-06 : un Job en échec refuse la migration (MIGRATION_FAILED) et n’est PAS relancé', async () => {
    const id = await appPreparee();
    const jobs = jobsEnMemoire('echec');
    const migrer = migrationParJob({ pool: api.pool, jobs, pasMs: 1 });
    expect(await code(migrer(id, '004_casse'))).toBe('MIGRATION_FAILED');
    expect(await code(migrer(id, '004_casse'))).toBe('MIGRATION_FAILED');
    expect(jobs.crees).toHaveLength(1);
  });
  it('APP-06 : un Job qui ne finit pas dans le délai : MIGRATION_TIMEOUT', async () => {
    const id = await appPreparee();
    const jobs = jobsEnMemoire('en-cours');
    expect(await code(migrationParJob({ pool: api.pool, jobs, delaiS: -60, pasMs: 1 })(id, '002_auteur'))).toBe(
      'MIGRATION_TIMEOUT',
    );
  });
  it('APP-06 : sans version en préparation, rien n’est créé', async () => {
    const jobs = jobsEnMemoire('reussi');
    expect(await code(migrationParJob({ pool: api.pool, jobs, pasMs: 1 })('inconnue', '002_auteur'))).toBe(
      'DEPLOYMENT_NOT_FOUND',
    );
    expect(jobs.crees).toHaveLength(0);
  });
});
