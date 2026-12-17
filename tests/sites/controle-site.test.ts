/**
 * T2-13 — contrôle et antivirus d'un site statique, SANS grappe (APP-03, SEC-13, EXP-04) : chaque refus a son test,
 * qui échoue si le refus est retiré. Clamd est joué par un double TCP qui parle le vrai protocole INSTREAM, derrière
 * l'adaptateur réel (infra/clamd.ts) ; le clamd réel (ClamAV) est éprouvé par tests/grappe/sites-statiques.test.ts.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  controlerArchive,
  refuserSite,
  cleArchive,
  type PorteStatique,
} from '../../apps/api/src/domaine/applications.js';
import type { AnalyseurAntivirus, ResultatAnalyse } from '../../apps/api/src/domaine/antivirus.js';
import { construireArchive } from '../../apps/api/src/domaine/archive-zip.js';
import type { DepotQuarantaine } from '../../apps/api/src/domaine/envoi-presigne.js';
import { ErreurMetier } from '../../apps/api/src/domaine/erreurs.js';
import {
  analyserSite,
  controlerSite,
  type FichierSite,
  type PorteSites,
} from '../../apps/api/src/domaine/site-statique.js';
import type { EntreeArchive } from '../../apps/api/src/domaine/source-deploiement.js';
import { AnalyseurClamd } from '../../apps/api/src/infra/clamd.js';
import { createHash } from 'node:crypto';
import { clamdDouble, EICAR } from './outils-site.js';

const entree = (chemin: string, octets: Uint8Array | string): EntreeArchive => ({
  chemin,
  octets: Buffer.from(octets),
});
const INDEX = entree('index.html', '<!doctype html><title>x</title>');
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);

const refus = (entrees: EntreeArchive[]): string => {
  const r = controlerSite(entrees);
  return 'refus' in r ? r.refus.code : 'ACCEPTE';
};

/** Plus petit en-tête PE reconnaissable : « MZ », e_lfanew à l'offset 0x3C vers la signature « PE\0\0 ». */
function entetePe(): Buffer {
  const o = Buffer.alloc(0x48);
  o.write('MZ', 0, 'latin1');
  o.writeUInt32LE(0x40, 0x3c);
  o.write('PE\0\0', 0x40, 'latin1');
  return o;
}

describe('T2-13 — APP-03, SEC-13 : contrôle des fichiers d’un site (chaque refus a son test)', () => {
  it('APP-03 : un site sain (index.html, feuille, image réelle, sous-dossier) est accepté, types déduits de l’extension', () => {
    const r = controlerSite([INDEX, entree('css/style.css', 'body{}'), entree('img/logo.png', PNG)]);
    expect('fichiers' in r).toBe(true);
    if ('fichiers' in r) {
      expect(r.fichiers.map((f) => f.type)).toEqual([
        'text/html; charset=utf-8',
        'text/css; charset=utf-8',
        'image/png',
      ]);
    }
  });

  it.each([
    ['archive vide', [], 'SITE_VIDE'],
    ['index.html absent', [entree('about.html', '<p>')], 'INDEX_ABSENT'],
    ['index.html seulement dans un sous-dossier', [entree('docs/index.html', '<p>')], 'INDEX_ABSENT'],
    ['fichier caché à la racine (.env)', [INDEX, entree('.env', 'SECRET=1')], 'FICHIER_CACHE'],
    ['dossier caché (.git/config)', [INDEX, entree('.git/config.txt', 'x')], 'FICHIER_CACHE'],
    ['fichier caché en sous-dossier (a/.htaccess)', [INDEX, entree('a/.htaccess', 'x')], 'FICHIER_CACHE'],
    ['type inconnu (porte.php)', [INDEX, entree('porte.php', '<?php')], 'TYPE_REFUSE'],
    ['sans extension', [INDEX, entree('LISEZMOI', 'x')], 'TYPE_REFUSE'],
    [
      'exécutable ELF déguisé en texte',
      [INDEX, entree('outil.txt', Buffer.from([0x7f, 0x45, 0x4c, 0x46, 1]))],
      'EXECUTABLE',
    ],
    // En-tête PE réel : « MZ », e_lfanew (0x3C) pointant vers « PE\0\0 » ; un simple « MZ » n'en est plus un
    // (« MZ-100 manuel de service » est un texte légitime, voir tests/contracts/medias.test.ts).
    ['exécutable PE (MZ + PE\\0\\0)', [INDEX, entree('prog.txt', entetePe())], 'EXECUTABLE'],
    ['script à shebang', [INDEX, entree('run.txt', '#!/bin/sh\nrm -rf /')], 'EXECUTABLE'],
    ['archive imbriquée (PK)', [INDEX, entree('lot.txt', Buffer.from([0x50, 0x4b, 0x03, 0x04]))], 'EXECUTABLE'],
    [
      'image dont le contenu n’est pas une image',
      [INDEX, entree('logo.png', '<script>alert(1)</script>')],
      'TYPE_FAUX',
    ],
  ] as const)('APP-03, SEC-13 : %s', (nom, entrees, code) => {
    expect(refus([...entrees]), nom).toBe(code);
  });

  it('APP-03 : le refus porte le chemin fautif (pas seulement un code)', () => {
    const r = controlerSite([INDEX, entree('a/.htaccess', 'x')]);
    expect(r).toEqual({ refus: { code: 'FICHIER_CACHE', chemin: 'a/.htaccess' } });
  });
});

/** Analyseur qui compte ce qu'on lui montre et juge « infecté » tout contenu portant EICAR. */
function analyseurCompteur(): AnalyseurAntivirus & { vus: string[] } {
  const vus: string[] = [];
  return {
    vus,
    analyser: (o) => {
      const t = Buffer.from(o).toString('latin1');
      vus.push(createHash('sha256').update(o).digest('hex').slice(0, 8));
      return Promise.resolve(
        t.includes(EICAR) ? { etat: 'infecte', signature: 'Eicar-Test-Signature' } : { etat: 'sain' },
      );
    },
  };
}
const fichier = (chemin: string, contenu: string): FichierSite => ({
  chemin,
  octets: Buffer.from(contenu),
  type: 'text/plain',
});

describe('T2-13 — SEC-13, EXP-04 : l’antivirus analyse l’archive ET chaque fichier ; refus par défaut', () => {
  const fichiers = [fichier('a.txt', 'un'), fichier('b.txt', 'deux'), fichier('c.txt', 'trois')];
  const archive = Buffer.from('archive-saine');

  it('SEC-13 : l’archive entière puis CHAQUE fichier sont soumis à l’analyseur (rien n’est sauté)', async () => {
    const a = analyseurCompteur();
    expect(await analyserSite(a, archive, fichiers)).toBeNull();
    expect(a.vus).toHaveLength(1 + fichiers.length);
  });

  it.each([
    ['dans l’archive', Buffer.from(EICAR), fichiers, '(archive)'],
    ['dans le premier fichier', archive, [fichier('a.txt', EICAR), ...fichiers.slice(1)], 'a.txt'],
    ['dans le dernier fichier', archive, [...fichiers.slice(0, 2), fichier('z.txt', EICAR)], 'z.txt'],
  ] as const)('SEC-13, EXP-04 : EICAR %s → refus VIRUS, chemin et signature rendus', async (_n, arc, liste, chemin) => {
    expect(await analyserSite(analyseurCompteur(), arc, [...liste])).toEqual({
      code: 'VIRUS',
      chemin,
      signature: 'Eicar-Test-Signature',
    });
  });

  it('SEC-13 : analyseur absent, qui lève, qui répond hors contrat ou « indisponible » → refus ANALYSE_INDISPONIBLE', async () => {
    const cas: (AnalyseurAntivirus | undefined)[] = [
      undefined,
      { analyser: () => Promise.reject(new Error('panne')) },
      { analyser: () => Promise.resolve({ etat: 'peut-etre' } as unknown as ResultatAnalyse) },
      { analyser: () => Promise.resolve({ etat: 'indisponible', raison: 'saturé' }) },
    ];
    for (const a of cas) expect((await analyserSite(a, archive, fichiers))?.code).toBe('ANALYSE_INDISPONIBLE');
  });

  it('SEC-13 : un analyseur qui ne se prononce que sur les fichiers (l’archive saine) n’exempte aucun fichier', async () => {
    let n = 0;
    const a: AnalyseurAntivirus = {
      analyser: () => {
        n++;
        return Promise.resolve(n === 3 ? { etat: 'infecte', signature: 'X' } : { etat: 'sain' });
      },
    };
    expect(await analyserSite(a, archive, fichiers)).toMatchObject({ code: 'VIRUS', chemin: 'b.txt' });
  });
});

describe('T2-13 — SEC-13, EXP-04 : adaptateur clamd réel (protocole INSTREAM) face à un double de clamd', () => {
  let double: Awaited<ReturnType<typeof clamdDouble>>;
  beforeAll(async () => {
    double = await clamdDouble();
  });
  afterAll(async () => {
    await double.arreter();
  });

  it('SEC-13, EXP-04 : un fichier EICAR est refusé (VIRUS), un fichier sain passe, via une vraie connexion TCP', async () => {
    const a = new AnalyseurClamd({ hote: '127.0.0.1', port: double.port, delaiMs: 5000 });
    expect(await analyserSite(a, Buffer.from('zip'), [fichier('ok.txt', 'bonjour')])).toBeNull();
    const avant = double.connexions();
    expect(await analyserSite(a, Buffer.from('zip'), [fichier('eicar.txt', EICAR)])).toMatchObject({
      code: 'VIRUS',
      chemin: 'eicar.txt',
    });
    expect(double.connexions() - avant).toBe(2); // l'archive, puis le fichier infecté : l'analyse s'arrête au premier virus
  });

  it('SEC-13 : clamd injoignable (port fermé) → refus par défaut ANALYSE_INDISPONIBLE, jamais « sain »', async () => {
    const mort = await clamdDouble();
    const port = mort.port;
    await mort.arreter();
    const a = new AnalyseurClamd({ hote: '127.0.0.1', port, delaiMs: 2000 });
    expect(await analyserSite(a, Buffer.from('zip'), [fichier('ok.txt', 'bonjour')])).toMatchObject({
      code: 'ANALYSE_INDISPONIBLE',
    });
  });
});

describe('T2-13 — SEC-13, EXP-04 : quarantaine → contrôle → antivirus (controlerArchive) et correspondance des refus', () => {
  const memoire = (): DepotQuarantaine & { objets: Map<string, Uint8Array> } => {
    const objets = new Map<string, Uint8Array>();
    return {
      objets,
      deposer: (c, o) => {
        objets.set(c, o);
        return Promise.resolve();
      },
      lire: (c) => Promise.resolve(objets.get(c) ?? null),
      taille: (c) => Promise.resolve(objets.get(c)?.length ?? null),
      supprimer: (c) => {
        objets.delete(c);
        return Promise.resolve();
      },
    };
  };
  const sitesInterdit: PorteSites = new Proxy({} as PorteSites, {
    get: (_c, nom) => () => {
      throw new Error(`publication interdite avant la fin du contrôle : ${String(nom)}`);
    },
  });
  const porte = (q: DepotQuarantaine, a: AnalyseurAntivirus | undefined): PorteStatique => ({
    sites: sitesInterdit,
    quarantaine: q,
    analyseur: a,
  });
  const deposer = async (
    q: ReturnType<typeof memoire>,
    fichiers: { chemin: string; octets: Uint8Array }[],
  ): Promise<string> => {
    const zip = construireArchive(fichiers);
    const sha = createHash('sha256').update(zip).digest('hex');
    await q.deposer(cleArchive(sha), zip, 'application/zip');
    return sha;
  };
  const sain = [
    { chemin: 'index.html', octets: Buffer.from('<!doctype html><title>x</title>') },
    { chemin: 'style.css', octets: Buffer.from('body{}') },
  ];

  it('SEC-13 : site sain → fichiers et inventaire rendus, archive conservée en quarantaine jusqu’à la promotion', async () => {
    const q = memoire();
    const sha = await deposer(q, sain);
    const r = await controlerArchive(porte(q, analyseurCompteur()), sha);
    expect(r.fichiers.map((f) => f.chemin).sort()).toEqual(['index.html', 'style.css']);
    expect(r.inventaire.fichiers).toBe(2);
    expect(q.objets.has(cleArchive(sha))).toBe(true);
  });

  it('SEC-13, EXP-04 : EICAR → 422 ARCHIVE_INFECTED, archive retirée de la quarantaine, aucune publication tentée', async () => {
    const q = memoire();
    const sha = await deposer(q, [...sain, { chemin: 'eicar.txt', octets: Buffer.from(EICAR) }]);
    const e = await controlerArchive(porte(q, analyseurCompteur()), sha).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(ErreurMetier);
    expect(e).toMatchObject({ code: 'ARCHIVE_INFECTED', statut: 422 });
    expect(q.objets.has(cleArchive(sha))).toBe(false);
  });

  it('SEC-13 : antivirus injoignable → 503 ANTIVIRUS_UNAVAILABLE, archive CONSERVÉE (reprenable), aucune publication tentée', async () => {
    const q = memoire();
    const sha = await deposer(q, sain);
    for (const a of [undefined, { analyser: () => Promise.reject(new Error('panne')) }]) {
      const e = await controlerArchive(porte(q, a), sha).catch((x: unknown) => x);
      expect(e).toMatchObject({ code: 'ANTIVIRUS_UNAVAILABLE', statut: 503 });
      expect(q.objets.has(cleArchive(sha))).toBe(true);
    }
  });

  it.each([
    ['fichier caché', [...sain, { chemin: '.env', octets: Buffer.from('S=1') }]],
    ['type inconnu', [...sain, { chemin: 'porte.php', octets: Buffer.from('<?php') }]],
    ['exécutable', [...sain, { chemin: 'o.txt', octets: Buffer.from([0x7f, 0x45, 0x4c, 0x46]) }]],
    ['sans index.html', [{ chemin: 'a.html', octets: Buffer.from('<p>') }]],
  ])('APP-03 : %s → 422 SITE_REFUSED, archive retirée, antivirus non sollicité', async (_n, fichiers) => {
    const q = memoire();
    const sha = await deposer(q, fichiers);
    const a = analyseurCompteur();
    const e = await controlerArchive(porte(q, a), sha).catch((x: unknown) => x);
    expect(e).toMatchObject({ code: 'SITE_REFUSED', statut: 422 });
    expect(q.objets.has(cleArchive(sha))).toBe(false);
    expect(a.vus).toEqual([]);
  });

  it('APP-03 : archive absente de la quarantaine → 422 ARCHIVE_NOT_UPLOADED', async () => {
    const e = await controlerArchive(porte(memoire(), analyseurCompteur()), 'a'.repeat(64)).catch((x: unknown) => x);
    expect(e).toMatchObject({ code: 'ARCHIVE_NOT_UPLOADED', statut: 422 });
  });

  it('SEC-13 : correspondance code de refus → erreur de métier (virus 422, indisponible 503, autres 422)', () => {
    expect(refuserSite({ code: 'VIRUS', chemin: 'x', signature: 's' })).toMatchObject({
      code: 'ARCHIVE_INFECTED',
      statut: 422,
    });
    expect(refuserSite({ code: 'ANALYSE_INDISPONIBLE', raison: 'r' })).toMatchObject({
      code: 'ANTIVIRUS_UNAVAILABLE',
      statut: 503,
    });
    for (const c of ['SITE_VIDE', 'INDEX_ABSENT'] as const)
      expect(refuserSite({ code: c })).toMatchObject({ code: 'SITE_REFUSED', statut: 422 });
  });
});
