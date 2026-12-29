/**
 * Justesse des guides d'utilisation (docs/guides/utilisateur/guide-client.md et guide-administrateur.md).
 * ADM-07 : chaque libellé d'interface cité entre guillemets français « … » existe dans le catalogue (apps/web/src/messages.ts et
 *          les fichiers de messages de la console, du portail et de la maintenance, plus le libellé du bandeau hors connexion
 *          de contracts/src/hors-connexion.ts) : un guide ne désigne jamais un bouton qui n'existe pas.
 * ENG-07 : une capture ou un libellé qui n'existe pas encore est dit dans une liste d'attente NOMMÉE et documentée ci-dessous ;
 *          cette liste doit rester exacte (un élément devenu réel doit en sortir, sinon l'essai échoue) : jamais d'assertion retirée.
 * ADM-12, ENG-10 : aucun secret ni jeton réel dans les guides. APP-18 : aucun lien externe, et les fichiers HTML produits sont
 *          autonomes (aucune ressource externe, images intégrées).
 */
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const RACINE = new URL('../../', import.meta.url).pathname;
const DOSSIER = join(RACINE, 'docs/guides/utilisateur');
const GUIDES = ['guide-client.md', 'guide-administrateur.md'] as const;

/**
 * LISTE D'ATTENTE TRANSITOIRE (libellés) — à vider par le coordinateur à la fusion de l'agent h47.
 * L'interrupteur « hors connexion au déploiement » du portail (h47) n'existe pas encore dans le catalogue : son libellé définitif
 * est inconnu, les guides emploient « Hors connexion au déploiement » à titre provisoire. À la fusion : remplacer par le libellé du catalogue,
 * régénérer les captures (docs/guides/utilisateur/captures/generer.mjs), puis vider cette liste.
 */
const LIBELLES_EN_ATTENTE: readonly string[] = ['Hors connexion au déploiement'];

/**
 * LISTE D'ATTENTE TRANSITOIRE (images) — à vider à la fusion de h47 : la capture du portail avec l'interrupteur hors connexion
 * ne peut pas être prise tant que l'interrupteur n'existe pas (le script de captures la prend dès que son libellé est au catalogue).
 */
const IMAGES_EN_ATTENTE: readonly string[] = ['captures/portail-09-hors-connexion.png'];

const SOURCES_LIBELLES = [
  'apps/web/src/messages.ts',
  'apps/web/src/console/messages.ts',
  'apps/web/src/console/maintenance/messages.ts',
  'apps/web/src/portail/messages.ts',
  'contracts/src/hors-connexion.ts',
];

const normaliser = (s: string): string =>
  s
    .replaceAll("'", '’')
    .replaceAll(/[\u00a0\u202f]/g, ' ')
    .replaceAll(/\s+/g, ' ')
    .trim();

/** Tous les littéraux de chaîne des fichiers de messages (apostrophes droites ou typographiques, simples ou doubles guillemets). */
function catalogue(): Set<string> {
  const valeurs = new Set<string>();
  for (const f of SOURCES_LIBELLES) {
    const texte = readFileSync(join(RACINE, f), 'utf8');
    for (const m of texte.matchAll(/'((?:[^'\\\n]|\\.)*)'|"((?:[^"\\\n]|\\.)*)"/g)) {
      const brut = (m[1] ?? m[2] ?? '').replaceAll(/\\(.)/g, '$1');
      valeurs.add(normaliser(brut));
    }
  }
  return valeurs;
}

/** Le Markdown sans blocs de code ni code en ligne : le code n'est pas un libellé d'interface. */
function sansCode(md: string): string {
  return md.replaceAll(/```[\s\S]*?```/g, '').replaceAll(/`[^`\n]*`/g, '');
}

const lire = (g: string): string => readFileSync(join(DOSSIER, g), 'utf8');
const libellesCites = (md: string): string[] =>
  [...sansCode(md).matchAll(/«\s*([^»\n]+?)\s*»/g)].map((m) => normaliser(m[1] ?? ''));
const imagesCitees = (md: string): string[] => [...md.matchAll(/!\[[^\]]*\]\(([^)\s]+)\)/g)].map((m) => m[1] ?? '');

describe('Guides utilisateur : les libellés cités existent', () => {
  it('ADM-07 : chaque libellé « … » cité désigne un libellé du catalogue (ou figure dans la liste d’attente nommée)', () => {
    const connus = catalogue();
    const inconnus: string[] = [];
    for (const g of GUIDES)
      for (const l of libellesCites(lire(g)))
        if (!connus.has(l) && !LIBELLES_EN_ATTENTE.includes(l)) inconnus.push(`${g} : « ${l} »`);
    expect(inconnus).toEqual([]);
  });

  it('ADM-07 : le catalogue est bien lu (garde du garde : des libellés connus y sont)', () => {
    const connus = catalogue();
    for (const l of ['Ouvrir', 'Déposer', 'Déployer (code et base ensemble)', 'Planifier la fenêtre', 'Maintenance'])
      expect(connus.has(l), l).toBe(true);
    // Les guides citent réellement des libellés : sans cela le test précédent ne prouverait rien.
    expect(libellesCites(lire('guide-client.md')).length).toBeGreaterThan(50);
    expect(libellesCites(lire('guide-administrateur.md')).length).toBeGreaterThan(30);
  });

  it('ENG-07 : la liste d’attente des libellés reste exacte (un libellé devenu réel doit en sortir)', () => {
    const connus = catalogue();
    const tous = new Set(GUIDES.flatMap((g) => libellesCites(lire(g))));
    for (const l of LIBELLES_EN_ATTENTE) {
      expect(connus.has(l), `« ${l} » existe maintenant au catalogue : le retirer de LIBELLES_EN_ATTENTE`).toBe(false);
      expect(tous.has(l), `« ${l} » n’est plus cité : le retirer de LIBELLES_EN_ATTENTE`).toBe(true);
    }
  });
});

describe('Guides utilisateur : images', () => {
  it('ADM-07 : chaque image référencée existe (sauf la liste d’attente nommée)', () => {
    const manquantes: string[] = [];
    for (const g of GUIDES)
      for (const img of imagesCitees(lire(g)))
        if (!existsSync(resolve(DOSSIER, img)) && !IMAGES_EN_ATTENTE.includes(img)) manquantes.push(`${g} : ${img}`);
    expect(manquantes).toEqual([]);
  });

  it('ENG-07 : la liste d’attente des images reste exacte (une capture prise doit en sortir)', () => {
    const toutes = new Set(GUIDES.flatMap((g) => imagesCitees(lire(g))));
    for (const img of IMAGES_EN_ATTENTE) {
      expect(existsSync(resolve(DOSSIER, img)), `${img} existe maintenant : le retirer de IMAGES_EN_ATTENTE`).toBe(
        false,
      );
      expect(toutes.has(img), `${img} n’est plus référencée : le retirer de IMAGES_EN_ATTENTE`).toBe(true);
    }
  });

  it('ADM-07 : les images sont des PNG dans captures/, et chaque guide en montre plusieurs', () => {
    for (const g of GUIDES) {
      const images = imagesCitees(lire(g));
      expect(images.length).toBeGreaterThan(3);
      for (const img of images) expect(img).toMatch(/^captures\/[a-z0-9-]+\.png$/);
    }
    const png = readdirSync(join(DOSSIER, 'captures')).filter((f) => f.endsWith('.png'));
    for (const f of png)
      expect(
        readFileSync(join(DOSSIER, 'captures', f))
          .subarray(1, 4)
          .toString(),
        f,
      ).toBe('PNG');
  });
});

describe('Guides utilisateur : aucun secret, aucun lien externe', () => {
  const MOTIFS_SECRET: readonly [string, RegExp][] = [
    ['jeton d’API de locataire', /snk_[0-9a-f]{20,}/],
    ['jeton de poste', /pst_[A-Za-z0-9_-]{20,}/],
    ['jeton d’inscription de nœud', /nod_ins_[A-Za-z0-9_-]{20,}/],
    ['clé privée', /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
    ['jeton Bearer', /Bearer\s+[A-Za-z0-9._~+/=-]{24,}/],
    ['jeton JWT', /eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\./],
    ['clé d’accès AWS', /AKIA[0-9A-Z]{16}/],
    ['mot de passe en clair', /(?:mot_de_passe|password|secret)\s*[=:]\s*['"]?[A-Za-z0-9/+_-]{8,}/i],
    ['jeton GitHub', /gh[pousr]_[A-Za-z0-9]{30,}/],
  ];

  it('ADM-12, ENG-10 : aucun secret ni jeton réel dans les guides', () => {
    const trouves: string[] = [];
    for (const g of GUIDES) for (const [nom, re] of MOTIFS_SECRET) if (re.test(lire(g))) trouves.push(`${g} : ${nom}`);
    expect(trouves).toEqual([]);
  });

  it('ADM-12 : les captures sont décrites sans secret (captures.json ne porte que des noms de captures)', () => {
    const j = JSON.parse(readFileSync(join(DOSSIER, 'captures/captures.json'), 'utf8')) as {
      prises: string[];
      omises: string[];
    };
    expect(j.prises.every((n) => /^[a-z0-9-]+$/.test(n))).toBe(true);
    expect(JSON.stringify(j)).not.toMatch(/snk_[0-9a-f]{20,}/);
  });

  it('APP-18 : aucun lien externe (http, https, ftp, mailto, adresse nue) dans les guides', () => {
    const externes: string[] = [];
    for (const g of GUIDES) {
      const md = sansCode(lire(g));
      for (const m of md.matchAll(/(?:https?|ftp):\/\/[^\s)]+|mailto:[^\s)]+|www\.[a-z0-9.-]+/gi))
        externes.push(`${g} : ${m[0]}`);
      for (const m of md.matchAll(/\]\(([^)]+)\)/g)) {
        const cible = m[1] ?? '';
        if (!/^(#|captures\/)/.test(cible)) externes.push(`${g} : lien ${cible}`);
      }
    }
    expect(externes).toEqual([]);
  });
});

describe('Guides utilisateur : HTML autonome', () => {
  it('APP-18 : le HTML assemblé n’a aucune ressource externe et intègre chaque image présente en base64', async () => {
    const chemin = new URL('../../docs/guides/utilisateur/construire.mjs', import.meta.url).href;
    const { htmlDuGuide } = (await import(chemin)) as { htmlDuGuide: (c: string) => string };
    for (const g of GUIDES) {
      const html = htmlDuGuide(join(DOSSIER, g));
      expect(html).not.toMatch(/<(?:script|link|iframe|object|embed)\b/i);
      expect(html).not.toMatch(/\b(?:src|href|action|data)\s*=\s*["']?(?:https?:|ftp:|\/\/)/i);
      expect(html).not.toMatch(/url\(\s*["']?(?:https?:|\/\/)/i);
      expect(html).not.toMatch(/@import/i);
      const presentes = imagesCitees(lire(g)).filter((i) => existsSync(resolve(DOSSIER, i)));
      expect(html.match(/src="data:image\/png;base64,/g)?.length ?? 0).toBe(presentes.length);
      // Une capture absente est signalée dans le document, jamais omise sans trace.
      const absentes = imagesCitees(lire(g)).length - presentes.length;
      expect(html.match(/class="manque"/g)?.length ?? 0).toBe(absentes);
    }
  });
});
