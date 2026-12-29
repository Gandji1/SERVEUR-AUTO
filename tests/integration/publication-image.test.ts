/**
 * APP-05, APP-03, SEC-11 — publication d'une image de locataire : le locataire pousse dans le dépôt de son organisation,
 * la plateforme analyse (SBOM par le vrai syft, analyse injectée : api.osv.dev est injoignable d'ici) PUIS signe avec sa
 * clé de publication (éphémère ici, jamais une clé du MOA). Registre : le vrai Zot de versions.lock. Base : PostgreSQL réelle.
 * NON VÉRIFIÉ : détection d'une faille réelle par osv-scanner (réseau), garde de la clé de publication de production,
 * authentification de Zot par organisation, envoi par HTTP depuis un portail locataire (aucune route : voir
 * docs/exploitation/sites-dynamiques.md).
 */
import { generateKeyPairSync } from 'node:crypto';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sbomSyft } from '../../apps/api/src/domaine/construction.js';
import { ErreurMetier } from '../../apps/api/src/domaine/erreurs.js';
import { publierImage, signataireCle, type ConfigPublication } from '../../apps/api/src/domaine/publication-image.js';
import { verifierSignatureImage } from '../../apps/api/src/domaine/signature-image.js';
import { lireArguments } from '../../apps/api/src/outils/publier-image.js';
import { registreHttpEcriture } from '../../apps/api/src/infra/registre-oci-ecriture.js';
import { banc, type Banc, type Locataire } from './api-base.js';
import {
  attendreZot,
  cleEphemere,
  construireEtPousser,
  demarrerZot,
  signerImage,
  type ZotEssai,
} from './outils/registre-essai.js';

const RACINE = new URL('../../', import.meta.url).pathname;
let zot: ZotEssai;
let api: Banc;
let loc: Locataire;
let autre: Locataire;
let org = '';
let orgAutre = '';
let empreinte = '';
let empreinteAutre = '';
const publication = cleEphemere();
const prive = (k: ReturnType<typeof cleEphemere>): string => k.privee.export({ type: 'pkcs8', format: 'pem' });
const signataire = signataireCle(prive(publication));

const config = (o: Partial<ConfigPublication> = {}): ConfigPublication => ({
  pool: api.pool,
  registre: registreHttpEcriture(`http://${zot.adresse}`),
  chaine: {
    adresseRegistre: zot.adresse,
    sbom: sbomSyft(join(RACINE, '.outils/bin/syft'), true),
    analyse: { analyser: () => Promise.resolve({ outil: 'injecte', failles: [] }) },
  },
  signataire,
  registreInterne: zot.adresse,
  ...o,
});
const code = async (p: Promise<unknown>): Promise<string> =>
  p.then(
    () => 'accepte',
    (e: unknown) => (e instanceof ErreurMetier ? e.code : String(e)),
  );
const signee = (depot: string, d: string): Promise<boolean> =>
  verifierSignatureImage(registreHttpEcriture(`http://${zot.adresse}`), depot, d, [
    { pem: signataire.clePublique },
  ]).then(
    () => true,
    () => false,
  );
const lignes = async (depot: string): Promise<number> =>
  Number(
    (await api.pool.query<{ count: string }>('SELECT count(*) FROM images_publiees WHERE depot = $1', [depot])).rows[0]
      ?.count,
  );
const demande = (o: { depot?: string; empreinte?: string } = {}) => ({
  organisationId: loc.organisationId,
  identifiantOrganisation: org,
  depot: o.depot ?? `${org}/site`,
  empreinte: o.empreinte ?? empreinte,
  auteur: 'essai:h39',
});

beforeAll(async () => {
  api = await banc();
  loc = await api.locataire();
  autre = await api.locataire();
  const id = async (l: Locataire): Promise<string> =>
    (
      await api.pool.query<{ identifiant: string }>('SELECT identifiant FROM organisations WHERE id = $1', [
        l.organisationId,
      ])
    ).rows[0]?.identifiant ?? '';
  org = await id(loc);
  orgAutre = await id(autre);
  zot = demarrerZot(`${process.env['SOUVERAIN_AGENT'] ?? 'a6'}-zot-publication`);
  await attendreZot(zot);
  // Le locataire pousse SES images : aucune signature n'existe.
  const dockerfile = 'FROM mirror.gcr.io/library/busybox:1.37.0\nUSER 65532\nCMD ["sleep","3600"]\n';
  empreinte = construireEtPousser(zot, `${org}/site`, 'v1', dockerfile);
  empreinteAutre = construireEtPousser(zot, `${orgAutre}/site`, 'v1', `${dockerfile}LABEL a=b\n`);
}, 300_000);
afterAll(async () => {
  zot.arreter();
  await api.fermer();
});

describe('APP-05 — publication : analyse puis signature, rien de signé sans analyse', () => {
  it('APP-05 : l’image poussée n’est pas signée ; après publication elle l’est, par la clé de la plateforme, et le journal l’enregistre', async () => {
    expect(await signee(`${org}/site`, empreinte)).toBe(false);
    const p = await publierImage(config(), demande());
    expect(p.dejaPubliee).toBe(false);
    expect(p.empreinte).toBe(empreinte);
    expect(p.sbomSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(p.composants).toBeGreaterThan(0);
    expect(await signee(`${org}/site`, empreinte)).toBe(true);
    // La clé du MOA qui ne signe pas ici n'est pas confondue avec la clé de publication.
    expect(
      await verifierSignatureImage(registreHttpEcriture(`http://${zot.adresse}`), `${org}/site`, empreinte, [
        { pem: cleEphemere().publique },
      ]).then(
        () => true,
        () => false,
      ),
    ).toBe(false);
    const l = (
      await api.pool.query<{ organisation_id: string; cle_signature: string; publie_par: string }>(
        'SELECT organisation_id, cle_signature, publie_par FROM images_publiees WHERE depot = $1',
        [`${org}/site`],
      )
    ).rows;
    expect(l).toEqual([
      { organisation_id: loc.organisationId, cle_signature: p.cleSignature, publie_par: 'essai:h39' },
    ]);
  }, 120_000);

  it('APP-05 : publier deux fois la même empreinte ne signe ni n’inscrit rien de plus (INV-07)', async () => {
    const p = await publierImage(config(), demande());
    expect(p.dejaPubliee).toBe(true);
    expect(await lignes(`${org}/site`)).toBe(1);
  }, 120_000);

  it('APP-05, ADM-12 : le journal des publications est en ajout seul (ni UPDATE, ni DELETE, ni TRUNCATE)', async () => {
    for (const sql of [
      "UPDATE images_publiees SET publie_par = 'x'",
      'DELETE FROM images_publiees',
      'TRUNCATE images_publiees',
    ])
      await expect(api.pool.query(sql), sql).rejects.toThrow();
    expect(await lignes(`${org}/site`)).toBe(1);
  });

  it('APP-03, SEC-11 : le dépôt d’une autre organisation est refusé AVANT toute lecture, même signé ; rien n’est écrit', async () => {
    expect(await code(publierImage(config(), demande({ depot: `${orgAutre}/site`, empreinte: empreinteAutre })))).toBe(
      'IMAGE_NOT_OWNED',
    );
    expect(await signee(`${orgAutre}/site`, empreinteAutre)).toBe(false);
    expect(await lignes(`${orgAutre}/site`)).toBe(0);
  });

  it('APP-05 : une image inconnue du registre est refusée (IMAGE_NOT_FOUND), une empreinte fausse aussi', async () => {
    expect(await code(publierImage(config(), demande({ empreinte: `sha256:${'a'.repeat(64)}` })))).toBe(
      'IMAGE_NOT_FOUND',
    );
    expect(await code(publierImage(config(), demande({ empreinte: 'latest' })))).toBe('SOURCE_INVALID');
  });

  it('APP-05 : une image porteuse d’une faille connue est refusée et n’est PAS signée (IMAGE_VULNERABLE)', async () => {
    const d = construireEtPousser(
      zot,
      `${org}/vieux`,
      'v1',
      'FROM mirror.gcr.io/library/busybox:1.36.0\nUSER 65532\nCMD ["sleep","1"]\n',
    );
    const c = config({
      chaine: {
        ...config().chaine,
        analyse: { analyser: () => Promise.resolve({ outil: 'injecte', failles: [{ id: 'CVE-2099-0001' }] as never }) },
      },
    });
    expect(await code(publierImage(c, demande({ depot: `${org}/vieux`, empreinte: d })))).toBe('IMAGE_VULNERABLE');
    expect(await signee(`${org}/vieux`, d)).toBe(false);
    expect(await lignes(`${org}/vieux`)).toBe(0);
  }, 120_000);

  it('APP-05 : analyse indisponible = image refusée (échec fermé), et SBOM impossible aussi ; rien de signé', async () => {
    const d = construireEtPousser(
      zot,
      `${org}/sans-analyse`,
      'v1',
      'FROM mirror.gcr.io/library/busybox:1.37.0\nUSER 65532\nLABEL x=y\nCMD ["sleep","1"]\n',
    );
    const analyseHs = config({
      chaine: { ...config().chaine, analyse: { analyser: () => Promise.reject(new Error('base OSV trop ancienne')) } },
    });
    expect(await code(publierImage(analyseHs, demande({ depot: `${org}/sans-analyse`, empreinte: d })))).toBe(
      'VULNERABILITY_ANALYSIS_UNAVAILABLE',
    );
    const sbomHs = config({
      chaine: { ...config().chaine, sbom: { produire: () => Promise.reject(new Error('syft absent')) } },
    });
    expect(await code(publierImage(sbomHs, demande({ depot: `${org}/sans-analyse`, empreinte: d })))).toBe(
      'SBOM_UNAVAILABLE',
    );
    expect(await signee(`${org}/sans-analyse`, d)).toBe(false);
    expect(await lignes(`${org}/sans-analyse`)).toBe(0);
  }, 120_000);

  it('APP-05 : l’empreinte d’une signature (et non d’une image) ne peut pas être « publiée »', async () => {
    const d = construireEtPousser(
      zot,
      `${org}/sig`,
      'v1',
      'FROM mirror.gcr.io/library/busybox:1.37.0\nUSER 65532\nLABEL s=1\nCMD ["sleep","1"]\n',
    );
    await signerImage(zot, `${org}/sig`, d, cleEphemere().privee);
    const reg = registreHttpEcriture(`http://${zot.adresse}`);
    const manifesteSig = await reg.manifeste(`${org}/sig`, `sha256-${d.slice(7)}.sig`);
    expect(manifesteSig).toBeDefined();
    const { createHash } = await import('node:crypto');
    const dSig = `sha256:${createHash('sha256')
      .update(manifesteSig ?? Buffer.alloc(0))
      .digest('hex')}`;
    expect(await code(publierImage(config(), demande({ depot: `${org}/sig`, empreinte: dSig })))).toBe(
      'IMAGE_MANIFEST_INVALID',
    );
  }, 120_000);
});

describe('APP-05 — clé de publication et outil en ligne de commande', () => {
  it('APP-05 : seule une clé ECDSA P-256 est acceptée comme clé de publication', () => {
    const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' });
    expect(() => signataireCle(rsa)).toThrow(/ECDSA P-256/);
    const p384 = generateKeyPairSync('ec', { namedCurve: 'secp384r1' }).privateKey.export({
      type: 'pkcs8',
      format: 'pem',
    });
    expect(() => signataireCle(p384)).toThrow(/ECDSA P-256/);
  });

  it('APP-05 : l’outil exige exactement trois arguments nommés', () => {
    expect(lireArguments(['--organisation', 'a', '--depot', 'a/b', '--empreinte', 'sha256:x'])).toEqual({
      organisation: 'a',
      depot: 'a/b',
      empreinte: 'sha256:x',
    });
    expect(() => lireArguments(['--organisation', 'a'])).toThrow(/usage/);
    expect(() => lireArguments(['--organisation', 'a', '--depot', 'a/b', '--empreinte', 'x', '--cle', 'k'])).toThrow(
      /usage/,
    );
    expect(() => lireArguments(['organisation', 'a'])).toThrow(/illisible/);
  });
});
