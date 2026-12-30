/**
 * APP-17, CLI-23, CLI-30 — ce que la PLATEFORME ajoute à un site qui a choisi le hors connexion, sans code du locataire :
 * (1) la balise d'enregistrement dans les pages publiées d'un site statique (seulement si l'option est active),
 * (2) le relais `/_souverain/…` de la passerelle vers l'API (seulement si l'option est active, seulement les chemins prévus).
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse } from 'yaml';
import { describe, expect, it } from 'vitest';
import { BALISE_AUTO } from '@souverainnet/contracts';
import { genererConfiguration, type RoutePasserelle } from '../../apps/api/src/domaine/passerelles.js';
import {
  appliquerEnregistrementSite,
  preparerFichiersSite,
  publierSite,
  type FichierSite,
  type PorteSites,
} from '../../apps/api/src/domaine/site-statique.js';

const fichier = (chemin: string, texte: string, type = 'text/html; charset=utf-8'): FichierSite => ({
  chemin,
  octets: Buffer.from(texte),
  type,
});
const SITE = [
  fichier('index.html', '<html><head><title>a</title></head><body>a</body></html>'),
  fichier('docs/page.html', '<html><head></head><body>b</body></html>'),
  fichier('style.css', 'body{color:red}', 'text/css'),
  fichier('app.js', '/* </head> */', 'text/javascript'),
];

function memoire(): PorteSites & { contenu: Map<string, Map<string, Uint8Array>> } {
  const contenu = new Map<string, Map<string, Uint8Array>>();
  return {
    contenu,
    preparer: (s) => {
      contenu.set(s, contenu.get(s) ?? new Map<string, Uint8Array>());
      return Promise.resolve();
    },
    deposer: (s, c, o) => {
      contenu.get(s)?.set(c, o);
      return Promise.resolve();
    },
    lister: (s) => Promise.resolve([...(contenu.get(s) ?? [])].map(([chemin, o]) => ({ chemin, taille: o.length }))),
    lire: (s, c) => Promise.resolve(contenu.get(s)?.get(c) ?? null),
    retirer: (s, c) => {
      contenu.get(s)?.delete(c);
      return Promise.resolve();
    },
    detruire: (s) => {
      contenu.delete(s);
      return Promise.resolve();
    },
    amont: () => Promise.resolve({ amont: '10.0.0.1:3902', hote: 'h' }),
  };
}
const texte = (m: Map<string, Uint8Array> | undefined, c: string): string => Buffer.from(m?.get(c) ?? []).toString();

describe('CLI-23 : la balise d’enregistrement est posée à la publication, seulement si l’option est active', () => {
  it('CLI-23 : option active → chaque page HTML reçoit UNE balise ; CSS et JS intacts', () => {
    const f = preparerFichiersSite(SITE, true);
    for (const p of ['index.html', 'docs/page.html'])
      expect(
        f
          .find((x) => x.chemin === p)
          ?.octets.toString()
          .split(BALISE_AUTO),
      ).toHaveLength(2);
    expect(f.find((x) => x.chemin === 'style.css')).toBe(SITE[2]);
    expect(f.find((x) => x.chemin === 'app.js')).toBe(SITE[3]);
  });
  it('CLI-23 : option désactivée → les fichiers sont publiés tels quels (aucune balise)', () => {
    const f = preparerFichiersSite(SITE, false);
    expect(f.map((x) => x.octets.toString()).join('')).not.toContain('_souverain');
  });
  it('APP-17 : changer l’option d’un site déjà publié ajoute puis retire la balise, rejouable', async () => {
    const m = memoire();
    await publierSite(m, 's1', preparerFichiersSite(SITE, false));
    expect(await appliquerEnregistrementSite(m, 's1', true)).toEqual({ pages: 2 });
    expect(texte(m.contenu.get('s1'), 'index.html')).toContain(BALISE_AUTO);
    expect(await appliquerEnregistrementSite(m, 's1', true)).toEqual({ pages: 0 });
    expect(await appliquerEnregistrementSite(m, 's1', false)).toEqual({ pages: 2 });
    expect(texte(m.contenu.get('s1'), 'index.html')).toBe(SITE[0]?.octets.toString());
    expect(texte(m.contenu.get('s1'), 'style.css')).toBe('body{color:red}');
  });
});

const route = (o: Partial<RoutePasserelle> = {}): RoutePasserelle => ({
  nom: 'boutique.bni',
  amont: '10.43.0.9:3902',
  enLigneLe: new Date('2026-01-01'),
  niveauCrs: 2,
  websocket: false,
  corpsMaxOctets: 1_000_000,
  debitParMinute: 600,
  actif: true,
  ...o,
});
const OPT = {
  maintenant: new Date('2026-12-01'),
  socketAdmin: '/run/passerelle/admin.sock',
  dossierJournal: '/var/log/passerelle',
  dossierDonnees: '/data',
  certificatsInternes: true,
};

describe('CLI-23 : la passerelle relaie /_souverain/… seulement pour un site qui a choisi le hors connexion', () => {
  const conf = (r: RoutePasserelle, acces = true): string =>
    genererConfiguration([r], [], { ...OPT, ...(acces ? { acces: { amontApi: '10.42.0.9:8443' } } : {}) }).caddyfile;
  it('CLI-23 : option active → service worker, bibliothèque, politique et actions sont relayés vers l’API, avec le nom du site', () => {
    const c = conf(route({ horsConnexion: true }));
    for (const x of [
      'path /_souverain/sw.js',
      'rewrite * /api/v1/hors-connexion/sites/boutique.bni/sw.js',
      'rewrite * /api/v1/hors-connexion/client.js',
      'rewrite * /api/v1/hors-connexion/sites/boutique.bni/politique',
      'rewrite * /api/v1/hors-connexion/sites/boutique.bni/actions',
    ])
      expect(c).toContain(x);
    expect(c).toContain('reverse_proxy 10.42.0.9:8443');
  });
  it('CLI-23 : option désactivée (ou sans amont d’API) → aucun relais, /_souverain/ n’existe pas', () => {
    expect(conf(route())).not.toContain('_souverain');
    expect(conf(route({ horsConnexion: false }))).not.toContain('_souverain');
    expect(conf(route({ horsConnexion: true }), false)).not.toContain('_souverain');
  });
  it('CLI-23 : seuls les chemins prévus sont relayés (pas de relais générique de /api ni de /_souverain/*)', () => {
    const c = conf(route({ horsConnexion: true }));
    expect(c).not.toMatch(/path \/_souverain\/\*/);
    expect(c).not.toMatch(/handle \/_souverain/);
    expect(c.match(/@hc\d path /g)).toHaveLength(4);
  });
});

describe('APP-17 : les modèles de sites et les modèles techniques portent le choix, DÉSACTIVÉ par défaut', () => {
  const R = new URL('../../', import.meta.url).pathname;
  const fichiers = [
    ...['vitrine', 'portfolio', 'boutique', 'presentation'].map((m) => `modeles/sites/${m}/souverain.yaml`),
    ...['statique', 'web-avec-base', 'php-mariadb', 'api-taches', 'temps-reel', 'media', 'donnees-sensibles'].map(
      (m) => `modeles/techniques/${m}.yaml`,
    ),
  ];
  it.each(fichiers)('APP-17 : %s déclare offline.level = aucun, avec le commentaire qui dit comment l’activer', (f) => {
    const t = readFileSync(join(R, f), 'utf8');
    const m = parse(t) as {
      spec?: { offline?: { level?: string } };
      manifeste?: { spec?: { offline?: { level?: string } } };
    };
    expect((m.spec ?? m.manifeste?.spec)?.offline).toEqual({ level: 'aucun' });
    expect(t).toContain('Hors connexion Internet (APP-17, CLI-30)');
    expect(t).toContain('DÉSACTIVÉ par défaut');
  });
});
