/**
 * T2-13 — le moteur de déploiement refuse AVANT toute publication (SEC-13, EXP-04, APP-03), sans grappe : vraie base
 * PostgreSQL, vraie file de tâches, adaptateur clamd réel face à un double de clamd (protocole INSTREAM), doublures en
 * mémoire pour le stockage (Garage) et l'espace de noms. Le parcours complet sur Garage, clamd et Caddy réels est
 * éprouvé par tests/grappe/sites-statiques.test.ts.
 */
import { createHash, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type pg from 'pg';
import { parse } from 'yaml';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  cleArchive,
  demanderCreation,
  executantsApplications,
  type Moteur,
  type PorteStatique,
} from '../../apps/api/src/domaine/applications.js';
import { construireArchive } from '../../apps/api/src/domaine/archive-zip.js';
import type { ChaineConstruction } from '../../apps/api/src/domaine/construction.js';
import type { PorteDonnees, PorteEspaces } from '../../apps/api/src/domaine/deploiement.js';
import type { DepotQuarantaine } from '../../apps/api/src/domaine/envoi-presigne.js';
import { creerOrganisation, type Contexte } from '../../apps/api/src/domaine/organisations.js';
import type { PorteSites } from '../../apps/api/src/domaine/site-statique.js';
import { executerSuivante, lireTache } from '../../apps/api/src/domaine/taches.js';
import { transaction } from '../../apps/api/src/donnees/base.js';
import { enregistrerEvenement } from '../../apps/api/src/donnees/evenements.js';
import { AnalyseurClamd } from '../../apps/api/src/infra/clamd.js';
import type { Manifeste } from '../../contracts/src/manifeste.js';
import { baseDeTest } from '../integration/base.js';
import { clamdDouble, EICAR } from './outils-site.js';

const R = new URL('../../', import.meta.url).pathname;
const SUFFIXE = randomBytes(3).toString('hex');
const IDENT_ORG = `org-c1m-${SUFFIXE}`;
const ctx = (): Contexte => ({ auteur: 'essai:t213m', correlation: randomBytes(16).toString('hex') });

let pool: pg.Pool;
let fermerBase: () => Promise<void>;
let org = '';
let extension = '';
let region = '';
let double: Awaited<ReturnType<typeof clamdDouble>>;
let portMort = 0;

const appels: string[] = [];
const objetsQuarantaine = new Map<string, Uint8Array>();
const quarantaine: DepotQuarantaine = {
  deposer: (c, o) => {
    objetsQuarantaine.set(c, o);
    return Promise.resolve();
  },
  lire: (c) => Promise.resolve(objetsQuarantaine.get(c) ?? null),
  taille: (c) => Promise.resolve(objetsQuarantaine.get(c)?.length ?? null),
  supprimer: (c) => {
    objetsQuarantaine.delete(c);
    return Promise.resolve();
  },
};
const publie = new Map<string, Map<string, Uint8Array>>();
const sites: PorteSites = {
  preparer: (s) => {
    appels.push(`preparer ${s}`);
    publie.set(s, new Map());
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
    appels.push(`detruire ${s}`);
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

beforeAll(async () => {
  double = await clamdDouble();
  const mort = await clamdDouble();
  portMort = mort.port;
  await mort.arreter();
  const b = await baseDeTest();
  pool = b.pool;
  fermerBase = b.fermer;
  org = await transaction(pool, (c) => creerOrganisation(c, ctx(), IDENT_ORG, 'org c1 moteur'));
  extension = `c1m${SUFFIXE}`;
  region = `c1m${SUFFIXE}`;
  await transaction(pool, async (c) => {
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
}, 120_000);

afterAll(async () => {
  await double.arreter();
  await fermerBase();
});

const moteur = (analyseur: AnalyseurClamd | undefined): Moteur => {
  const statique: PorteStatique = { sites, quarantaine, analyseur };
  return {
    pool,
    grappe: espaces,
    chaine: {} as ChaineConstruction,
    registreInterne: 'registre.interne:5000',
    quotas: { memoireOctets: 2 ** 40, processeurMillicoeurs: 10 ** 6, disqueOctets: 2 ** 50 },
    modeleEspace: readFileSync(join(R, 'infra/platform/admission/espace-locataire.yaml'), 'utf8'),
    options: { bancSansGvisor: true },
    statique,
    donnees,
  };
};
const clamd = (port: number): AnalyseurClamd => new AnalyseurClamd({ hote: '127.0.0.1', port, delaiMs: 3000 });

const nouveauNom = (): string => `c1m${randomBytes(3).toString('hex')}`;
const manifeste = (nom: string, empreinte: string): Manifeste => {
  const m = parse(readFileSync(join(R, 'modeles/sites/vitrine/souverain.yaml'), 'utf8')) as {
    metadata: { name: string };
    spec: Record<string, unknown>;
  };
  return {
    ...m,
    metadata: { ...m.metadata, name: nom, organization: IDENT_ORG },
    spec: { ...m.spec, domain: `${nom}.${extension}`, region, source: { archive: { sha256: empreinte } } },
  } as unknown as Manifeste;
};
const deposerArchive = async (fichiers: { chemin: string; octets: Buffer }[]): Promise<string> => {
  const zip = construireArchive(fichiers);
  const sha = createHash('sha256').update(zip).digest('hex');
  await quarantaine.deposer(cleArchive(sha), zip, 'application/zip');
  return sha;
};
const SAIN = [
  { chemin: 'index.html', octets: Buffer.from('<!doctype html><title>essai</title>') },
  { chemin: 'style.css', octets: Buffer.from('body{}') },
];
interface Resultat {
  etat: string;
  erreur: string | null;
  routes: number;
  actives: number;
  appelsSite: string[];
}
async function deployer(fichiers: { chemin: string; octets: Buffer }[], m: Moteur): Promise<Resultat> {
  const nom = nouveauNom();
  const sha = await deposerArchive(fichiers);
  appels.length = 0;
  const d = await transaction(pool, (c) => demanderCreation(c, ctx(), m, org, manifeste(nom, sha)));
  await executerSuivante(pool, executantsApplications(m));
  const t = await lireTache(pool, d.tacheId, org);
  const r = await pool.query<{ actif: boolean }>('SELECT actif FROM routes_passerelle WHERE nom = $1', [
    `${nom}.${extension}`,
  ]);
  return {
    etat: t.etat,
    erreur: t.erreurCode,
    routes: r.rowCount ?? 0,
    actives: r.rows.filter((x) => x.actif).length,
    appelsSite: [...appels],
  };
}

describe('T2-13 — SEC-13, EXP-04, APP-03 : le moteur refuse avant toute publication', () => {
  it('SEC-13, EXP-04 : une archive contenant EICAR (clamd) → tâche compensée, AUCUN compartiment préparé, aucun fichier déposé, aucune route', async () => {
    const r = await deployer(
      [...SAIN, { chemin: 'eicar.txt', octets: Buffer.from(EICAR) }],
      moteur(clamd(double.port)),
    );
    expect(r.etat).toBe('COMPENSEE');
    expect(r.appelsSite).toEqual([]);
    expect(r.routes).toBe(0);
  });

  it('SEC-13 : clamd injoignable → refus par défaut, tâche compensée, AUCUN compartiment, aucun fichier, aucune route', async () => {
    const r = await deployer(SAIN, moteur(clamd(portMort)));
    expect(r.etat).toBe('COMPENSEE');
    expect(r.appelsSite).toEqual([]);
    expect(r.routes).toBe(0);
  });

  it('SEC-13 : aucun analyseur configuré → refus par défaut, rien n’est publié', async () => {
    const r = await deployer(SAIN, moteur(undefined));
    expect(r.etat).toBe('COMPENSEE');
    expect(r.appelsSite).toEqual([]);
    expect(r.routes).toBe(0);
  });

  it.each([
    ['fichier caché', { chemin: '.env', octets: Buffer.from('SECRET=1') }],
    ['type inconnu', { chemin: 'porte.php', octets: Buffer.from('<?php') }],
    ['exécutable', { chemin: 'outil.txt', octets: Buffer.from([0x7f, 0x45, 0x4c, 0x46, 2]) }],
  ])('APP-03, SEC-13 : %s → tâche compensée, rien n’est publié', async (_n, f) => {
    const r = await deployer([...SAIN, f], moteur(clamd(double.port)));
    expect(r.etat).toBe('COMPENSEE');
    expect(r.appelsSite).toEqual([]);
    expect(r.routes).toBe(0);
  });

  it('APP-03 : sans index.html → tâche compensée, rien n’est publié', async () => {
    const r = await deployer([{ chemin: 'a.html', octets: Buffer.from('<p>') }], moteur(clamd(double.port)));
    expect(r.etat).toBe('COMPENSEE');
    expect(r.appelsSite).toEqual([]);
  });

  it('SEC-13, ADR-20 (contrôle positif) : un site sain, clamd sain → publié (compartiment préparé, fichiers déposés) et route active', async () => {
    const r = await deployer(SAIN, moteur(clamd(double.port)));
    expect(r.etat).toBe('REUSSIE');
    expect(r.appelsSite.filter((a) => a.startsWith('preparer'))).toHaveLength(1);
    expect(r.appelsSite.filter((a) => a.startsWith('deposer'))).toHaveLength(2);
    expect(r.actives).toBe(1);
  });
});
