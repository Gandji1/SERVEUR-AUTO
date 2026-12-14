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
