/**
 * T2-05 / PKI-07, SEC-10 — porte du planificateur des passerelles : lecture du registre (base) et exécution de
 * `appliquer.sh` sur les passerelles de la région.
 *
 * La configuration générée est envoyée sur l'ENTRÉE STANDARD de la commande, jamais par un dossier partagé : la même
 * porte sert au banc (`docker exec -i <conteneur>`) et à la grappe (`kubectl exec -i <pod> --`). La commande de chaque
 * cible est un TABLEAU d'arguments, lancé sans interpréteur : aucune valeur du registre n'y entre. Le script distant
 * est constant ; le fichier candidat est un fichier temporaire de la passerelle, supprimé ensuite.
 */
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import type pg from 'pg';
import {
  genererConfiguration,
  lireRegistrePasserelle,
  type AutoriteAcme,
  type OptionsPasserelle,
  type PortePasserelle,
} from '../domaine/passerelles.js';

/** Script exécuté sur la passerelle : écrit l'entrée dans un fichier temporaire puis appelle appliquer.sh. */
export const SCRIPT_APPLICATION =
  'set -eu; f=$(mktemp /tmp/candidate.XXXXXX); trap \'rm -f "$f"\' EXIT; cat > "$f"; ' +
  '/usr/local/bin/appliquer.sh appliquer "$f"';

/** Lance une commande avec une entrée standard ; rend son code de retour (jamais de levée sur un code non nul). */
export type Executeur = (argv: readonly string[], entree: string, delaiMs: number) => Promise<number>;

export const executeurProcessus: Executeur = (argv, entree, delaiMs) =>
  new Promise((resolve, reject) => {
    const [commande, ...args] = argv;
    if (commande === undefined) {
      reject(new Error('commande vide'));
      return;
    }
    const p = spawn(commande, args, { stdio: ['pipe', 'ignore', 'ignore'] });
    const minuterie = setTimeout(() => {
      p.kill('SIGKILL');
    }, delaiMs);
    p.on('error', (e) => {
      clearTimeout(minuterie);
      reject(e);
    });
    p.on('close', (code) => {
      clearTimeout(minuterie);
      resolve(code ?? 1);
    });
    p.stdin.on('error', () => undefined);
    p.stdin.end(entree);
  });

export interface ConfigPorte {
  readonly pool: pg.Pool | pg.PoolClient;
  readonly region: string;
  /**
   * Une commande par passerelle de la région, SANS le script (ajouté ici) : p. ex.
   * `['docker', 'exec', '-i', 'passerelle-1']` ou `['kubectl', '-n', 'passerelles', 'exec', '-i', 'pod', '--']`.
   */
  readonly cibles: readonly (readonly string[])[];
  readonly executer?: Executeur;
  readonly delaiMs?: number;
}

/** Valide les cibles d'une configuration lue dans un fichier : tableaux non vides de chaînes sans retour à la ligne. */
export function controlerCibles(cibles: unknown): (readonly string[])[] {
  if (!Array.isArray(cibles) || cibles.length === 0) throw new Error('au moins une passerelle cible est exigée');
  return cibles.map((c: unknown) => {
    if (
      !Array.isArray(c) ||
      c.length === 0 ||
      !c.every((x) => typeof x === 'string' && x !== '' && !/[\0\r\n]/.test(x))
    )
      throw new Error('cible de passerelle invalide : tableau d’arguments non vides attendu');
    return c as string[];
  });
}

/**
 * Porte réelle. `appliquer` rend 0 si TOUTES les passerelles ont appliqué ; sinon le premier code non nul (les autres
 * passerelles sont tout de même tentées : un tour qui échoue sur l'une est réessayé sur toutes au tour suivant).
 */
export function portePasserelle(c: ConfigPorte): PortePasserelle {
  const executer = c.executer ?? executeurProcessus;
  const cibles = controlerCibles(c.cibles);
  return {
    lire: () => lireRegistrePasserelle(c.pool, c.region),
    appliquer: async (caddyfile) => {
      let retour = 0;
      for (const cible of cibles) {
        const code = await executer([...cible, 'sh', '-c', SCRIPT_APPLICATION], caddyfile, c.delaiMs ?? 120_000);
        if (code !== 0 && retour === 0) retour = code;
      }
      return retour;
    },
  };
}

/** Une région servie par ses passerelles : porte et options de génération (lues dans SOUVERAIN_PASSERELLES_CONFIG). */
export interface RegionPasserelles {
  readonly region: string;
  readonly cibles: readonly (readonly string[])[];
  readonly options: Omit<OptionsPasserelle, 'maintenant'>;
}

/**
 * SOUVERAIN_PASSERELLES_CONFIG : fichier JSON `{ "regions": [{ "region", "cibles", "acme", "extensionsAlignees"?,
 * "socketAdmin"?, "dossierJournal"?, "dossierDonnees"? }] }`. Facultatif : sans lui, aucune passerelle n'est pilotée
 * par ce processus. Toute valeur invalide est refusée AU DÉMARRAGE (la génération à vide les contrôle).
 */
export function passerellesDeLEnvironnement(env: Readonly<Record<string, string | undefined>>): RegionPasserelles[] {
  const fichier = env['SOUVERAIN_PASSERELLES_CONFIG'];
  if (fichier === undefined || fichier === '') return [];
  const brut = JSON.parse(readFileSync(fichier, 'utf8')) as {
    regions?: {
      region?: unknown;
      cibles?: unknown;
      acme?: AutoriteAcme;
      extensionsAlignees?: unknown;
      socketAdmin?: string;
      dossierJournal?: string;
      dossierDonnees?: string;
    }[];
  };
  if (!Array.isArray(brut.regions) || brut.regions.length === 0)
    throw new Error('SOUVERAIN_PASSERELLES_CONFIG : « regions » non vide attendu');
  return brut.regions.map((r) => {
    if (typeof r.region !== 'string' || !/^[a-z][a-z0-9-]{1,30}$/.test(r.region))
      throw new Error('SOUVERAIN_PASSERELLES_CONFIG : région invalide');
    const options: Omit<OptionsPasserelle, 'maintenant'> = {
      socketAdmin: r.socketAdmin ?? '/run/passerelle/admin.sock',
      dossierJournal: r.dossierJournal ?? '/var/log/passerelle',
      dossierDonnees: r.dossierDonnees ?? '/data',
      ...(r.acme !== undefined ? { acme: r.acme } : {}),
      ...(Array.isArray(r.extensionsAlignees) ? { extensionsAlignees: new Set(r.extensionsAlignees as string[]) } : {}),
    };
    try {
      genererConfiguration([], [], { ...options, maintenant: new Date() });
    } catch (e) {
      throw new Error(`SOUVERAIN_PASSERELLES_CONFIG (${r.region}) : ${e instanceof Error ? e.message : String(e)}`, {
        cause: e,
      });
    }
    return { region: r.region, cibles: controlerCibles(r.cibles), options };
  });
}
