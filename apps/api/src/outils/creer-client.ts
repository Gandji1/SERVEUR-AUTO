/**
 * Administration : crée un client (organisation) ET son jeton d'accès au portail en UNE étape (API-05, ADM-12, ADM-06).
 *   kubectl -n souverain-controle exec -it deploy/souverain-api -- node apps/api/dist/outils/creer-client.js <identifiant> "<nom>" [--portees a,b] [--jours N]
 * (le script `./installer creer-client` l'appelle). Réutilise les fonctions de l'API (`creerOrganisation`, `creerJeton`) : aucune
 * règle n'est dupliquée (identifiant, portées permises au rôle propriétaire, quota, empreinte seule stockée, événement, audit).
 * Le jeton n'est affiché qu'UNE fois, sur un terminal : une sortie redirigée (fichier, tube, journal) est refusée ; il n'est ni
 * écrit, ni journalisé, ni passé en argument. Le compte propriétaire est un compte de service du realm « locataires » (sujet
 * `jeton-initial-<identifiant>`) : la connexion par compte locataire n'existe pas encore (décision D32 du MOA).
 */
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import type pg from 'pg';
import { creerOrganisation } from '../domaine/organisations.js';
import { creerJeton, PORTEES } from '../domaine/jetons-api.js';
import { creerPool, transaction } from '../donnees/base.js';
import { enregistrerEvenement } from '../donnees/evenements.js';

/** Portées minimales de l'espace client (portail : Applications, Sauvegardes, Données). Rien d'administratif. */
export const PORTEES_CLIENT_DEFAUT = [
  'applications:lire',
  'applications:ecrire',
  'taches:lire',
  'domaines:lire',
  'consommation:lire',
  'sauvegardes:restaurer',
  'sauvegardes:telecharger',
] as const;
export const DUREE_DEFAUT_JOURS = 90;
const IDENTIFIANT = /^(?=[a-z0-9-]*[a-z])[a-z0-9](?:[a-z0-9]|-(?!-)){0,61}[a-z0-9]$/;

export interface DemandeClient {
  readonly identifiant: string;
  readonly nom: string;
  readonly portees: readonly string[];
  readonly dureeJours: number;
}

/** Lit « <identifiant> "<nom>" [--portees a,b] [--jours N] » ; erreur claire sinon (rien n'est écrit). */
export function lireArguments(argv: readonly string[]): DemandeClient {
  const [identifiant, nom, ...reste] = argv;
  if (identifiant === undefined || nom === undefined || !IDENTIFIANT.test(identifiant) || identifiant.length < 2)
    throw new Error(
      'usage : creer-client <identifiant en minuscules, 2 à 63 caractères> "<nom du client>" [--portees a,b] [--jours N]',
    );
  if (nom.length < 2 || nom.length > 200) throw new Error('nom : 2 à 200 caractères');
  let portees: readonly string[] = PORTEES_CLIENT_DEFAUT;
  let dureeJours = DUREE_DEFAUT_JOURS;
  for (let i = 0; i < reste.length; i += 2) {
    const v = reste[i + 1];
    if (reste[i] === '--portees' && v !== undefined) portees = v.split(',').filter((p) => p !== '');
    else if (reste[i] === '--jours' && v !== undefined) dureeJours = Number(v);
    else throw new Error(`argument inconnu ou sans valeur : ${reste[i] ?? ''}`);
  }
  for (const p of portees)
    if (!(PORTEES as readonly string[]).includes(p)) throw new Error(`portée inconnue : ${p.slice(0, 64)}`);
  if (!Number.isInteger(dureeJours) || dureeJours < 1 || dureeJours > 366)
    throw new Error('--jours : entier de 1 à 366');
  return { identifiant, nom, portees, dureeJours };
}

/** Une seule transaction : tout ou rien (une organisation sans jeton ne reste pas). */
export async function creerClient(
  pool: pg.Pool,
  d: DemandeClient,
): Promise<{ organisationId: string; jetonId: string; jeton: string; expireLe: Date }> {
  return transaction(pool, async (c) => {
    const x = { auteur: 'administrateur:creer-client', correlation: randomBytes(16).toString('hex') };
    const organisationId = await creerOrganisation(c, x, d.identifiant, d.nom);
    const u = await c.query<{ id: string }>(
      "INSERT INTO utilisateurs (sujet_oidc, realm) VALUES ($1, 'locataires') RETURNING id",
      [`jeton-initial-${d.identifiant}`],
    );
    const utilisateurId = u.rows[0]?.id ?? '';
    await enregistrerEvenement(c, {
      agregatType: 'utilisateur',
      agregatId: utilisateurId,
      version: 1,
      type: 'utilisateur.cree',
      donnees: {},
      correlation: x.correlation,
    });
    await c.query("INSERT INTO appartenances (utilisateur_id, organisation_id, role) VALUES ($1, $2, 'proprietaire')", [
      utilisateurId,
      organisationId,
    ]);
    const { jeton, public: p } = await creerJeton(c, x, {
      organisationId,
      creePar: utilisateurId,
      nom: 'accès au portail',
      portees: d.portees,
      dureeJours: d.dureeJours,
    });
    return { organisationId, jetonId: p.id, jeton, expireLe: p.expireLe };
  });
}

export async function lancer(
  env: Readonly<Record<string, string | undefined>>,
  argv: readonly string[],
  terminal: boolean,
  ecrire: (t: string) => void,
): Promise<void> {
  // Une sortie redirigée (fichier, journal, tube) garderait le jeton : refus AVANT toute écriture en base.
  if (!terminal) throw new Error('la création du jeton exige un terminal interactif (sortie non redirigée)');
  const d = lireArguments(argv);
  const url = env['SOUVERAIN_PG_APP'];
  if (url === undefined || url === '') throw new Error("variable d'environnement requise : SOUVERAIN_PG_APP");
  const pool = creerPool(url, { max: 1 });
  try {
    const r = await creerClient(pool, d);
    ecrire(
      [
        '',
        `Client créé : ${d.nom} (identifiant ${d.identifiant}, organisation ${r.organisationId}).`,
        `Jeton d'accès au portail (valable jusqu'au ${r.expireLe.toISOString()}, portées : ${d.portees.join(', ')}).`,
        "Il n'est montré QU'UNE FOIS : recopiez-le maintenant et transmettez-le par un canal sûr (jamais par courriel en clair).",
        '',
        `  Identifiant de l'organisation : ${r.organisationId}`,
        `  Jeton : ${r.jeton}`,
        '',
        `Révocation : POST /api/v1/organizations/${r.organisationId}/api-tokens/${r.jetonId}/actions/revoquer`,
        '',
      ].join('\n'),
    );
  } finally {
    await pool.end();
  }
}

if (process.argv[1] !== undefined && fileURLToPath(import.meta.url) === process.argv[1]) {
  lancer(process.env, process.argv.slice(2), process.stdout.isTTY, (t) => process.stdout.write(t)).catch(
    (e: unknown) => {
      process.stderr.write(`création refusée : ${e instanceof Error ? e.message : String(e)}\n`);
      process.exit(1);
    },
  );
}
