import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { ErreurMetier } from './erreurs.js';
import {
  verifierSignatureImage,
  type CleSignature,
  type RegistreOci,
  type SignatureVerifiee,
} from './signature-image.js';

const exec = promisify(execFile);

/**
 * APP-05 : chaîne de vérification d'une image avant tout déploiement — signature (clés du MOA), SBOM, analyse de
 * vulnérabilités. Échec FERMÉ : une étape indisponible refuse l'image, elle ne la laisse jamais passer. La
 * CONSTRUCTION isolée depuis un dépôt Git n'est pas livrée (voir source-deploiement.ts, non vérifié).
 */
export interface Sbom {
  readonly sha256: string;
  readonly contenu: string;
  readonly composants: number;
}
export interface PorteSbom {
  /** `reference` : adresse de l'image dans le registre (hôte:port/dépôt@empreinte). */
  produire(reference: string): Promise<Sbom>;
}
export interface Faille {
  readonly id: string;
}
export interface Analyse {
  readonly outil: string;
  readonly failles: readonly Faille[];
}
export interface PorteAnalyse {
  /** Lève une erreur si l'analyse n'a pas pu être menée (source de failles injoignable, SBOM illisible…). */
  analyser(sbom: Sbom): Promise<Analyse>;
}

export interface PreuveChaine {
  readonly signature: SignatureVerifiee;
  readonly sbomSha256: string;
  readonly analyse: { readonly outil: string; readonly resultat: 'sans-faille'; readonly composants: number };
}

export interface ChaineConstruction {
  readonly registre: RegistreOci;
  /** Adresse sous laquelle le constructeur joint le registre (peut différer du nom interne des pods). */
  readonly adresseRegistre: string;
  readonly cles: readonly CleSignature[];
  readonly sbom: PorteSbom;
  readonly analyse: PorteAnalyse;
}

export async function verifierChaine(ch: ChaineConstruction, depot: string, empreinte: string): Promise<PreuveChaine> {
  const signature = await verifierSignatureImage(ch.registre, depot, empreinte, ch.cles);
  const { sbomSha256, analyse } = await analyserImage(ch, depot, empreinte);
  return { signature, sbomSha256, analyse };
}

/**
 * SBOM puis analyse de vulnérabilités d'une image du registre, échec FERMÉ : une étape indisponible refuse l'image.
 * Commune au contrôle avant déploiement (verifierChaine) et à la publication d'une image de locataire (APP-05,
 * publication-image.ts : l'image n'est signée qu'après cette analyse).
 */
export async function analyserImage(
  ch: Pick<ChaineConstruction, 'adresseRegistre' | 'sbom' | 'analyse'>,
  depot: string,
  empreinte: string,
): Promise<Pick<PreuveChaine, 'sbomSha256' | 'analyse'>> {
  const sbom = await ch.sbom.produire(`${ch.adresseRegistre}/${depot}@${empreinte}`).catch((e: unknown) => {
    throw new ErreurMetier('SBOM_UNAVAILABLE', 503, `SBOM impossible : ${e instanceof Error ? e.message : String(e)}`);
  });
  let analyse: Analyse;
  try {
    analyse = await ch.analyse.analyser(sbom);
  } catch (e) {
    // Échec fermé : sans analyse on ne sait pas, donc on ne déploie pas.
    throw new ErreurMetier(
      'VULNERABILITY_ANALYSIS_UNAVAILABLE',
      503,
      `analyse de vulnérabilités indisponible, image refusée : ${e instanceof Error ? e.message.slice(0, 300) : String(e)}`,
    );
  }
  if (analyse.failles.length > 0)
    throw new ErreurMetier(
      'IMAGE_VULNERABLE',
      422,
      `APP-05 : ${String(analyse.failles.length)} faille(s) connue(s) : ${analyse.failles
        .slice(0, 5)
        .map((f) => f.id)
        .join(', ')}`,
    );
  return {
    sbomSha256: sbom.sha256,
    analyse: { outil: analyse.outil, resultat: 'sans-faille', composants: sbom.composants },
  };
}

/** SBOM CycloneDX par syft (ADR-37), lu dans le registre (HTTP clair seulement si l'adresse est déclarée telle). */
export function sbomSyft(binaire: string, httpClair: boolean): PorteSbom {
  return {
    async produire(reference) {
      const { stdout } = await exec(binaire, ['scan', `registry:${reference}`, '-o', 'cyclonedx-json', '-q'], {
        maxBuffer: 256 * 1024 * 1024,
        timeout: 180_000,
        env: {
          ...process.env,
          SYFT_CHECK_FOR_APP_UPDATE: 'false',
          ...(httpClair ? { SYFT_REGISTRY_INSECURE_USE_HTTP: 'true' } : {}),
        },
      });
      const doc = JSON.parse(stdout) as { components?: unknown[] };
      return {
        sha256: createHash('sha256').update(stdout).digest('hex'),
        contenu: stdout,
        composants: doc.components?.length ?? 0,
      };
    },
  };
}

/**
 * Analyse par osv-scanner (ADR-37) : code 0 = aucune faille, 1 = failles trouvées (lues dans la sortie JSON),
 * tout autre code (base injoignable, SBOM sans paquet reconnu…) = analyse indisponible → erreur.
 *
 * EN LIGNE : interroge api.osv.dev. Hors Internet (INV-08, ENG-07) aucune image ne serait déployable : la voie de
 * production est `analyseOsvHorsLigne`, qui lit une base locale du miroir interne.
 */
export function analyseOsv(binaire: string): PorteAnalyse {
  return analyserAvecOsv(binaire, 'osv-scanner', [], {});
}

/** Fichier d'un SBOM jugé « analysable » : au moins un composant d'un écosystème interrogeable. */
function composantsAnalysables(sbom: Sbom): number {
  // Constat de l'essai : osv-scanner écarte sans bruit les composants sans PURL et répond « aucune faille »
  // (code 0) SANS interroger sa source. Un SBOM sans composant analysable n'est donc PAS « sans faille » :
  // analyse impossible, image refusée (échec fermé).
  return (
    (JSON.parse(sbom.contenu) as { components?: { purl?: string }[] }).components?.filter(
      // « pkg:generic » n'appartient à aucun écosystème interrogeable : osv-scanner l'écarte lui aussi.
      (c) => typeof c.purl === 'string' && !c.purl.startsWith('pkg:generic/'),
    ).length ?? 0
  );
}

function analyserAvecOsv(
  binaire: string,
  outil: string,
  args: readonly string[],
  env: Readonly<Record<string, string>>,
  avant?: () => Promise<void>,
): PorteAnalyse {
  return {
    async analyser(sbom) {
      if (composantsAnalysables(sbom) === 0)
        throw new Error(
          'aucun composant analysable (écosystème interrogeable) dans le SBOM : absence de faille non démontrable',
        );
      await avant?.();
      const dossier = await mkdtemp(join(tmpdir(), 'sbom-'));
      try {
        const fichier = join(dossier, 'image.cdx.json');
        await writeFile(fichier, sbom.contenu, { mode: 0o600 });
        let sortie = '';
        let code = 0;
        try {
          sortie = (
            await exec(binaire, ['scan', 'source', '--sbom', fichier, '--format', 'json', ...args], {
              maxBuffer: 256 * 1024 * 1024,
              timeout: 120_000,
              env: { ...process.env, ...env },
            })
          ).stdout;
        } catch (e) {
          const x = e as { code?: number | string; stdout?: string; stderr?: string };
          code = typeof x.code === 'number' ? x.code : -1;
          sortie = x.stdout ?? '';
          if (code !== 1)
            throw new Error(`osv-scanner code ${String(code)} : ${(x.stderr ?? '').slice(-300)}`, { cause: e });
        }
        const doc = JSON.parse(sortie) as {
          results?: { packages?: { vulnerabilities?: { id: string }[] }[] }[];
        };
        const ids = new Set<string>();
        for (const r of doc.results ?? [])
          for (const p of r.packages ?? []) for (const v of p.vulnerabilities ?? []) ids.add(v.id);
        if (code === 1 && ids.size === 0) throw new Error('osv-scanner signale des failles sans les nommer');
        return { outil, failles: [...ids].map((id) => ({ id })) };
      } finally {
        await rm(dossier, { recursive: true, force: true });
      }
    },
  };
}

export interface ConfigOsvHorsLigne {
  /** Binaire osv-scanner (versions.lock). */
  readonly binaire: string;
  /** Dossier de la base locale, tel que le travail planifié le remplit : `<dossier>/osv-scalibr/<écosystème>/all.zip`. */
  readonly dossierBase: string;
  /**
   * Âge maximal de la base, en jours : au-delà, l'analyse est indisponible et l'image refusée (échec fermé).
   * OBLIGATOIRE et SANS défaut : la valeur est une décision du MOA (ENG-11), elle n'est pas inventée ici.
   */
  readonly ageMaxJours: number;
  readonly maintenant?: () => Date;
}

/**
 * Analyse de vulnérabilités SANS Internet (INV-08, OBS-07) : osv-scanner en mode `--offline`, sur la base OSV que
 * `actualiserBaseOsv` a déposée dans le miroir interne. Échec fermé : base absente, vide ou plus vieille que
 * `ageMaxJours` = analyse indisponible = image refusée ; jamais « sans faille » par défaut.
 */
export function analyseOsvHorsLigne(c: ConfigOsvHorsLigne): PorteAnalyse {
  if (!Number.isFinite(c.ageMaxJours) || c.ageMaxJours <= 0)
    throw new Error('analyse hors ligne : ageMaxJours (jours, > 0) est obligatoire — valeur à fixer par le MOA');
  return analyserAvecOsv(
    c.binaire,
    'osv-scanner (base locale)',
    ['--offline'],
    { OSV_SCANNER_LOCAL_DB_CACHE_DIRECTORY: c.dossierBase },
    async () => {
      const racine = join(c.dossierBase, 'osv-scalibr');
      let ecosystemes: string[];
      try {
        ecosystemes = await readdir(racine);
      } catch {
        throw new Error('base OSV locale absente : analyse impossible (échec fermé)');
      }
      const limite = (c.maintenant?.() ?? new Date()).getTime() - c.ageMaxJours * 86_400_000;
      let presentes = 0;
      for (const e of ecosystemes) {
        const st = await stat(join(racine, e, 'all.zip')).catch(() => undefined);
        if (st === undefined) continue;
        presentes++;
        if (st.mtimeMs < limite)
          throw new Error(`base OSV locale périmée (${e}, plus de ${String(c.ageMaxJours)} jours) : échec fermé`);
      }
      if (presentes === 0) throw new Error('base OSV locale vide : analyse impossible (échec fermé)');
    },
  );
}

/**
 * Travail planifié (OBS-07) : rapatrie la base OSV d'un écosystème dans le miroir interne, de façon atomique
 * (fichier temporaire puis renommage : un téléchargement interrompu ne remplace jamais une base valide). `lire`
 * est la seule sortie vers l'extérieur — la source (miroir interne ou Internet autorisé au travail seulement).
 */
export async function actualiserBaseOsv(
  dossierBase: string,
  ecosysteme: string,
  lire: (ecosysteme: string) => Promise<Buffer>,
): Promise<void> {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(ecosysteme)) throw new Error('écosystème OSV invalide');
  const zip = await lire(ecosysteme);
  if (zip.length < 22 || (zip.readUInt32LE(0) !== 0x04034b50 && zip.readUInt32LE(0) !== 0x06054b50))
    throw new Error('base OSV reçue : archive ZIP illisible, base précédente conservée');
  const dossier = join(dossierBase, 'osv-scalibr', ecosysteme);
  await mkdir(dossier, { recursive: true });
  const temporaire = join(dossier, `all.zip.${String(process.pid)}.tmp`);
  await writeFile(temporaire, zip, { mode: 0o640 });
  await rename(temporaire, join(dossier, 'all.zip'));
}
