/**
 * ADM-08 — le câblage de la convergence des suspensions dans le point d'entrée : `demarrer()` lance
 * `demarrerSuspensions` (tâche de fond), sans que le test appelle la réconciliation. Un locataire suspendu dans le
 * registre voit ses instances arrêtées (replicas = 0) par la grappe ENREGISTREUSE du moteur (porte `espacesKubernetes`
 * remplacée par un double qui enregistre les objets appliqués), et l'arrêt du serveur est propre (l'arrêt de la minuterie elle-même est jugé par suspension-locataire.test.ts). Les tours de la tâche
 * (verrou, panne, alerte) sont jugés par tests/integration/suspension-locataire.test.ts ; les effets sur une vraie
 * grappe par tests/grappe/locataire-suspension.test.ts.
 */
import { randomBytes, generateKeyPairSync } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { changerEtatApplication, demanderCreation } from '../../apps/api/src/domaine/applications.js';
import type { ObjetKube, PorteEspaces } from '../../apps/api/src/domaine/deploiement.js';
import { changerEtatOrganisation, creerOrganisation, type Contexte } from '../../apps/api/src/domaine/organisations.js';
import { suspendreApplications } from '../../apps/api/src/domaine/suspension-locataire.js';
import { transaction } from '../../apps/api/src/donnees/base.js';
import { enregistrerEvenement } from '../../apps/api/src/donnees/evenements.js';
import { demarrer } from '../../apps/api/src/principal.js';
import type { Manifeste } from '../../contracts/src/manifeste.js';
import { baseDeTest } from './base.js';

// Grappe enregistreuse : remplace la porte Kubernetes que `moteurDeLEnvironnement` construit depuis l'environnement.
const grappe = vi.hoisted(() => ({
  replicas: new Map<string, number>(),
  appels: [] as string[],
  images: new Map<string, string>(),
}));
vi.mock('../../apps/api/src/infra/espaces-k8s.js', async (original) => {
  const m = await original<typeof import('../../apps/api/src/infra/espaces-k8s.js')>();
  const porte: PorteEspaces = {
    appliquer: (objets: readonly ObjetKube[]) => {
      for (const o of objets) {
        grappe.appels.push(`appliquer ${o.kind}/${o.metadata.name}`);
        if (o.kind === 'Deployment') {
          const spec = o['spec'] as { replicas: number; template: { spec: { containers: { image: string }[] } } };
          grappe.replicas.set(o.metadata.namespace ?? '', spec.replicas);
          grappe.images.set(o.metadata.namespace ?? '', spec.template.spec.containers[0]?.image ?? '');
        }
      }
      return Promise.resolve();
    },
    adresseService: () => Promise.resolve('10.0.0.1'),
    supprimer: (k, e, n) => {
      grappe.appels.push(`supprimer ${k}/${e}/${n}`);
      return Promise.resolve();
    },
    supprimerEspace: (n) => {
      grappe.appels.push(`supprimerEspace ${n}`);
      return Promise.resolve();
    },
    espaceExiste: () => Promise.resolve(true),
    etatDeploiement: (espace) => {
      const n = grappe.replicas.get(espace) ?? 0;
      return Promise.resolve({
        generation: 1,
        generationObservee: 1,
        souhaitees: n,
        presentes: n,
        misesAJour: n,
        disponibles: n,
        delaiDepasse: false,
        image: grappe.images.get(espace) ?? '',
      });
    },
  };
  return { ...m, espacesKubernetes: () => porte };
});

const R = new URL('../../', import.meta.url).pathname;
const REG = 'registre.souverain.internal:5000';
const dossier = mkdtempSync(join(tmpdir(), 'suspensions-demarrage-'));
const sfx = (): string => randomBytes(3).toString('hex');
const ctx = (): Contexte => ({ auteur: 'essai:adm08-demarrage', correlation: randomBytes(8).toString('hex') });

let base: Awaited<ReturnType<typeof baseDeTest>>;
let envMoteur: Record<string, string> = {};
let compteServiceAccount = '';
let extension = '';

beforeAll(async () => {
  base = await baseDeTest();
  compteServiceAccount = join(dossier, 'sa');
  mkdirSync(compteServiceAccount);
  writeFileSync(join(compteServiceAccount, 'ca.crt'), '');
  writeFileSync(join(compteServiceAccount, 'token'), 'jeton-de-banc');
  const pem = generateKeyPairSync('ec', { namedCurve: 'P-256' }).publicKey.export({ type: 'spki', format: 'pem' });
  const cles = join(dossier, 'cles-images.pem');
  writeFileSync(cles, pem);
  envMoteur = {
    SOUVERAIN_PROFIL: 'dev',
    SOUVERAIN_PG_MIGRATION: base.url,
    SOUVERAIN_PG_APP: base.urlApp,
    SOUVERAIN_ECOUTE: '127.0.0.1:0',
    SOUVERAIN_CONSOMMATION_INTERVALLE_S: '86400',
    KUBERNETES_SERVICE_HOST: '127.0.0.1',
    KUBERNETES_SERVICE_PORT: '1',
    SOUVERAIN_REGISTRE_INTERNE: REG,
    SOUVERAIN_REGISTRE_URL: 'http://127.0.0.1:1',
    SOUVERAIN_CLES_SIGNATURE_IMAGES: cles,
    SOUVERAIN_SYFT: '/usr/bin/false',
    SOUVERAIN_OSV_SCANNER: '/usr/bin/false',
    SOUVERAIN_OSV_BASE: dossier,
    SOUVERAIN_OSV_AGE_MAX_JOURS: '7',
    SOUVERAIN_MODELE_ESPACE: join(R, 'infra/platform/admission/espace-locataire.yaml'),
    SOUVERAIN_QUOTAS_DEFAUT: JSON.stringify({
      memoireOctets: 2 ** 40,
      processeurMillicoeurs: 10 ** 6,
      disqueOctets: 2 ** 50,
    }),
    SOUVERAIN_BANC_SANS_GVISOR: 'oui',
  };
  extension = `adm${sfx()}`;
  await transaction(base.pool, async (c) => {
    const ident = `essai-${sfx()}`;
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
}, 120_000);
afterAll(async () => {
  await base.fermer();
  rmSync(dossier, { recursive: true, force: true });
});

const manifeste = (nom: string, ident: string): Manifeste =>
  ({
    apiVersion: 'souverain/v1',
    kind: 'Application',
    metadata: { name: nom, organization: ident },
    spec: {
      domain: `${nom}.${extension}`,
      template: 'web',
      class: 'bronze',
      region: 'mere',
      source: { image: `${REG}/${ident}/app@sha256:${'a'.repeat(64)}` },
      port: 8080,
      resources: { limits: { cpu: '100m', memory: '64Mi' } },
      health: { readiness: '/ok', liveness: '/ok' },
      subdomains: ['www'],
    },
  }) as unknown as Manifeste;
const quotas = { memoireOctets: 2 ** 40, processeurMillicoeurs: 10 ** 6, disqueOctets: 2 ** 50 };

/** Un locataire (organisation) avec une application EN_SERVICE, amenée à cet état par la machine. */
async function locataireEnService(): Promise<{ org: string; espace: string }> {
  const ident = `org-adm08-${sfx()}`;
  const org = await transaction(base.pool, (c) => creerOrganisation(c, ctx(), ident, 'org adm08'));
  const nom = `adm${sfx()}`;
  const id = await transaction(base.pool, async (c) => {
    const d = await demanderCreation(c, ctx(), { quotas, registreInterne: REG }, org, manifeste(nom, ident));
    await changerEtatApplication(c, ctx(), d.applicationId, 'terminer');
    await c.query(
      `INSERT INTO routes_application (application_id, nom_complet, espace, service, port, actif)
       SELECT id, domaine, 't-' || identifiant_technique, 'app', 8080, true FROM applications WHERE id = $1`,
      [d.applicationId],
    );
    return d.applicationId;
  });
  const t = await base.pool.query<{ identifiant_technique: string }>(
    'SELECT identifiant_technique FROM applications WHERE id = $1',
    [id],
  );
  return { org, espace: `t-${t.rows[0]?.identifiant_technique ?? ''}` };
}
const suspendre = (org: string): Promise<void> =>
  transaction(base.pool, async (c) => {
    await changerEtatOrganisation(c, ctx(), org, 'SUSPENDUE');
    await suspendreApplications(c, ctx(), org, undefined);
  });

describe('ADM-08 — demarrer() lance la convergence des suspensions', () => {
  it('ADM-08 : le serveur démarré arrête de lui-même les instances d’un locataire suspendu (replicas = 0), sans appel direct à la réconciliation, puis l’arrêt du serveur est propre', async () => {
    const { org, espace } = await locataireEnService();
    await suspendre(org);
    expect(grappe.replicas.get(espace)).toBeUndefined(); // la suspension seule ne touche pas la grappe
    const s = await demarrer(envMoteur, { surveillanceMs: 60_000, alertesMs: 60_000 }, compteServiceAccount);
    try {
      // Premier tour de la tâche de fond : 15 s (intervalle fixe de `demarrerSuspensions`).
      await expect.poll(() => grappe.replicas.get(espace), { timeout: 45_000, interval: 250 }).toBe(0);
    } finally {
      await s.fermer();
    }
  }, 120_000);
});
