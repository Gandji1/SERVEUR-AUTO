/**
 * SEC-10 — dérogations du pare-feu applicatif : demande par un compte authentifié de la plateforme, approbation par UN
 * AUTRE compte (droit `derogation.approuver`, super_administrateur, condition `approbation_distincte` de
 * contracts/droits.yaml). L'identité est celle de la requête authentifiée (`utilisateurId` du principal, comme l'`auteur`
 * de l'audit) ; la base (migration 0040) la contrôle encore : compte actif de la plateforme, rôle, distinction, plafond de
 * durée, date posée par la base. Le niveau et la durée de la dérogation sont ceux de la demande, copiés par la base : ni
 * le demandeur ni l'approbateur ne les choisissent au moment d'approuver.
 *
 * Le droit est contrôlé par la route (décorateur `Plateforme('derogation.approuver', ['approbation_distincte'])`),
 * avant l'appel ; aucune route HTTP n'est encore branchée (hors périmètre de T2-05).
 */
import { auditer } from '../donnees/audit.js';
import type { Client } from '../donnees/base.js';
import type { Contexte } from './organisations.js';

export interface DemandeDerogation {
  readonly routeId: string;
  readonly niveauBloquantMax: number;
  readonly dureeSecondes: number;
  readonly motif: string;
}

export type ContexteCompte = Contexte & { readonly utilisateurId: string };

export async function demanderDerogation(c: Client, x: ContexteCompte, d: DemandeDerogation): Promise<string> {
  const r = await c.query<{ id: string }>(
    `INSERT INTO demandes_derogation (route_id, demandeur_id, niveau_bloquant_max, duree_secondes, motif)
     VALUES ($1, $2, $3, $4, $5) RETURNING id`,
    [d.routeId, x.utilisateurId, d.niveauBloquantMax, d.dureeSecondes, d.motif],
  );
  const id = r.rows[0]?.id ?? '';
  await auditer(c, {
    auteur: x.auteur,
    action: 'derogation.demande',
    ressource: `derogation-demande/${id}`,
    apres: { route: d.routeId, niveau: d.niveauBloquantMax, dureeSecondes: d.dureeSecondes },
    ...(x.adresse !== undefined ? { adresse: x.adresse } : {}),
  });
  return id;
}

/** Approuve la demande au nom du compte authentifié ; rend l'identifiant de la dérogation créée. */
export async function approuverDerogation(c: Client, x: ContexteCompte, demandeId: string): Promise<string> {
  const r = await c.query<{ id: string }>('SELECT approuver_derogation($1, $2) AS id', [demandeId, x.utilisateurId]);
  const id = r.rows[0]?.id ?? '';
  await auditer(c, {
    auteur: x.auteur,
    action: 'derogation.approuvee',
    ressource: `derogation/${id}`,
    apres: { demande: demandeId },
    ...(x.adresse !== undefined ? { adresse: x.adresse } : {}),
  });
  return id;
}
