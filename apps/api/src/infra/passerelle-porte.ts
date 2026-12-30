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
import { controlerOptionsAcces } from '../domaine/passerelles-acces.js';
import {
  controlerAccesAdmin,
  controlerPortailClients,
  demarrerPlanificateurPasserelles,
  genererConfiguration,
  lireRegistrePasserelle,
  repertoiresAcmeInternesDepuisEnvironnement,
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
 * Accès durable de l'administrateur (docs/exploitation/acces-administrateur.md) : PASSERELLE_ACCES_ADMIN_HOTE et
 * PASSERELLE_ACCES_ADMIN_RESEAU, posées ensemble par l'installateur depuis l'inventaire (`acces_admin`). Absentes : aucune exposition.
 * Une seule des deux, ou une valeur refusée (réseau public, 0.0.0.0/0, hôte invalide) : refus au démarrage (échec fermé).
 */
export function accesAdminDeLEnvironnement(
  env: Readonly<Record<string, string | undefined>>,
): { hote: string; reseau: string } | undefined {
  const hote = env['PASSERELLE_ACCES_ADMIN_HOTE'] ?? '';
  const reseau = env['PASSERELLE_ACCES_ADMIN_RESEAU'] ?? '';
  if (hote === '' && reseau === '') return undefined;
  if (hote === '' || reseau === '')
    throw new Error('PASSERELLE_ACCES_ADMIN_HOTE et PASSERELLE_ACCES_ADMIN_RESEAU vont ensemble (ou aucune)');
  const refus = controlerAccesAdmin({ hote, reseau });
  if (refus.length > 0) throw new Error(refus.join(' ; '));
  return { hote, reseau };
}

/**
 * Lien public du portail des clients (D32) : PASSERELLE_PORTAIL_CLIENTS_HOTE, posée par l'installateur depuis l'inventaire
 * (`portail_clients`). Absente : aucune exposition. Valeur refusée (hôte invalide, ou celui de l'accès administrateur) : refus au
 * démarrage (échec fermé).
 */
export function portailClientsDeLEnvironnement(
  env: Readonly<Record<string, string | undefined>>,
): { hote: string } | undefined {
  const hote = env['PASSERELLE_PORTAIL_CLIENTS_HOTE'] ?? '';
  if (hote === '') return undefined;
  const refus = controlerPortailClients({ hote }, accesAdminDeLEnvironnement(env));
  if (refus.length > 0) throw new Error(refus.join(' ; '));
  return { hote };
}

/**
 * SOUVERAIN_PASSERELLES_CONFIG : fichier JSON `{ "regions": [{ "region", "cibles", "acme", "socketAdmin"?,
 * "dossierJournal"?, "dossierDonnees"?, "acces"? }] }` (acces : { amontApi, urlPowerDns? }, T4-01 et T4-02). OBLIGATOIRE en production, comme SOUVERAIN_DNS_CONFIG : sans lui, aucune
 * passerelle ne serait jamais régénérée (ni J+14 ni changement du registre), en silence. En dev, absent : aucune passerelle
 * pilotée. Les répertoires ACME INTERNES viennent de PASSERELLE_ACME_INTERNES (DNS-18 : une autorité non déclarée interne
 * est publique, et les noms des extensions alignées y sont alors écartés). Les extensions alignées viennent du registre,
 * à chaque tour. Toute valeur invalide est refusée AU DÉMARRAGE (la génération à vide les contrôle).
 */
export function passerellesDeLEnvironnement(
  env: Readonly<Record<string, string | undefined>>,
  profil: 'dev' | 'prod' = 'dev',
): RegionPasserelles[] {
  const fichier = env['SOUVERAIN_PASSERELLES_CONFIG'];
  if (fichier === undefined || fichier === '') {
    if (profil === 'prod')
      throw new Error(
        'profil prod refusé : SOUVERAIN_PASSERELLES_CONFIG requise (passerelles HTTPS par région, SEC-10 et PKI-07)',
      );
    return [];
  }
  const brut = JSON.parse(readFileSync(fichier, 'utf8')) as {
    regions?: {
      region?: unknown;
      cibles?: unknown;
      acme?: AutoriteAcme;
      socketAdmin?: string;
      dossierJournal?: string;
      dossierDonnees?: string;
      acces?: unknown;
    }[];
  };
  if (!Array.isArray(brut.regions) || brut.regions.length === 0)
    throw new Error('SOUVERAIN_PASSERELLES_CONFIG : « regions » non vide attendu');
  const internes = repertoiresAcmeInternesDepuisEnvironnement(env);
  const accesAdmin = accesAdminDeLEnvironnement(env);
  const portailClients = portailClientsDeLEnvironnement(env);
  return brut.regions.map((r) => {
    if (typeof r.region !== 'string' || !/^[a-z][a-z0-9-]{1,30}$/.test(r.region))
      throw new Error('SOUVERAIN_PASSERELLES_CONFIG : région invalide');
    const options: Omit<OptionsPasserelle, 'maintenant'> = {
      socketAdmin: r.socketAdmin ?? '/run/passerelle/admin.sock',
      dossierJournal: r.dossierJournal ?? '/var/log/passerelle',
      dossierDonnees: r.dossierDonnees ?? '/data',
      ...(r.acme !== undefined ? { acme: r.acme } : {}),
      repertoiresAcmeInternes: internes,
      // T4-01, T4-02 : amont de l'API pour le domaine d'amorçage, API PowerDNS du certificat générique des contenus.
      ...(r.acces !== undefined ? { acces: controlerOptionsAcces(r.acces) } : {}),
      ...(accesAdmin !== undefined ? { accesAdmin } : {}),
      ...(portailClients !== undefined ? { portailClients } : {}),
    };
    try {
      genererConfiguration([], [], { ...options, maintenant: new Date(), extensionsAlignees: new Set() });
    } catch (e) {
      throw new Error(`SOUVERAIN_PASSERELLES_CONFIG (${r.region}) : ${e instanceof Error ? e.message : String(e)}`, {
        cause: e,
      });
    }
    return { region: r.region, cibles: controlerCibles(r.cibles), options };
  });
}

/**
 * Démarre un planificateur par région configurée (SEC-10, PKI-07) et rend la fonction d'arrêt. Refus au démarrage si la
 * configuration manque en production ; en dev sans configuration, aucun planificateur (et rien à arrêter).
 */
export function demarrerPasserelles(
  env: Readonly<Record<string, string | undefined>>,
  profil: 'dev' | 'prod',
  pool: pg.Pool,
  alerter: (message: string, champs: Record<string, unknown>) => void,
  intervalleMs = 30_000,
): () => Promise<void> {
  const arrets = passerellesDeLEnvironnement(env, profil).map((r) =>
    demarrerPlanificateurPasserelles(
      portePasserelle({ pool, region: r.region, cibles: r.cibles }),
      () => r.options,
      (m, champs) => {
        alerter(m, { region: r.region, ...champs });
      },
      intervalleMs,
    ),
  );
  return async () => {
    await Promise.all(arrets.map((a) => a()));
  };
}
