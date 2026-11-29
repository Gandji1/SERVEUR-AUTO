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
export async function creerOrganisation(c: Client, x: Contexte, identifiant: string, nom: string): Promise<string> {
  const r = await c
    .query<{ id: string; version: string }>(
      'INSERT INTO organisations (identifiant, nom) VALUES ($1, $2) RETURNING id, version',
      [identifiant, nom],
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
    donnees: { identifiant, nom },
    correlation: x.correlation,
    organisationId: l.id,
  });
  await auditer(c, {
    auteur: x.auteur,
    action: 'organisation.creer',
    ressource: `organisation/${l.id}`,
    apres: { identifiant, nom },
    ...(x.adresse ? { adresse: x.adresse } : {}),
  });
  return l.id;
}

export type EtatOrganisation = 'ACTIVE' | 'SUSPENDUE' | 'SUPPRIMEE';
const TRANSITIONS: Readonly<Record<EtatOrganisation, readonly EtatOrganisation[]>> = {
  ACTIVE: ['SUSPENDUE', 'SUPPRIMEE'],
  SUSPENDUE: ['ACTIVE', 'SUPPRIMEE'],
  SUPPRIMEE: [],
};

/**
 * ADM-08 : suspendre, réactiver ou supprimer (logiquement) une organisation. La version s'incrémente sous
 * verrou de ligne ; l'événement porte cette version ; l'audit garde l'avant et l'après.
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
  if (!TRANSITIONS[etat].includes(vers))
    throw new ErreurMetier('TRANSITION_FORBIDDEN', 409, `transition interdite ${etat} → ${vers}`);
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
