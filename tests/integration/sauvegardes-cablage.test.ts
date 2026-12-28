/**
 * T3-03 (câblage h4) — le point d'entrée câble les sauvegardes (BAK-01, BAK-02, BAK-04) : la configuration vient de
 * l'ENVIRONNEMENT (`SOUVERAIN_SAUVEGARDES_*`, aucune valeur réelle ni clé privée) ; complète, `demarrer()` lance la
 * tâche de fond (sauvegarde chiffrée déposée sur un « site de sauvegarde » S3 d'essai) et branche `Moteur.donnees`
 * (la suppression d'une application déclenche la sauvegarde finale) ; absente, la fonction est désactivée de façon
 * explicite ; à moitié posée, le démarrage est refusé. NON VÉRIFIÉ ici : Garage réel (dépôt S3 d'essai), CloudNativePG,
 * exécution des commandes de sauvegarde dans les pods.
 */
import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  changerEtatApplication,
  demanderAction,
  demanderCreation,
  executantsApplications,
  TACHE_CREATION,
  type Moteur,
} from '../../apps/api/src/domaine/applications.js';
import type { ObjetKube, PorteEspaces } from '../../apps/api/src/domaine/deploiement.js';
import type { Contexte } from '../../apps/api/src/domaine/organisations.js';
import { ChiffreurAge } from '../../apps/api/src/domaine/sauvegardes-chiffrement.js';
import type { MoteurSauvegardes } from '../../apps/api/src/domaine/sauvegardes.js';
import { attribuer } from '../../apps/api/src/domaine/noms.js';
import { creerOrganisation } from '../../apps/api/src/domaine/organisations.js';
import { executerSuivante } from '../../apps/api/src/domaine/taches.js';
import { transaction } from '../../apps/api/src/donnees/base.js';
import { enregistrerEvenement } from '../../apps/api/src/donnees/evenements.js';
import { sauvegardesDeLEnvironnement } from '../../apps/api/src/infra/sauvegardes-env.js';
import { demarrer, moteurDeLEnvironnement, porteDonnees } from '../../apps/api/src/principal.js';
import { baseDeTest } from './base.js';
import { DepotMemoire, genererCles, octets, SourceMemoire, SourcesMemoire } from './sauvegardes-banc.js';

const R = new URL('../../', import.meta.url).pathname;
const dossier = mkdtempSync(join(tmpdir(), 'sauvegardes-env-'));
const cles = genererCles();
const cleS3 = { id: `GK${randomBytes(12).toString('hex')}`, secret: randomBytes(32).toString('hex') };
const fichierCle = join(dossier, 'cle.json');
writeFileSync(fichierCle, JSON.stringify(cleS3));
const fichierIdentite = join(dossier, 'identite.txt');
writeFileSync(fichierIdentite, `# identité d'essai\n${cles.identite}\n`);
const donneesPlateforme = join(dossier, 'supervision');
mkdirSync(donneesPlateforme);
const MARQUEUR = `marqueur-${randomBytes(6).toString('hex')}`;
writeFileSync(join(donneesPlateforme, 'regles.yaml'), MARQUEUR);
const fichierSources = join(dossier, 'sources.json');
writeFileSync(
  fichierSources,
  JSON.stringify({ plateforme: { supervision: { dossiers: { regles: donneesPlateforme } } } }),
);

const envSauvegardes = (s3: string, extra: Record<string, string> = {}): Record<string, string> => ({
  SOUVERAIN_SAUVEGARDES_S3: s3,
  SOUVERAIN_SAUVEGARDES_REGION: 'souverain',
  SOUVERAIN_SAUVEGARDES_COMPARTIMENT: 'sauvegardes',
  SOUVERAIN_SAUVEGARDES_CLE: fichierCle,
  SOUVERAIN_SAUVEGARDES_DESTINATAIRE: cles.destinataire,
  SOUVERAIN_SAUVEGARDES_SOURCES: fichierSources,
  ...extra,
});

let base: Awaited<ReturnType<typeof baseDeTest>>;
beforeAll(async () => {
  base = await baseDeTest();
}, 120_000);
afterAll(async () => {
  await base.fermer();
  rmSync(dossier, { recursive: true, force: true });
});

describe('BAK-01, BAK-04 — configuration des sauvegardes lue de l’environnement (échec fermé)', () => {
  it('BAK-01 : aucune variable SOUVERAIN_SAUVEGARDES_* → fonction désactivée, explicitement (undefined)', () => {
    expect(sauvegardesDeLEnvironnement({ SOUVERAIN_PROFIL: 'dev' })).toBeUndefined();
    expect(sauvegardesDeLEnvironnement({ SOUVERAIN_SAUVEGARDES_S3: '' })).toBeUndefined();
  });

  it('BAK-04 : à moitié posée, le démarrage est refusé en nommant la variable manquante (clé, destinataire, sources compris)', () => {
    const complete = envSauvegardes('http://garage-sauvegarde.invalid:3900');
    for (const nom of Object.keys(complete)) {
      const reste = Object.fromEntries(Object.entries(complete).filter(([k]) => k !== nom));
      expect(() => sauvegardesDeLEnvironnement(reste), nom).toThrow(nom);
    }
  });

  it('BAK-04 : valeurs invalides refusées (URL, compartiment, destinataire age, clé S3, sources, intervalle)', () => {
    const complete = envSauvegardes('http://garage-sauvegarde.invalid:3900');
    const mauvaiseCle = join(dossier, 'mauvaise.json');
    writeFileSync(mauvaiseCle, JSON.stringify({ id: 'x', secret: 'y' }));
    const sourcesInvalides = join(dossier, 'sources-invalides.json');
    writeFileSync(
      sourcesInvalides,
      JSON.stringify({ applications: { 'app-1': { commande: ['relatif'], bases: ['b'] } } }),
    );
    const pasJson = join(dossier, 'pas-json.json');
    writeFileSync(pasJson, 'pas du json');
    const invalides: [string, string][] = [
      ['SOUVERAIN_SAUVEGARDES_S3', 'ftp://x'],
      ['SOUVERAIN_SAUVEGARDES_COMPARTIMENT', 'Mauvais_Nom'],
      ['SOUVERAIN_SAUVEGARDES_DESTINATAIRE', 'AGE-SECRET-KEY-1ABC'],
      ['SOUVERAIN_SAUVEGARDES_DESTINATAIRE', 'age1court'],
      ['SOUVERAIN_SAUVEGARDES_CLE', mauvaiseCle],
      ['SOUVERAIN_SAUVEGARDES_CLE', join(dossier, 'absente.json')],
      ['SOUVERAIN_SAUVEGARDES_SOURCES', sourcesInvalides],
      ['SOUVERAIN_SAUVEGARDES_SOURCES', pasJson],
      ['SOUVERAIN_SAUVEGARDES_SOURCES', join(dossier, 'absente.json')],
      ['SOUVERAIN_SAUVEGARDES_INTERVALLE_S', '0'],
      ['SOUVERAIN_SAUVEGARDES_INTERVALLE_S', '7200'],
      ['SOUVERAIN_SAUVEGARDES_INTERVALLE_S', 'abc'],
    ];
    for (const [nom, v] of invalides)
      expect(() => sauvegardesDeLEnvironnement({ ...complete, [nom]: v }), `${nom}=${v}`).toThrow(nom);
  });

  it('BAK-04 : l’identité de restauration n’est lue qu’à la demande (fichier absent = restauration refusée) et ne doit pas être une clé mal formée', async () => {
    const pool = base.pool;
    const sans = sauvegardesDeLEnvironnement(envSauvegardes('http://garage-sauvegarde.invalid:3900'))?.creer(pool);
    expect(sans?.identite).toBeUndefined();
    const avec = sauvegardesDeLEnvironnement(
      envSauvegardes('http://garage-sauvegarde.invalid:3900', { SOUVERAIN_SAUVEGARDES_IDENTITE: fichierIdentite }),
    )?.creer(pool);
    expect(await avec?.identite?.()).toBe(cles.identite);
    const mauvaise = join(dossier, 'identite-mauvaise.txt');
    writeFileSync(mauvaise, 'pas une identité');
    const m = sauvegardesDeLEnvironnement(
      envSauvegardes('http://garage-sauvegarde.invalid:3900', { SOUVERAIN_SAUVEGARDES_IDENTITE: mauvaise }),
    )?.creer(pool);
    await expect(m?.identite?.()).rejects.toThrow('identité');
    const absente = sauvegardesDeLEnvironnement(
      envSauvegardes('http://garage-sauvegarde.invalid:3900', {
        SOUVERAIN_SAUVEGARDES_IDENTITE: join(dossier, 'pas-encore-fournie.txt'),
      }),
    )?.creer(pool);
    await expect(absente?.identite?.()).rejects.toMatchObject({ code: 'RESTORE_KEY_UNAVAILABLE', statut: 503 });
  });
});

describe('BAK-01, BAK-04 — le point d’entrée lance les sauvegardes (tâche de fond) et refuse une configuration partielle', () => {
  let s3: Server;
  let urlS3 = '';
  const objets = new Map<string, Buffer>();
  const envBase = (): Record<string, string> => ({
    SOUVERAIN_PROFIL: 'dev',
    SOUVERAIN_PG_MIGRATION: base.url,
    SOUVERAIN_PG_APP: base.urlApp,
    SOUVERAIN_ECOUTE: '127.0.0.1:0',
    SOUVERAIN_CONSOMMATION_INTERVALLE_S: '86400',
  });

  beforeAll(async () => {
    s3 = createServer((req, rep) => {
      const chemin = (req.url ?? '').split('?')[0] ?? '';
      const morceaux: Buffer[] = [];
      req.on('data', (c: Buffer) => morceaux.push(c));
      req.on('end', () => {
        if (req.method === 'PUT') {
          objets.set(chemin, Buffer.concat(morceaux));
          rep.writeHead(200);
          rep.end();
        } else if (objets.has(chemin)) {
          const o = objets.get(chemin) ?? Buffer.alloc(0);
          rep.writeHead(200, { 'content-length': String(o.length) });
          rep.end(req.method === 'HEAD' ? undefined : o);
        } else {
          rep.writeHead(404);
          rep.end();
        }
      });
    });
    await new Promise<void>((ok) => s3.listen(0, '127.0.0.1', ok));
    urlS3 = `http://127.0.0.1:${String((s3.address() as { port: number }).port)}`;
  });
  afterAll(() => {
    s3.close();
  });

  it('BAK-01 et BAK-04 : configuration complète → une sauvegarde CHIFFRÉE de la donnée de la plateforme (BAK-08) est déposée sur le site de sauvegarde et cataloguée', async () => {
    const s = await demarrer({ ...envBase(), ...envSauvegardes(urlS3, { SOUVERAIN_SAUVEGARDES_INTERVALLE_S: '1' }) });
    try {
      const fin = Date.now() + 40_000;
      let ligne: { id: string; declencheur: string } | undefined;
      while (Date.now() < fin && ligne === undefined) {
        ligne = (
          await base.pool.query<{ id: string; declencheur: string }>(
            "SELECT id, declencheur FROM sauvegardes WHERE sujet = 'plateforme:supervision' AND etat = 'REUSSIE'",
          )
        ).rows[0];
        if (ligne === undefined) await new Promise((ok) => setTimeout(ok, 500));
      }
      expect(ligne, 'sauvegarde de la plateforme non produite').toBeDefined();
      expect(ligne?.declencheur).toBe('automatique');
      const cle = `/sauvegardes/sauvegardes/plateforme/supervision/${ligne?.id ?? ''}/regles.age`;
      const depose = objets.get(cle);
      expect(depose, [...objets.keys()].join(',')).toBeDefined();
      // BAK-04 : la donnée ne sort du site que chiffrée.
      expect(depose?.toString('latin1')).not.toContain(MARQUEUR);
      expect(depose?.subarray(0, 21).toString('latin1')).toBe('age-encryption.org/v1');
      // La même clé n'a jamais reçu de clair : le déchiffrement par l'identité du site rend l'archive du dossier.
      const clair = await new ChiffreurAge().dechiffrer(new Uint8Array(depose ?? []), cles.identite);
      expect(Buffer.from(clair).includes(Buffer.from(MARQUEUR))).toBe(true);
    } finally {
      await s.fermer();
    }
  }, 120_000);

  it('BAK-01 : sans variable SOUVERAIN_SAUVEGARDES_*, rien n’est sauvegardé et rien n’est faussement réussi (aucune ligne de catalogue)', async () => {
    const avant = Number(
      (await base.pool.query<{ n: string }>('SELECT count(*) AS n FROM sauvegardes')).rows[0]?.n ?? 0,
    );
    const s = await demarrer(envBase());
    try {
      await new Promise((ok) => setTimeout(ok, 2500));
    } finally {
      await s.fermer();
    }
    expect(Number((await base.pool.query<{ n: string }>('SELECT count(*) AS n FROM sauvegardes')).rows[0]?.n)).toBe(
      avant,
    );
  }, 60_000);

  it('BAK-04 : configuration partielle → le démarrage est refusé (variable nommée), avant toute écoute', async () => {
    const sans = Object.fromEntries(
      Object.entries(envSauvegardes(urlS3)).filter(([k]) => k !== 'SOUVERAIN_SAUVEGARDES_DESTINATAIRE'),
    );
    await expect(demarrer({ ...envBase(), ...sans })).rejects.toThrow('SOUVERAIN_SAUVEGARDES_DESTINATAIRE');
  }, 60_000);
});

describe('BAK-02 — la suppression d’une application déclenche la sauvegarde finale (Moteur.donnees câblé)', () => {
  const REG = 'registre.souverain.internal:5000';
  const D = `sha256:${'a'.repeat(64)}`;
  const depot = new DepotMemoire();
  const sources = new SourcesMemoire();
  const appliques: number[] = [];
  let organisationId = '';
  let ident = '';
  let extension = '';
  const horloge = new Date();
  let engine: MoteurSauvegardes;
  const ctx = (): Contexte => ({ auteur: 'essai:cablage', correlation: randomBytes(16).toString('hex') });
  const grappe: PorteEspaces = {
    appliquer: (o: readonly ObjetKube[]) => {
      for (const x of o) if (x.kind === 'Deployment') appliques.push((x['spec'] as { replicas: number }).replicas);
      return Promise.resolve();
    },
    supprimer: () => Promise.resolve(),
    supprimerEspace: () => Promise.resolve(),
    espaceExiste: () => Promise.resolve(true),
    etatDeploiement: () => Promise.resolve(undefined),
    adresseService: () => Promise.resolve('10.43.0.9'),
  };
  const moteur = (avecDonnees = true): Moteur => ({
    pool: base.pool,
    grappe,
    chaine: undefined as never,
    registreInterne: REG,
    quotas: { memoireOctets: 2 ** 40, processeurMillicoeurs: 10 ** 6, disqueOctets: 2 ** 50 },
    modeleEspace: '',
    delaiPretMs: 1000,
    ...(avecDonnees ? { donnees: porteDonnees(engine) } : {}),
  });
  const terminerCreation = {
    executer: async (
      c: Parameters<typeof changerEtatApplication>[0],
      x: Contexte,
      _t: unknown,
      p: Record<string, unknown>,
    ): Promise<void> => {
      const id = String(p['applicationId']);
      await changerEtatApplication(c, x, id, 'terminer');
      // Le nom réservé devient actif, comme à la fin d'une création réelle (la suppression le libère ensuite).
      const a = await c.query<{ nom_id: string }>('SELECT nom_id FROM applications WHERE id = $1', [id]);
      await attribuer(c, x, a.rows[0]?.nom_id ?? '', organisationId);
    },
  };

  beforeAll(async () => {
    engine = {
      pool: base.pool,
      depot,
      chiffreur: new ChiffreurAge(),
      destinataire: cles.destinataire,
      sources,
      maintenant: () => horloge,
    };
    ident = `loc-${randomBytes(5).toString('hex')}`;
    extension = `cbl${randomBytes(3).toString('hex')}`;
    await transaction(base.pool, async (c) => {
      organisationId = await creerOrganisation(c, ctx(), ident, ident);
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

  const appEnService = async (): Promise<{ id: string; nom: string; technique: string }> => {
    const nom = `cbl${randomBytes(3).toString('hex')}`;
    const manifeste = {
      apiVersion: 'souverain/v1',
      kind: 'Application',
      metadata: { name: nom, organization: ident },
      spec: {
        domain: `${nom}.${extension}`,
        template: 'web',
        class: 'argent',
        region: 'mere',
        source: { image: `${REG}/${ident}/site@${D}` },
        port: 8080,
        resources: { limits: { cpu: '100m', memory: '64Mi' } },
        health: { readiness: '/ok', liveness: '/ok' },
        services: { cache: { memory: '64Mi' }, sessions: 'cache' },
      },
    };
    const r = await transaction(base.pool, (c) => demanderCreation(c, ctx(), moteur(), organisationId, manifeste));
    expect(await executerSuivante(base.pool, { [TACHE_CREATION]: terminerCreation })).toBe(r.tacheId);
    const t = await base.pool.query<{ identifiant_technique: string }>(
      'SELECT identifiant_technique FROM applications WHERE id = $1',
      [r.applicationId],
    );
    return { id: r.applicationId, nom, technique: t.rows[0]?.identifiant_technique ?? '' };
  };
  const etat = async (id: string): Promise<string> =>
    (await base.pool.query<{ etat: string }>('SELECT etat FROM applications WHERE id = $1', [id])).rows[0]?.etat ?? '';
  const finales = async (id: string): Promise<{ etat: string; reference: boolean }[]> =>
    (
      await base.pool.query<{ etat: string; reference: boolean }>(
        "SELECT etat, reference FROM sauvegardes WHERE application_id = $1 AND declencheur = 'finale'",
        [id],
      )
    ).rows;

  it('BAK-02 : supprimer une application dépose d’abord une sauvegarde finale (de référence, réussie) ; seulement ensuite l’application est supprimée', async () => {
    const a = await appEnService();
    const source = new SourceMemoire(new Map([['base_a', octets('donnees-de-a')]]));
    sources.parSujet.set(`application:${a.id}`, source);
    await transaction(base.pool, (c) => demanderAction(c, ctx(), a.id, 'supprimer', a.nom));
    expect(await executerSuivante(base.pool, executantsApplications(moteur()))).toBeDefined();
    expect(await finales(a.id)).toEqual([{ etat: 'REUSSIE', reference: true }]);
    expect(await etat(a.id)).toBe('RETENTION');
    expect(depot.objets.size).toBeGreaterThan(0);
  }, 60_000);

  it('BAK-02 : si la sauvegarde finale échoue, RIEN n’est supprimé (l’application reste en service, l’échec est catalogué)', async () => {
    const a = await appEnService();
    const source = new SourceMemoire(new Map([['base_a', octets('donnees')]]));
    source.panne = new Error('panne de la source');
    sources.parSujet.set(`application:${a.id}`, source);
    appliques.length = 0;
    await transaction(base.pool, (c) => demanderAction(c, ctx(), a.id, 'supprimer', a.nom));
    await executerSuivante(base.pool, executantsApplications(moteur()));
    expect(await etat(a.id)).toBe('EN_SERVICE');
    expect((await finales(a.id)).every((l) => l.etat === 'ECHEC')).toBe(true);
    expect(appliques).not.toContain(0);
  }, 120_000);

  it('BAK-02 : sans service de sauvegarde (Moteur.donnees absent), la suppression est refusée (DATA_SERVICE_ABSENT), rien n’est supprimé', async () => {
    const a = await appEnService();
    await transaction(base.pool, (c) => demanderAction(c, ctx(), a.id, 'supprimer', a.nom));
    await executerSuivante(base.pool, executantsApplications(moteur(false)));
    expect(await etat(a.id)).toBe('EN_SERVICE');
    expect(await finales(a.id)).toEqual([]);
  }, 120_000);

  it('BAK-02 : la migration n’est pas livrée — après sa sauvegarde, la porte refuse (501 MIGRATION_NOT_DELIVERED), jamais de faux succès', async () => {
    await expect(porteDonnees(engine).migrer('x', 'm1')).rejects.toMatchObject({
      code: 'MIGRATION_NOT_DELIVERED',
      statut: 501,
    });
  });

  it('BAK-02 : moteurDeLEnvironnement branche la porte de sauvegarde sur le moteur de déploiement quand le service est configuré, et la laisse absente sinon', () => {
    const sa = join(dossier, 'sa');
    mkdirSync(sa, { recursive: true });
    writeFileSync(join(sa, 'ca.crt'), '');
    writeFileSync(join(sa, 'token'), 'jeton-de-banc');
    const pem = generateKeyPairSync('ec', { namedCurve: 'P-256' }).publicKey.export({ type: 'spki', format: 'pem' });
    const clesImages = join(dossier, 'cles-images.pem');
    writeFileSync(clesImages, pem);
    const env = {
      SOUVERAIN_PROFIL: 'dev',
      KUBERNETES_SERVICE_HOST: '127.0.0.1',
      KUBERNETES_SERVICE_PORT: '1',
      SOUVERAIN_REGISTRE_INTERNE: REG,
      SOUVERAIN_REGISTRE_URL: 'http://127.0.0.1:1',
      SOUVERAIN_CLES_SIGNATURE_IMAGES: clesImages,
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
    expect(moteurDeLEnvironnement(env, 'dev', base.pool, sa)?.donnees).toBeUndefined();
    expect(moteurDeLEnvironnement(env, 'dev', base.pool, sa, engine)?.donnees).toBeDefined();
  });
});
