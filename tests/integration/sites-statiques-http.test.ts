/**
 * APP-03, APP-09, SEC-13, API-04, ADM-06, ADM-12 — dépôt de l'archive d'un SITE STATIQUE par l'API, de bout en bout sur le
 * serveur NestJS réel (PostgreSQL et Valkey réels) : URL présignée de quarantaine → dépôt → contrôle (taille, structure,
 * antivirus) → publication (création ou mise à jour) → route de passerelle générée. Garage et l'espace de noms sont des
 * doublures en mémoire, clamd est un double qui parle le protocole INSTREAM réel (adaptateur de production) ; le parcours
 * sur Garage réel est tests/grappe/sites-statiques.test.ts. L'URL présignée n'est PAS rejouée contre un Garage ici : sa
 * signature et son plafond sont contrôlés, son expiration par Garage reste non vérifiée (tests/grappe/objets.test.ts).
 */
import { createHash, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse } from 'yaml';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  cleArchive,
  executantsApplications,
  type Moteur,
  type PorteStatique,
} from '../../apps/api/src/domaine/applications.js';
import { construireArchive } from '../../apps/api/src/domaine/archive-zip.js';
import type { ChaineConstruction } from '../../apps/api/src/domaine/construction.js';
import { DEPOTS_OUVERTS_MAX, RETENTION_DEPOT_MS } from '../../apps/api/src/domaine/depots-archive-site.js';
import type { PorteDonnees, PorteEspaces } from '../../apps/api/src/domaine/deploiement.js';
import type { AnalyseurAntivirus } from '../../apps/api/src/domaine/antivirus.js';
import type { DepotQuarantaine } from '../../apps/api/src/domaine/envoi-presigne.js';
import { changerEtatOrganisation } from '../../apps/api/src/domaine/organisations.js';
import { genererConfiguration, lireRegistrePasserelle } from '../../apps/api/src/domaine/passerelles.js';
import type { PorteSites } from '../../apps/api/src/domaine/site-statique.js';
import { executerSuivante, lireTache } from '../../apps/api/src/domaine/taches.js';
import { transaction } from '../../apps/api/src/donnees/base.js';
import { enregistrerEvenement } from '../../apps/api/src/donnees/evenements.js';
import { AnalyseurClamd } from '../../apps/api/src/infra/clamd.js';
import type { Manifeste } from '../../contracts/src/manifeste.js';
import { clamdDouble, EICAR } from '../sites/outils-site.js';
import type { ConfigApi } from '../../apps/api/src/http/serveur.js';
import { banc, requete, type Banc, type Locataire } from './api-base.js';

const R = new URL('../../', import.meta.url).pathname;
const SUFFIXE = randomBytes(3).toString('hex');
const EXTENSION = `h27${SUFFIXE}`;
const REGION = `h27${SUFFIXE}`;
const T0 = new Date('2026-12-29T10:00:00.000Z');
const TAILLE_MAX = 200_000;

let b: Banc;
let horloge = T0;
let double: Awaited<ReturnType<typeof clamdDouble>>;
let portMort = 0;
let analyseur: AnalyseurAntivirus;

let lecturesQuarantaine = 0;
const objets = new Map<string, Uint8Array>();
const quarantaine: DepotQuarantaine = {
  deposer: (c, o) => {
    objets.set(c, o);
    return Promise.resolve();
  },
  lire: (c) => {
    lecturesQuarantaine++;
    return Promise.resolve(objets.get(c) ?? null);
  },
  taille: (c) => Promise.resolve(objets.get(c)?.length ?? null),
  supprimer: (c) => {
    objets.delete(c);
    return Promise.resolve();
  },
};
const appels: string[] = [];
const publie = new Map<string, Map<string, Uint8Array>>();
const sites: PorteSites = {
  preparer: (s) => {
    appels.push(`preparer ${s}`);
    publie.set(s, publie.get(s) ?? new Map<string, Uint8Array>());
    return Promise.resolve();
  },
  deposer: (s, chemin, octets) => {
    appels.push(`deposer ${s} ${chemin}`);
    publie.get(s)?.set(chemin, octets);
    return Promise.resolve();
  },
  lister: (s) =>
    Promise.resolve(
      [...(publie.get(s) ?? new Map<string, Uint8Array>())].map(([chemin, o]) => ({ chemin, taille: o.length })),
    ),
  lire: (s, c) => Promise.resolve(publie.get(s)?.get(c) ?? null),
  retirer: (s, c) => {
    publie.get(s)?.delete(c);
    return Promise.resolve();
  },
  detruire: (s) => {
    publie.delete(s);
    return Promise.resolve();
  },
  amont: (s) => Promise.resolve({ amont: '10.43.11.167:3902', hote: `s-${s}.web.souverain.internal` }),
};
const espaces: PorteEspaces = {
  appliquer: () => Promise.resolve(),
  supprimer: () => Promise.resolve(),
  supprimerEspace: () => Promise.resolve(),
  espaceExiste: () => Promise.resolve(false),
  etatDeploiement: () => Promise.resolve(undefined),
  adresseService: () => Promise.resolve(undefined),
};
const donnees: PorteDonnees = {
  sauvegarder: () => Promise.resolve({ id: 'sauvegarde-essai' }),
  sauvegardeFinale: () => Promise.resolve({ id: 'sauvegarde-essai' }),
  migrer: () => Promise.reject(new Error('un site statique n’a pas de base')),
};
const statique: PorteStatique = {
  sites,
  quarantaine,
  analyseur: { analyser: (o) => analyseur.analyser(o) },
  limites: { tailleMax: TAILLE_MAX, fichiersMax: 100, fichierMax: 100_000, totalMax: 1_000_000, rapportMax: 100 },
  acces: {
    base: 'https://s3.public.invalid:3900',
    region: 'souverain',
    compartimentQuarantaine: 'quarantaine-sites',
    cleQuarantaine: { id: 'GK00000000000000000000000000', secret: 'a'.repeat(64) },
  },
};
const moteur: Moteur = {
  get pool() {
    return b.pool;
  },
  grappe: espaces,
  chaine: {} as ChaineConstruction,
  registreInterne: 'registre.interne:5000',
  quotas: { memoireOctets: 2 ** 40, processeurMillicoeurs: 10 ** 6, disqueOctets: 2 ** 50 },
  modeleEspace: readFileSync(join(R, 'infra/platform/admission/espace-locataire.yaml'), 'utf8'),
  options: { bancSansGvisor: true },
  statique,
  donnees,
};

beforeAll(async () => {
  double = await clamdDouble();
  const mort = await clamdDouble();
  portMort = mort.port;
  await mort.arreter();
  analyseur = new AnalyseurClamd({ hote: '127.0.0.1', port: double.port, delaiMs: 3000 });
  b = await banc({ config: { moteur, horloge: () => horloge } });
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
      EXTENSION,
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
}, 180_000);
afterAll(async () => {
  await double.arreter();
  await b.fermer();
});

const sain = () => analyseurDouble(double.port);
const analyseurDouble = (port: number): AnalyseurAntivirus =>
  new AnalyseurClamd({ hote: '127.0.0.1', port, delaiMs: 3000 });

const SAIN = [
  { chemin: 'index.html', octets: Buffer.from('<!doctype html><title>essai</title>') },
  { chemin: 'style.css', octets: Buffer.from('body{}') },
];
const archive = (fichiers: { chemin: string; octets: Buffer }[] = SAIN, graine = randomBytes(8).toString('hex')) => {
  const zip = construireArchive([...fichiers, { chemin: `v-${graine}.txt`, octets: Buffer.from(graine) }]);
  return { zip, sha: createHash('sha256').update(zip).digest('hex') };
};

const demander = (l: Locataire, o: { sha256: string; taille: number; organisationId?: string }, cle?: string | null) =>
  requete(b.serveur, 'POST', '/api/v1/applications/archives', {
    jeton: l.jeton,
    corps: { organisationId: o.organisationId ?? l.organisationId, sha256: o.sha256, taille: o.taille },
    ...(cle !== undefined ? { cle } : {}),
  });
const verifier = (l: Locataire, id: string, cle?: string | null) =>
  requete(b.serveur, 'POST', `/api/v1/applications/archives/${id}/actions/verifier`, {
    jeton: l.jeton,
    ...(cle !== undefined ? { cle } : {}),
  });
const lire = (l: Locataire, id: string) =>
  requete(b.serveur, 'GET', `/api/v1/applications/archives/${id}`, { jeton: l.jeton });

/** Demande, dépôt par « le client » (écriture directe en quarantaine) et rend l'identifiant du dépôt. */
async function deposer(l: Locataire, a: { zip: Buffer; sha: string }): Promise<string> {
  const d = await demander(l, { sha256: a.sha, taille: a.zip.length });
  expect(d.statut, JSON.stringify(d.corps)).toBe(201);
  objets.set(cleArchive(a.sha), new Uint8Array(a.zip));
  return String(d.corps['id']);
}

/** Copie sans une propriété facultative (exactOptionalPropertyTypes interdit de la mettre à undefined). */
const omettre = <T extends object, K extends keyof T>(o: T, k: K): Omit<T, K> =>
  Object.fromEntries(Object.entries(o).filter(([n]) => n !== k)) as Omit<T, K>;

const identifiantOrg = async (l: Locataire): Promise<string> =>
  (
    await b.pool.query<{ identifiant: string }>('SELECT identifiant FROM organisations WHERE id = $1', [
      l.organisationId,
    ])
  ).rows[0]?.identifiant ?? '';

const manifeste = async (l: Locataire, nom: string, sha: string): Promise<Manifeste> => {
  const m = parse(readFileSync(join(R, 'modeles/sites/vitrine/souverain.yaml'), 'utf8')) as {
    metadata: { name: string };
    spec: Record<string, unknown>;
  };
  return {
    ...m,
    metadata: { ...m.metadata, name: nom, organization: await identifiantOrg(l) },
    spec: { ...m.spec, domain: `${nom}.${EXTENSION}`, region: REGION, source: { archive: { sha256: sha } } },
  } as unknown as Manifeste;
};
const nouveauNom = (): string => `h27${randomBytes(3).toString('hex')}`;

async function executer(tacheId: string, l: Locataire): Promise<string> {
  await executerSuivante(b.pool, executantsApplications(moteur));
  return (await lireTache(b.pool, tacheId, l.organisationId)).etat;
}

describe('APP-03, APP-09 — chemin complet : déposer → vérifier → publier → servir (serveur réel)', () => {
  it('APP-03, APP-09 : URL présignée de quarantaine → dépôt → contrôle → création du site → fichiers publiés, route de passerelle générée', async () => {
    horloge = T0;
    const l = await b.locataire();
    const a = archive();
    const d = await demander(l, { sha256: a.sha, taille: a.zip.length });
    expect(d.statut, JSON.stringify(d.corps)).toBe(201);
    expect(d.corps).toMatchObject({ sha256: a.sha, taille: a.zip.length, etat: 'DEMANDE' });
    const url = new URL(String(d.corps['url']));
    expect(url.origin).toBe('https://s3.public.invalid:3900');
    expect(url.pathname).toBe(`/quarantaine-sites/q/archives/${a.sha}`);
    expect(url.searchParams.get('X-Amz-SignedHeaders')).toBe('content-length;content-type;host');
    expect(url.searchParams.get('X-Amz-Expires')).toBe('300');
    expect(url.searchParams.get('X-Amz-Date')).toBe('20261229T100000Z');
    expect(d.entetes['location']).toBe(`/api/v1/applications/archives/${String(d.corps['id'])}`);
    // Avant tout dépôt : rien à contrôler.
    const pas = await verifier(l, String(d.corps['id']));
    expect(pas.statut).toBe(422);
    expect(JSON.stringify(pas.corps)).toContain('ARCHIVE_NOT_UPLOADED');
    objets.set(cleArchive(a.sha), new Uint8Array(a.zip));
    const v = await verifier(l, String(d.corps['id']));
    expect(v.statut, JSON.stringify(v.corps)).toBe(200);
    expect(v.corps).toMatchObject({ etat: 'VERIFIE', inventaire: { fichiers: 3 } });
    expect(await lire(l, String(d.corps['id']))).toMatchObject({ statut: 200, corps: { etat: 'VERIFIE' } });
    // Publication : la création existante, désignant l'archive par son empreinte.
    const nom = nouveauNom();
    appels.length = 0;
    const c = await requete(b.serveur, 'POST', '/api/v1/applications', {
      jeton: l.jeton,
      corps: { organisationId: l.organisationId, manifeste: await manifeste(l, nom, a.sha) },
    });
    expect(c.statut, JSON.stringify(c.corps)).toBe(202);
    expect(await executer(String(c.corps['tacheId']), l)).toBe('REUSSIE');
    expect(appels.filter((x) => x.startsWith('deposer'))).toHaveLength(3);
    const tech = (
      await b.pool.query<{ identifiant_technique: string }>(
        'SELECT identifiant_technique FROM applications WHERE id = $1',
        [String(c.corps['ressourceId'])],
      )
    ).rows[0]?.identifiant_technique;
    expect(publie.get(String(tech))?.get('style.css')?.length).toBe(6);
    // Servir : la route du registre devient la configuration de la passerelle (Caddy), jamais écrite à la main.
    const reg = await lireRegistrePasserelle(b.pool, REGION);
    const conf = genererConfiguration(reg.routes, reg.derogations, {
      maintenant: new Date(Date.now() + 30 * 86_400_000),
      socketAdmin: '/run/passerelle/admin.sock',
      dossierJournal: '/var/log/passerelle',
      dossierDonnees: '/data',
      acme: { repertoire: 'https://ca.region-b.bni:9000/acme/acme/directory', racine: '/conf/racine.pem', eab: false },
      repertoiresAcmeInternes: new Set(['https://ca.region-b.bni:9000/acme/acme/directory']),
    });
    expect(conf.anomalies).toEqual([]);
    expect(conf.caddyfile).toContain(`${nom}.${EXTENSION}`);
    expect(conf.caddyfile).toContain('reverse_proxy 10.43.11.167:3902');
    // L'archive de quarantaine est retirée par la publication.
    expect(objets.has(cleArchive(a.sha))).toBe(false);
  });

  it('APP-06 : mise à jour d’un site existant par POST /applications/{id}/actions/mettre_a_jour avec source.archive (schéma du contrat)', async () => {
    horloge = T0;
    const l = await b.locataire();
    const a1 = archive();
    await deposer(l, a1);
    const nom = nouveauNom();
    const c = await requete(b.serveur, 'POST', '/api/v1/applications', {
      jeton: l.jeton,
      corps: { organisationId: l.organisationId, manifeste: await manifeste(l, nom, a1.sha) },
    });
    expect(await executer(String(c.corps['tacheId']), l)).toBe('REUSSIE');
    const appId = String(c.corps['ressourceId']);
    const a2 = archive([...SAIN, { chemin: 'nouveau.html', octets: Buffer.from('<p>v2') }]);
    const id2 = await deposer(l, a2);
    expect((await verifier(l, id2)).statut).toBe(200);
    const m = await requete(b.serveur, 'POST', `/api/v1/applications/${appId}/actions/mettre_a_jour`, {
      jeton: l.jeton,
      corps: { source: { archive: { sha256: a2.sha } } },
    });
    expect(m.statut, JSON.stringify(m.corps)).toBe(202);
    expect(await executer(String(m.corps['tacheId']), l)).toBe('REUSSIE');
    const tech = (
      await b.pool.query<{ identifiant_technique: string }>(
        'SELECT identifiant_technique FROM applications WHERE id = $1',
        [appId],
      )
    ).rows[0]?.identifiant_technique;
    expect(publie.get(String(tech))?.has('nouveau.html')).toBe(true);
    // Une source qui n'est ni image ni archive reste refusée par le contrat.
    const mauvais = await requete(b.serveur, 'POST', `/api/v1/applications/${appId}/actions/mettre_a_jour`, {
      jeton: l.jeton,
      corps: { source: { archive: { sha256: 'xyz' } } },
    });
    expect(mauvais.statut).toBe(400);
  });
});

describe('APP-03, SEC-13 — refus sur le fond : rien n’est publié, le refus est consigné et rejoué', () => {
  it('SEC-13 : archive infectée (EICAR, clamd) → 422 ARCHIVE_INFECTED, REFUSE, quarantaine vidée, refus rejoué, publication impossible', async () => {
    const l = await b.locataire();
    const a = archive([...SAIN, { chemin: 'eicar.txt', octets: Buffer.from(EICAR) }]);
    const id = await deposer(l, a);
    appels.length = 0;
    const v = await verifier(l, id);
    expect(v.statut).toBe(422);
    expect(JSON.stringify(v.corps)).toContain('ARCHIVE_INFECTED');
    expect(objets.has(cleArchive(a.sha))).toBe(false);
    expect(await lire(l, id)).toMatchObject({ corps: { etat: 'REFUSE', refus: { code: 'ARCHIVE_INFECTED' } } });
    // Rejeu : même refus (l'archive n'est plus là, le refus est lu du registre).
    const encore = await verifier(l, id);
    expect(encore.statut).toBe(422);
    expect(JSON.stringify(encore.corps)).toContain('ARCHIVE_INFECTED');
    // Création : l'archive n'est plus en quarantaine.
    const c = await requete(b.serveur, 'POST', '/api/v1/applications', {
      jeton: l.jeton,
      corps: { organisationId: l.organisationId, manifeste: await manifeste(l, nouveauNom(), a.sha) },
    });
    expect(c.statut).toBe(422);
    expect(JSON.stringify(c.corps)).toContain('ARCHIVE_NOT_UPLOADED');
    expect(appels).toEqual([]);
  });

  it.each([
    ['fichier caché', [...SAIN, { chemin: '.env', octets: Buffer.from('K=1') }], 'SITE_REFUSED'],
    ['type inconnu', [...SAIN, { chemin: 'porte.php', octets: Buffer.from('<?php') }], 'SITE_REFUSED'],
    ['exécutable', [...SAIN, { chemin: 'o.txt', octets: Buffer.from([0x7f, 0x45, 0x4c, 0x46, 2]) }], 'SITE_REFUSED'],
    ['sans index.html', [{ chemin: 'a.html', octets: Buffer.from('<p>') }], 'SITE_REFUSED'],
  ])('APP-03 : %s → 422 %s, REFUSE, archive retirée', async (_n, fichiers, code) => {
    const l = await b.locataire();
    const a = archive(fichiers);
    const id = await deposer(l, a);
    const v = await verifier(l, id);
    expect(v.statut).toBe(422);
    expect(JSON.stringify(v.corps)).toContain(code);
    expect(objets.has(cleArchive(a.sha))).toBe(false);
  });

  it('APP-03 : archive mal formée (octets quelconques) → 422 ARCHIVE_INVALID, REFUSE', async () => {
    const l = await b.locataire();
    const zip = Buffer.from('ceci n’est pas une archive zip');
    const sha = createHash('sha256').update(zip).digest('hex');
    const id = await deposer(l, { zip, sha });
    const v = await verifier(l, id);
    expect(v.statut).toBe(422);
    expect(JSON.stringify(v.corps)).toContain('ARCHIVE_INVALID');
    expect(await lire(l, id)).toMatchObject({ corps: { etat: 'REFUSE', refus: { code: 'ARCHIVE_INVALID' } } });
  });

  it('APP-03 : empreinte différente du contenu déposé → 422 ARCHIVE_INVALID', async () => {
    const l = await b.locataire();
    const a = archive();
    const d = await demander(l, { sha256: a.sha, taille: a.zip.length });
    // Le client dépose un AUTRE contenu de même taille sous cette empreinte.
    objets.set(cleArchive(a.sha), new Uint8Array(randomBytes(a.zip.length)));
    const v = await verifier(l, String(d.corps['id']));
    expect(v.statut).toBe(422);
    expect(JSON.stringify(v.corps)).toContain('ARCHIVE_INVALID');
  });

  it('APP-03 : taille déposée différente de la taille annoncée → 422 ARCHIVE_INVALID', async () => {
    const l = await b.locataire();
    const a = archive();
    const d = await demander(l, { sha256: a.sha, taille: a.zip.length + 10 });
    objets.set(cleArchive(a.sha), new Uint8Array(a.zip));
    const v = await verifier(l, String(d.corps['id']));
    expect(v.statut).toBe(422);
    expect(JSON.stringify(v.corps)).toContain('ARCHIVE_INVALID');
  });

  it('APP-03 : archive trop grosse annoncée → 413 ARCHIVE_TOO_LARGE à la demande, aucune ligne, aucune URL', async () => {
    const l = await b.locataire();
    const sha = randomBytes(32).toString('hex');
    const d = await demander(l, { sha256: sha, taille: TAILLE_MAX + 1 });
    expect(d.statut).toBe(413);
    expect(JSON.stringify(d.corps)).toContain('ARCHIVE_TOO_LARGE');
    expect(JSON.stringify(d.corps)).not.toContain('X-Amz');
    const n = await b.pool.query('SELECT 1 FROM depots_archive_site WHERE organisation_id = $1', [l.organisationId]);
    expect(n.rowCount).toBe(0);
  });

  it('APP-03 : archive trop grosse DÉPOSÉE (hors annonce) → 413 au contrôle, jamais lue, retirée de la quarantaine', async () => {
    const l = await b.locataire();
    const a = archive();
    const d = await demander(l, { sha256: a.sha, taille: a.zip.length });
    lecturesQuarantaine = 0;
    objets.set(cleArchive(a.sha), new Uint8Array(TAILLE_MAX + 1));
    const v = await verifier(l, String(d.corps['id']));
    expect(v.statut).toBe(413);
    expect(JSON.stringify(v.corps)).toContain('ARCHIVE_TOO_LARGE');
    expect(lecturesQuarantaine).toBe(0);
    expect(objets.has(cleArchive(a.sha))).toBe(false);
  });

  it('SEC-13 : antivirus injoignable → 503 ANTIVIRUS_UNAVAILABLE, aucun état modifié, archive gardée ; le contrôle reprend ensuite', async () => {
    const l = await b.locataire();
    const a = archive();
    const id = await deposer(l, a);
    analyseur = analyseurDouble(portMort);
    try {
      const v = await verifier(l, id);
      expect(v.statut).toBe(503);
      expect(JSON.stringify(v.corps)).toContain('ANTIVIRUS_UNAVAILABLE');
      expect(objets.has(cleArchive(a.sha))).toBe(true);
      expect(await lire(l, id)).toMatchObject({ corps: { etat: 'DEMANDE' } });
    } finally {
      analyseur = sain();
    }
    expect((await verifier(l, id)).statut).toBe(200);
  });
});

describe('API-04, ADM-06 — idempotence, expiration, audit', () => {
  it('API-04 : demande rejouée avec la même Idempotency-Key → même dépôt, 201 rejoué, URL re-signée pour le temps restant ; la réponse conservée ne contient aucune URL', async () => {
    horloge = T0;
    const l = await b.locataire();
    const a = archive();
    const cle = crypto.randomUUID();
    const p = await demander(l, { sha256: a.sha, taille: a.zip.length }, cle);
    horloge = new Date(T0.getTime() + 100_000);
    const r = await demander(l, { sha256: a.sha, taille: a.zip.length }, cle);
    expect(r.statut).toBe(201);
    expect(r.entetes['idempotent-replayed']).toBe('true');
    expect(r.corps['id']).toBe(p.corps['id']);
    const url = new URL(String(r.corps['url']));
    expect(url.searchParams.get('X-Amz-Expires')).toBe('200');
    expect(url.searchParams.get('X-Amz-Date')).toBe('20261229T100140Z');
    const tout = await b.proprietaire.query<{ r: string }>(
      "SELECT reponse::text AS r FROM idempotence WHERE reponse::text LIKE '%' || $1 || '%'",
      [a.sha],
    );
    expect(tout.rowCount).toBeGreaterThan(0);
    for (const x of tout.rows) expect(x.r).not.toMatch(/X-Amz|https?:/);
    // Même clé, autre corps : refus (E-22).
    const autre = await demander(l, { sha256: a.sha, taille: a.zip.length + 1 }, cle);
    expect(autre.statut).toBe(422);
  });

  it('APP-03 : URL échue → 410 ARCHIVE_UPLOAD_EXPIRED si rien n’est déposé, état EXPIRE, plus d’URL au rejeu ; une nouvelle demande renouvelle (même dépôt)', async () => {
    horloge = T0;
    const l = await b.locataire();
    const a = archive();
    const cle = crypto.randomUUID();
    const d = await demander(l, { sha256: a.sha, taille: a.zip.length }, cle);
    const id = String(d.corps['id']);
    horloge = new Date(T0.getTime() + 301_000);
    const v = await verifier(l, id);
    expect(v.statut).toBe(410);
    expect(JSON.stringify(v.corps)).toContain('ARCHIVE_UPLOAD_EXPIRED');
    expect(await lire(l, id)).toMatchObject({ corps: { etat: 'EXPIRE' } });
    const rejeu = await demander(l, { sha256: a.sha, taille: a.zip.length }, cle);
    expect(rejeu.corps['url']).toBeUndefined();
    const neuve = await demander(l, { sha256: a.sha, taille: a.zip.length });
    expect(neuve.statut).toBe(201);
    expect(neuve.corps['id']).toBe(id);
    expect(neuve.corps['etat']).toBe('DEMANDE');
    expect(new URL(String(neuve.corps['url'])).searchParams.get('X-Amz-Date')).toBe('20261229T100501Z');
    // Une archive présente à l'échéance (déposée sous une URL valable) reste contrôlable.
    horloge = new Date(T0.getTime() + 301_000 + 400_000);
    objets.set(cleArchive(a.sha), new Uint8Array(a.zip));
    expect((await verifier(l, id)).statut).toBe(200);
    horloge = T0;
  });

  it('APP-03 : un refus est levé par une nouvelle demande (nouveau dépôt), puis le contrôle repart de zéro', async () => {
    const l = await b.locataire();
    const a = archive();
    const d = await demander(l, { sha256: a.sha, taille: a.zip.length });
    const id = String(d.corps['id']);
    objets.set(cleArchive(a.sha), new Uint8Array(randomBytes(a.zip.length)));
    expect((await verifier(l, id)).statut).toBe(422);
    const neuve = await demander(l, { sha256: a.sha, taille: a.zip.length });
    expect(neuve.corps).toMatchObject({ id, etat: 'DEMANDE' });
    expect(neuve.corps['refus']).toBeUndefined();
    objets.set(cleArchive(a.sha), new Uint8Array(a.zip));
    expect((await verifier(l, id)).statut).toBe(200);
  });

  it('ADM-06 : chaque demande, contrôle et refus est audité (auteur, empreinte), sans URL ni signature', async () => {
    const l = await b.locataire();
    const a = archive();
    const id = await deposer(l, a);
    await verifier(l, id);
    const z = archive([...SAIN, { chemin: 'eicar.txt', octets: Buffer.from(EICAR) }]);
    const idZ = await deposer(l, z);
    await verifier(l, idZ);
    const r = await b.pool.query<{ action: string; ressource: string; apres: Record<string, unknown>; auteur: string }>(
      "SELECT action, ressource, apres, auteur FROM journal_audit WHERE action LIKE 'site.archive.%' AND ressource = ANY($1) ORDER BY numero",
      [[`depot-archive-site:${id}`, `depot-archive-site:${idZ}`]],
    );
    expect(r.rows.map((x) => x.action)).toEqual([
      'site.archive.demander',
      'site.archive.verifier',
      'site.archive.demander',
      'site.archive.refuser',
    ]);
    expect(r.rows.every((x) => x.auteur.startsWith('jeton:'))).toBe(true);
    expect(r.rows[3]?.apres).toMatchObject({ sha256: z.sha, refus: 'ARCHIVE_INFECTED' });
    expect(JSON.stringify(r.rows)).not.toMatch(/X-Amz|https?:/);
  });

  it('APP-03 : plafond de demandes ouvertes par organisation → 429 ARCHIVE_DEPOSITS_LIMIT ; renouveler une demande existante reste permis', async () => {
    horloge = T0;
    const l = await b.locataire();
    const premiere = randomBytes(32).toString('hex');
    for (let i = 0; i < DEPOTS_OUVERTS_MAX; i++) {
      if (i % 8 === 0) await b.viderDebit();
      expect(
        (await demander(l, { sha256: i === 0 ? premiere : randomBytes(32).toString('hex'), taille: 10 })).statut,
      ).toBe(201);
    }
    await b.viderDebit();
    const trop = await demander(l, { sha256: randomBytes(32).toString('hex'), taille: 10 });
    expect(trop.statut).toBe(429);
    expect(JSON.stringify(trop.corps)).toContain('ARCHIVE_DEPOSITS_LIMIT');
    await b.viderDebit(); // le seau de débit de l'API est un autre 429 : on ne juge ici que le plafond de dépôts
    expect((await demander(l, { sha256: premiere, taille: 10 })).statut).toBe(201);
    // Une autre organisation n'est pas touchée.
    const autre = await b.locataire();
    expect((await demander(autre, { sha256: randomBytes(32).toString('hex'), taille: 10 })).statut).toBe(201);
    // Les demandes échues ne comptent plus.
    horloge = new Date(T0.getTime() + 400_000);
    expect((await demander(l, { sha256: randomBytes(32).toString('hex'), taille: 10 })).statut).toBe(201);
    horloge = T0;
  });

  it('APP-03 : les demandes échues depuis plus de la rétention sont purgées avec leur archive de quarantaine (jamais celle d’une demande vivante)', async () => {
    horloge = T0;
    const l = await b.locataire();
    const vieux = archive();
    await deposer(l, vieux);
    const partage = archive();
    await deposer(l, partage);
    const autre = await b.locataire();
    await deposer(autre, partage); // même empreinte, autre organisation : l'objet doit survivre
    horloge = new Date(T0.getTime() + RETENTION_DEPOT_MS + 400_000);
    const neuf = archive();
    expect((await demander(l, { sha256: neuf.sha, taille: neuf.zip.length })).statut).toBe(201);
    const restantes = await b.pool.query<{ sha256: string }>(
      'SELECT sha256 FROM depots_archive_site WHERE organisation_id = $1',
      [l.organisationId],
    );
    expect(restantes.rows.map((x) => x.sha256)).toEqual([neuf.sha]);
    expect(objets.has(cleArchive(vieux.sha))).toBe(false);
    expect(objets.has(cleArchive(partage.sha))).toBe(true);
    horloge = T0;
  });
});

describe('API-05, ADM-08 — droits, cloisonnement des organisations, configuration', () => {
  it('API-05 : sans jeton → 401 ; sans la portée applications:ecrire → 403 ; état lisible avec applications:lire seulement', async () => {
    const l = await b.locataire();
    const a = archive();
    const corps = { organisationId: l.organisationId, sha256: a.sha, taille: a.zip.length };
    expect((await requete(b.serveur, 'POST', '/api/v1/applications/archives', { corps })).statut).toBe(401);
    const lecteur = { ...l, jeton: await b.jetonDe(l, ['applications:lire']) };
    expect(
      (await requete(b.serveur, 'POST', '/api/v1/applications/archives', { jeton: lecteur.jeton, corps })).statut,
    ).toBe(403);
    const id = await deposer(l, a);
    expect((await verifier(lecteur, id)).statut).toBe(403);
    expect(await lire(lecteur, id)).toMatchObject({ statut: 200, corps: { id } });
    const ecrivain = { ...l, jeton: await b.jetonDe(l, ['applications:ecrire']) };
    expect((await lire(ecrivain, id)).statut).toBe(403);
  });

  it('API-05 : l’organisation d’un autre locataire est introuvable (404) : demande, lecture et contrôle', async () => {
    const l = await b.locataire();
    const autre = await b.locataire();
    const a = archive();
    const id = await deposer(l, a);
    const d = await demander(autre, { sha256: a.sha, taille: a.zip.length, organisationId: l.organisationId });
    expect(d.statut).toBe(404);
    expect((await lire(autre, id)).statut).toBe(404);
    expect((await verifier(autre, id)).statut).toBe(404);
    // Le contrôle de l'autre n'a rien modifié.
    expect(await lire(l, id)).toMatchObject({ corps: { etat: 'DEMANDE' } });
    expect((await lire(l, 'pas-un-uuid')).statut).toBe(404);
  });

  it('API-04, API-01 : sans Idempotency-Key → 400 ; corps invalide (empreinte, taille, champ inconnu) → 400', async () => {
    const l = await b.locataire();
    const sha = randomBytes(32).toString('hex');
    expect((await demander(l, { sha256: sha, taille: 10 }, null)).statut).toBe(400);
    expect((await verifier(l, crypto.randomUUID(), null)).statut).toBe(400);
    for (const corps of [
      { organisationId: l.organisationId, sha256: 'xyz', taille: 10 },
      { organisationId: l.organisationId, sha256: sha, taille: 0 },
      { organisationId: l.organisationId, sha256: sha, taille: 1.5 },
      { organisationId: l.organisationId, sha256: sha, taille: 10, extra: 1 },
      { organisationId: l.organisationId, sha256: sha.toUpperCase(), taille: 10 },
    ])
      expect(
        (await requete(b.serveur, 'POST', '/api/v1/applications/archives', { jeton: l.jeton, corps })).statut,
      ).toBe(400);
  });

  it('ADM-08 : une organisation suspendue ne dépose rien (403 ORGANIZATION_SUSPENDED)', async () => {
    const l = await b.locataire();
    await transaction(b.pool, (c) =>
      changerEtatOrganisation(c, { auteur: 'essai:h27', correlation: 'h27' }, l.organisationId, 'SUSPENDUE'),
    );
    const a = archive();
    const d = await demander(l, { sha256: a.sha, taille: a.zip.length });
    expect(d.statut).toBe(403);
    expect(JSON.stringify(d.corps)).toContain('ORGANIZATION_SUSPENDED');
  });

  it('APP-03 : service statique non configuré → 501 ; accès présigné absent → 501 ; moteur absent → 503 ; rien n’est signé', async () => {
    const l = (cfg: Partial<ConfigApi>) => banc({ config: cfg });
    const essais: [string, Awaited<ReturnType<typeof banc>>, number, string][] = [
      ['sans service statique', await l({ moteur: omettre(moteur, 'statique') }), 501, 'STATIC_SERVING_NOT_DELIVERED'],
      [
        'sans accès présigné',
        await l({ moteur: { ...moteur, statique: omettre(statique, 'acces') } }),
        501,
        'STATIC_UPLOAD_NOT_DELIVERED',
      ],
      ['sans moteur', await l({}), 503, 'DEPLOYMENT_ENGINE_NOT_CONFIGURED'],
    ];
    try {
      for (const [nom, bb, statut, code] of essais) {
        const loc = await bb.locataire();
        const r = await requete(bb.serveur, 'POST', '/api/v1/applications/archives', {
          jeton: loc.jeton,
          corps: { organisationId: loc.organisationId, sha256: randomBytes(32).toString('hex'), taille: 10 },
        });
        expect(r.statut, nom).toBe(statut);
        expect(JSON.stringify(r.corps), nom).toContain(code);
        expect(JSON.stringify(r.corps), nom).not.toContain('X-Amz');
      }
    } finally {
      for (const [, bb] of essais) await bb.fermer();
    }
  });
});

describe('ADM-12, ENG-09 — registre des dépôts : contraintes de la base', () => {
  it('ADM-12 : un inventaire qui a la forme d’un secret est refusé par la base (depots_archive_site_sans_secret)', async () => {
    const l = await b.locataire();
    await expect(
      b.proprietaire.query(
        `INSERT INTO depots_archive_site (organisation_id, sha256, taille, etat, inventaire, verifie_le, expire_le)
         VALUES ($1, $2, 10, 'VERIFIE', $3, now(), now() + interval '5 minutes')`,
        [
          l.organisationId,
          randomBytes(32).toString('hex'),
          JSON.stringify({ note: 'Bearer abcdefghijklmnopqrstuvwxyz' }),
        ],
      ),
    ).rejects.toThrow('depots_archive_site_sans_secret');
  });

  it('ENG-09 : états incohérents, empreinte mal formée et échéance antérieure sont refusés ; le rôle applicatif ne change ni l’organisation ni l’empreinte', async () => {
    const l = await b.locataire();
    const sha = randomBytes(32).toString('hex');
    const ins = (etat: string, s = sha, expire = "now() + interval '5 minutes'") =>
      b.proprietaire.query(
        `INSERT INTO depots_archive_site (organisation_id, sha256, taille, etat, expire_le) VALUES ($1, $2, 10, $3, ${expire})`,
        [l.organisationId, s, etat],
      );
    await expect(ins('VERIFIE')).rejects.toThrow('depots_archive_site_etat_coherent');
    await expect(ins('REFUSE')).rejects.toThrow('depots_archive_site_etat_coherent');
    await expect(ins('INCONNU')).rejects.toThrow(/violates check constraint/);
    await expect(ins('DEMANDE', 'pas-hex')).rejects.toThrow(/violates check constraint/);
    await expect(ins('DEMANDE', sha, "now() - interval '1 minute'")).rejects.toThrow(
      'depots_archive_site_expire_apres',
    );
    const a = archive();
    const id = await deposer(l, a);
    await expect(
      b.pool.query('UPDATE depots_archive_site SET organisation_id = $2 WHERE id = $1', [
        id,
        (await b.locataire()).organisationId,
      ]),
    ).rejects.toThrow('permission denied');
    await expect(
      b.pool.query("UPDATE depots_archive_site SET sha256 = repeat('a', 64) WHERE id = $1", [id]),
    ).rejects.toThrow('permission denied');
  });
});
