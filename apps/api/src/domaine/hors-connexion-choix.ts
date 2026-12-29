/**
 * Choix « hors connexion » au déploiement (APP-17, CLI-30) : le côté serveur de la table unique de
 * contracts/src/hors-connexion-choix.ts. Fusionne le choix EXPLICITE dans le manifeste (il prime sur ce qui est écrit
 * dans souverain.yaml), le valide avec le schéma existant, journalise l'avant et l'après (ADM-06).
 */
import {
  choixDeLOffline,
  fusionnerChoixDansManifeste,
  validerChoix,
  validerManifeste,
  type BlocOffline,
  type ChoixHorsConnexion,
  type Manifeste,
} from '@souverainnet/contracts';
import { auditer } from '../donnees/audit.js';
import type { Client } from '../donnees/base.js';
import { enregistrerEvenement } from '../donnees/evenements.js';
import { ErreurMetier } from './erreurs.js';
import type { Contexte } from './organisations.js';

interface ContexteSchema {
  readonly quotas: {
    readonly memoireOctets: number;
    readonly processeurMillicoeurs: number;
    readonly disqueOctets: number;
  };
  readonly registreInterne: string;
}

/** Lit le choix reçu (400 sinon). */
export function lireChoix(brut: unknown): ChoixHorsConnexion {
  const v = validerChoix(brut);
  if (!v.ok) throw new ErreurMetier(v.code, v.statut, v.message);
  return v.valeur;
}

/**
 * Manifeste + choix → manifeste avec `spec.offline` ; seules les erreurs du bloc `offline` sont jugées ici (le reste du
 * manifeste a déjà sa propre validation, ou l'a eue au dépôt).
 */
export function manifesteAvecChoix(document: unknown, choixBrut: unknown, contexte: ContexteSchema): unknown {
  const choix = lireChoix(choixBrut);
  if (typeof document !== 'object' || document === null || typeof (document as { spec?: unknown }).spec !== 'object')
    throw new ErreurMetier('MANIFEST_INVALID', 422, 'APP-04 : manifeste refusé (spec attendu)');
  const r = fusionnerChoixDansManifeste(document as { spec: Record<string, unknown> }, choix);
  if (!r.ok) throw new ErreurMetier(r.code, r.statut, r.message);
  const erreurs = validerManifeste(r.valeur, contexte).filter((e) => e.chemin.startsWith('/spec/offline'));
  if (erreurs.length > 0)
    throw new ErreurMetier(
      'MANIFEST_INVALID',
      422,
      'APP-17 : bloc hors connexion refusé',
      erreurs.map((e) => ({ chemin: e.chemin, code: e.code, message: e.message })),
    );
  return r.valeur;
}

export const choixDuManifeste = (m: Manifeste | { spec?: unknown }): ChoixHorsConnexion =>
  choixDeLOffline((m.spec as { offline?: BlocOffline } | undefined)?.offline);

/** Applique le choix à une application existante (manifeste mis à jour sous verrou, audit avant/après). */
export async function appliquerChoixApplication(
  c: Client,
  x: Contexte,
  contexte: ContexteSchema,
  organisationId: string,
  applicationId: string,
  choixBrut: unknown,
): Promise<{ avant: ChoixHorsConnexion; apres: ChoixHorsConnexion; classe: string; identifiant: string }> {
  const r = await c.query<{ manifeste: Manifeste; classe: string; identifiant_technique: string }>(
    'SELECT manifeste, classe, identifiant_technique FROM applications WHERE id = $1 AND organisation_id = $2 FOR UPDATE',
    [applicationId, organisationId],
  );
  const l = r.rows[0];
  if (l === undefined) throw new ErreurMetier('APPLICATION_NOT_FOUND', 404, 'application introuvable');
  const nouveau = manifesteAvecChoix(l.manifeste, choixBrut, contexte) as Manifeste;
  // ADM-13 : toute modification de l'application incrémente sa version et écrit son événement dans la même transaction.
  const u = await c.query<{ version: string }>(
    'UPDATE applications SET manifeste = $2, version = version + 1, maj_le = now() WHERE id = $1 RETURNING version',
    [applicationId, JSON.stringify(nouveau)],
  );
  const avant = choixDuManifeste(l.manifeste);
  const apres = choixDuManifeste(nouveau);
  await enregistrerEvenement(c, {
    agregatType: 'application',
    agregatId: applicationId,
    version: Number(u.rows[0]?.version),
    type: 'application.hors_connexion_modifiee',
    donnees: { avant: avant.mode, apres: apres.mode },
    correlation: x.correlation,
    organisationId,
  });
  await auditer(c, {
    auteur: x.auteur,
    action: 'application.hors_connexion_modifie',
    ressource: `application/${applicationId}`,
    avant,
    apres,
    ...(x.adresse !== undefined ? { adresse: x.adresse } : {}),
  });
  return { avant, apres, classe: l.classe, identifiant: l.identifiant_technique };
}
