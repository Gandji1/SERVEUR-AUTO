import { appliquer, MACHINES } from '@souverainnet/contracts';
import type { Client } from '../donnees/base.js';
import { ErreurMetier } from './erreurs.js';
import { auditer } from '../donnees/audit.js';
import { enregistrerEvenement } from '../donnees/evenements.js';

export interface Contexte {
  readonly auteur: string;
  readonly correlation: string;
  readonly adresse?: string;
}

/** ADM-13 : l'état, son événement (version 1) et l'audit sont écrits dans la transaction de l'appelant. */
export async function creerOrganisation(
  c: Client,
  x: Contexte,
  identifiant: string,
  nom: string,
  /** Quotas posés dès la création (contrat : schéma Organisation) ; absents : aucun quota propre (valeurs du moteur). */
  quotas?: Readonly<Record<string, number>>,
): Promise<string> {
  const r = await c
    .query<{ id: string; version: string }>(
      'INSERT INTO organisations (identifiant, nom, quotas) VALUES ($1, $2, $3::jsonb) RETURNING id, version',
      [identifiant, nom, JSON.stringify(quotas ?? {})],
    )
    .catch((e: unknown) => {
      if ((e as { constraint?: string }).constraint === 'organisations_identifiant')
        throw new ErreurMetier('ORGANIZATION_IDENTIFIER_TAKEN', 409, `identifiant déjà pris : ${identifiant}`);
      throw e;
    });
  const l = r.rows[0];
  if (!l) throw new Error('organisation non créée');
  await enregistrerEvenement(c, {
    agregatType: 'organisation',
    agregatId: l.id,
    version: Number(l.version),
    type: 'organisation.creee',
    donnees: { identifiant, nom, ...(quotas !== undefined ? { quotas } : {}) },
    correlation: x.correlation,
    organisationId: l.id,
  });
  await auditer(c, {
    auteur: x.auteur,
    action: 'organisation.creer',
    ressource: `organisation/${l.id}`,
    apres: { identifiant, nom, ...(quotas !== undefined ? { quotas } : {}) },
    ...(x.adresse ? { adresse: x.adresse } : {}),
  });
  return l.id;
}

export type EtatOrganisation = 'ACTIVE' | 'SUSPENDUE' | 'SUPPRIMEE';
/** Événement de la machine (contracts/machines/organisation.json) qui mène à l'état visé. */
const EVENEMENT: Readonly<Record<EtatOrganisation, string>> = {
  ACTIVE: 'reactiver',
  SUSPENDUE: 'suspendre',
  SUPPRIMEE: 'supprimer',
};
/** États d'application qui ne retiennent plus rien : la suppression de l'organisation peut les laisser derrière. */
const ETATS_APPLICATION_SOLDES = ['SUPPRIMEE', 'RETENTION', 'ECHEC', 'BROUILLON'] as const;

/**
 * ADM-08 : suspendre, réactiver ou supprimer (logiquement) une organisation, selon la machine « organisation »
 * (INV-05 : une source de vérité). La version s'incrémente sous verrou de ligne ; l'événement porte cette version ;
 * l'audit garde l'avant et l'après. La suppression suit APP-02 : elle est refusée tant qu'une application n'a pas
 * elle-même été supprimée (nom saisi, sauvegarde finale, rétention) — l'organisation n'efface jamais en bloc.
 * Les effets sur les applications (suspension, restauration) sont ceux de `suspension-locataire.ts`.
 */
export async function changerEtatOrganisation(
  c: Client,
  x: Contexte,
  id: string,
  vers: EtatOrganisation,
): Promise<number> {
  const avant = await c.query<{ etat: EtatOrganisation }>(
    'SELECT etat FROM organisations WHERE id = $1 AND supprime_le IS NULL FOR UPDATE',
    [id],
  );
  const etat = avant.rows[0]?.etat;
  if (etat === undefined) throw new ErreurMetier('ORGANIZATION_NOT_FOUND', 404, 'organisation introuvable');
  const t = appliquer(MACHINES.organisation, etat, EVENEMENT[vers]);
  if (!t.ok || t.etat !== vers)
    throw new ErreurMetier('TRANSITION_FORBIDDEN', 409, `transition interdite ${etat} → ${vers}`);
  if (vers === 'SUPPRIMEE') {
    const restantes = await c.query<{ n: string }>(
      'SELECT count(*) AS n FROM applications WHERE organisation_id = $1 AND NOT (etat = ANY($2::text[]))',
      [id, ETATS_APPLICATION_SOLDES],
    );
    if (Number(restantes.rows[0]?.n) > 0)
      throw new ErreurMetier(
        'ORGANIZATION_HAS_APPLICATIONS',
        409,
        'APP-02 : supprimer d’abord chaque application (saisie du nom, sauvegarde finale, rétention)',
      );
  }
  const r = await c.query<{ version: string }>(
    `UPDATE organisations SET etat = $2, version = version + 1, supprime_le = CASE WHEN $2 = 'SUPPRIMEE' THEN now() END
      WHERE id = $1 RETURNING version`,
    [id, vers],
  );
  const version = Number(r.rows[0]?.version);
  await enregistrerEvenement(c, {
    agregatType: 'organisation',
    agregatId: id,
    version,
    type: `organisation.${vers.toLowerCase()}`,
    donnees: { avant: etat, apres: vers },
    correlation: x.correlation,
    organisationId: id,
  });
  await auditer(c, {
    auteur: x.auteur,
    action: `organisation.${vers.toLowerCase()}`,
    ressource: `organisation/${id}`,
    avant: { etat },
    apres: { etat: vers },
    ...(x.adresse ? { adresse: x.adresse } : {}),
  });
  return version;
}
