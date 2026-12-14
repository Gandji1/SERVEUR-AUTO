/**
 * T2-11 — APP-05 : image désignée par son empreinte, signée (format cosign, clés du MOA, sans service public),
 * SBOM et analyse de vulnérabilités ; échec fermé. Registre : le vrai Zot de versions.lock ; SBOM : le vrai syft ;
 * analyse : le vrai osv-scanner. NON VÉRIFIÉ : la détection d'une faille réelle (api.osv.dev est inaccessible
 * d'ici) ; le refus d'une image vulnérable est prouvé avec un analyseur injecté, qui prouve la LOGIQUE, pas l'outil.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  actualiserBaseOsv,
  analyseOsv,
  analyseOsvHorsLigne,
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
import { zipStocke } from './outils/zip.js';

const RACINE = new URL('../../', import.meta.url).pathname;
const OUTILS = join(RACINE, '.outils/bin');
let zot: ZotEssai;
let digestStatique = '';
let digestAlpine = '';
const cle = cleEphemere();
const autre = cleEphemere();

beforeAll(async () => {
  zot = demarrerZot(`${process.env['SOUVERAIN_AGENT'] ?? 'a6'}-zot-chaine`);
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

describe('APP-05 — la signature est liée au DÉPÔT (docker-reference), pas seulement à l’empreinte', () => {
  it('APP-05 : une signature recopiée sous un autre dépôt (même empreinte, bonne clé) est refusée', async () => {
    // Même image, poussée sous un autre dépôt du registre ; la signature authentique de « a6/site » y est recopiée.
    const copie = construireEtPousser(
      zot,
      'a6/copie',
      'v1',
      'FROM mirror.gcr.io/library/busybox:1.37.0\nUSER 65532\nCMD ["sleep","3600"]\n',
    );
    // Reconstruction identique : l'empreinte peut différer (horodatage) ; on signe donc « a6/copie » avec la
    // référence de « a6/site » : c'est exactement la charge recopiée d'un dépôt à l'autre.
    await signerImage(zot, 'a6/copie', copie, cle.privee, { referencePour: `${zot.adresse}/a6/site` });
    expect(await code(verifierChaine(chaine(), 'a6/copie', copie))).toBe('IMAGE_SIGNATURE_INVALID');
    // Contrôle : la même signature, avec la bonne référence, est acceptée.
    const bon = construireEtPousser(
      zot,
      'a6/bon',
      'v1',
      'FROM mirror.gcr.io/library/busybox:1.37.0\nUSER 65532\nCMD ["sleep","4"]\n',
    );
    await signerImage(zot, 'a6/bon', bon, cle.privee);
    expect(await code(verifierChaine(chaine(), 'a6/bon', bon))).toBe('accepte');
  });
  it('APP-05 : une référence sans hôte, ou d’un autre hôte mais du même dépôt, est admise ; un autre dépôt, non', async () => {
    const d = construireEtPousser(
      zot,
      'a6/refs',
      'v1',
      'FROM mirror.gcr.io/library/busybox:1.37.0\nUSER 65532\nCMD ["sleep","5"]\n',
    );
    for (const [reference, attendu] of [
      ['a6/refs', 'accepte'],
      ['registre.autre.interne:5000/a6/refs', 'accepte'],
      ['a6/autre-depot', 'IMAGE_SIGNATURE_INVALID'],
      [`${zot.adresse}/a6/refs/sous`, 'IMAGE_SIGNATURE_INVALID'],
    ] as const) {
      await signerImage(zot, 'a6/refs', d, cle.privee, { referencePour: reference });
      expect(await code(verifierChaine(chaine(), 'a6/refs', d)), reference).toBe(attendu);
    }
  });
});

/**
 * Compatibilité avec le VRAI binaire cosign. Il n'est pas dans versions.lock (non figé : à décider par le MOA) :
 * l'essai le cherche dans .outils/bin ou build/outils ; absent, il est SAUTÉ et le rapport écrit « non vérifié ».
 */
const COSIGN = [join(OUTILS, 'cosign'), join(RACINE, 'build/outils/cosign')].find((c) => existsSync(c));
describe.skipIf(COSIGN === undefined)('APP-05 — compatibilité avec cosign (binaire réel)', () => {
  const cosign = (args: string[], env: Record<string, string> = {}): string =>
    execFileSync(COSIGN ?? 'cosign', args, {
      encoding: 'utf8',
      env: { ...process.env, COSIGN_PASSWORD: '', ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  it('APP-05 : une image signée par NOTRE code est vérifiée par « cosign verify » avec la clé publique', () => {
    const dossier = mkdtempSync(join(tmpdir(), 'cosign-'));
    writeFileSync(join(dossier, 'cosign.pub'), cle.publique);
    const sortie = cosign([
      'verify',
      '--key',
      join(dossier, 'cosign.pub'),
      '--insecure-ignore-tlog=true',
      '--allow-insecure-registry',
      `${zot.adresse}/a6/site@${digestStatique}`,
    ]);
    expect(JSON.parse(sortie) as unknown).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          critical: expect.objectContaining({ image: { 'docker-manifest-digest': digestStatique } }) as unknown,
        }),
      ]),
    );
  });
  it('APP-05 : une image signée par cosign (sign --key) est acceptée par NOTRE vérificateur ; une autre clé la refuse', async () => {
    const dossier = mkdtempSync(join(tmpdir(), 'cosign-'));
    // generate-key-pair écrit dans le dossier courant : on le lance dans le dossier d'essai.
    execFileSync(COSIGN ?? 'cosign', ['generate-key-pair'], {
      cwd: dossier,
      env: { ...process.env, COSIGN_PASSWORD: '' },
      stdio: 'ignore',
    });
    const d = construireEtPousser(
      zot,
      'a6/cosign',
      'v1',
      'FROM mirror.gcr.io/library/busybox:1.37.0\nUSER 65532\nCMD ["sleep","6"]\n',
    );
    cosign(
      [
        'sign',
        '--key',
        join(dossier, 'cosign.key'),
        '--tlog-upload=false',
        '--allow-insecure-registry',
        '--yes',
        `${zot.adresse}/a6/cosign@${d}`,
      ],
      { COSIGN_PASSWORD: '' },
    );
    const pub = readFileSync(join(dossier, 'cosign.pub'), 'utf8');
    const p = await verifierChaine(chaine({ cles: [{ pem: pub }] }), 'a6/cosign', d);
    expect(p.signature.cle).toMatch(/^[0-9a-f]{64}$/);
    expect(await code(verifierChaine(chaine({ cles: [{ pem: autre.publique }] }), 'a6/cosign', d))).toBe(
      'IMAGE_SIGNATURE_INVALID',
    );
  }, 120_000);
});

/**
 * APP-05, INV-08, OBS-07 — analyse de vulnérabilités SANS Internet : base OSV locale du miroir interne, échec fermé
 * si elle est absente ou plus vieille que l'âge fixé par le MOA. La base d'essai est fabriquée ici (une faille
 * déclarée pour un paquet réel du SBOM de l'image alpine) ; la base OSV de production est celle du travail planifié.
 */
describe('APP-05 — analyse hors ligne (base OSV locale), échec fermé', () => {
  const BIN = join(OUTILS, 'osv-scanner');
  let sbom: Awaited<ReturnType<ReturnType<typeof sbomSyft>['produire']>>;
  let paquet = { nom: '', version: '', distro: '' };
  beforeAll(async () => {
    sbom = await sbomSyft(join(OUTILS, 'syft'), true).produire(`${zot.adresse}/a6/alpine@${digestAlpine}`);
    const c = (JSON.parse(sbom.contenu) as { components: { purl?: string }[] }).components
      .map((x) => /^pkg:apk\/alpine\/([^@?]+)@([^?]+)\?.*distro=(?:alpine-)?(\d+\.\d+)/.exec(x.purl ?? ''))
      .find((m) => m !== null && m[1] === 'musl');
    if (c === null || c === undefined) throw new Error('SBOM alpine : paquet musl introuvable');
    paquet = { nom: c[1] ?? '', version: c[2] ?? '', distro: c[3] ?? '' };
  }, 120_000);

  /** Base locale d'essai : une consigne pour `musl`, corrigée dans la version `corrigeeEn`. */
  function base(corrigeeEn: string, ageJours = 0): string {
    const dossier = mkdtempSync(join(tmpdir(), 'base-osv-'));
    const eco = join(dossier, 'osv-scalibr', 'Alpine');
    mkdirSync(eco, { recursive: true });
    const avis = {
      id: 'TEST-APK-0001',
      modified: '2026-01-01T00:00:00Z',
      published: '2026-01-01T00:00:00Z',
      summary: 'faille de test',
      affected: [
        {
          package: { ecosystem: `Alpine:v${paquet.distro}`, name: paquet.nom },
          ranges: [{ type: 'ECOSYSTEM', events: [{ introduced: '0' }, { fixed: corrigeeEn }] }],
        },
      ],
    };
    const fichier = join(eco, 'all.zip');
    writeFileSync(fichier, zipStocke({ 'TEST-APK-0001.json': JSON.stringify(avis) }));
    const t = new Date(Date.now() - ageJours * 86_400_000);
    utimesSync(fichier, t, t);
    return dossier;
  }
  const analyse = (dossierBase: string, ageMaxJours = 30, maintenant?: () => Date): ChaineConstruction['analyse'] =>
    analyseOsvHorsLigne({
      binaire: BIN,
      dossierBase,
      ageMaxJours,
      ...(maintenant !== undefined ? { maintenant } : {}),
    });

  it('APP-05 : une faille connue de la base locale pour un paquet du SBOM refuse l’image (aucun accès réseau)', async () => {
    const dossier = base('99.0-r0');
    // Le réseau est COUPÉ pour l'outil : un seul appel sortant ferait échouer l'essai.
    const sauve = { ...process.env };
    Object.assign(process.env, {
      HTTPS_PROXY: 'http://127.0.0.1:9',
      https_proxy: 'http://127.0.0.1:9',
      HTTP_PROXY: 'http://127.0.0.1:9',
      ALL_PROXY: 'http://127.0.0.1:9',
    });
    try {
      const r = await analyse(dossier).analyser(sbom);
      expect(r.outil).toBe('osv-scanner (base locale)');
      expect(r.failles.map((f) => f.id)).toContain('TEST-APK-0001');
      const c = chaine({ analyse: analyse(dossier) });
      expect(await code(verifierChaine(c, 'a6/alpine', digestAlpine))).toBe('IMAGE_VULNERABLE');
    } finally {
      process.env = sauve;
    }
  }, 180_000);

  it('APP-05 : la même base sans faille applicable à la version du paquet laisse passer l’image (la preuve est enregistrée)', async () => {
    const dossier = base('0.0.1-r0');
    const p = await verifierChaine(chaine({ analyse: analyse(dossier) }), 'a6/alpine', digestAlpine);
    expect(p.analyse).toMatchObject({ outil: 'osv-scanner (base locale)', resultat: 'sans-faille' });
  }, 180_000);

  it('APP-05 : base locale absente ou vide = analyse indisponible, image refusée (échec fermé, jamais « sans faille »)', async () => {
    for (const dossier of [join(tmpdir(), `absent-${String(Date.now())}`), mkdtempSync(join(tmpdir(), 'vide-'))])
      expect(await code(verifierChaine(chaine({ analyse: analyse(dossier) }), 'a6/alpine', digestAlpine))).toBe(
        'VULNERABILITY_ANALYSIS_UNAVAILABLE',
      );
  }, 120_000);

  it('APP-05 : base plus vieille que l’âge maximal = analyse indisponible ; dans la limite, elle sert', async () => {
    const vieille = base('0.0.1-r0', 40);
    expect(await code(verifierChaine(chaine({ analyse: analyse(vieille, 30) }), 'a6/alpine', digestAlpine))).toBe(
      'VULNERABILITY_ANALYSIS_UNAVAILABLE',
    );
    expect(await code(verifierChaine(chaine({ analyse: analyse(vieille, 45) }), 'a6/alpine', digestAlpine))).toBe(
      'accepte',
    );
    // L'horloge injectée : la même base fraîche devient périmée 31 jours plus tard.
    const fraiche = base('0.0.1-r0');
    const plusTard = (): Date => new Date(Date.now() + 31 * 86_400_000);
    expect(
      await code(verifierChaine(chaine({ analyse: analyse(fraiche, 30, plusTard) }), 'a6/alpine', digestAlpine)),
    ).toBe('VULNERABILITY_ANALYSIS_UNAVAILABLE');
  }, 240_000);

  it('APP-05 : l’âge maximal est OBLIGATOIRE et sans défaut (décision du MOA)', () => {
    for (const v of [0, -1, Number.NaN, Number.POSITIVE_INFINITY])
      expect(() => analyseOsvHorsLigne({ binaire: BIN, dossierBase: '/x', ageMaxJours: v })).toThrow(/ageMaxJours/);
    expect(() =>
      analyseOsvHorsLigne({ binaire: BIN, dossierBase: '/x' } as unknown as Parameters<typeof analyseOsvHorsLigne>[0]),
    ).toThrow(/ageMaxJours/);
  });

  it('APP-05 (OBS-07) : le travail planifié dépose la base de façon atomique — une réception corrompue garde la base valide', async () => {
    const dossier = mkdtempSync(join(tmpdir(), 'miroir-osv-'));
    const bonne = zipStocke({ 'A.json': '{}' });
    let reponse: Buffer = bonne;
    const srv = createServer((_q, r) => {
      r.end(reponse);
    });
    await new Promise<void>((ok) => srv.listen(0, '127.0.0.1', ok));
    const lire = async (eco: string): Promise<Buffer> => {
      const r = await fetch(`http://127.0.0.1:${String((srv.address() as AddressInfo).port)}/${eco}/all.zip`);
      return Buffer.from(await r.arrayBuffer());
    };
    try {
      await actualiserBaseOsv(dossier, 'Alpine', lire);
      const f = join(dossier, 'osv-scalibr', 'Alpine', 'all.zip');
      expect(readFileSync(f).equals(bonne)).toBe(true);
      reponse = Buffer.from('<html>erreur du miroir</html>');
      await expect(actualiserBaseOsv(dossier, 'Alpine', lire)).rejects.toThrow(/illisible/);
      expect(readFileSync(f).equals(bonne), 'base précédente conservée').toBe(true);
      expect(statSync(f).size).toBe(bonne.length);
      await expect(actualiserBaseOsv(dossier, '../evasion', lire)).rejects.toThrow(/invalide/);
    } finally {
      srv.close();
    }
  });
});
