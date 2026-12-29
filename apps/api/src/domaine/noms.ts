import { BlockList, isIP } from 'node:net';
import type pg from 'pg';
import { adresseAdmise, type PolitiqueSortie } from '../http/sortie.js';
import type { Client } from '../donnees/base.js';
import { ErreurMetier } from './erreurs.js';
import { auditer } from '../donnees/audit.js';
import { enregistrerEvenement } from '../donnees/evenements.js';
import {
  appliquer,
  controlerEtiquette,
  autoriser,
  controlerEtiquetteTrompeuse,
  etiquettesProches,
  MACHINES,
  MESSAGES_REFUS_TROMPEUR,
  nomsNotoiresContenus,
  normaliserEtiquette,
  replierConfusions,
  type CategorieNotoire,
  type Role,
} from '@souverainnet/contracts';
import { extensionAlignee } from './extensions.js';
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

/**
 * Gardes nommées par contracts/machines/nom.json. `aucune_tache_active` : une réservation qui expire ne libère pas
 * un nom sur lequel une tâche (création de site, etc.) est encore en file, en cours ou en compensation.
 */
const GARDES: Readonly<Record<string, (c: Client, n: Nom) => Promise<boolean>>> = {
  aucune_tache_active: async (c, n) =>
    (
      await c.query(
        "SELECT 1 FROM taches WHERE ressource_id = $1 AND etat IN ('EN_FILE', 'EN_COURS', 'COMPENSATION') LIMIT 1",
        [n.id],
      )
    ).rowCount === 0,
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
export async function disponible(c: Client, saisie: string, extensionId: string): Promise<boolean> {
  const etiquette = normaliserEtiquette(saisie) ?? saisie; // casse insensible (§9.2) ; une saisie invalide n'existe pas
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
export async function reserver(
  c: Client,
  x: Contexte,
  etiquette: string,
  extensionId: string,
  options: { readonly alerter?: (signal: SignalHameconnage) => void } = {},
): Promise<Nom> {
  // TDR §9.2 / E-21 §1 : casse insensible, stockage en minuscules. Les octets sont contrôlés AVANT la conversion
  // (aucune majuscule Unicode ne devient une lettre ASCII) ; tout le reste de la fonction travaille sur la forme stockée.
  const saisie = etiquette;
  etiquette = normaliserEtiquette(saisie) ?? saisie;
  // TDR §9.2 / E-21 §1 : les réservés viennent de la table administrable (toutes extensions, ou celle-ci).
  const reserves = new Set(
    (
      await c.query<{ etiquette: string }>(
        'SELECT etiquette FROM noms_reserves WHERE extension_id IS NULL OR extension_id = $1',
        [extensionId],
      )
    ).rows.map((l) => l.etiquette),
  );
  const refus = controlerEtiquette(etiquette, reserves);
  if (refus !== null) throw new ErreurMetier('LABEL_INVALID', 422, `étiquette refusée : ${refus}`);
  const alignee = await extensionAlignee(c, extensionId);
  const notoires = alignee ? await listerNotoires(c) : [];
  if (alignee) {
    // DNS-18 (a), E-21 §2 : refus motivé ; la voie de recours est la procédure de litige de la charte (JUR-01).
    const t = controlerEtiquetteTrompeuse(etiquette, notoires);
    if (t !== null)
      throw new ErreurMetier(
        'LABEL_DECEPTIVE',
        422,
        `étiquette refusée : ${MESSAGES_REFUS_TROMPEUR[t.refus]} (${t.notoire})`,
      );
  }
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
  if (alignee) await signalerProches(c, x, n, notoires, options.alerter);
  return n;
}

/** Signal de surveillance DNS-18 (c)/(d) : à examiner par le support, jamais un refus. */
export interface SignalHameconnage {
  readonly type: 'nom.proche_signale' | 'nom.notoire_inclus';
  readonly nomId: string;
  readonly etiquette: string;
  /** Noms proches (`etiquette` ou `etiquette.extension` pour une autre extension) ou noms notoires contenus. */
  readonly cibles: readonly string[];
}

export async function listerNotoires(c: Client | pg.Pool): Promise<string[]> {
  return (await c.query<{ nom: string }>('SELECT nom FROM noms_notoires ORDER BY nom')).rows.map((l) => l.nom);
}

/**
 * DNS-18 (c)/(d) : surveillance. (1) Étiquettes proches ou confusables avec un nom DÉJÀ enregistré, dans TOUTES les
 * extensions (imiter un `.bni` en `.nete` est le cas visé), sur les formes normalisées (sans tirets, confusions
 * repliées). (2) Noms notoires CONTENUS dans l'étiquette (`paypal-connexion`) : non refusés, car DNS-18 (a) ne
 * refuse que l'identique et l'écart d'une lettre. Une ligne d'audit par signal, et l'alerte si l'appelant en fournit une
 * (même schéma que recontrolerExtensions). La file d'examen et l'annuaire (SVC-01) relèvent de T5-02 (E-07 §5).
 */
async function signalerProches(
  c: Client,
  x: Contexte,
  n: Nom,
  notoires: readonly string[],
  alerter?: (signal: SignalHameconnage) => void,
): Promise<void> {
  const plat = n.etiquette.replaceAll('-', '');
  const repli = replierConfusions(n.etiquette);
  // Pré-filtre SQL sur les longueurs NORMALISÉES (la distance d'édition ≤ 1 borne l'écart de longueur à 1) :
  // ni les tirets ni rn/vv n'écartent plus un voisin.
  const r = await c.query<{ etiquette: string; extension_id: string; extension: string }>(
    `SELECT no.etiquette, no.extension_id, e.nom AS extension
       FROM noms no JOIN extensions e ON e.id = no.extension_id
      WHERE no.etat <> 'DISPONIBLE' AND no.id <> $1
        AND (abs(length(replace(no.etiquette, '-', '')) - $2::int) <= 1
          OR abs(length(translate(replace(replace(replace(no.etiquette, '-', ''), 'rn', 'm'), 'vv', 'w'), '01i', 'oll'))
                 - $3::int) <= 1)`,
    [n.id, plat.length, repli.length],
  );
  const proches = new Set(
    etiquettesProches(n.etiquette, new Set(r.rows.map((l) => l.etiquette)), { inclureIdentique: true }),
  );
  const cibles = r.rows
    .filter((l) => proches.has(l.etiquette))
    .map((l) => (l.extension_id === n.extension_id ? l.etiquette : `${l.etiquette}.${l.extension}`))
    .sort();
  const signaux: SignalHameconnage[] = [];
  if (cibles.length > 0) signaux.push({ type: 'nom.proche_signale', nomId: n.id, etiquette: n.etiquette, cibles });
  const contenus = nomsNotoiresContenus(n.etiquette, notoires);
  if (contenus.length > 0)
    signaux.push({ type: 'nom.notoire_inclus', nomId: n.id, etiquette: n.etiquette, cibles: contenus });
  for (const sg of signaux) {
    await auditer(c, {
      auteur: x.auteur,
      action: sg.type,
      ressource: `nom/${n.id}`,
      apres: { etiquette: n.etiquette, [sg.type === 'nom.proche_signale' ? 'proches' : 'notoires']: sg.cibles },
      ...(x.adresse ? { adresse: x.adresse } : {}),
    });
    alerter?.(sg);
  }
}

/** Droit d'administrer les listes (réservés, notoires) : `extension.gerer` de contracts/droits.yaml (super-administrateur). */
function exigerDroit(roles: readonly Role[], action: string): void {
  const d = autoriser(
    roles.map((role) => ({ role, organisationId: null })),
    action,
    { organisationId: null },
  );
  if (!d.permis || d.conditions.length > 0) throw new ErreurMetier('FORBIDDEN', 403, `droit requis : ${action}`);
}

/** TDR §9.2 : ajoute un nom réservé (`extensionId` null : toutes les extensions). Effet immédiat sur `reserver`. */
export async function ajouterNomReserve(
  c: Client,
  x: Contexte,
  roles: readonly Role[],
  etiquette: string,
  extensionId: string | null,
  motif: string,
): Promise<void> {
  exigerDroit(roles, 'extension.gerer');
  const e = etiquette.startsWith('_') ? etiquette.slice(1) : etiquette;
  if (controlerEtiquette(e) !== null || motif.trim().length < 5)
    throw new ErreurMetier('RESERVED_INVALID', 422, 'étiquette réservée invalide ou motif absent');
  await c.query(
    `INSERT INTO noms_reserves (etiquette, extension_id, ajoute_par, motif) VALUES ($1, $2, $3, $4)
     ON CONFLICT DO NOTHING`,
    [etiquette, extensionId, x.auteur, motif],
  );
  await auditer(c, {
    auteur: x.auteur,
    action: 'nom.reserve_ajoute',
    ressource: `reserve/${etiquette}`,
    apres: { extensionId, motif },
    ...(x.adresse ? { adresse: x.adresse } : {}),
  });
}

/** DNS-18 (a) : ajoute un nom notoire à la liste administrable. Effet immédiat sur `reserver`. */
export async function ajouterNomNotoire(
  c: Client,
  x: Contexte,
  roles: readonly Role[],
  nom: string,
  categorie: CategorieNotoire,
): Promise<void> {
  exigerDroit(roles, 'extension.gerer');
  if (controlerEtiquette(nom) !== null) throw new ErreurMetier('NOTORIOUS_INVALID', 422, 'nom notoire invalide');
  await c.query('INSERT INTO noms_notoires (nom, categorie, ajoute_par) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING', [
    nom,
    categorie,
    x.auteur,
  ]);
  await auditer(c, {
    auteur: x.auteur,
    action: 'nom.notoire_ajoute',
    ressource: `notoire/${nom}`,
    apres: { categorie },
    ...(x.adresse ? { adresse: x.adresse } : {}),
  });
}

/** Retrait d'un nom notoire : motif écrit exigé (charte §6.1), tracé à l'audit. */
export async function retirerNomNotoire(
  c: Client,
  x: Contexte,
  roles: readonly Role[],
  nom: string,
  motif: string,
): Promise<void> {
  exigerDroit(roles, 'extension.gerer');
  if (motif.trim().length < 10) throw new ErreurMetier('REASON_REQUIRED', 422, 'le retrait exige un motif écrit');
  await c.query('DELETE FROM noms_notoires WHERE nom = $1', [nom]);
  await auditer(c, {
    auteur: x.auteur,
    action: 'nom.notoire_retire',
    ressource: `notoire/${nom}`,
    apres: { motif },
    ...(x.adresse ? { adresse: x.adresse } : {}),
  });
}

/** Événements qui ramènent un nom en attente de transfert à son état d'avant, sans changer de titulaire. */
const SORTIES_SANS_TRANSFERT: ReadonlySet<string> = new Set([
  'accepter_transfert',
  'refuser_transfert',
  'expirer_transfert',
]);

/** Échéance du nom au moment de la dernière demande de transfert (NULL : demande antérieure à 0028, ou sans). */
async function echeanceAvantTransfert(c: Client, nomId: string): Promise<Date | null> {
  const r = await c.query<{ echeance_origine: Date | null }>(
    'SELECT echeance_origine FROM transferts_noms WHERE nom_id = $1 ORDER BY demande_le DESC, id DESC LIMIT 1',
    [nomId],
  );
  return r.rows[0]?.echeance_origine ?? null;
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
  // Une garde de la machine n'est pas décorative : inconnue, elle refuse (échec fermé) ; connue, elle est évaluée ici.
  const garde = r.transition.garde;
  if (garde !== undefined) {
    const evaluer = GARDES[garde];
    if (evaluer === undefined) throw new Error(`garde de la machine « nom » non implémentée : ${garde}`);
    if (!(await evaluer(c, n)))
      throw new ErreurMetier('GUARD_REFUSED', 409, `transition refusée par la garde « ${garde} »`);
  }
  const effets = r.transition.effets ?? [];
  // E-21 : un nom suspendu SUIT son échéance (la suspension ne l'efface ni ne la prolonge ; la réactivation non plus).
  // Le renouvellement d'un nom en grâce suspendue repousse l'échéance comme celui d'un nom actif.
  const conserve = evenement === 'suspendre' || (n.etat === 'SUSPENDU' && evenement === 'reactiver');
  const parametre = r.etat === 'SUSPENDU' && evenement === 'renouveler' ? 'duree_active' : PARAMETRE_ETAT[r.etat];
  const colonnes: string[] = ['etat = $2', 'version = version + 1'];
  const valeurs: unknown[] = [id, r.etat];
  // DNS-07 : un refus, une expiration ET une acceptation de transfert rendent l'échéance d'ORIGINE (demande de
  // transfert) ; elles ne se transforment pas en renouvellement gratuit d'une durée « active » neuve. E-15 et DNS-07
  // renouvellent certificats et accès (génération), pas la durée du nom : le nouveau titulaire hérite du terme.
  const sortieTransfert = n.etat === 'TRANSFERT_EN_ATTENTE' && SORTIES_SANS_TRANSFERT.has(evenement);
  const origine = sortieTransfert ? await echeanceAvantTransfert(c, id) : null;
  if (origine !== null) {
    valeurs.push(origine);
    colonnes.push(`echeance = $${String(valeurs.length)}`);
  } else if (!conserve) {
    colonnes.push(
      parametre === undefined ? 'echeance = NULL' : `echeance = now() + $${String(valeurs.length + 1)}::interval`,
    );
    if (parametre !== undefined) valeurs.push(await duree(c, parametre));
  }
  if (effets.includes('incrementer_generation')) colonnes.push('generation = generation + 1');
  if (options.titulaireId !== undefined) {
    valeurs.push(options.titulaireId);
    colonnes.push(`titulaire_id = $${String(valeurs.length)}`);
  }
  const u = await c.query<Nom>(`UPDATE noms SET ${colonnes.join(', ')} WHERE id = $1 RETURNING *`, valeurs);
  const apres = u.rows[0];
  if (apres === undefined) throw new Error('nom non mis à jour');
  // Effet « annuler_transfert » de la machine (et expiration du transfert) : la demande en cours est close, sans
  // quoi l'index transfert_un_seul_en_cours (0013) refuserait toute nouvelle demande pour ce nom.
  if (effets.includes('annuler_transfert') || (n.etat === 'TRANSFERT_EN_ATTENTE' && evenement === 'expirer_transfert'))
    await c.query(
      "UPDATE transferts_noms SET etat = 'EXPIRE', tranche_le = now() WHERE nom_id = $1 AND etat = 'DEMANDE'",
      [id],
    );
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
  // D36 (E-15 §3) : un CNAME d'autrui qui vise ce nom suit la résolution du nom POUR SON DÉTENTEUR.
  const detenteurChange = options.titulaireId !== undefined && options.titulaireId !== n.titulaire_id;
  const resolvaitAvant = ETATS_RESOLUS_DETENTEUR.has(n.etat);
  const resoutApres = ETATS_RESOLUS_DETENTEUR.has(r.etat);
  if (detenteurChange) await basculerCnameVers(c, x, apres, 'desactiver', 'CIBLE_DETENTEUR');
  // Nom libéré (fin de quarantaine) ou changement de détenteur : ce qui était désactivé pour l'état du nom le
  // devient pour de bon — le nom repris est un autre contexte, même si le même locataire le reprend.
  if (detenteurChange || r.etat === 'DISPONIBLE') await rendreDefinitif(c, apres);
  if (detenteurChange) return apres;
  if (resolvaitAvant && !resoutApres) await basculerCnameVers(c, x, apres, 'desactiver', 'CIBLE_ETAT');
  else if (!resolvaitAvant && resoutApres) await basculerCnameVers(c, x, apres, 'reactiver', 'CIBLE_ETAT');
  return apres;
}

/**
 * D36 : états où le nom résout pour son détenteur — lus dans la machine (`resolution: oui`), une seule source ;
 * les CNAME d'autrui qui visent le nom restent actifs dans ces états.
 */
const ETATS_RESOLUS_DETENTEUR: ReadonlySet<string> = new Set(
  Object.entries(MACHINES.nom.etats)
    .filter(([, e]) => e['resolution'] === 'oui')
    .map(([nom]) => nom),
);

/** Désignation d'un CNAME visant un nom (ou l'un de ses sous-domaines) : partagée par la bascule et le définitif. */
const VISE_LE_NOM = `(rtrim(lower(e.valeur), '.') = f.fqdn OR right(rtrim(lower(e.valeur), '.'), length(f.fqdn) + 1) = '.' || f.fqdn)`;
const FQDN_DU_NOM = `WITH f AS (SELECT n.etiquette || '.' || x.nom AS fqdn FROM noms n JOIN extensions x ON x.id = n.extension_id
                 WHERE n.id = $1)`;

/**
 * E-15 §3 : un CNAME désactivé pour l'état du nom (CIBLE_ETAT) devient définitif (CIBLE_DETENTEUR) quand le nom
 * est libéré ou change de détenteur ; il ne sera plus jamais réactivé. Le propriétaire a déjà été averti.
 */
async function rendreDefinitif(c: Client, cible: Nom): Promise<void> {
  await c.query(
    `${FQDN_DU_NOM}
     UPDATE enregistrements_dns e SET motif_desactivation = 'CIBLE_DETENTEUR', version = e.version + 1
       FROM f
      WHERE e.type = 'CNAME' AND e.nom_id <> $1 AND e.motif_desactivation = 'CIBLE_ETAT' AND ${VISE_LE_NOM}`,
    [cible.id],
  );
}

/**
 * E-15 §3, D36 : les CNAME d'AUTRES noms qui visent ce nom (ou l'un de ses sous-domaines) sont désactivés —
 * retirés de la zone publiée — ou réactivés ; le propriétaire de chacun est averti par un événement sur son nom.
 * Seul un CNAME désactivé pour CIBLE_ETAT se réactive : un changement de détenteur est définitif.
 */
async function basculerCnameVers(
  c: Client,
  x: Contexte,
  cible: Nom,
  sens: 'desactiver' | 'reactiver',
  motif: 'CIBLE_ETAT' | 'CIBLE_DETENTEUR',
): Promise<void> {
  const d = await c.query<{ nom_id: string; sous_domaine: string; valeur: string }>(
    `${FQDN_DU_NOM}
     UPDATE enregistrements_dns e
        SET desactive_le = CASE WHEN $3 THEN now() END,
            motif_desactivation = CASE WHEN $3 THEN $2 END,
            version = e.version + 1
       FROM f
      WHERE e.type = 'CNAME' AND e.nom_id <> $1
        AND (CASE WHEN $3 THEN e.desactive_le IS NULL ELSE e.motif_desactivation = $2 END)
        AND ${VISE_LE_NOM}
     RETURNING e.nom_id, e.sous_domaine, e.valeur`,
    [cible.id, motif, sens === 'desactiver'],
  );
  const parNom = new Map<string, { sousDomaine: string; valeur: string }[]>();
  for (const l of d.rows)
    parNom.set(l.nom_id, [...(parNom.get(l.nom_id) ?? []), { sousDomaine: l.sous_domaine, valeur: l.valeur }]);
  const type = sens === 'desactiver' ? 'nom.cname_desactive' : 'nom.cname_reactive';
  for (const [nomId, touches] of parNom) {
    const v = await c.query<{ version: string }>(
      'UPDATE noms SET version = version + 1 WHERE id = $1 RETURNING version',
      [nomId],
    );
    await enregistrerEvenement(c, {
      agregatType: 'nom',
      agregatId: nomId,
      version: Number(v.rows[0]?.version),
      type,
      donnees: { motif, cibleId: cible.id, enregistrements: touches },
      correlation: x.correlation,
    });
    await auditer(c, { auteur: x.auteur, action: type, ressource: `nom/${nomId}` });
  }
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
  SUSPENDU: 'echoir',
  GRACE_SUSPENDUE: 'fin_grace',
  RETENTION: 'fin_retention',
  QUARANTAINE: 'fin_quarantaine',
  TRANSFERT_EN_ATTENTE: 'expirer_transfert',
  BLOQUE: 'fin_blocage',
};

export async function avancerEcheances(c: Client, x: Contexte, limite = 500): Promise<number> {
  let faits = 0;
  // Parcours par curseur (échéance, id) : un nom retenu par une garde ne reste jamais en tête de la sélection,
  // donc ne peut pas empêcher les suivants d'avancer, quel que soit leur nombre.
  let curseur: { echeance: Date; id: string } | undefined;
  for (;;) {
    const page = await c.query<{ id: string; etat: string; echeance: Date }>(
      `SELECT id, etat, echeance FROM noms
        WHERE echeance IS NOT NULL AND echeance <= now()
          AND ($2::timestamptz IS NULL OR (echeance, id) > ($2, $3::uuid))
        ORDER BY echeance, id LIMIT $1`,
      [limite, curseur?.echeance ?? null, curseur?.id ?? null],
    );
    for (const n of page.rows) {
      curseur = { echeance: n.echeance, id: n.id };
      const evenement = SUITE_ECHEANCE[n.etat];
      if (evenement === undefined) continue;
      try {
        await changerNom(c, x, n.id, evenement);
      } catch (e) {
        // Une garde de la machine retient ce nom (ex. tâche encore active) : revu au cycle suivant.
        if (e instanceof ErreurMetier && e.code === 'GUARD_REFUSED') continue;
        throw e;
      }
      faits += 1;
    }
    if (page.rows.length < limite) return faits;
  }
}

/* ------------------------------------------------------------------------------------------------------
 * Sous-domaines et enregistrements (DNS-08, DNS-09, DNS-10), transferts (DNS-07), extensions (DNS-01).
 * ---------------------------------------------------------------------------------------------------- */

export type TypeEnregistrement = 'A' | 'AAAA' | 'CNAME' | 'MX' | 'TXT';

export interface Enregistrement {
  readonly id: string;
  readonly nom_id: string;
  readonly sous_domaine: string;
  readonly type: TypeEnregistrement;
  readonly valeur: string;
  readonly priorite: number | null;
  readonly ttl: number;
}

/** Types que la plateforme gère elle-même : un locataire ne les écrit jamais (DNS-08). */
export const TYPES_PLATEFORME = ['SOA', 'NS'] as const;

/**
 * DNS-09 : un locataire n'écrit que sous SES noms. Le titulaire attendu est comparé à celui du nom, sous
 * verrou EXCLUSIF : un transfert concurrent ne peut pas glisser entre le contrôle et l'écriture, et deux
 * écritures sur un même nom se suivent (E-21 §4) — un verrou partagé les laissait s'interbloquer à la mise à
 * jour de la version, et produire deux événements de même version.
 */
async function nomDuTitulaire(c: Client, nomId: string, titulaireId: string): Promise<Nom> {
  const n = (await c.query<Nom>('SELECT * FROM noms WHERE id = $1 FOR UPDATE', [nomId])).rows[0];
  if (n === undefined) throw new ErreurMetier('NAME_NOT_FOUND', 404, 'nom introuvable');
  if (n.titulaire_id !== titulaireId)
    throw new ErreurMetier('NAME_NOT_OWNED', 403, 'ce nom n’appartient pas à ce locataire');
  return n;
}

/**
 * E-14 §2 : un A/AAAA libre n'est accepté que vers les plages publiques DÉCLARÉES du MOA (table administrée,
 * configuration du déploiement), et jamais vers une plage réservée (RFC 6890) ni interne (grappe, gestion,
 * stockage). Les plages refusées sont celles du proxy de sortie (http/sortie.ts) : une seule source.
 */
export interface PlagesEnregistrements {
  readonly publiquesMoa: readonly string[];
  readonly refus: PolitiqueSortie;
}

export function adresseEnregistrementAdmise(valeur: string, p: PlagesEnregistrements): boolean {
  const famille = isIP(valeur);
  if (famille === 0 || !adresseAdmise(valeur, p.refus)) return false;
  const admises = new BlockList();
  for (const plage of p.publiquesMoa) {
    const [base, taille] = plage.split('/');
    const f = isIP(base ?? '');
    if (f === 0 || taille === undefined) throw new Error(`plage publique invalide : ${plage}`);
    admises.addSubnet(base ?? '', Number(taille), f === 4 ? 'ipv4' : 'ipv6');
  }
  return admises.check(valeur, famille === 4 ? 'ipv4' : 'ipv6');
}

/**
 * Écrit un enregistrement. Les contrôles qui portent sur plusieurs lignes (exclusivité du CNAME, boucles,
 * quota — E-21 §4) sont faits par la base dans un déclencheur, sous verrou consultatif (migrations 0013, 0020,
 * 0021) : ils tiennent aussi contre une écriture qui contournerait ce code. Les PLAGES d'adresses A/AAAA
 * (E-14 §2) ne sont PAS contrôlées en base : contrôle applicatif seul (ci-dessous), choix d'en-tête de 0021 ;
 * la base ne refuse que la forme invalide et l'apex.
 */
export async function ajouterEnregistrement(
  c: Client,
  x: Contexte,
  titulaireId: string,
  e: {
    readonly nomId: string;
    readonly sousDomaine?: string;
    readonly type: TypeEnregistrement;
    readonly valeur: string;
    readonly priorite?: number;
    readonly ttl?: number;
  },
  plages: PlagesEnregistrements,
  options: { readonly alerter?: (signal: SignalHameconnage) => void } = {},
): Promise<Enregistrement> {
  if ((TYPES_PLATEFORME as readonly string[]).includes(e.type))
    throw new ErreurMetier('RECORD_TYPE_RESERVED', 422, `${e.type} est géré par la plateforme (DNS-08)`);
  if ((e.type === 'A' || e.type === 'AAAA') && !adresseEnregistrementAdmise(e.valeur, plages))
    throw new ErreurMetier(
      'RECORD_INVALID',
      422,
      'enregistrement refusé : adresse hors des plages publiques déclarées du MOA, ou réservée/interne (E-14)',
    );
  const n = await nomDuTitulaire(c, e.nomId, titulaireId);
  // DNS-18 (a)/(c) : sous une extension alignée, CHAQUE étiquette du sous-domaine passe le même contrôle que le nom
  // (`paypal.com.nete`, `www.paypal.com.nete`, `google.com.nete` imitent un service tiers).
  const notoiresSousDomaine = await controlerSousDomaineAligne(c, n, e.sousDomaine ?? '');
  const r = await c
    .query<Enregistrement>(
      `INSERT INTO enregistrements_dns (nom_id, sous_domaine, type, valeur, priorite, ttl)
         VALUES ($1, $2, $3, $4, $5, coalesce($6, 300)) RETURNING *`,
      [e.nomId, e.sousDomaine ?? '', e.type, e.valeur, e.priorite ?? null, e.ttl ?? null],
    )
    .catch((err: unknown) => {
      const { code, constraint, message } = err as { code?: string; constraint?: string; message?: string };
      // Les refus de DNS-09 sont des erreurs métier, pas des pannes : l'appelant doit pouvoir les montrer.
      if (code === '23514' || code === '23505' || code === '23000')
        throw new ErreurMetier('RECORD_INVALID', 422, `enregistrement refusé : ${constraint ?? message ?? code}`);
      throw err;
    });
  const l = r.rows[0];
  if (l === undefined) throw new Error('enregistrement non écrit');
  await enregistrerEvenement(c, {
    agregatType: 'nom',
    agregatId: n.id,
    version: Number(n.version) + 1,
    type: 'nom.enregistrement_ajoute',
    donnees: { type: e.type, sousDomaine: e.sousDomaine ?? '' },
    correlation: x.correlation,
  });
  await c.query('UPDATE noms SET version = version + 1 WHERE id = $1', [n.id]);
  await auditer(c, { auteur: x.auteur, action: 'nom.enregistrement_ajoute', ressource: `nom/${n.id}` });
  if (notoiresSousDomaine.length > 0) {
    // DNS-18 (c) : un nom notoire CONTENU dans une étiquette (`paypal-ci`) n'est pas refusé, il est signalé à l'examen.
    const sg: SignalHameconnage = {
      type: 'nom.notoire_inclus',
      nomId: n.id,
      etiquette: e.sousDomaine ?? '',
      cibles: notoiresSousDomaine,
    };
    await auditer(c, {
      auteur: x.auteur,
      action: sg.type,
      ressource: `nom/${n.id}`,
      apres: { sousDomaine: sg.etiquette, notoires: sg.cibles },
      ...(x.adresse ? { adresse: x.adresse } : {}),
    });
    options.alerter?.(sg);
  }
  return l;
}

/**
 * DNS-18 (a)/(c) sur les sous-domaines : sous une extension alignée, chaque étiquette du sous-domaine est refusée si
 * elle est notoire, proche, confusable ou égale à une extension imitée. Rend les noms notoires CONTENUS (signal, pas
 * refus). Hors extension alignée : rien à contrôler. Contrôle applicatif seul (la distance d'édition n'est pas en base).
 */
async function controlerSousDomaineAligne(c: Client, n: Nom, sousDomaine: string): Promise<string[]> {
  if (sousDomaine === '' || !(await extensionAlignee(c, n.extension_id))) return [];
  const notoires = await listerNotoires(c);
  const contenus = new Set<string>();
  const etiquettes = sousDomaine.split('.').map((brute) => ({
    brute,
    label: brute.replaceAll('_', '-').replace(/^-+/, ''),
  }));
  for (const { brute, label } of etiquettes) {
    const t = controlerEtiquetteTrompeuse(label, notoires);
    if (t !== null)
      throw new ErreurMetier(
        'LABEL_DECEPTIVE',
        422,
        `sous-domaine refusé : ${brute} — ${MESSAGES_REFUS_TROMPEUR[t.refus]} (${t.notoire})`,
      );
    for (const k of nomsNotoiresContenus(label, notoires)) contenus.add(k);
  }
  // DNS-18 (d) : même grammaire qu'au second niveau (E-21 §1 : 2 à 63 caractères, ni « -- », une lettre au moins),
  // sans quoi `xn--pypal-4ve`, `a--b` ou `x` passeraient en sous-domaine alors que le nom de second niveau est refusé.
  // Homographes punycode : tout `xn--` est refusé (peut restreindre des IDN légitimes : à valider par le MOA,
  // docs/suivi/coordination.md).
  for (const { brute, label } of etiquettes) {
    if (brute.toLowerCase().startsWith('xn--'))
      throw new ErreurMetier('LABEL_INVALID', 422, `sous-domaine refusé : ${brute} — étiquette punycode (xn--)`);
    const refus = controlerEtiquette(label);
    if (refus !== null) throw new ErreurMetier('LABEL_INVALID', 422, `sous-domaine refusé : ${brute} — ${refus}`);
  }
  return [...contenus].sort();
}

/**
 * DNS-07 : demande de transfert. L'accord des deux parties est exigé — la demande ne transfère rien, elle
 * met le nom en attente ; seule l'acceptation par la partie receveuse attribue le nom et change sa
 * génération, ce qui renouvelle certificats et accès (E-15).
 */
export async function demanderTransfert(
  c: Client,
  x: Contexte,
  nomId: string,
  deTitulaireId: string,
  versTitulaireId: string,
): Promise<string> {
  const n = await nomDuTitulaire(c, nomId, deTitulaireId);
  if (deTitulaireId === versTitulaireId)
    throw new ErreurMetier('TRANSFER_SAME_PARTY', 422, 'les deux parties sont identiques');
  await changerNom(c, x, n.id, 'demander_transfert');
  const r = await c
    .query<{ id: string }>(
      `INSERT INTO transferts_noms (nom_id, de_titulaire_id, vers_titulaire_id, echeance_origine)
         VALUES ($1, $2, $3, $4) RETURNING id`,
      [nomId, deTitulaireId, versTitulaireId, n.echeance],
    )
    .catch((e: unknown) => {
      if ((e as { constraint?: string }).constraint === 'transfert_un_seul_en_cours')
        throw new ErreurMetier('TRANSFER_PENDING', 409, 'un transfert est déjà en cours pour ce nom');
      throw e;
    });
  return r.rows[0]?.id ?? '';
}

/**
 * DNS-07 : lit et verrouille le transfert à trancher. Le nom est verrouillé AVANT le transfert (même ordre que
 * changerNom et le réconciliateur : pas d'interblocage), puis : transfert existant, ENCORE en DEMANDE (un transfert
 * clos ne se tranche plus : sinon un tiers « refuserait » un transfert expiré et réécrirait l'historique), partie
 * RECEVEUSE seule, délai non échu (un transfert hors délai non encore traité par avancerEcheances ne s'accepte pas ;
 * il expirera) et nom réellement en attente chez le cédant.
 */
async function transfertATrancher(
  c: Client,
  transfertId: string,
  parTitulaireId: string,
  action: 'accepte' | 'refuse',
): Promise<{ nom_id: string; vers_titulaire_id: string }> {
  const pre = (await c.query<{ nom_id: string }>('SELECT nom_id FROM transferts_noms WHERE id = $1', [transfertId]))
    .rows[0];
  if (pre === undefined) throw new ErreurMetier('TRANSFER_NOT_FOUND', 404, 'transfert introuvable');
  const n = (await c.query<Nom>('SELECT * FROM noms WHERE id = $1 FOR UPDATE', [pre.nom_id])).rows[0];
  const t = (
    await c.query<{ nom_id: string; de_titulaire_id: string; vers_titulaire_id: string; etat: string }>(
      'SELECT nom_id, de_titulaire_id, vers_titulaire_id, etat FROM transferts_noms WHERE id = $1 FOR UPDATE',
      [transfertId],
    )
  ).rows[0];
  if (t === undefined || n === undefined) throw new ErreurMetier('TRANSFER_NOT_FOUND', 404, 'transfert introuvable');
  if (t.etat !== 'DEMANDE') throw new ErreurMetier('TRANSFER_CLOSED', 409, 'transfert déjà tranché');
  if (t.vers_titulaire_id !== parTitulaireId)
    throw new ErreurMetier('TRANSFER_OTHER_PARTY', 403, `seule la partie receveuse ${action} un transfert`);
  if (n.etat !== 'TRANSFERT_EN_ATTENTE' || n.titulaire_id !== t.de_titulaire_id)
    throw new ErreurMetier('TRANSFER_CLOSED', 409, 'le nom n’est pas en attente de ce transfert');
  const hors = await c.query<{ hors: boolean }>(
    'SELECT (echeance IS NULL OR echeance <= now()) AS hors FROM noms WHERE id = $1',
    [n.id],
  );
  if (hors.rows[0]?.hors !== false)
    throw new ErreurMetier('TRANSFER_EXPIRED', 409, 'délai du transfert dépassé : il expire, il ne se tranche plus');
  return t;
}

/** DNS-07 : acceptation par la partie RECEVEUSE, et par elle seule, dans le délai, sur un transfert en cours. */
export async function accepterTransfert(
  c: Client,
  x: Contexte,
  transfertId: string,
  parTitulaireId: string,
): Promise<Nom> {
  const t = await transfertATrancher(c, transfertId, parTitulaireId, 'accepte');
  await c.query("UPDATE transferts_noms SET etat = 'ACCEPTE', tranche_le = now() WHERE id = $1", [transfertId]);
  return changerNom(c, x, t.nom_id, 'accepter_transfert', { titulaireId: t.vers_titulaire_id });
}

/** DNS-07 : refus par la partie receveuse — le nom revient à son titulaire, sans changer de génération. */
export async function refuserTransfert(
  c: Client,
  x: Contexte,
  transfertId: string,
  parTitulaireId: string,
): Promise<Nom> {
  const t = await transfertATrancher(c, transfertId, parTitulaireId, 'refuse');
  await c.query("UPDATE transferts_noms SET etat = 'REFUSE', tranche_le = now() WHERE id = $1", [transfertId]);
  return changerNom(c, x, t.nom_id, 'refuser_transfert');
}

/**
 * DNS-07 : acte d'office du super-administrateur. Sans motif écrit, la base refuse l'acte — ce n'est pas une
 * consigne mais une contrainte. La génération change, donc certificats et accès sont renouvelés.
 */
export async function transfererDOffice(
  c: Client,
  x: Contexte,
  nomId: string,
  versTitulaireId: string,
  motif: string,
  role: string,
): Promise<Nom> {
  if (motif.trim().length < 10)
    throw new ErreurMetier('TRANSFER_REASON_REQUIRED', 422, 'un acte d’office exige un motif écrit');
  const n = (await c.query<Nom>('SELECT * FROM noms WHERE id = $1 FOR UPDATE', [nomId])).rows[0];
  if (n === undefined) throw new ErreurMetier('NAME_NOT_FOUND', 404, 'nom introuvable');
  if (n.titulaire_id === null) throw new ErreurMetier('NAME_NOT_ASSIGNED', 409, 'nom sans titulaire');
  await c
    .query(
      `INSERT INTO transferts_noms (nom_id, de_titulaire_id, vers_titulaire_id, etat, motif, tranche_le)
         VALUES ($1, $2, $3, 'OFFICE', $4, now())`,
      [nomId, n.titulaire_id, versTitulaireId, motif],
    )
    .catch((e: unknown) => {
      if ((e as { constraint?: string }).constraint === 'transfert_office_motive')
        throw new ErreurMetier('TRANSFER_REASON_REQUIRED', 422, 'un acte d’office exige un motif écrit');
      throw e;
    });
  return changerNom(c, x, nomId, 'transferer_d_office', { titulaireId: versTitulaireId, motif, role });
}

/**
 * E-15 §4 (D37) : un nom débloqué reste en REVUE jusqu'à une décision motivée d'un super-administrateur, qui le
 * rend à la quarantaine. Le rôle est contrôlé par la machine ; le motif écrit, ici puis par la base
 * (`journal_noms_revue_motivee`).
 */
export async function cloreRevue(c: Client, x: Contexte, nomId: string, motif: string, role: string): Promise<Nom> {
  if (motif.trim().length < 10)
    throw new ErreurMetier('REVIEW_REASON_REQUIRED', 422, 'clore une revue exige une décision motivée');
  return changerNom(c, x, nomId, 'clore_revue', { motif, role }).catch((e: unknown) => {
    if ((e as { constraint?: string }).constraint === 'journal_noms_revue_motivee')
      throw new ErreurMetier('REVIEW_REASON_REQUIRED', 422, 'clore une revue exige une décision motivée');
    throw e;
  });
}

export type SourceSignalement = 'visiteur' | 'page' | 'relais';
export type MotifSignalement = 'IMITATION' | 'BANDEAU_MASQUE' | 'SERVICE_WORKER' | 'SANDBOX' | 'AUTRE';

/**
 * DNS-19, E-07 : enregistre un signalement sur le nom que porte `fqdn` (les deux dernières étiquettes : étiquette +
 * extension, les sous-domaines appartiennent à leur nom). `recu_le` est posé PAR LA BASE à l'enregistrement : aucun
 * appelant ne fournit la date de réception. L'appelant de la source « page » ou « relais » est le relais N0
 * (T4-02, non livré à L2) ; « visiteur » est le formulaire public EXP-02 (T5-02). Un signalement ne suspend rien :
 * seul le support le qualifie (suspendreSurSignalementQualifie).
 */
export async function enregistrerSignalement(
  c: Client,
  x: Contexte,
  fqdn: string,
  source: SourceSignalement,
  motif: MotifSignalement,
  detail?: string,
): Promise<{ readonly id: string; readonly nomId: string; readonly recuLe: Date }> {
  const [etiquette, extension] = fqdn.trim().toLowerCase().replace(/\.$/, '').split('.').slice(-2);
  const n = (
    await c.query<{ id: string }>(
      `SELECT n.id FROM noms n JOIN extensions e ON e.id = n.extension_id
        WHERE n.etiquette = $1 AND e.nom = $2 AND n.etat <> 'DISPONIBLE'`,
      [etiquette ?? '', extension ?? ''],
    )
  ).rows[0];
  if (n === undefined) throw new ErreurMetier('NAME_NOT_FOUND', 404, 'nom introuvable');
  const r = await c.query<{ id: string; recu_le: Date }>(
    'INSERT INTO signalements_noms (nom_id, source, motif, detail) VALUES ($1, $2, $3, $4) RETURNING id, recu_le',
    [n.id, source, motif, detail ?? null],
  );
  const l = r.rows[0];
  if (l === undefined) throw new Error('signalement non enregistré');
  await auditer(c, {
    auteur: x.auteur,
    action: 'nom.signalement_recu',
    ressource: `nom/${n.id}`,
    apres: { signalementId: l.id, source, motif },
    ...(x.adresse ? { adresse: x.adresse } : {}),
  });
  return { id: l.id, nomId: n.id, recuLe: l.recu_le };
}

/**
 * DNS-19, E-07 §4 : seul un signalement QUALIFIÉ par le support suspend le nom (jamais un signalement brut : sinon
 * n'importe qui suspendrait un concurrent). Il n'existe ni route HTTP ni file de signalements à L2 (formulaire public
 * EXP-02, T5-02) : le support appelle cette fonction avec ses rôles authentifiés. La décision est motivée et auditée
 * avec le délai écoulé depuis l'ENREGISTREMENT du signalement : la date de réception (`recu_le`) et la mesure du délai
 * viennent de la base, jamais de l'appelant ; `dansLeDelai` dit si les 24 h ont été tenues.
 */
export async function suspendreSurSignalementQualifie(
  c: Client,
  x: Contexte,
  nomId: string,
  roles: readonly Role[],
  signalement: { readonly signalementId: string; readonly motif: string },
): Promise<{ readonly nom: Nom; readonly dansLeDelai: boolean }> {
  // La qualification est l'acte du SUPPORT (E-07 §4) : un booléen fourni par l'appelant ne la crée pas. Le rôle
  // est exigé, le droit `domaine.suspendre` évalué (sa condition revue_24h est tenue ici : délai mesuré et audité).
  const d = autoriser(
    roles.map((role) => ({ role, organisationId: null })),
    'domaine.suspendre',
    { organisationId: null },
  );
  if (!roles.includes('support') || !d.permis || d.conditions.some((k) => k !== 'revue_24h'))
    throw new ErreurMetier(
      'SUPPORT_REQUIRED',
      403,
      'seul le support peut qualifier un signalement et suspendre un nom',
    );
  if (signalement.motif.trim().length < 10)
    throw new ErreurMetier('REPORT_REASON_REQUIRED', 422, 'la suspension exige une décision motivée');
  const s = (
    await c.query<{ recu_le: Date; dans_le_delai: boolean }>(
      `SELECT recu_le, (now() - recu_le <= interval '24 hours') AS dans_le_delai
         FROM signalements_noms WHERE id = $1 AND nom_id = $2`,
      [signalement.signalementId, nomId],
    )
  ).rows[0];
  if (s === undefined) throw new ErreurMetier('REPORT_NOT_FOUND', 404, 'signalement introuvable pour ce nom');
  const nom = await changerNom(c, x, nomId, 'suspendre', { motif: signalement.motif });
  const dansLeDelai = s.dans_le_delai;
  await auditer(c, {
    auteur: x.auteur,
    action: 'nom.suspendu_sur_signalement',
    ressource: `nom/${nomId}`,
    apres: {
      signalementId: signalement.signalementId,
      recuLe: s.recu_le.toISOString(),
      dansLeDelai,
      motif: signalement.motif,
      qualifiePar: x.auteur,
      role: 'support',
    },
    ...(x.adresse ? { adresse: x.adresse } : {}),
  });
  return { nom, dansLeDelai };
}
