import type { Client } from '../donnees/base.js';
import { ErreurMetier } from './erreurs.js';
import { auditer } from '../donnees/audit.js';
import { enregistrerEvenement } from '../donnees/evenements.js';
import { appliquer, controlerEtiquette, MACHINES } from '@souverainnet/contracts';
import type { Contexte } from './organisations.js';

/**
 * Registre des noms (T2-01 : CLU-02, DNS-03 à DNS-06). L'état d'un nom suit contracts/machines/nom.json ;
 * l'unicité est garantie par la base (DNS-03) et la réservation est atomique (DNS-06) : de deux demandes
 * simultanées du même nom, l'une réussit, l'autre reçoit un conflit — aucune lecture préalable ne décide.
 *
 * Les durées viennent de `parametres_registre` (DNS-05), jamais du code. L'écriture n'est possible que dans
 * la région d'écriture (CLU-02) ; ailleurs la base elle-même refuse, le registre y étant une copie.
 */

export interface Nom {
  readonly id: string;
  readonly etiquette: string;
  readonly extension_id: string;
  readonly etat: string;
  readonly titulaire_id: string | null;
  readonly generation: number;
  readonly echeance: Date | null;
  readonly version: string;
}

/** Durée paramétrable du registre, lue à chaque usage : un changement s'applique sans redéploiement. */
async function duree(c: Client, cle: string): Promise<string> {
  const r = await c.query<{ valeur: string }>('SELECT valeur::text AS valeur FROM parametres_registre WHERE cle = $1', [
    cle,
  ]);
  const v = r.rows[0]?.valeur;
  if (v === undefined) throw new Error(`paramètre de registre absent : ${cle}`);
  return v;
}

/** Échéance de l'état d'arrivée, d'après les paramètres ; null pour un état sans durée. */
const PARAMETRE_ETAT: Readonly<Record<string, string>> = {
  RESERVE: 'duree_reservation',
  ACTIF: 'duree_active',
  EXPIRATION_PROCHE: 'duree_expiration_proche',
  GRACE: 'duree_grace',
  GRACE_SUSPENDUE: 'duree_grace',
  RETENTION: 'duree_retention',
  QUARANTAINE: 'duree_quarantaine',
  TRANSFERT_EN_ATTENTE: 'duree_transfert',
  BLOQUE: 'duree_blocage',
};

/** DNS-05 : toute transition est horodatée, attribuée à un auteur et journalisée (journal du nom + audit). */
async function journaliser(
  c: Client,
  x: Contexte,
  n: Nom,
  evenement: string,
  etatApres: string,
  motif?: string,
): Promise<void> {
  await c.query(
    `INSERT INTO journal_noms (nom_id, evenement, etat_avant, etat_apres, auteur, motif)
       VALUES ($1, $2, $3, $4, $5, $6)`,
    [n.id, evenement, n.etat, etatApres, x.auteur, motif ?? null],
  );
  await auditer(c, {
    auteur: x.auteur,
    action: `nom.${evenement}`,
    ressource: `nom/${n.id}`,
    avant: { etat: n.etat },
    apres: { etat: etatApres },
    ...(x.adresse ? { adresse: x.adresse } : {}),
  });
}

/**
 * DNS-04 : disponibilité. Un nom est disponible s'il n'existe pas, ou s'il existe dans un état qui ne le
 * retient pas (DISPONIBLE). La réponse est indicative : seule la réservation tranche (DNS-06).
 */
export async function disponible(c: Client, etiquette: string, extensionId: string): Promise<boolean> {
  const r = await c.query<{ etat: string }>('SELECT etat FROM noms WHERE etiquette = $1 AND extension_id = $2', [
    etiquette,
    extensionId,
  ]);
  const l = r.rows[0];
  return l === undefined || l.etat === 'DISPONIBLE';
}

/**
 * DNS-06 : réservation ATOMIQUE. L'insertion porte la contrainte d'unicité (DNS-03) : deux demandes
 * simultanées produisent un succès et un conflit, sans verrou applicatif ni lecture préalable. Un nom
 * retombé DISPONIBLE est repris par la même instruction.
 */
export async function reserver(c: Client, x: Contexte, etiquette: string, extensionId: string): Promise<Nom> {
  const refus = controlerEtiquette(etiquette);
  if (refus !== null) throw new ErreurMetier('LABEL_INVALID', 422, `étiquette refusée : ${refus}`);
  const r = await c.query<Nom>(
    `INSERT INTO noms (etiquette, extension_id, etat, echeance)
       VALUES ($1, $2, 'RESERVE', now() + $3::interval)
     ON CONFLICT ON CONSTRAINT noms_unicite DO UPDATE
       SET etat = 'RESERVE', echeance = now() + $3::interval, version = noms.version + 1
       WHERE noms.etat = 'DISPONIBLE'
     RETURNING *`,
    [etiquette, extensionId, await duree(c, 'duree_reservation')],
  );
  const n = r.rows[0];
  if (n === undefined) throw new ErreurMetier('NAME_TAKEN', 409, `nom déjà pris : ${etiquette}`);
  await enregistrerEvenement(c, {
    agregatType: 'nom',
    agregatId: n.id,
    version: Number(n.version),
    type: 'nom.reserve',
    donnees: { etiquette, extensionId },
    correlation: x.correlation,
  });
  await journaliser(c, x, { ...n, etat: 'DISPONIBLE' }, 'reserver', 'RESERVE');
  return n;
}

/**
 * Transition d'état d'un nom, selon la machine. Le verrou de ligne sérialise deux transitions concurrentes :
 * la seconde voit l'état d'arrivée de la première et sa transition est refusée si elle n'y est pas admise.
 */
export async function changerNom(
  c: Client,
  x: Contexte,
  id: string,
  evenement: string,
  options: { readonly titulaireId?: string; readonly motif?: string; readonly role?: string } = {},
): Promise<Nom> {
  const n = (await c.query<Nom>('SELECT * FROM noms WHERE id = $1 FOR UPDATE', [id])).rows[0];
  if (n === undefined) throw new ErreurMetier('NAME_NOT_FOUND', 404, 'nom introuvable');
  const r = appliquer(MACHINES.nom, n.etat, evenement);
  if (!r.ok) throw new ErreurMetier('TRANSITION_FORBIDDEN', 409, r.detail);
  // Un rôle exigé par la machine (transfert d'office) n'est pas une formalité : il est contrôlé ici.
  if (r.transition.role !== undefined && r.transition.role !== options.role)
    throw new ErreurMetier('ROLE_REQUIRED', 403, `transition réservée au rôle ${r.transition.role}`);
  const effets = r.transition.effets ?? [];
  const parametre = PARAMETRE_ETAT[r.etat];
  const colonnes: string[] = ['etat = $2', 'version = version + 1'];
  const valeurs: unknown[] = [id, r.etat];
  colonnes.push(
    parametre === undefined ? 'echeance = NULL' : `echeance = now() + $${String(valeurs.length + 1)}::interval`,
  );
  if (parametre !== undefined) valeurs.push(await duree(c, parametre));
  if (effets.includes('incrementer_generation')) colonnes.push('generation = generation + 1');
  if (options.titulaireId !== undefined) {
    valeurs.push(options.titulaireId);
    colonnes.push(`titulaire_id = $${String(valeurs.length)}`);
  }
  const u = await c.query<Nom>(`UPDATE noms SET ${colonnes.join(', ')} WHERE id = $1 RETURNING *`, valeurs);
  const apres = u.rows[0];
  if (apres === undefined) throw new Error('nom non mis à jour');
  await enregistrerEvenement(c, {
    agregatType: 'nom',
    agregatId: id,
    version: Number(apres.version),
    type: `nom.${r.etat.toLowerCase()}`,
    donnees: {
      avant: n.etat,
      apres: r.etat,
      evenement,
      ...(options.motif !== undefined ? { motif: options.motif } : {}),
    },
    correlation: x.correlation,
  });
  await journaliser(c, x, n, evenement, r.etat, options.motif);
  return apres;
}

/** DNS-04 : attribution — le nom passe au titulaire, et sa génération change (E-15). */
export async function attribuer(c: Client, x: Contexte, id: string, titulaireId: string): Promise<Nom> {
  return changerNom(c, x, id, 'attribuer', { titulaireId });
}

/** DNS-04 : renouvellement — l'échéance repart de la durée paramétrée. */
export async function renouveler(c: Client, x: Contexte, id: string): Promise<Nom> {
  return changerNom(c, x, id, 'renouveler');
}

/**
 * Noms dont l'échéance est passée : le réconciliateur les fait avancer d'un état, selon la machine. Aucune
 * suppression : un nom expiré traverse grâce, rétention puis quarantaine avant de redevenir disponible.
 */
const SUITE_ECHEANCE: Readonly<Record<string, string>> = {
  RESERVE: 'expirer_reservation',
  ACTIF: 'approcher_echeance',
  EXPIRATION_PROCHE: 'echoir',
  GRACE: 'fin_grace',
  GRACE_SUSPENDUE: 'fin_grace',
  RETENTION: 'fin_retention',
  QUARANTAINE: 'fin_quarantaine',
  TRANSFERT_EN_ATTENTE: 'expirer_transfert',
  BLOQUE: 'fin_blocage',
};

export async function avancerEcheances(c: Client, x: Contexte, limite = 500): Promise<number> {
  const echus = await c.query<{ id: string; etat: string }>(
    `SELECT id, etat FROM noms WHERE echeance IS NOT NULL AND echeance <= now() ORDER BY echeance LIMIT $1`,
    [limite],
  );
  let faits = 0;
  for (const n of echus.rows) {
    const evenement = SUITE_ECHEANCE[n.etat];
    if (evenement === undefined) continue;
    await changerNom(c, x, n.id, evenement);
    faits += 1;
  }
  return faits;
}
