/**
 * APP-03, SEC-13 — paquet de sources : un dossier, un zip, un tar ou un tar.gz, validés EN FLUX par les mêmes
 * contrôles. Chaque refus est éprouvé pour CHAQUE format qui le porte ; les limites par défaut sont très élevées
 * (décision de l'utilisateur du 2026-12-29, à signer par le MOA) et réglables.
 */
import { describe, expect, it } from 'vitest';
import {
  detecterFormat,
  sourceTampon,
  validerPaquet,
  type FormatPaquet,
  type VisiteurFichier,
} from '../../apps/api/src/domaine/paquet-sources.js';
import {
  limitesEffectives,
  lireOctets,
  REGLAGES_DEPOT_DEFAUT,
  reglagesDepotDeLEnvironnement,
  taillePart,
} from '../../apps/api/src/domaine/limites-depot.js';
import { GIO, LIMITES_ARCHIVE_DEFAUT, type LimitesArchive } from '../../apps/api/src/domaine/source-deploiement.js';
import { enregistrementPax, page, tar, tgz, zip, type EntreeTar, type EntreeZip } from './outils-paquet.js';

const LIM: LimitesArchive = LIMITES_ARCHIVE_DEFAUT;
const code = async (b: Buffer, l: LimitesArchive = LIM, f?: FormatPaquet): Promise<string> => {
  try {
    await validerPaquet(sourceTampon(b), f, { limites: l });
    return 'accepte';
  } catch (e) {
    return (e as { code?: string }).code ?? String(e);
  }
};
const contenu = (nom: string, d = page): EntreeZip & EntreeTar => ({ nom, donnees: d });

describe('APP-03 — limites de dépôt : très élevées par défaut, réglables', () => {
  it('APP-03 : la limite par défaut d’une archive est de 20 Gio (plus de plafond de 256 Mio)', () => {
    expect(LIMITES_ARCHIVE_DEFAUT.tailleMax).toBeGreaterThanOrEqual(20 * GIO);
    expect(LIMITES_ARCHIVE_DEFAUT.totalMax).toBeGreaterThanOrEqual(100 * GIO);
    expect(LIMITES_ARCHIVE_DEFAUT.fichiersMax).toBeGreaterThanOrEqual(1_000_000);
    expect(LIMITES_ARCHIVE_DEFAUT.rapportMax).toBe(100);
  });
  it('APP-03 : l’environnement règle chaque limite ; une valeur invalide refuse le démarrage', () => {
    const r = reglagesDepotDeLEnvironnement({
      SOUVERAIN_DEPOT_TAILLE_MAX_OCTETS: '40Gi',
      SOUVERAIN_DEPOT_FICHIERS_MAX: '5',
      SOUVERAIN_DEPOT_RAPPORT_MAX: '300',
      SOUVERAIN_DEPOT_RAPPORT_PLAFOND: '500',
      SOUVERAIN_DEPOT_PART_OCTETS: '16Mi',
    });
    expect(r.limites.tailleMax).toBe(40 * GIO);
    expect(r.limites.fichiersMax).toBe(5);
    expect(r.limites.rapportMax).toBe(300);
    expect(r.partOctets).toBe(16 * 1024 * 1024);
    expect(reglagesDepotDeLEnvironnement({})).toEqual(REGLAGES_DEPOT_DEFAUT);
    expect(() => reglagesDepotDeLEnvironnement({ SOUVERAIN_DEPOT_TAILLE_MAX_OCTETS: 'beaucoup' })).toThrow();
    expect(() => reglagesDepotDeLEnvironnement({ SOUVERAIN_DEPOT_PART_OCTETS: '1Mi' })).toThrow(/5 Mio/);
    expect(() => reglagesDepotDeLEnvironnement({ SOUVERAIN_DEPOT_RAPPORT_MAX: '2000' })).toThrow(/PLAFOND/);
    expect(lireOctets('x', '10Gi')).toBe(10 * GIO);
  });
  it('APP-03 : la demande de dépôt abaisse les plafonds, ne les relève pas ; le rapport est relevable jusqu’au plafond', () => {
    const r = REGLAGES_DEPOT_DEFAUT;
    expect(limitesEffectives(r, { totalMax: 1000 }).totalMax).toBe(1000);
    expect(() => limitesEffectives(r, { totalMax: r.limites.totalMax + 1 })).toThrow(/dépasse/);
    expect(limitesEffectives(r, { rapportMax: 500 }).rapportMax).toBe(500);
    expect(() => limitesEffectives(r, { rapportMax: 5000 })).toThrow(/entre 1 et/);
    expect(() => limitesEffectives(r, { fichiersMax: 0 })).toThrow(/invalide/);
  });
  it('APP-03 : la taille d’une part ne fait jamais dépasser 10 000 parts', () => {
    expect(taillePart(REGLAGES_DEPOT_DEFAUT, 10 * GIO)).toBe(64 * 1024 * 1024);
    expect(Math.ceil((20 * GIO * 1024) / taillePart(REGLAGES_DEPOT_DEFAUT, 20 * GIO * 1024))).toBeLessThanOrEqual(
      10_000,
    );
  });
});

describe('APP-03 — formats admis, détectés par les octets', () => {
  const entrees = [
    contenu('app/Dockerfile', Buffer.from('FROM scratch\n')),
    contenu('app/src/main.js'),
    { nom: 'app/', donnees: undefined },
  ];
  it('APP-03 : zip, tar et tar.gz du même contenu donnent le même inventaire', async () => {
    const z = zip(entrees as EntreeZip[]);
    const t = tar(entrees as EntreeTar[]);
    const g = tgz(t);
    expect(detecterFormat(z.subarray(0, 512))).toBe('zip');
    expect(detecterFormat(t.subarray(0, 512))).toBe('tar');
    expect(detecterFormat(g.subarray(0, 512))).toBe('tar.gz');
    const vu = [];
    for (const b of [z, t, g]) vu.push(await validerPaquet(sourceTampon(b), undefined, { limites: LIM }));
    expect(vu.map((v) => v.format)).toEqual(['zip', 'tar', 'tar.gz']);
    expect(new Set(vu.map((v) => v.sha256)).size).toBe(1);
    expect(vu[0]).toMatchObject({
      fichiers: 2,
      dossiers: 1,
      racine: 'app/',
      dockerfile: 'Dockerfile',
      indexHtml: false,
    });
  });
  it('APP-03 : un « ./ » de tête (tar -C dossier .) est admis ; la racine « ./ » est ignorée', async () => {
    const t = tar([{ nom: './', type: '5' }, contenu('./index.html'), contenu('./css/a.css')]);
    const v = await validerPaquet(sourceTampon(t), 'tar', { limites: LIM });
    expect(v).toMatchObject({ fichiers: 2, indexHtml: true, racine: '' });
  });
  it('APP-03 : le format déclaré doit être celui des octets ; format inconnu refusé', async () => {
    expect(await code(zip([contenu('a')]), LIM, 'tar')).toBe('ARCHIVE_INVALID');
    expect(await code(tar([contenu('a')]), LIM, 'zip')).toBe('ARCHIVE_INVALID');
    expect(await code(Buffer.from('ceci n’est pas une archive'.repeat(30)))).toBe('ARCHIVE_INVALID');
  });
  it('APP-03 : les fichiers de db/ sont comptés (migrations ordonnées ou export)', async () => {
    const v = await validerPaquet(
      sourceTampon(tar([contenu('db/0001_init.sql'), contenu('db/0002_ajout.sql'), contenu('Dockerfile')])),
      'tar',
      { limites: LIM },
    );
    expect(v.fichiersBase).toBe(2);
  });
  it('APP-03 : le visiteur reçoit le contenu de chaque fichier, dans les trois formats', async () => {
    for (const b of [zip([contenu('a.txt')]), tar([contenu('a.txt')]), tgz(tar([contenu('a.txt')]))]) {
      const recu: Buffer[] = [];
      const noms: string[] = [];
      const vis = (nom: string): VisiteurFichier => ({
        debut: () => void noms.push(nom),
        donnees: (m) => void recu.push(Buffer.from(m)),
        fin: () => undefined,
      });
      await validerPaquet(sourceTampon(b), undefined, { limites: LIM, visiteur: vis });
      expect(noms).toEqual(['a.txt']);
      expect(Buffer.concat(recu).equals(page)).toBe(true);
    }
  });
});

describe('APP-03, SEC-13 — refus communs aux trois formats', () => {
  const FORMES: { nom: string; fab: (e: (EntreeZip & EntreeTar)[]) => Buffer }[] = [
    { nom: 'zip', fab: (e) => zip(e) },
    { nom: 'tar', fab: (e) => tar(e) },
    { nom: 'tar.gz', fab: (e) => tgz(tar(e)) },
  ];
  for (const f of FORMES) {
    describe(f.nom, () => {
      it(`APP-03 : traversée de chemins (zip-slip) refusée (${f.nom})`, async () => {
        for (const nom of ['../etc/passwd', 'a/../../b', '/etc/passwd', 'a\\b', 'C:/x', 'a//b', 'a/./b'])
          expect(await code(f.fab([contenu(nom)])), nom).toBe('ARCHIVE_INVALID');
        expect(await code(f.fab([contenu('src/ok.js')]))).toBe('accepte');
      });
      it(`APP-03 : noms Unicode piégés refusés : inversion bidirectionnelle, contrôles, pleine chasse (${f.nom})`, async () => {
        for (const nom of [
          'fichier\u202etxt.exe',
          'a\u200bb',
          'a\u0007b',
          '\uff0e\uff0e/x',
          'a/\uff0e\uff0e/b',
          'a\u2066b',
        ])
          expect(await code(f.fab([contenu(nom)])), JSON.stringify(nom)).toBe('ARCHIVE_INVALID');
      });
      it(`APP-03 : doublons exacts, de casse, NFC/NFD et ligature refusés (${f.nom})`, async () => {
        const paires = [
          ['a.js', 'a.js'],
          ['a.js', 'A.JS'],
          ['caf\u00e9.js', 'cafe\u0301.js'],
          ['\ufb01le.js', 'file.js'],
          ['Stra\u00dfe', 'STRASSE'],
        ] as const;
        for (const [a, b] of paires)
          expect(await code(f.fab([contenu(a), contenu(b)])), `${a} / ${b}`).toBe('ARCHIVE_INVALID');
      });
      it(`APP-03 : fichier du nom d’un dossier, entrée sous un fichier refusés (${f.nom})`, async () => {
        expect(await code(f.fab([contenu('a'), contenu('a/b')]))).toBe('ARCHIVE_INVALID');
        expect(await code(f.fab([contenu('a/b'), contenu('a')]))).toBe('ARCHIVE_INVALID');
      });
      it(`APP-03 : limites de nombre d’entrées et de taille d’un fichier (${f.nom})`, async () => {
        const deux = f.fab([contenu('a'), contenu('b')]);
        expect(await code(deux, { ...LIM, fichiersMax: 1 })).toBe('ARCHIVE_INVALID');
        expect(await code(deux, { ...LIM, fichierMax: 10 })).toBe('ARCHIVE_TOO_LARGE');
        expect(await code(deux, { ...LIM, totalMax: page.length + 5 })).toBe('ARCHIVE_TOO_LARGE');
        expect(await code(deux, { ...LIM, tailleMax: 10 })).toBe('ARCHIVE_TOO_LARGE');
        expect(await code(deux, { ...LIM, fichiersMax: 2 })).toBe('accepte');
      });
    });
  }
  it('APP-03 : bombe de décompression (rapport excessif) refusée en zip et en tar.gz, réglable', async () => {
    const zeros = Buffer.alloc(8_000_000);
    expect(await code(zip([contenu('zeros', zeros)]))).toBe('ARCHIVE_BOMB');
    expect(await code(tgz(tar([contenu('zeros', zeros)])))).toBe('ARCHIVE_BOMB');
    // Réglable : rapport relevé, la même archive passe ; un contenu ordinaire n'est pas pris pour une bombe.
    expect(await code(zip([contenu('zeros', zeros)]), { ...LIM, rapportMax: 5000 })).toBe('accepte');
    expect(await code(tgz(tar([contenu('zeros', zeros)])), { ...LIM, rapportMax: 5000 })).toBe('accepte');
    expect(await code(tgz(tar([contenu('a'), contenu('b')])))).toBe('accepte');
  });
});

describe('APP-03, SEC-13 — refus propres au ZIP', () => {
  it('APP-03 : lien symbolique refusé quel que soit l’hôte ; fichier spécial refusé ; point d’analyse NTFS refusé', async () => {
    for (const hote of [0, 3, 10, 19, 7, 255])
      expect(
        await code(zip([{ nom: 'lien', donnees: Buffer.from('/etc/passwd'), attr: 0o120777 * 65536, hote }])),
        String(hote),
      ).toBe('ARCHIVE_INVALID');
    expect(await code(zip([{ nom: 'tube', donnees: Buffer.alloc(0), attr: 0o010644 * 65536 }]))).toBe(
      'ARCHIVE_INVALID',
    );
    expect(await code(zip([{ nom: 'j', donnees: page, hote: 10, attr: 0x400 }]))).toBe('ARCHIVE_INVALID');
  });
  it('APP-03 : entrée chiffrée, CRC faux, taille déclarée fausse, nom local trafiqué refusés', async () => {
    expect(await code(zip([{ nom: 'a', donnees: page, fanions: 1 }]))).toBe('ARCHIVE_INVALID');
    expect(await code(zip([{ nom: 'a', donnees: page, crc: 12345 }]))).toBe('ARCHIVE_INVALID');
    expect(await code(zip([{ nom: 'a', donnees: Buffer.from('x'.repeat(1000)), tailleDeclaree: 10 }]))).toBe(
      'ARCHIVE_INVALID',
    );
    expect(await code(zip([{ nom: 'a', donnees: page, nomLocal: 'b' }]))).toBe('ARCHIVE_INVALID');
    const z = zip([{ nom: 'a', donnees: Buffer.from('bonjour'), methode: 0 }]);
    z[30 + 1] = 0x42; // un octet du contenu stocké
    expect(await code(z)).toBe('ARCHIVE_INVALID');
  });
  it('APP-03 : données cachées après la fin de l’archive refusées', async () => {
    expect(await code(zip([contenu('a')], { suffixe: Buffer.from('MALICIEUX') }))).toBe('ARCHIVE_INVALID');
  });
  it('APP-03 : entrées qui se chevauchent (bombe recouvrante) refusées', async () => {
    // B est un enregistrement complet logé DANS les données stockées de A : leurs plages se recouvrent.
    const { enregistrementZip } = await import('./outils-paquet.js');
    const b = enregistrementZip({ nom: 'b.txt', donnees: Buffer.from('contenu de b') }, 0).local;
    const a = enregistrementZip({ nom: 'a.txt', donnees: b, methode: 0 }, 0);
    const debutDonneesA = 30 + 'a.txt'.length;
    const bCentral = enregistrementZip({ nom: 'b.txt', donnees: Buffer.from('contenu de b') }, debutDonneesA).central;
    const aCentral = a.central;
    const fin = Buffer.alloc(22);
    fin.writeUInt32LE(0x06054b50, 0);
    fin.writeUInt16LE(2, 8);
    fin.writeUInt16LE(2, 10);
    fin.writeUInt32LE(aCentral.length + bCentral.length, 12);
    fin.writeUInt32LE(a.local.length, 16);
    expect(await code(Buffer.concat([a.local, aCentral, bCentral, fin]))).toBe('ARCHIVE_BOMB');
  });
  it('APP-03 : ZIP64 admis (champ étendu, enregistrement de fin) et son champ étendu absent refusé', async () => {
    const z = zip([{ nom: 'a.txt', donnees: page, zip64: true }], { zip64: true });
    const v = await validerPaquet(sourceTampon(z), 'zip', { limites: LIM });
    expect(v).toMatchObject({ fichiers: 1, octets: page.length });
    // Sans enregistrement de fin ZIP64 alors que le compte est saturé : refus.
    const casse = Buffer.from(z);
    casse.writeUInt32LE(0, casse.length - 22 - 20);
    expect(await code(casse)).toBe('ARCHIVE_INVALID');
  });
  it('APP-03 : le zip d’un dossier d’un seul tenant garde ses dossiers vides et sa racine', async () => {
    const v = await validerPaquet(sourceTampon(zip([{ nom: 'site/' }, contenu('site/index.html')])), 'zip', {
      limites: LIM,
    });
    expect(v).toMatchObject({ racine: 'site/', indexHtml: true, dossiers: 1 });
  });
});

describe('APP-03, SEC-13 — refus propres au TAR', () => {
  it('APP-03 : liens (symbolique, dur), périphériques, fifo refusés', async () => {
    for (const type of ['1', '2', '3', '4', '6', '7'])
      expect(await code(tar([{ nom: 'x', type, lien: '/etc/passwd' }])), type).toBe('ARCHIVE_INVALID');
    expect(await code(tgz(tar([{ nom: 'x', type: '2', lien: '/etc/passwd' }])))).toBe('ARCHIVE_INVALID');
  });
  it('APP-03 : somme de contrôle fausse, archive tronquée, données cachées après la fin refusées', async () => {
    expect(await code(tar([{ ...contenu('a'), sommeFausse: true }]))).toBe('ARCHIVE_INVALID');
    expect(await code(tar([contenu('a')], { tronque: 700 }))).toBe('ARCHIVE_INVALID');
    expect(await code(tar([contenu('a')], { suffixe: Buffer.from('CACHE'.repeat(200)) }))).toBe('ARCHIVE_INVALID');
    expect(await code(tar([contenu('a')], { suffixe: Buffer.alloc(10240) }))).toBe('accepte');
  });
  it('APP-03 : en-tête étendu pax (chemin long) jugé comme le reste ; chemin pax piégé refusé', async () => {
    const long = `${'d/'.repeat(300)}f.txt`;
    const px = (chemin: string): EntreeTar[] => [
      { nom: 'PaxHeader', type: 'x', donnees: enregistrementPax('path', chemin) },
      contenu('court'),
    ];
    expect(await code(tar(px(long)))).toBe('accepte');
    expect(await code(tar(px('../evade')))).toBe('ARCHIVE_INVALID');
    expect(await code(tar(px('/abs')))).toBe('ARCHIVE_INVALID');
    const glob: EntreeTar[] = [{ nom: 'g', type: 'g', donnees: enregistrementPax('path', '../x') }, contenu('a')];
    expect(await code(tar(glob))).toBe('ARCHIVE_INVALID');
  });
  it('APP-03 : taille en base 256 (fichier de plus de 8 Gio) lue, et jugée contre la limite sans lire le contenu', async () => {
    const t = tar([{ nom: 'enorme.bin', tailleBase256: 9n * 1024n ** 3n }], { sansFin: true });
    expect(await code(t, { ...LIM, fichierMax: GIO })).toBe('ARCHIVE_TOO_LARGE');
    expect(await code(t)).toBe('ARCHIVE_INVALID'); // 9 Gio admis par défaut : c'est le flux tronqué qui est refusé
  });
  it('APP-03 : archive vide ou sans aucune entrée n’est pas un paquet', async () => {
    expect(await code(Buffer.alloc(2048))).toBe('ARCHIVE_INVALID');
  });
});
