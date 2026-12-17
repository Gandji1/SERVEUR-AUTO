/**
 * T2-13 — modèles de sites (APP-08), modèles techniques (APP-09), applications d'exemple (APP-10, partie statique),
 * aucune ressource externe (APP-18, analyse statique), CSP et route de passerelle des sites statiques (ADR-20).
 * Les essais sur la grappe (déploiement, sauvegarde, restauration) sont dans tests/grappe/sites-statiques.test.ts ;
 * le navigateur réel dans tests/sites/navigateur.test.ts.
 */
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { parse } from 'yaml';
import { describe, expect, it } from 'vitest';
import {
  admettreCreation,
  chargeDeManifeste,
  gabaritPod,
  INSTANCES_PAR_CLASSE,
  PRIORITES,
  validerManifeste,
  type Manifeste,
} from '@souverainnet/contracts';
import { construireArchive } from '../../apps/api/src/domaine/archive-zip.js';
import { genererConfiguration, type RoutePasserelle } from '../../apps/api/src/domaine/passerelles.js';
import { ressourcesExternes, ressourcesHtml } from '../../apps/api/src/domaine/ressources-externes.js';
import { controlerSite, CSP_SITE_STATIQUE } from '../../apps/api/src/domaine/site-statique.js';
import { lireArchiveZip, validerArchiveZip } from '../../apps/api/src/domaine/source-deploiement.js';

const R = new URL('../../', import.meta.url).pathname;
const SITES = ['vitrine', 'portfolio', 'boutique', 'presentation'] as const;
const TECHNIQUES = [
  'statique',
  'web-avec-base',
  'php-mariadb',
  'api-taches',
  'temps-reel',
  'media',
  'donnees-sensibles',
] as const;
const contexte = {
  quotas: { memoireOctets: 2 ** 40, processeurMillicoeurs: 10 ** 6, disqueOctets: 2 ** 50 },
  registreInterne: 'registre.interne:5000',
};

function fichiersDe(dossier: string): { chemin: string; octets: Buffer }[] {
  const sortie: { chemin: string; octets: Buffer }[] = [];
  const marcher = (d: string): void => {
    for (const n of readdirSync(d).sort()) {
      const p = join(d, n);
      if (statSync(p).isDirectory()) marcher(p);
      else sortie.push({ chemin: relative(dossier, p), octets: readFileSync(p) });
    }
  };
  marcher(dossier);
  return sortie;
}
export const archiveDuModele = (m: string): Buffer =>
  construireArchive(fichiersDe(join(R, 'modeles/sites', m, 'site')));
const manifesteDuSite = (m: string): Manifeste =>
  parse(readFileSync(join(R, 'modeles/sites', m, 'souverain.yaml'), 'utf8')) as Manifeste;

describe('T2-13 — APP-08 : quatre modèles de sites livrés', () => {
  it('APP-08 : vitrine, portfolio, boutique simple et présentation d’entreprise existent, avec manifeste valide et archive à empreinte figée', () => {
    expect(readdirSync(join(R, 'modeles/sites')).sort()).toEqual([...SITES].sort());
    for (const m of SITES) {
      const man = manifesteDuSite(m);
      expect(validerManifeste(man, contexte), m).toEqual([]);
      expect(man.spec.class).toBe('statique');
      expect(man.spec['template']).toBe(m);
      const zip = archiveDuModele(m);
      const sha = createHash('sha256').update(zip).digest('hex');
      // Dérive : le manifeste doit porter l'empreinte de l'archive construite depuis site/.
      expect(
        (man.spec['source'] as { archive: { sha256: string } }).archive.sha256,
        `${m} : sha256 attendu ${sha}`,
      ).toBe(sha);
      expect(validerArchiveZip(zip, sha).fichiers).toBeGreaterThan(3);
    }
  });

  it('APP-08 : chaque modèle passe le contrôle de publication (index.html, types admis, aucun exécutable ni fichier caché)', () => {
    for (const m of SITES) {
      const zip = archiveDuModele(m);
      const lu = lireArchiveZip(zip, createHash('sha256').update(zip).digest('hex'));
      const c = controlerSite(lu.entrees);
      expect('refus' in c ? c.refus : null, m).toBeNull();
      const noms = lu.entrees.map((e) => e.chemin);
      expect(noms, m).toContain('index.html');
      expect(noms, m).toContain('404.html');
    }
  });

  it('APP-08 : rapides — moins de 60 Kio par site, aucun script bloquant, aucune bibliothèque', () => {
    for (const m of SITES) {
      const f = fichiersDe(join(R, 'modeles/sites', m, 'site'));
      expect(
        f.reduce((n, x) => n + x.octets.length, 0),
        m,
      ).toBeLessThan(60 * 1024);
      for (const x of f.filter((y) => y.chemin.endsWith('.html'))) {
        for (const s of x.octets.toString().matchAll(/<script\b[^>]*>/g)) {
          expect(s[0], `${m}/${x.chemin}`).toMatch(/\bdefer\b|type="module"|type='module'/);
        }
      }
    }
  });

  it('APP-08 : personnalisables — les couleurs sont des variables CSS en tête de style.css', () => {
    for (const m of SITES) {
      const css = readFileSync(join(R, 'modeles/sites', m, 'site/style.css'), 'utf8');
      expect(css, m).toMatch(/:root\s*\{[^}]*--couleur-principale:/);
      expect(css, m).toMatch(/var\(--couleur-principale\)/);
    }
  });
});

describe('T2-13 — APP-18 : aucune ressource externe (analyse statique du HTML, du CSS et du JavaScript livrés)', () => {
  it('APP-18 : aucune référence hors origine, y compris liens, dans les fichiers des quatre modèles (E-03 : URL relatives)', () => {
    for (const m of SITES) {
      for (const f of fichiersDe(join(R, 'modeles/sites', m, 'site'))) {
        const t = f.octets.toString('utf8');
        expect(ressourcesExternes(f.chemin, t, { inclureLiens: true }), `${m}/${f.chemin}`).toEqual([]);
        // Aucune URL absolue du tout, hors déclaration d'espace de noms SVG.
        expect(t.replace(/xmlns="[^"]*"/g, ''), `${m}/${f.chemin}`).not.toMatch(
          /(?:https?:)?\/\/[a-z0-9.-]+\.[a-z]{2,}/i,
        );
      }
    }
  });

  it('APP-18 : conformes à la CSP stricte — aucun style ni script en ligne', () => {
    for (const m of SITES) {
      for (const f of fichiersDe(join(R, 'modeles/sites', m, 'site')).filter((y) => y.chemin.endsWith('.html'))) {
        const t = f.octets.toString('utf8');
        expect(t, `${m}/${f.chemin}`).not.toMatch(/<style\b/i);
        expect(t, `${m}/${f.chemin}`).not.toMatch(/\sstyle\s*=/i);
        expect(t, `${m}/${f.chemin}`).not.toMatch(/\son[a-z]+\s*=/i);
        for (const s of t.matchAll(/<script\b([^>]*)>/g)) expect(s[1], `${m}/${f.chemin}`).toMatch(/\bsrc=/);
      }
    }
  });

  it('APP-18 : l’analyse détecte police, feuille, script, image, cadre, @import, url(), srcset, fetch et redirection externes', () => {
    const cas: [string, string, string][] = [
      ['a.html', '<link rel="stylesheet" href="https://fonts.googleapis.com/css?family=X">', 'fonts.googleapis.com'],
      ['a.html', '<script src="//cdn.exemple.org/lib.js"></script>', 'cdn.exemple.org'],
      ['a.html', '<img src="https://pixel.exemple.org/p.gif">', 'pixel.exemple.org'],
      ['a.html', '<iframe src="https://video.exemple.org/e"></iframe>', 'video.exemple.org'],
      ['a.html', '<img srcset="a.png 1x, https://x.exemple.org/b.png 2x">', 'x.exemple.org'],
      ['a.html', '<meta http-equiv="refresh" content="0; url=https://m.exemple.org/">', 'm.exemple.org'],
      ['a.html', '<div style="background:url(https://s.exemple.org/i.png)"></div>', 's.exemple.org'],
      ['a.html', '<style>@import "https://i.exemple.org/x.css";</style>', 'i.exemple.org'],
      ['a.css', '@font-face { src: url("https://f.exemple.org/f.woff2"); }', 'f.exemple.org'],
      ['a.css', 'a { background: url(//g.exemple.org/x.png) }', 'g.exemple.org'],
      ['a.js', "fetch('https://api.exemple.org/x')", 'api.exemple.org'],
      ['a.html', '<script>new WebSocket("wss://ws.exemple.org/")</script>', 'ws.exemple.org'],
    ];
    for (const [chemin, contenu, hote] of cas) {
      const r = ressourcesExternes(chemin, contenu);
      expect(r.join(' '), contenu).toContain(hote);
    }
    // Sans faux positif : relatifs, data:, mailto: et liens de navigation (par défaut).
    expect(
      ressourcesHtml(
        '<img src="a.png"><img src="data:image/png;base64,AA=="><a href="mailto:x@y.z">m</a><a href="https://autre.exemple.org/">l</a>',
      ),
    ).toEqual([]);
    expect(ressourcesHtml('<a href="https://autre.exemple.org/">l</a>', { inclureLiens: true })).toHaveLength(1);
  });

  it('APP-18 : la CSP posée par la passerelle n’admet que l’origine du site', () => {
    expect(CSP_SITE_STATIQUE).toContain("default-src 'none'");
    for (const d of ['script-src', 'style-src', 'font-src', 'connect-src', 'img-src', 'media-src'])
      expect(CSP_SITE_STATIQUE).toMatch(new RegExp(`${d} 'self'`));
    expect(CSP_SITE_STATIQUE).not.toMatch(/unsafe-inline|unsafe-eval|https?:|\*/);
    expect(CSP_SITE_STATIQUE).toContain("frame-ancestors 'none'");
  });
});

describe('T2-13 — APP-09 : sept modèles techniques (classe, ressources, services, sondes)', () => {
  interface Modele {
    modele: {
      id: string;
      classe: string;
      services: string[];
      sondes: { readiness?: string; liveness?: string };
      ressources: { cpu?: string; memory?: string } | string;
    };
    manifeste: Manifeste;
  }
  const lire = (id: string): Modele =>
    parse(readFileSync(join(R, 'modeles/techniques', `${id}.yaml`), 'utf8')) as Modele;
  const SERVICES: Record<string, string> = { bd: 'database', objets: 'objects', cache: 'cache' };

  it('APP-09 : les sept types du §2.2 ont un modèle, dont le manifeste est valide', () => {
    expect(
      readdirSync(join(R, 'modeles/techniques'))
        .filter((n) => n.endsWith('.yaml'))
        .map((n) => n.replace('.yaml', ''))
        .sort(),
    ).toEqual([...TECHNIQUES].sort());
    for (const id of TECHNIQUES) {
      const m = lire(id);
      expect(m.modele.id).toBe(id);
      expect(validerManifeste(m.manifeste, contexte), id).toEqual([]);
    }
  });

  it('APP-09 : la description (classe, ressources, services, sondes) est celle du manifeste', () => {
    for (const id of TECHNIQUES) {
      const { modele, manifeste } = lire(id);
      const s = manifeste.spec;
      expect(modele.classe, id).toBe(s.class);
      if (s.class === 'statique') {
        expect(s.resources, id).toBeUndefined();
        expect(s.health, id).toBeUndefined();
        continue;
      }
      expect(modele.sondes, id).toEqual(s.health);
      expect(modele.ressources, id).toEqual(s.resources?.limits);
      for (const [nom, cle] of Object.entries(SERVICES))
        expect(
          modele.services.some((x) => x.startsWith(nom)),
          `${id} : ${nom}`,
        ).toBe(s.services?.[cle as 'database'] !== undefined);
    }
  });

  it('APP-09 : classes, ressources et priorités cohérentes avec la capacité et le placement (CLU-09 à CLU-17)', () => {
    const noeud = (
      i: number,
    ): { id: string; etat: string; domaine: string; memoireUtileOctets: number; cpuUtileMillicoeurs: number } => ({
      id: `n${String(i)}`,
      etat: 'ACTIF',
      domaine: `z${String(i)}`,
      memoireUtileOctets: 8 * 2 ** 30,
      cpuUtileMillicoeurs: 4000,
    });
    const noeuds = [1, 2, 3, 4].map(noeud);
    for (const id of TECHNIQUES.filter((t) => t !== 'statique')) {
      const { manifeste } = lire(id);
      const g = gabaritPod(manifeste);
      expect(g.priorityClassName, id).toBe(PRIORITES[manifeste.spec.class as 'or'].nom);
      expect(g.resources.limits, id).toEqual(manifeste.spec.resources?.limits);
      expect(INSTANCES_PAR_CLASSE[manifeste.spec.class]).toBe(
        { bronze: 1, argent: 2, or: 3 }[manifeste.spec.class as 'or'],
      );
      const d = admettreCreation(noeuds, [], { memoireOctets: 0, cpuMillicoeurs: 0 }, chargeDeManifeste(manifeste));
      expect(d.admis, `${id} : ${d.motifs.join(',')}`).toBe(true);
    }
  });

  it('APP-09 : une classe Argent ou Or sans lieu des sessions est refusée (DAT-16) ; un modèle altéré est détecté', () => {
    const m = structuredClone(lire('web-avec-base').manifeste) as { spec: { services?: { sessions?: string } } };
    delete m.spec.services?.sessions;
    expect(validerManifeste(m, contexte).map((e) => e.code)).toContain('SESSIONS_NON_DECLAREES');
  });
});

describe('T2-13 — ADR-20 : route de passerelle mutualisée vers le service web de Garage', () => {
  const base: RoutePasserelle = {
    nom: 'exemple-vitrine.exemple',
    amont: '10.43.11.167:3902',
    enLigneLe: new Date('2026-12-01T00:00:00Z'),
    niveauCrs: 2,
    websocket: false,
    corpsMaxOctets: 1_048_576,
    debitParMinute: 600,
    actif: true,
  };
  const generer = (r: RoutePasserelle): { caddyfile: string; anomalies: readonly string[] } =>
    genererConfiguration([r], [], {
      maintenant: new Date('2026-12-14T00:00:00Z'),
      socketAdmin: '/run/passerelle/admin.sock',
      dossierJournal: '/var/log/caddy',
      dossierDonnees: '/data',
      certificatsInternes: true,
    });

  it('ADR-20 : une route statique porte l’hôte du compartiment, la CSP stricte et la lecture seule ; une route ordinaire, rien de cela', () => {
    const s = generer({ ...base, hoteAmont: 's-exemple-0a1b2c3d.web.souverain.internal' }).caddyfile;
    expect(s).toContain('header_up Host s-exemple-0a1b2c3d.web.souverain.internal');
    expect(s).toContain(`Content-Security-Policy "${CSP_SITE_STATIQUE}"`);
    expect(s).toContain('@ecriture not method GET HEAD OPTIONS');
    expect(s).toContain('reverse_proxy 10.43.11.167:3902');
    const o = generer(base).caddyfile;
    expect(o).not.toContain('header_up');
    expect(o).not.toContain('Content-Security-Policy');
    expect(o).not.toContain('@ecriture');
  });

  it('ADR-20 : lecture seule — analyse stricte de la ligne « respond @ecriture … 405 » et de l’ensemble EXACT de méthodes', () => {
    const lignes = generer({ ...base, hoteAmont: 's-exemple-0a1b2c3d.web.souverain.internal' }).caddyfile.split('\n');
    const matcheurs = lignes.filter((l) => /^\s*@ecriture\s/.test(l));
    const reponses = lignes.filter((l) => /^\s*respond\s+@ecriture\s/.test(l));
    expect(matcheurs).toHaveLength(1);
    expect(reponses).toHaveLength(1);
    const m = /^\s*@ecriture not method ((?:[A-Z]+ ?)+)$/.exec(matcheurs[0] ?? '');
    expect(m, 'matcheur « @ecriture not method … » mal formé').not.toBeNull();
    // Ensemble exact des méthodes qui échappent au 405 : ni POST, ni PUT, ni PATCH, ni DELETE.
    expect((m?.[1] ?? '').trim().split(' ').sort()).toEqual(['GET', 'HEAD', 'OPTIONS']);
    expect(reponses[0]).toMatch(/^\s*respond @ecriture "Site statique : lecture seule" 405$/);
    // Le 405 est évalué AVANT le reverse_proxy (sinon l'écriture atteindrait l'amont).
    const iRespond = lignes.indexOf(reponses[0] ?? '');
    const iProxy = lignes.findIndex((l) => /^\s*reverse_proxy\s/.test(l));
    expect(iProxy).toBeGreaterThan(iRespond);
    expect(iRespond).toBeGreaterThan(lignes.indexOf(matcheurs[0] ?? ''));
  });

  it('ADR-20 / E-14 : un hôte amont hostile (retour à la ligne, accolade) écarte la route ; l’amont reste une IP littérale', () => {
    for (const h of ['x\n}\nevil {', 'a b', 'x{y}', '-x.y', 'x.y;z']) {
      const r = generer({ ...base, hoteAmont: h });
      expect(r.caddyfile, h).not.toContain('evil');
      expect(r.anomalies.join(' '), h).toContain('hôte amont invalide');
    }
    expect(generer({ ...base, amont: 'garage-web.objets.svc:3902', hoteAmont: 'a.b' }).anomalies.join(' ')).toContain(
      'IP littérale',
    );
  });
});
