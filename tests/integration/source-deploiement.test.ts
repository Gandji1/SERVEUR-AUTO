/**
 * T2-11 — APP-03 : les trois entrées d'un déploiement. Image du registre interne par empreinte : acceptée ; image
 * d'un registre externe ou sans empreinte : refusée ; dépôt Git : refusé explicitement (constructeur non livré,
 * non vérifié) ; archive ZIP d'un site statique : VALIDÉE seulement (aucune extraction) — empreinte, traversée de
 * chemins, liens symboliques, bombes de décompression, tailles déclarées fausses.
 */
import { createHash } from 'node:crypto';
import { crc32, deflateRawSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { ErreurMetier } from '../../apps/api/src/domaine/erreurs.js';
import {
  analyserSource,
  controlerArchiveDeposee,
  exigerImageDeLOrganisation,
  LIMITES_ARCHIVE_DEFAUT,
  nomEntreeSur,
  validerArchiveZip,
} from '../../apps/api/src/domaine/source-deploiement.js';

const D = `sha256:${'a'.repeat(64)}`;
const REG = 'registre.souverain.internal';

const code = (f: () => unknown): string => {
  try {
    f();
    return 'accepte';
  } catch (e) {
    return e instanceof ErreurMetier ? e.code : String(e);
  }
};

describe('APP-03 — source d’un déploiement', () => {
  it('APP-03 : image du registre interne désignée par son empreinte : acceptée, dépôt et empreinte extraits', () => {
    expect(analyserSource({ image: `${REG}/clients/boutique@${D}` }, REG)).toEqual({
      type: 'image',
      reference: `${REG}/clients/boutique@${D}`,
      depot: 'clients/boutique',
      empreinte: D,
    });
  });
  it('APP-03 : image d’un registre externe, ou par simple étiquette : refusée', () => {
    expect(code(() => analyserSource({ image: `docker.io/library/nginx@${D}` }, REG))).toBe('IMAGE_REGISTRY_EXTERNAL');
    expect(code(() => analyserSource({ image: `${REG}/clients/boutique:latest` }, REG))).toBe('SOURCE_INVALID');
    expect(code(() => analyserSource({ image: `${REG}.evil.example/x@${D}` }, REG))).toBe('IMAGE_REGISTRY_EXTERNAL');
  });
  it('APP-03 : dépôt Git refusé explicitement — constructeur isolé non livré (non vérifié)', () => {
    expect(code(() => analyserSource({ git: { repository: 'org/depot', commit: 'a'.repeat(40) } }, REG))).toBe(
      'SOURCE_GIT_NOT_VERIFIED',
    );
  });
  it('APP-03 : archive désignée par son SHA-256 ; source inconnue ou absente refusée', () => {
    expect(analyserSource({ archive: { sha256: 'b'.repeat(64) } }, REG)).toEqual({
      type: 'archive',
      sha256: 'b'.repeat(64),
    });
    expect(code(() => analyserSource({ archive: { sha256: 'xx' } }, REG))).toBe('SOURCE_INVALID');
    expect(code(() => analyserSource({}, REG))).toBe('SOURCE_INVALID');
    expect(code(() => analyserSource(undefined, REG))).toBe('SOURCE_INVALID');
  });
});

interface Entree {
  nom: string;
  donnees?: Buffer;
  methode?: 0 | 8;
  attr?: number;
  hote?: number;
  fanions?: number;
  tailleDeclaree?: number;
  nomLocal?: string;
}
/** Fabrique un ZIP réel (méthodes 0 et 8), avec les défauts voulus pour les essais. */
function zip(entrees: Entree[]): Buffer {
  const locaux: Buffer[] = [];
  const centraux: Buffer[] = [];
  let decalage = 0;
  for (const e of entrees) {
    const brut = e.donnees ?? Buffer.alloc(0);
    const methode = e.methode ?? 8;
    const comp = methode === 8 ? deflateRawSync(brut) : brut;
    const nom = Buffer.from(e.nom);
    const nomLocal = Buffer.from(e.nomLocal ?? e.nom);
    const l = Buffer.alloc(30);
    l.writeUInt32LE(0x04034b50, 0);
    l.writeUInt16LE(20, 4);
    l.writeUInt16LE(e.fanions ?? 0, 6);
    l.writeUInt16LE(methode, 8);
    l.writeUInt32LE(crc32(brut), 14);
    l.writeUInt32LE(comp.length, 18);
    l.writeUInt32LE(e.tailleDeclaree ?? brut.length, 22);
    l.writeUInt16LE(nomLocal.length, 26);
    const c = Buffer.alloc(46);
    c.writeUInt32LE(0x02014b50, 0);
    c.writeUInt8(e.hote ?? 3, 5);
    c.writeUInt16LE(20, 6);
    c.writeUInt16LE(e.fanions ?? 0, 8);
    c.writeUInt16LE(methode, 10);
    c.writeUInt32LE(crc32(brut), 16);
    c.writeUInt32LE(comp.length, 20);
    c.writeUInt32LE(e.tailleDeclaree ?? brut.length, 24);
    c.writeUInt16LE(nom.length, 28);
    c.writeUInt32LE(e.attr ?? 0o100644 * 65536, 38);
    c.writeUInt32LE(decalage, 42);
    const bloc = Buffer.concat([l, nomLocal, comp]);
    locaux.push(bloc);
    centraux.push(Buffer.concat([c, nom]));
    decalage += bloc.length;
  }
  const rep = Buffer.concat(centraux);
  const fin = Buffer.alloc(22);
  fin.writeUInt32LE(0x06054b50, 0);
  fin.writeUInt16LE(entrees.length, 8);
  fin.writeUInt16LE(entrees.length, 10);
  fin.writeUInt32LE(rep.length, 12);
  fin.writeUInt32LE(decalage, 16);
  return Buffer.concat([...locaux, rep, fin]);
}
const empreinte = (b: Buffer): string => createHash('sha256').update(b).digest('hex');
const valider = (b: Buffer, h = empreinte(b), l = LIMITES_ARCHIVE_DEFAUT): string =>
  code(() => validerArchiveZip(b, h, l));
const page = Buffer.from('<html>bonjour</html>'.repeat(20));

describe('APP-03 — archive ZIP d’un site statique : validation seulement', () => {
  it('APP-03 : une archive saine est validée (fichiers et octets comptés)', () => {
    const z = zip([
      { nom: 'index.html', donnees: page },
      { nom: 'css/', donnees: Buffer.alloc(0), methode: 0 },
      { nom: 'css/a.css', donnees: Buffer.from('a{}'), methode: 0 },
    ]);
    expect(validerArchiveZip(z, empreinte(z))).toEqual({ fichiers: 3, octets: page.length + 3 });
  });
  it('APP-03 : empreinte SHA-256 différente de celle déclarée : refusée', () => {
    const z = zip([{ nom: 'index.html', donnees: page }]);
    expect(valider(z, 'f'.repeat(64))).toBe('ARCHIVE_INVALID');
  });
  it('APP-03 : traversée de chemins (../, absolu, barre inverse, lecteur) refusée', () => {
    for (const nom of ['../etc/passwd', 'a/../../b', '/etc/passwd', 'a\\b', 'C:/x', './x', 'a//b'])
      expect(valider(zip([{ nom, donnees: page }])), nom).toBe('ARCHIVE_INVALID');
    expect(nomEntreeSur('site/index.html')).toBe(true);
    expect(nomEntreeSur('site/')).toBe(true);
  });
  it('APP-03 : lien symbolique, entrée chiffrée, doublon (casse comprise) refusés', () => {
    expect(valider(zip([{ nom: 'lien', donnees: Buffer.from('/etc/passwd'), attr: 0o120777 * 65536 }]))).toBe(
      'ARCHIVE_INVALID',
    );
    expect(valider(zip([{ nom: 'a', donnees: page, fanions: 1 }]))).toBe('ARCHIVE_INVALID');
    expect(
      valider(
        zip([
          { nom: 'a.html', donnees: page },
          { nom: 'A.HTML', donnees: page },
        ]),
      ),
    ).toBe('ARCHIVE_INVALID');
  });
  it('APP-03 : bombe de décompression (rapport excessif) et limites de nombre et de taille refusées', () => {
    const bombe = zip([{ nom: 'zeros', donnees: Buffer.alloc(5_000_000) }]);
    expect(valider(bombe)).toBe('ARCHIVE_INVALID');
    expect(
      valider(
        zip([
          { nom: 'a', donnees: page },
          { nom: 'b', donnees: page },
        ]),
        undefined,
        { ...LIMITES_ARCHIVE_DEFAUT, fichiersMax: 1 },
      ),
    ).toBe('ARCHIVE_INVALID');
    expect(valider(zip([{ nom: 'a', donnees: page }]), undefined, { ...LIMITES_ARCHIVE_DEFAUT, fichierMax: 10 })).toBe(
      'ARCHIVE_INVALID',
    );
    expect(valider(zip([{ nom: 'a', donnees: page }]), undefined, { ...LIMITES_ARCHIVE_DEFAUT, tailleMax: 10 })).toBe(
      'ARCHIVE_INVALID',
    );
  });
  it('APP-03 : taille déclarée fausse (plus petite que le contenu réel) et en-tête local trafiqué refusés', () => {
    expect(valider(zip([{ nom: 'a', donnees: Buffer.from('x'.repeat(1000)), tailleDeclaree: 10 }]))).toBe(
      'ARCHIVE_INVALID',
    );
    expect(valider(zip([{ nom: 'a', donnees: page, nomLocal: 'b' }]))).toBe('ARCHIVE_INVALID');
  });
  it('APP-03 : contenu altéré (CRC-32 faux) et fichier qui n’est pas un ZIP refusés', () => {
    const z = zip([{ nom: 'a', donnees: Buffer.from('bonjour'), methode: 0 }]);
    const alteré = Buffer.from(z);
    alteré[30 + 1] = 0x42; // un octet du contenu stocké
    expect(valider(alteré)).toBe('ARCHIVE_INVALID');
    expect(valider(Buffer.from('ceci n’est pas un zip'))).toBe('ARCHIVE_INVALID');
  });
});

describe('APP-03 — liens symboliques, doublons Unicode, hôtes déclarés (défauts du vérificateur)', () => {
  const lien = (hote: number): Buffer =>
    zip([{ nom: 'lien', donnees: Buffer.from('/etc/passwd'), attr: 0o120777 * 65536, hote }]);
  it('APP-03 : un lien symbolique est refusé quel que soit l’hôte déclaré (0 DOS, 3 Unix, 10 NTFS, 19 OS X, autres)', () => {
    for (const hote of [0, 3, 10, 19, 7, 255])
      expect(valider(lien(hote)), `hôte ${String(hote)}`).toBe('ARCHIVE_INVALID');
    // Un fichier ordinaire du même hôte reste admis (le contrôle ne refuse pas tout ce qui n'est pas Unix).
    for (const hote of [0, 3, 19])
      expect(valider(zip([{ nom: 'a.html', donnees: page, hote }])), `ordinaire, hôte ${String(hote)}`).toBe('accepte');
  });
  it('APP-03 : un point d’analyse NTFS (attribut 0x400) est refusé comme lien', () => {
    expect(valider(zip([{ nom: 'jonction', donnees: page, hote: 10, attr: 0x400 }]))).toBe('ARCHIVE_INVALID');
  });
  it('APP-03 : doublons après normalisation Unicode (NFC/NFD, NFKC) et casse refusés', () => {
    const pair = (a: string, b: string): Buffer =>
      zip([
        { nom: a, donnees: page },
        { nom: b, donnees: page },
      ]);
    expect(valider(pair('caf\u00e9.html', 'cafe\u0301.html')), 'NFC contre NFD').toBe('ARCHIVE_INVALID');
    expect(valider(pair('\ufb01le.html', 'file.html')), 'ligature fi (NFKC)').toBe('ARCHIVE_INVALID');
    expect(valider(pair('\uff21.html', 'a.html')), 'A pleine chasse (NFKC puis casse)').toBe('ARCHIVE_INVALID');
    expect(valider(pair('Stra\u00dfe.html', 'STRASSE.html')), 'casse et ß').toBe('ARCHIVE_INVALID');
    expect(valider(pair('a.html', 'b.html'))).toBe('accepte');
  });
  it('APP-03 : fichier et dossier de même nom, ou entrée sous un fichier, refusés', () => {
    const f = (nom: string, dossier = false): { nom: string; donnees: Buffer; methode?: 0 } =>
      dossier ? { nom, donnees: Buffer.alloc(0), methode: 0 } : { nom, donnees: page };
    expect(valider(zip([f('a'), f('a/', true)]))).toBe('ARCHIVE_INVALID');
    expect(valider(zip([f('a'), f('a/b')]))).toBe('ARCHIVE_INVALID');
    expect(valider(zip([f('a/b'), f('a')]))).toBe('ARCHIVE_INVALID');
    expect(valider(zip([f('a/', true), f('a/b')]))).toBe('accepte');
  });
  it('APP-03 : une traversée écrite en pleine chasse (« ．． » et « ／ » deviennent « .. » et « / ») est refusée', () => {
    expect(nomEntreeSur('a/\uff0e\uff0e/b')).toBe(false);
    expect(nomEntreeSur('\uff0e\uff0e\uff0fetc')).toBe(false);
    expect(valider(zip([{ nom: '\uff0e\uff0e/x', donnees: page }]))).toBe('ARCHIVE_INVALID');
  });
  it('APP-03 : l’archive est lue par son empreinte puis validée ; absente, elle est refusée', async () => {
    const z = zip([{ nom: 'index.html', donnees: page }]);
    const h = empreinte(z);
    const lues: string[] = [];
    const magasin = {
      lire: (sha: string): Promise<Buffer | undefined> => {
        lues.push(sha);
        return Promise.resolve(sha === h ? z : undefined);
      },
    };
    expect(await controlerArchiveDeposee({ type: 'archive', sha256: h }, magasin)).toEqual({
      fichiers: 1,
      octets: page.length,
    });
    expect(lues).toEqual([h]);
    await expect(controlerArchiveDeposee({ type: 'archive', sha256: 'e'.repeat(64) }, magasin)).rejects.toMatchObject({
      code: 'ARCHIVE_INVALID',
    });
  });
});

describe('APP-03 — dépôt de l’image : grammaire et appartenance à l’organisation', () => {
  it('APP-03 : les segments « .. », « . » ou vides, les majuscules et les séparateurs doubles sont refusés', () => {
    for (const depot of ['a/../b', '../b', 'a/./b', 'a//b', '/a', 'a/', 'A/b', 'a/-b', 'a/b-', 'a/b..c', 'a/b___c'])
      expect(
        code(() => analyserSource({ image: `${REG}/${depot}@${D}` }, REG)),
        depot,
      ).toBe('SOURCE_INVALID');
    for (const depot of ['org-a/site', 'org-a/sous/site', 'a.b/c_d/e-f', 'a/b__c'])
      expect(
        code(() => analyserSource({ image: `${REG}/${depot}@${D}` }, REG)),
        depot,
      ).toBe('accepte');
  });
  it('APP-03 : le premier segment du dépôt est l’identifiant de l’organisation, sinon IMAGE_NOT_OWNED', () => {
    const img = (depot: string): Extract<ReturnType<typeof analyserSource>, { type: 'image' }> =>
      analyserSource({ image: `${REG}/${depot}@${D}` }, REG) as Extract<
        ReturnType<typeof analyserSource>,
        { type: 'image' }
      >;
    expect(
      code(() => {
        exigerImageDeLOrganisation(img('org-a/site'), 'org-a');
      }),
    ).toBe('accepte');
    expect(
      code(() => {
        exigerImageDeLOrganisation(img('org-a/x/y'), 'org-a');
      }),
    ).toBe('accepte');
    expect(
      code(() => {
        exigerImageDeLOrganisation(img('org-b/site'), 'org-a');
      }),
    ).toBe('IMAGE_NOT_OWNED');
    // Préfixe de chaîne n'est pas appartenance : « org-ab » n'est pas « org-a ».
    expect(
      code(() => {
        exigerImageDeLOrganisation(img('org-ab/site'), 'org-a');
      }),
    ).toBe('IMAGE_NOT_OWNED');
    // Dépôt sans nom sous l'organisation : refusé aussi.
    expect(
      code(() => {
        exigerImageDeLOrganisation(img('org-a'), 'org-a');
      }),
    ).toBe('IMAGE_NOT_OWNED');
  });
});
