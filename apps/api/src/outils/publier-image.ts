/**
 * APP-05 — publication d'une image de locataire : analyse (SBOM, vulnérabilités) puis signature par la clé de
 * publication de la plateforme, puis inscription au journal. Le locataire a poussé son image dans
 * `<registre interne>/<organisation>/<nom>` ; l'opérateur (ou le service qui reçoit sa demande) lance :
 *
 *   node apps/api/dist/outils/publier-image.js --organisation <identifiant> --depot <organisation>/<nom> --empreinte sha256:<64 hex>
 *
 * Environnement (rien n'est lu ailleurs ; aucune valeur par défaut pour ce qui désigne une clé ou une base) :
 *   SOUVERAIN_PG_APP                 URL de la base de la plateforme (rôle applicatif)
 *   SOUVERAIN_REGISTRE_INTERNE       hôte du registre tel que les pods le nomment (ex. registre.interne:5000)
 *   SOUVERAIN_REGISTRE_URL           URL du registre telle que cet outil la joint ; SOUVERAIN_REGISTRE_CA : autorité (PEM)
 *   SOUVERAIN_REGISTRE_ECRITURE      fichier JSON {"utilisateur","secret"} du compte de publication (facultatif)
 *   SOUVERAIN_CLE_PUBLICATION        fichier de la clé PRIVÉE de publication (PEM PKCS#8, ECDSA P-256) : clé du MOA, jamais dans le dépôt
 *   SOUVERAIN_SYFT, SOUVERAIN_OSV_SCANNER, SOUVERAIN_OSV_BASE, SOUVERAIN_OSV_AGE_MAX_JOURS : chaîne d'analyse (versions.lock)
 * Code de sortie 0 : image publiée (ou déjà publiée) ; 1 : refus, avec le code et le motif sur la sortie d'erreur.
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { analyseOsvHorsLigne, sbomSyft } from '../domaine/construction.js';
import { ErreurMetier } from '../domaine/erreurs.js';
import { publierImage, signataireCle, type Publication } from '../domaine/publication-image.js';
import { creerPool } from '../donnees/base.js';
import { registreHttpEcriture } from '../infra/registre-oci-ecriture.js';

type Env = Readonly<Record<string, string | undefined>>;
const exiger = (env: Env, nom: string): string => {
  const v = env[nom];
  if (v === undefined || v === '') throw new Error(`variable d'environnement requise : ${nom}`);
  return v;
};

export function lireArguments(argv: readonly string[]): { organisation: string; depot: string; empreinte: string } {
  const r: Record<string, string> = {};
  for (let i = 0; i < argv.length; i += 2) {
    const k = argv[i];
    const v = argv[i + 1];
    if (k === undefined || !k.startsWith('--') || v === undefined) throw new Error(`argument illisible : ${k ?? ''}`);
    r[k.slice(2)] = v;
  }
  const { organisation, depot, empreinte } = r;
  if (organisation === undefined || depot === undefined || empreinte === undefined || Object.keys(r).length !== 3)
    throw new Error('usage : --organisation <identifiant> --depot <organisation>/<nom> --empreinte sha256:<64 hex>');
  return { organisation, depot, empreinte };
}

export async function lancer(env: Env, argv: readonly string[]): Promise<Publication> {
  const a = lireArguments(argv);
  const pool = creerPool(exiger(env, 'SOUVERAIN_PG_APP'), { max: 1 });
  try {
    const org = await pool.query<{ id: string }>(
      'SELECT id FROM organisations WHERE identifiant = $1 AND supprime_le IS NULL',
      [a.organisation],
    );
    const organisationId = org.rows[0]?.id;
    if (organisationId === undefined) throw new ErreurMetier('ORGANIZATION_NOT_FOUND', 404, 'organisation introuvable');
    const url = exiger(env, 'SOUVERAIN_REGISTRE_URL');
    const ca = env['SOUVERAIN_REGISTRE_CA'];
    const compte = env['SOUVERAIN_REGISTRE_ECRITURE'];
    const basic =
      compte === undefined || compte === ''
        ? undefined
        : (JSON.parse(readFileSync(compte, 'utf8')) as { utilisateur: string; secret: string });
    return await publierImage(
      {
        pool,
        registre: registreHttpEcriture(url, ca !== undefined && ca !== '' ? readFileSync(ca) : undefined, basic),
        chaine: {
          adresseRegistre: new URL(url).host,
          sbom: sbomSyft(exiger(env, 'SOUVERAIN_SYFT'), new URL(url).protocol === 'http:'),
          analyse: analyseOsvHorsLigne({
            binaire: exiger(env, 'SOUVERAIN_OSV_SCANNER'),
            dossierBase: exiger(env, 'SOUVERAIN_OSV_BASE'),
            ageMaxJours: Number(exiger(env, 'SOUVERAIN_OSV_AGE_MAX_JOURS')),
          }),
        },
        signataire: signataireCle(readFileSync(exiger(env, 'SOUVERAIN_CLE_PUBLICATION'), 'utf8')),
        registreInterne: exiger(env, 'SOUVERAIN_REGISTRE_INTERNE'),
      },
      {
        organisationId,
        identifiantOrganisation: a.organisation,
        depot: a.depot,
        empreinte: a.empreinte,
        auteur: 'outil:publier-image',
      },
    );
  } finally {
    await pool.end();
  }
}

if (process.argv[1] !== undefined && fileURLToPath(import.meta.url) === process.argv[1]) {
  lancer(process.env, process.argv.slice(2)).then(
    (p) => {
      process.stdout.write(
        `${p.dejaPubliee ? 'déjà publiée' : 'publiée'} : ${p.depot}@${p.empreinte} (SBOM ${p.sbomSha256.slice(0, 12)}, clé ${p.cleSignature.slice(0, 12)})\n`,
      );
    },
    (e: unknown) => {
      const code = e instanceof ErreurMetier ? `${e.code} : ` : '';
      process.stderr.write(`publication refusée : ${code}${e instanceof Error ? e.message : String(e)}\n`);
      process.exit(1);
    },
  );
}
