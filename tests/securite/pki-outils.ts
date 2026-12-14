/**
 * T2-04 — aides d'essai de la PKI. Toutes les clés sont ÉPHÉMÈRES : générées par infra/pki/ceremonie.sh dans un
 * dossier temporaire supprimé en fin d'essai, jamais dans le dépôt (ENG-10).
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { X509Certificate } from 'node:crypto';
import { construireContrainte, versOpenssl, type OptionsContrainte } from '../../apps/api/src/domaine/pki.js';

export const RACINE_DEPOT = new URL('../..', import.meta.url).pathname;
export const SCRIPT = join(RACINE_DEPOT, 'infra/pki/ceremonie.sh');
/** Liste d'essai : celle du prototype T0-07 (les extensions réelles viennent de la liste signée, D34). */
export const EXTENSIONS_ESSAI = ['bni', 'afriq', 'zeta', 'souverain', 'nete', 'orga'] as const;

export interface Atelier {
  readonly dossier: string;
  readonly passe: string;
  lancer(commande: string, args: readonly string[], env?: Record<string, string>): void;
  cert(...chemin: string[]): X509Certificate;
  pem(...chemin: string[]): string;
  nettoyer(): void;
}

export function ouvrirAtelier(options: OptionsContrainte = { extensions: EXTENSIONS_ESSAI }): Atelier {
  const dossier = mkdtempSync(join(tmpdir(), 'pki-t204-'));
  const passe = randomBytes(24).toString('base64url');
  const contrainte = versOpenssl(construireContrainte(options));
  const a: Atelier = {
    dossier,
    passe,
    lancer(commande, args, env = {}) {
      const r = spawnSync(SCRIPT, [commande, dossier, ...args], {
        encoding: 'utf8',
        env: { ...process.env, CONTRAINTE: contrainte, PASSE_RACINE: passe, TEMOIN: 'temoin-essai', ...env },
      });
      if (r.status !== 0) throw new Error(`ceremonie.sh ${commande} : ${r.stderr}`);
    },
    cert: (...chemin) => new X509Certificate(readFileSync(join(dossier, ...chemin, 'cert.pem'))),
    pem: (...chemin) => join(dossier, ...chemin, 'cert.pem'),
    nettoyer: () => {
      rmSync(dossier, { recursive: true, force: true });
    },
  };
  return a;
}

export function construireVerificateurGo(): string {
  const bin = join(mkdtempSync(join(tmpdir(), 'pki-go-')), 'verifier');
  execFileSync('go', ['build', '-o', bin, '.'], {
    cwd: join(RACINE_DEPOT, 'lab/prototypes/pki/verifier'),
    stdio: 'ignore',
  });
  return bin;
}

/**
 * PKI-06 : chaîne publiée d'essai ÉPHÉMÈRE (racine + intermédiaire, tous deux contraints aux `extensions`), au format
 * attendu par `ConfigApi.chainePubliee` (PEM public seulement, aucune clé). Le dossier — clés comprises — est supprimé
 * par `nettoyer()` ; les clés ne sont jamais écrites dans le dépôt (ENG-10).
 */
export function chaineEssai(extensions: readonly string[]): { chaine: string[]; nettoyer: () => void } {
  const a = ouvrirAtelier({ extensions });
  try {
    a.lancer('racine', ['racine']);
    a.lancer('intermediaire', ['racine', 'inter']);
    return {
      chaine: [readFileSync(join(a.dossier, 'inter', 'chaine.pem'), 'utf8')],
      nettoyer: () => {
        a.nettoyer();
      },
    };
  } catch (e) {
    a.nettoyer();
    throw e;
  }
}
