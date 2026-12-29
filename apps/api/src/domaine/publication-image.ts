import { createHash, createPrivateKey, createPublicKey, createSign, type KeyObject } from 'node:crypto';
import type pg from 'pg';
import { analyserImage, type ChaineConstruction } from './construction.js';
import { ErreurMetier } from './erreurs.js';
import {
  ANNOTATION_SIGNATURE,
  chargeCosign,
  empreinteCle,
  TYPE_CHARGE_COSIGN,
  verifierSignatureImage,
  type RegistreOci,
} from './signature-image.js';
import { analyserSource, exigerImageDeLOrganisation } from './source-deploiement.js';

/**
 * APP-05, APP-03, SEC-11, E-28 §3 — PUBLICATION d'une image de locataire : le locataire pousse son image dans le
 * dépôt de son organisation du registre interne (« <organisation>/<nom> »), puis demande sa publication. La plateforme :
 *   1. vérifie que le dépôt est celui de l'organisation (jamais l'image d'un autre locataire, même signée) ;
 *   2. relit l'image PAR SON EMPREINTE dans le registre (rien n'est signé qui n'existe pas) ;
 *   3. produit le SBOM et analyse les vulnérabilités (échec FERMÉ : analyse indisponible = image refusée) ;
 *   4. SEULEMENT ALORS la signe (cosign, ECDSA P-256) avec la clé de publication de la plateforme, et relit la
 *      signature avec la clé publique correspondante avant de la déclarer posée ;
 *   5. inscrit l'image au journal des publications (images_publiees, ajout seul).
 * Le locataire ne détient aucune clé de signature : l'image qu'il pousse n'est déployable (admission Kyverno, vérification
 * du moteur) qu'après ces cinq étapes. La CLÉ de publication est une clé du MOA (ENG-10) : jamais dans le dépôt, fournie
 * par fichier ; sa garde (en ligne sur le serveur de contrôle, ou module de signature) est une décision du MOA.
 * Idempotent (INV-07) : republier la même empreinte ne signe pas deux fois et n'ajoute pas de ligne.
 */
export interface RegistreEcriture extends RegistreOci {
  deposerBlob(depot: string, contenu: Buffer): Promise<string>;
  deposerManifeste(depot: string, reference: string, contenu: Buffer, type: string): Promise<void>;
}

export interface Signataire {
  /** Clé publique (PEM SPKI) correspondante : celle que le moteur de déploiement et Kyverno doivent connaître. */
  readonly clePublique: string;
  signer(charge: Buffer): Promise<Buffer>;
}

/** Signataire à clé privée ECDSA P-256 (PEM PKCS#8) déjà chargée en mémoire : le fichier est lu par l'appelant. */
export function signataireCle(pemPrive: string): Signataire {
  const privee: KeyObject = createPrivateKey(pemPrive);
  if (privee.asymmetricKeyType !== 'ec' || privee.asymmetricKeyDetails?.namedCurve !== 'prime256v1')
    throw new Error('clé de publication : ECDSA P-256 exigée');
  const clePublique = createPublicKey(privee).export({ type: 'spki', format: 'pem' });
  return {
    clePublique,
    signer: (charge) => Promise.resolve(createSign('sha256').update(charge).sign(privee)),
  };
}

export interface ConfigPublication {
  readonly pool: Pick<pg.Pool, 'query'>;
  readonly registre: RegistreEcriture;
  readonly chaine: Pick<ChaineConstruction, 'adresseRegistre' | 'sbom' | 'analyse'>;
  readonly signataire: Signataire;
  /** Hôte du registre interne tel que les pods le nomment (APP-03, SEC-11). */
  readonly registreInterne: string;
}

export interface Publication {
  readonly depot: string;
  readonly empreinte: string;
  readonly sbomSha256: string;
  readonly cleSignature: string;
  readonly composants: number;
  /** Vrai si l'image était déjà publiée (rien n'a été signé ni inscrit de nouveau). */
  readonly dejaPubliee: boolean;
}

const sha256 = (b: Buffer): string => `sha256:${createHash('sha256').update(b).digest('hex')}`;
const LIMITE_MANIFESTE = 4 * 1024 * 1024;

export async function publierImage(
  c: ConfigPublication,
  o: { organisationId: string; identifiantOrganisation: string; depot: string; empreinte: string; auteur: string },
): Promise<Publication> {
  // 1. Appartenance : mêmes règles que le déploiement (analyserSource + exigerImageDeLOrganisation).
  const source = analyserSource({ image: `${c.registreInterne}/${o.depot}@${o.empreinte}` }, c.registreInterne);
  if (source.type !== 'image') throw new ErreurMetier('SOURCE_INVALID', 422, 'APP-03 : image attendue');
  exigerImageDeLOrganisation(source, o.identifiantOrganisation);
  // 2. L'image existe, par son empreinte, et c'est bien un manifeste d'image (pas la signature d'une autre).
  const manifeste = await c.registre.manifeste(o.depot, o.empreinte);
  if (manifeste === undefined)
    throw new ErreurMetier('IMAGE_NOT_FOUND', 404, 'APP-05 : image absente du registre interne');
  if (manifeste.length > LIMITE_MANIFESTE || sha256(manifeste) !== o.empreinte)
    throw new ErreurMetier('IMAGE_MANIFEST_INVALID', 422, 'APP-05 : manifeste illisible ou d’une autre empreinte');
  try {
    const doc = JSON.parse(manifeste.toString('utf8')) as { schemaVersion?: number; layers?: { mediaType?: string }[] };
    if (doc.schemaVersion !== 2 || doc.layers?.some((l) => l.mediaType === TYPE_CHARGE_COSIGN) === true)
      throw new Error('pas une image');
  } catch {
    throw new ErreurMetier('IMAGE_MANIFEST_INVALID', 422, 'APP-05 : le manifeste désigné n’est pas celui d’une image');
  }
  // 3. SBOM et analyse, échec fermé : AVANT toute écriture dans le registre.
  const preuve = await analyserImage(c.chaine, o.depot, o.empreinte);
  // 4. Signature, sauf si l'image porte déjà une signature valable de cette clé.
  const cle = empreinteCle(createPublicKey(c.signataire.clePublique));
  const deja = await verifierSignatureImage(c.registre, o.depot, o.empreinte, [{ pem: c.signataire.clePublique }]).then(
    () => true,
    () => false,
  );
  if (!deja) {
    const charge = chargeCosign(o.depot, o.empreinte);
    const signature = await c.signataire.signer(charge);
    const blobCharge = await c.registre.deposerBlob(o.depot, charge);
    const config = Buffer.from('{}');
    const blobConfig = await c.registre.deposerBlob(o.depot, config);
    await c.registre.deposerManifeste(
      o.depot,
      `sha256-${o.empreinte.slice(7)}.sig`,
      Buffer.from(
        JSON.stringify({
          schemaVersion: 2,
          mediaType: 'application/vnd.oci.image.manifest.v1+json',
          config: { mediaType: 'application/vnd.oci.image.config.v1+json', digest: blobConfig, size: config.length },
          layers: [
            {
              mediaType: TYPE_CHARGE_COSIGN,
              digest: blobCharge,
              size: charge.length,
              annotations: { [ANNOTATION_SIGNATURE]: signature.toString('base64') },
            },
          ],
        }),
      ),
      'application/vnd.oci.image.manifest.v1+json',
    );
    // Relecture : la signature posée se vérifie avec la clé publique, sinon la publication échoue (jamais « signée à moitié »).
    await verifierSignatureImage(c.registre, o.depot, o.empreinte, [{ pem: c.signataire.clePublique }]);
  }
  // 5. Journal des publications (ajout seul, rejouable).
  const ins = await c.pool.query(
    `INSERT INTO images_publiees (organisation_id, depot, empreinte, sbom_sha256, resultat_analyse, cle_signature, publie_par)
     VALUES ($1, $2, $3, $4, $5, $6, $7) ON CONFLICT (depot, empreinte) DO NOTHING`,
    [o.organisationId, o.depot, o.empreinte, preuve.sbomSha256, JSON.stringify(preuve.analyse), cle, o.auteur],
  );
  return {
    depot: o.depot,
    empreinte: o.empreinte,
    sbomSha256: preuve.sbomSha256,
    cleSignature: cle,
    composants: preuve.analyse.composants,
    dejaPubliee: deja && (ins.rowCount ?? 0) === 0,
  };
}
