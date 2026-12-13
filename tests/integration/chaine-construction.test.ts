/**
 * T2-11 — APP-05 : image désignée par son empreinte, signée (format cosign, clés du MOA, sans service public),
 * SBOM et analyse de vulnérabilités ; échec fermé. Registre : le vrai Zot de versions.lock ; SBOM : le vrai syft ;
 * analyse : le vrai osv-scanner. NON VÉRIFIÉ : la détection d'une faille réelle (api.osv.dev est inaccessible
 * d'ici) ; le refus d'une image vulnérable est prouvé avec un analyseur injecté, qui prouve la LOGIQUE, pas l'outil.
 */
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  analyseOsv,
  sbomSyft,
  verifierChaine,
  type ChaineConstruction,
} from '../../apps/api/src/domaine/construction.js';
import { ErreurMetier } from '../../apps/api/src/domaine/erreurs.js';
import { registreHttp } from '../../apps/api/src/infra/registre-oci.js';
import {
  attendreZot,
  cleEphemere,
  construireEtPousser,
  demarrerZot,
  signerImage,
  type ZotEssai,
} from './outils/registre-essai.js';

const OUTILS = join(new URL('../../', import.meta.url).pathname, '.outils/bin');
let zot: ZotEssai;
let digestStatique = '';
let digestAlpine = '';
const cle = cleEphemere();
const autre = cleEphemere();

beforeAll(async () => {
  zot = demarrerZot('a6-zot-chaine');
  await attendreZot(zot);
  digestStatique = construireEtPousser(
    zot,
    'a6/site',
    'v1',
    'FROM mirror.gcr.io/library/busybox:1.37.0\nUSER 65532\nCMD ["sleep","3600"]\n',
  );
  digestAlpine = construireEtPousser(
    zot,
    'a6/alpine',
    'v1',
    'FROM mirror.gcr.io/library/alpine:3.22\nUSER 65532\nCMD ["sleep","3600"]\n',
  );
  await signerImage(zot, 'a6/site', digestStatique, cle.privee);
  await signerImage(zot, 'a6/alpine', digestAlpine, cle.privee);
}, 300_000);
afterAll(() => {
  zot.arreter();
});

const chaine = (o: Partial<ChaineConstruction> = {}): ChaineConstruction => ({
  registre: registreHttp(`http://${zot.adresse}`),
  adresseRegistre: zot.adresse,
  cles: [{ pem: cle.publique }],
  sbom: sbomSyft(join(OUTILS, 'syft'), true),
  analyse: { analyser: () => Promise.resolve({ outil: 'injecte', failles: [] }) },
  ...o,
});
const code = async (p: Promise<unknown>): Promise<string> =>
  p.then(
    () => 'accepte',
    (e: unknown) => (e instanceof ErreurMetier ? e.code : String(e)),
  );

describe('APP-05 — signature des images (format cosign, clés du MOA, aucun service public)', () => {
  it('APP-05 : une image signée par la clé du MOA est acceptée ; la clé qui a vérifié est identifiée', async () => {
    const p = await verifierChaine(chaine(), 'a6/site', digestStatique);
    expect(p.signature.cle).toMatch(/^[0-9a-f]{64}$/);
    expect(p.sbomSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(p.analyse).toMatchObject({ resultat: 'sans-faille' });
  });

  it('APP-05 : image sans signature refusée', async () => {
    const d = construireEtPousser(
      zot,
      'a6/nonsigne',
      'v1',
      'FROM mirror.gcr.io/library/busybox:1.37.0\nUSER 65532\nCMD ["sleep","1"]\n',
    );
    expect(await code(verifierChaine(chaine(), 'a6/nonsigne', d))).toBe('IMAGE_SIGNATURE_INVALID');
  });

  it('APP-05 : signature d’une clé inconnue du MOA refusée', async () => {
    expect(await code(verifierChaine(chaine({ cles: [{ pem: autre.publique }] }), 'a6/site', digestStatique))).toBe(
      'IMAGE_SIGNATURE_INVALID',
    );
  });

  it('APP-05 : aucune clé configurée = refus (échec fermé)', async () => {
    expect(await code(verifierChaine(chaine({ cles: [] }), 'a6/site', digestStatique))).toBe('IMAGE_SIGNATURE_INVALID');
  });

  it('APP-05 : la signature d’une AUTRE image ne vaut pas pour celle-ci (charge qui désigne une autre empreinte)', async () => {
    const d = construireEtPousser(
      zot,
      'a6/autre',
      'v1',
      'FROM mirror.gcr.io/library/busybox:1.37.0\nUSER 65532\nCMD ["sleep","2"]\n',
    );
    // Signature valide, par la bonne clé, mais de la charge d'une autre image.
    await signerImage(zot, 'a6/autre', d, cle.privee, { chargePour: digestStatique });
    expect(await code(verifierChaine(chaine(), 'a6/autre', d))).toBe('IMAGE_SIGNATURE_INVALID');
  });

  it('APP-05 : image absente du registre refusée', async () => {
    expect(await code(verifierChaine(chaine(), 'a6/site', `sha256:${'0'.repeat(64)}`))).toBe('IMAGE_SIGNATURE_INVALID');
  });
});

describe('APP-05 — SBOM et analyse de vulnérabilités', () => {
  it('APP-05 : le SBOM est produit par syft sur l’image du registre (empreinte du SBOM enregistrée)', async () => {
    const s = await sbomSyft(join(OUTILS, 'syft'), true).produire(`${zot.adresse}/a6/alpine@${digestAlpine}`);
    expect(s.composants).toBeGreaterThan(50);
    expect(JSON.parse(s.contenu)).toMatchObject({ bomFormat: 'CycloneDX' });
  });

  it('APP-05 : analyse INDISPONIBLE (osv-scanner réel, source de failles injoignable) = image refusée, échec fermé', async () => {
    const c = chaine({ analyse: analyseOsv(join(OUTILS, 'osv-scanner')) });
    expect(await code(verifierChaine(c, 'a6/alpine', digestAlpine))).toBe('VULNERABILITY_ANALYSIS_UNAVAILABLE');
  }, 180_000);

  it('APP-05 : un SBOM sans composant analysable n’est pas « sans faille » (osv-scanner l’aurait accepté sans rien interroger)', async () => {
    const c = chaine({ analyse: analyseOsv(join(OUTILS, 'osv-scanner')) });
    expect(await code(verifierChaine(c, 'a6/site', digestStatique))).toBe('VULNERABILITY_ANALYSIS_UNAVAILABLE');
  });

  it('APP-05 : une faille signalée par l’analyse refuse l’image (logique, analyseur injecté ; détection réelle non vérifiée)', async () => {
    const c = chaine({
      analyse: { analyser: () => Promise.resolve({ outil: 'injecte', failles: [{ id: 'CVE-0000-0001' }] }) },
    });
    expect(await code(verifierChaine(c, 'a6/site', digestStatique))).toBe('IMAGE_VULNERABLE');
  });

  it('APP-05 : un SBOM impossible à produire refuse l’image', async () => {
    const c = chaine({ sbom: { produire: () => Promise.reject(new Error('syft absent')) } });
    expect(await code(verifierChaine(c, 'a6/site', digestStatique))).toBe('SBOM_UNAVAILABLE');
  });
});
