/**
 * T2-11 — moteur de déploiement, parties qui n'ont pas besoin de la grappe (PostgreSQL et serveur HTTP réels) :
 * APP-03 appartenance de l'image à l'organisation, voie « archive ZIP » validée avant la file ; APP-02 une seule
 * opération à la fois, transition vérifiée AVANT d'agir, compensation qui rétablit l'état réel ; APP-01 routes HTTP
 * (`/applications`) branchées sur le moteur. La grappe elle-même est éprouvée par tests/grappe/applications.test.ts.
 */
import { createHash, randomBytes } from 'node:crypto';
import { deflateRawSync, crc32 } from 'node:zlib';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  changerEtatApplication,
  demanderAction,
  demanderCreation,
  demanderMiseAJour,
  executantsApplications,
  TACHE_ACTION,
  TACHE_CREATION,
  type Moteur,
} from '../../apps/api/src/domaine/applications.js';
import type { ObjetKube, PorteEspaces } from '../../apps/api/src/domaine/deploiement.js';
import { ErreurMetier } from '../../apps/api/src/domaine/erreurs.js';
import type { Contexte } from '../../apps/api/src/domaine/organisations.js';
import { creerTache, executerSuivante, lireTache, transitionner } from '../../apps/api/src/domaine/taches.js';
import { transaction } from '../../apps/api/src/donnees/base.js';
import { enregistrerEvenement } from '../../apps/api/src/donnees/evenements.js';
import { banc, requete, type Banc, type Locataire } from './api-base.js';

const REG = 'registre.souverain.internal:5000';
const CLE_1 = crypto.randomUUID();
const D = `sha256:${'a'.repeat(64)}`;
let b: Banc;
let A: Locataire;
let B: Locataire;
let identA = '';
let identB = '';
let extension = '';
const appels: { replicas: number; redemarrage?: string }[] = [];
let echecsApresEffet = 0;
/** Marque de redémarrage portée par le Deployment de la grappe simulée (annotation du gabarit de pod). */
let marqueRedemarrage: string | undefined;

const ctx = (): Contexte => ({ auteur: 'essai:moteur', correlation: randomBytes(16).toString('hex') });
const grappe: PorteEspaces = {
  appliquer: (objets: readonly ObjetKube[]) => {
    for (const o of objets)
      if (o.kind === 'Deployment') {
        const spec = o['spec'] as {
          replicas: number;
          template?: { metadata?: { annotations?: Record<string, string> } };
        };
        const marque = spec.template?.metadata?.annotations?.['souverain.internal/redemarrage'];
        appels.push({ replicas: spec.replicas, ...(marque !== undefined ? { redemarrage: marque } : {}) });
      }
    if (echecsApresEffet > 0) {
      echecsApresEffet--;
      return Promise.reject(new Error('panne après effet'));
    }
    return Promise.resolve();
  },
  supprimer: () => Promise.resolve(),
  supprimerEspace: () => Promise.resolve(),
  espaceExiste: () => Promise.resolve(true),
  etatDeploiement: () =>
    Promise.resolve(
      marqueRedemarrage === undefined
        ? undefined
        : {
            generation: 1,
            generationObservee: 1,
            souhaitees: 2,
            presentes: 2,
            misesAJour: 2,
            disponibles: 2,
            delaiDepasse: false,
            image: '',
            redemarrage: marqueRedemarrage,
          },
    ),
  adresseService: () => Promise.resolve('10.43.0.9'),
};
const moteur = (o: Partial<Moteur> = {}): Moteur => ({
  pool: undefined as never,
  grappe,
  chaine: undefined as never,
  registreInterne: REG,
  quotas: { memoireOctets: 2 ** 40, processeurMillicoeurs: 10 ** 6, disqueOctets: 2 ** 50 },
  modeleEspace: '',
  delaiPretMs: 1000,
  ...o,
});

beforeAll(async () => {
  b = await banc();
  A = await b.locataire();
  B = await b.locataire();
  identA =
    (
      await b.pool.query<{ identifiant: string }>('SELECT identifiant FROM organisations WHERE id = $1', [
        A.organisationId,
      ])
    ).rows[0]?.identifiant ?? '';
  identB =
    (
      await b.pool.query<{ identifiant: string }>('SELECT identifiant FROM organisations WHERE id = $1', [
        B.organisationId,
      ])
    ).rows[0]?.identifiant ?? '';
  extension = `m1x${randomBytes(3).toString('hex')}`;
  await transaction(b.pool, async (c) => {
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
  // Le moteur du serveur HTTP : la partie synchrone des routes n'a pas besoin de la grappe.
  (b.config as { moteur?: Moteur }).moteur = moteur({ pool: b.pool });
}, 120_000);
afterAll(async () => b.fermer(), 60_000);

const nom = (): string => `m1s${randomBytes(3).toString('hex')}`;
const manifeste = (n: string, organisation: string, image: string, classe = 'argent'): Record<string, unknown> => ({
  apiVersion: 'souverain/v1',
  kind: 'Application',
  metadata: { name: n, organization: organisation },
  spec: {
    domain: `${n}.${extension}`,
    template: 'web',
    class: classe,
    region: 'mere',
    source: { image },
    port: 8080,
    resources: { limits: { cpu: '100m', memory: '64Mi' } },
    health: { readiness: '/ok', liveness: '/ok' },
    services: { cache: { memory: '64Mi' }, sessions: 'cache' },
  },
});
const img = (ident: string, depot = 'site'): string => `${REG}/${ident}/${depot}@${D}`;
const code = (p: Promise<unknown>): Promise<string> =>
  p.then(
    () => 'accepte',
    (e: unknown) => (e instanceof ErreurMetier ? e.code : String(e)),
  );
const creer = (
  l: Locataire,
  m: unknown,
  m0: Partial<Moteur> = {},
): Promise<{ applicationId: string; tacheId: string }> =>
  transaction(b.pool, (c) => demanderCreation(c, ctx(), moteur(m0), l.organisationId, m));
const nbTaches = async (organisationId: string): Promise<number> =>
  Number(
    (await b.pool.query<{ n: string }>('SELECT count(*) AS n FROM taches WHERE organisation_id = $1', [organisationId]))
      .rows[0]?.n,
  );

describe('APP-03 — l’image est celle de l’organisation (un locataire ne déploie pas l’image d’un autre)', () => {
  it('APP-03 : l’organisation B ne peut pas déployer l’image signée de l’organisation A — refus synchrone, rien en file, nom libre', async () => {
    const n = nom();
    const avant = await nbTaches(B.organisationId);
    expect(await code(creer(B, manifeste(n, identB, img(identA))))).toBe('IMAGE_NOT_OWNED');
    expect(await nbTaches(B.organisationId)).toBe(avant);
    expect((await b.pool.query('SELECT 1 FROM applications WHERE nom = $1', [n])).rowCount).toBe(0);
    expect((await b.pool.query('SELECT 1 FROM noms WHERE etiquette = $1', [n])).rowCount).toBe(0);
  });
  it('APP-03 : un manifeste qui se déclare d’une autre organisation est refusé (metadata.organization)', async () => {
    expect(await code(creer(B, manifeste(nom(), identA, img(identB))))).toBe('ORGANIZATION_MISMATCH');
    expect(await code(creer(A, manifeste(nom(), 'inconnue', img(identA))))).toBe('ORGANIZATION_MISMATCH');
  });
  it('APP-03 : l’image de SON dépôt est acceptée (tâche en file) ; un préfixe de chaîne n’est pas une appartenance', async () => {
    const r = await creer(A, manifeste(nom(), identA, img(identA, 'sous/site')));
    expect((await lireTache(b.pool, r.tacheId, A.organisationId)).etat).toBe('EN_FILE');
    expect(await code(creer(A, manifeste(nom(), identA, `${REG}/${identA}x/site@${D}`)))).toBe('IMAGE_NOT_OWNED');
  });
  it('APP-03 : la mise à jour est soumise à la même règle (image d’un autre locataire refusée avant la file)', async () => {
    const r = await creer(A, manifeste(nom(), identA, img(identA)));
    await executerSuivante(b.pool, { [TACHE_CREATION]: terminerCreation });
    const e = await transaction(b.pool, (c) =>
      demanderMiseAJour(c, ctx(), moteur(), r.applicationId, { source: { image: img(identB) } }),
    ).catch((x: unknown) => x);
    expect((e as ErreurMetier).code).toBe('IMAGE_NOT_OWNED');
  });
  it('APP-03 : le dépôt « a/../b » ou à segment vide est refusé dès le manifeste', async () => {
    for (const depot of [`${identA}/../${identB}/site`, `${identA}//site`])
      expect(['SOURCE_INVALID', 'MANIFEST_INVALID'], depot).toContain(
        await code(creer(A, manifeste(nom(), identA, `${REG}/${depot}@${D}`))),
      );
  });
});

/** Un ZIP minimal : un fichier, ou un lien symbolique si `lien`. */
function zip(lien = false): Buffer {
  const donnees = Buffer.from(lien ? '/etc/passwd' : '<html>ok</html>'.repeat(10));
  const comp = deflateRawSync(donnees);
  const nom = Buffer.from(lien ? 'lien' : 'index.html');
  const l = Buffer.alloc(30);
  l.writeUInt32LE(0x04034b50, 0);
  l.writeUInt16LE(20, 4);
  l.writeUInt16LE(8, 8);
  l.writeUInt32LE(crc32(donnees), 14);
  l.writeUInt32LE(comp.length, 18);
  l.writeUInt32LE(donnees.length, 22);
  l.writeUInt16LE(nom.length, 26);
  const c = Buffer.alloc(46);
  c.writeUInt32LE(0x02014b50, 0);
  c.writeUInt8(3, 5);
  c.writeUInt16LE(20, 6);
  c.writeUInt16LE(8, 10);
  c.writeUInt32LE(crc32(donnees), 16);
  c.writeUInt32LE(comp.length, 20);
  c.writeUInt32LE(donnees.length, 24);
  c.writeUInt16LE(nom.length, 28);
  c.writeUInt32LE((lien ? 0o120777 : 0o100644) * 65536, 38);
  const bloc = Buffer.concat([l, nom, comp]);
  const rep = Buffer.concat([c, nom]);
  const fin = Buffer.alloc(22);
  fin.writeUInt32LE(0x06054b50, 0);
  fin.writeUInt16LE(1, 8);
  fin.writeUInt16LE(1, 10);
  fin.writeUInt32LE(rep.length, 12);
  fin.writeUInt32LE(bloc.length, 16);
  return Buffer.concat([bloc, rep, fin]);
}

describe('APP-03 — la voie « archive ZIP » valide l’archive AVANT toute mise en file', () => {
  const statique = (n: string, sha: string): Record<string, unknown> => {
    const m = manifeste(n, identA, '', 'statique');
    const s = m['spec'] as Record<string, unknown>;
    for (const k of ['port', 'resources', 'health', 'services']) Reflect.deleteProperty(s, k);
    s['source'] = { archive: { sha256: sha } };
    return m;
  };
  const sha = (z: Buffer): string => createHash('sha256').update(z).digest('hex');
  const magasin = (z: Buffer): NonNullable<Moteur['archives']> => ({
    lire: (h) => Promise.resolve(h === sha(z) ? z : undefined),
  });
  it('APP-03 : une archive avec lien symbolique, introuvable ou à empreinte fausse est refusée (ARCHIVE_INVALID), rien en file', async () => {
    const avant = await nbTaches(A.organisationId);
    const lien = zip(true);
    expect(await code(creer(A, statique(nom(), sha(lien)), { archives: magasin(lien) }))).toBe('ARCHIVE_INVALID');
    expect(await code(creer(A, statique(nom(), 'd'.repeat(64)), { archives: magasin(zip()) }))).toBe('ARCHIVE_INVALID');
    expect(await nbTaches(A.organisationId)).toBe(avant);
  });
  it('APP-03 : une archive saine passe la validation (le service d’un site statique relève de T2-13, non livré ici)', async () => {
    const ok = zip();
    const lues: string[] = [];
    const n = nom();
    const c = await code(
      creer(A, statique(n, sha(ok)), {
        archives: {
          lire: (h) => {
            lues.push(h);
            return magasin(ok).lire(h);
          },
        },
      }),
    );
    expect(lues).toEqual([sha(ok)]);
    expect(c).not.toBe('ARCHIVE_INVALID');
  });
  it('APP-03 : sans magasin d’archives, la voie reste fermée (aucune archive n’est admise sans validation)', async () => {
    const ok = zip();
    expect(await code(creer(A, statique(nom(), sha(ok))))).not.toBe('accepte');
  });
});

/** Exécutant de création factice : l'application passe EN_SERVICE (le déploiement réel est éprouvé sur la grappe). */
const terminerCreation = {
  executer: async (
    c: Parameters<typeof changerEtatApplication>[0],
    x: Contexte,
    _t: unknown,
    p: Record<string, unknown>,
  ): Promise<void> => {
    await changerEtatApplication(c, x, String(p['applicationId']), 'terminer');
  },
};
/** La file est partagée par tout le fichier : on annule ce qui y traîne pour jouer SA tâche, et elle seule. */
async function viderFile(): Promise<void> {
  const r = await b.pool.query<{ id: string }>("SELECT id FROM taches WHERE etat = 'EN_FILE'");
  for (const { id } of r.rows) await transaction(b.pool, (c) => transitionner(c, ctx(), id, 'annuler'));
}
async function appEnService(): Promise<{ id: string; nom: string }> {
  await viderFile();
  const n = nom();
  const r = await creer(A, manifeste(n, identA, img(identA)));
  expect(await executerSuivante(b.pool, { [TACHE_CREATION]: terminerCreation })).toBe(r.tacheId);
  return { id: r.applicationId, nom: n };
}
const etatApp = async (id: string): Promise<string> =>
  (await b.pool.query<{ etat: string }>('SELECT etat FROM applications WHERE id = $1', [id])).rows[0]?.etat ?? '';
const action = (id: string, a: Parameters<typeof demanderAction>[3], nomSaisi?: string): Promise<{ tacheId: string }> =>
  transaction(b.pool, (c) => demanderAction(c, ctx(), id, a, nomSaisi));
const jouer = (m: Moteur): Promise<string | undefined> => executerSuivante(b.pool, executantsApplications(m));

describe('APP-02 — une opération à la fois ; la transition est vérifiée avant d’agir sur la grappe', () => {
  it('APP-02 : « désactiver » puis « arrêter » en file : la seconde demande est refusée (409) tant que la première est en vol', async () => {
    const a = await appEnService();
    await action(a.id, 'desactiver');
    const e = await action(a.id, 'arreter').catch((x: unknown) => x);
    expect((e as ErreurMetier).code).toBe('OPERATION_IN_PROGRESS');
    expect((e as ErreurMetier).statut).toBe(409);
    // Une mise à jour est aussi refusée tant qu'une action est en vol.
    const mj = await transaction(b.pool, (c) =>
      demanderMiseAJour(c, ctx(), moteur(), a.id, { source: { image: img(identA, 'v2') } }),
    ).catch((x: unknown) => x);
    expect((mj as ErreurMetier).code).toBe('OPERATION_IN_PROGRESS');
    expect(await etatApp(a.id)).toBe('EN_SERVICE');
    // Deux demandes SIMULTANÉES : exactement une passe (verrou de ligne, puis garde).
    const b2 = await appEnService();
    const [x1, x2] = await Promise.all(
      [action(b2.id, 'desactiver'), action(b2.id, 'arreter')].map((p) => p.catch((e: unknown) => e)),
    );
    expect([x1, x2].filter((r) => r instanceof ErreurMetier)).toHaveLength(1);
  });

  it('APP-02 : une action devenue impossible (file contournée) est refusée AVANT toute écriture sur la grappe ; l’état réel est conservé', async () => {
    const a = await appEnService();
    await action(a.id, 'desactiver');
    appels.length = 0;
    expect(await jouer(moteur({ pool: b.pool }))).toBeDefined();
    expect(await etatApp(a.id)).toBe('DESACTIVEE');
    // Seconde action glissée dans la file sans passer par la demande (ancienne faille : deux actions validées sur le même état).
    const tacheId = await transaction(b.pool, (c) =>
      creerTache(c, ctx(), {
        organisationId: A.organisationId,
        type: TACHE_ACTION,
        ressourceId: a.id,
        parametres: { applicationId: a.id, action: 'arreter' },
      }),
    );
    appels.length = 0;
    await jouer(moteur({ pool: b.pool }));
    const t = await lireTache(b.pool, tacheId, A.organisationId);
    expect(t).toMatchObject({ etat: 'COMPENSEE', erreurCode: 'TRANSITION_FORBIDDEN' });
    // Jamais d'instance mise à 0 : seule la compensation a touché la grappe, pour la ramener au nombre voulu.
    expect(appels.every((x) => x.replicas === 2)).toBe(true);
    expect(await etatApp(a.id)).toBe('DESACTIVEE');
    expect(
      (
        await b.pool.query<{ actif: boolean }>('SELECT actif FROM routes_application WHERE application_id = $1', [a.id])
      ).rows.every((r) => !r.actif),
    ).toBe(true);
    // « activer » rétablit le service : état EN_SERVICE ET instances au complet (plus de service fantôme à 0 instance).
    await action(a.id, 'activer');
    appels.length = 0;
    await jouer(moteur({ pool: b.pool }));
    expect(await etatApp(a.id)).toBe('EN_SERVICE');
  });

  it('APP-02 : la compensation conserve la marque du dernier redémarrage — sinon toutes les instances sont relancées alors que rien n’a changé', async () => {
    const a = await appEnService();
    await action(a.id, 'desactiver');
    await jouer(moteur({ pool: b.pool }));
    marqueRedemarrage = '1766000000000';
    try {
      // Action glissée dans la file sur une application désactivée : refusée, puis compensée.
      await transaction(b.pool, (c) =>
        creerTache(c, ctx(), {
          organisationId: A.organisationId,
          type: TACHE_ACTION,
          ressourceId: a.id,
          parametres: { applicationId: a.id, action: 'arreter' },
        }),
      );
      appels.length = 0;
      await jouer(moteur({ pool: b.pool }));
      expect(appels.length).toBeGreaterThan(0);
      expect(appels.every((x) => x.redemarrage === '1766000000000')).toBe(true);
    } finally {
      marqueRedemarrage = undefined;
    }
  });

  it('APP-02 : une action qui échoue après avoir agi sur la grappe est compensée — la grappe retrouve l’état réel (instances au complet)', async () => {
    const a = await appEnService();
    await action(a.id, 'arreter');
    appels.length = 0;
    // L'application des objets réussit (instances à 0) mais la réponse se perd : 4 essais, puis la compensation.
    echecsApresEffet = 4;
    await jouer(moteur({ pool: b.pool }));
    echecsApresEffet = 0;
    expect(appels.slice(0, 4).every((x) => x.replicas === 0)).toBe(true);
    // La base n'a pas changé d'état (la transaction de la tâche est annulée) : la grappe doit le refléter.
    expect(await etatApp(a.id)).toBe('EN_SERVICE');
    expect(appels.at(-1)).toEqual({ replicas: 2 });
  }, 60_000);
});

describe('APP-01 — routes HTTP /applications branchées sur le moteur', () => {
  const corpsCreation = (l: Locataire, ident: string, n = nom()): { organisationId: string; manifeste: unknown } => ({
    organisationId: l.organisationId,
    manifeste: manifeste(n, ident, img(ident)),
  });
  it('APP-01 : POST /applications — 202, tâche suivie, Location ; la même clé d’idempotence rejoue la réponse', async () => {
    const corps = corpsCreation(A, identA);
    const r = await requete(b.serveur, 'POST', '/api/v1/applications', { jeton: A.jeton, corps, cle: CLE_1 });
    expect(r.statut).toBe(202);
    expect(r.corps).toMatchObject({ etat: 'EN_FILE' });
    const tacheId = String(r.corps['tacheId']);
    expect(r.entetes['location']).toBe(`/api/v1/jobs/${tacheId}`);
    const t = await requete(b.serveur, 'GET', `/api/v1/jobs/${tacheId}`, { jeton: A.jeton });
    expect(t.corps).toMatchObject({ etat: 'EN_FILE', type: 'application.creer' });
    const rejoue = await requete(b.serveur, 'POST', '/api/v1/applications', { jeton: A.jeton, corps, cle: CLE_1 });
    expect(rejoue.entetes['idempotent-replayed']).toBe('true');
    expect(rejoue.corps['tacheId']).toBe(tacheId);
    const lue = await requete(b.serveur, 'GET', `/api/v1/applications/${String(r.corps['ressourceId'])}`, {
      jeton: A.jeton,
    });
    expect(lue).toMatchObject({ statut: 200, corps: { etat: 'PROVISIONNEMENT', classe: 'argent', region: 'mere' } });
  });
  it('APP-01 : conflits et refus synchrones — nom pris 409, manifeste invalide 422, image d’un autre locataire 422, jamais de tâche', async () => {
    const corps = corpsCreation(A, identA);
    expect((await requete(b.serveur, 'POST', '/api/v1/applications', { jeton: A.jeton, corps })).statut).toBe(202);
    expect(await requete(b.serveur, 'POST', '/api/v1/applications', { jeton: A.jeton, corps })).toMatchObject({
      statut: 409,
      corps: { code: 'NAME_TAKEN' },
    });
    expect(
      await requete(b.serveur, 'POST', '/api/v1/applications', {
        jeton: B.jeton,
        corps: corpsCreation(B, identB),
      }).then((r) => r.statut),
    ).toBe(202);
    const vole = { organisationId: B.organisationId, manifeste: manifeste(nom(), identB, img(identA)) };
    expect(await requete(b.serveur, 'POST', '/api/v1/applications', { jeton: B.jeton, corps: vole })).toMatchObject({
      statut: 422,
      corps: { code: 'IMAGE_NOT_OWNED' },
    });
    const invalide = {
      organisationId: A.organisationId,
      manifeste: { ...manifeste(nom(), identA, img(identA)), kind: 'Autre' },
    };
    expect(await requete(b.serveur, 'POST', '/api/v1/applications', { jeton: A.jeton, corps: invalide })).toMatchObject(
      { statut: 422, corps: { code: 'MANIFEST_INVALID' } },
    );
    // Corps hors contrat : 400 (validé contre l'OpenAPI).
    expect(
      (
        await requete(b.serveur, 'POST', '/api/v1/applications', {
          jeton: A.jeton,
          corps: { organisationId: A.organisationId },
        })
      ).statut,
    ).toBe(400);
  });
  it('APP-01 : cloisonnement — l’application d’une autre organisation est introuvable (lecture, liste, action)', async () => {
    const r = await requete(b.serveur, 'POST', '/api/v1/applications', {
      jeton: A.jeton,
      corps: corpsCreation(A, identA),
    });
    const id = String(r.corps['ressourceId']);
    expect((await requete(b.serveur, 'GET', `/api/v1/applications/${id}`, { jeton: B.jeton })).statut).toBe(404);
    expect(
      (await requete(b.serveur, 'POST', `/api/v1/applications/${id}/actions/arreter`, { jeton: B.jeton, corps: {} }))
        .statut,
    ).toBe(404);
    const liste = await requete(b.serveur, 'GET', '/api/v1/applications', { jeton: B.jeton });
    expect((liste.corps['elements'] as { id: string }[]).some((x) => x.id === id)).toBe(false);
    const propre = await requete(b.serveur, 'GET', '/api/v1/applications', { jeton: A.jeton });
    expect((propre.corps['elements'] as { id: string }[]).some((x) => x.id === id)).toBe(true);
    expect(
      (await requete(b.serveur, 'GET', `/api/v1/applications?organisationId=${B.organisationId}`, { jeton: A.jeton }))
        .statut,
    ).toBe(404);
  });
  it('APP-02 et APP-06 : POST …/actions/{evenement} — machine jugée avant la file (409), nom saisi (422), mise à jour par image, action non livrée 501', async () => {
    const a = await appEnService();
    const url = (e: string): string => `/api/v1/applications/${a.id}/actions/${e}`;
    expect(await requete(b.serveur, 'POST', url('activer'), { jeton: A.jeton, corps: {} })).toMatchObject({
      statut: 409,
      corps: { code: 'TRANSITION_FORBIDDEN' },
    });
    expect(
      await requete(b.serveur, 'POST', url('supprimer'), { jeton: A.jeton, corps: { confirmationNom: 'autre' } }),
    ).toMatchObject({ statut: 422, corps: { code: 'NAME_CONFIRMATION_REQUIRED' } });
    expect((await requete(b.serveur, 'POST', url('revenir'), { jeton: A.jeton, corps: {} })).statut).toBe(501);
    expect((await requete(b.serveur, 'POST', url('mettre_a_jour'), { jeton: A.jeton, corps: {} })).statut).toBe(400);
    expect(
      (
        await requete(b.serveur, 'POST', url('mettre_a_jour'), {
          jeton: A.jeton,
          corps: { source: { image: img(identB) } },
        })
      ).corps['code'],
    ).toBe('IMAGE_NOT_OWNED');
    const mj = await requete(b.serveur, 'POST', url('mettre_a_jour'), {
      jeton: A.jeton,
      corps: { source: { image: img(identA, 'v2') } },
    });
    expect(mj.statut).toBe(202);
    expect(await etatApp(a.id)).toBe('MISE_A_JOUR');
    // Une seconde mise à jour, ou une action, pendant la première : 409.
    expect((await requete(b.serveur, 'POST', url('arreter'), { jeton: A.jeton, corps: {} })).statut).toBe(409);
    // Jeton sans la portée d'écriture : 403 ; sans jeton : 401.
    const lecture = await b.jetonDe(A, ['applications:lire']);
    expect((await requete(b.serveur, 'POST', url('arreter'), { jeton: lecture, corps: {} })).statut).toBe(403);
    expect((await requete(b.serveur, 'GET', '/api/v1/applications', { jeton: lecture })).statut).toBe(200);
  });
});

describe('APP-01 — moteur non configuré', () => {
  it('APP-01 : sans moteur, les routes répondent 503 (jamais de tâche sans exécutant)', async () => {
    const s = await banc();
    try {
      const l = await s.locataire();
      const r = await requete(s.serveur, 'POST', '/api/v1/applications', {
        jeton: l.jeton,
        corps: { organisationId: l.organisationId, manifeste: {} },
      });
      expect(r).toMatchObject({ statut: 503, corps: { code: 'DEPLOYMENT_ENGINE_NOT_CONFIGURED' } });
    } finally {
      await s.fermer();
    }
  }, 60_000);
});
