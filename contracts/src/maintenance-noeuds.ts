/**
 * Retrait, vidange et mises à jour des nœuds (CLU-05, CLU-06, EXP-08 ; TDR §7.2, §7.1 ; erratum E-27). Fonctions
 * pures et séquences sans dépendance : le plan de contrôle, l'outil d'exploitation et les essais de grappe les
 * partagent (INV-05). Seule la `PorteMaintenance` touche une grappe ; l'implémentation par kubectl est dans
 * apps/api/src/infra/maintenance-kubectl.ts.
 */
import { bilanCapacite, type Totaux } from './capacite.js';

export type FamilleReplique = 'postgresql' | 'garage' | 'valkey' | 'mariadb';

/** Un nœud tel que la grappe le montre : membre d'etcd (serveur) ou non, prêt, ordonnançable, capacité utile. */
export interface NoeudGrappe {
  readonly nom: string;
  /** Serveur de contrôle : membre d'etcd (TDR §7.1). */
  readonly serveur: boolean;
  /** Condition Ready du kubelet. */
  readonly pret: boolean;
  /** Ni cordonné ni teinté : accepte de nouvelles charges. */
  readonly planifiable: boolean;
  /** Domaine de panne (zone physique) ; à défaut, le nœud est son propre domaine. */
  readonly domaine?: string;
  /** Étiquettes du nœud (rôle de stockage…) : une réplique ne se reconstruit que sur un nœud qui satisfait son sélecteur. */
  readonly etiquettes?: Readonly<Record<string, string>>;
  readonly memoireUtileOctets: number;
  readonly cpuUtileMillicoeurs: number;
}

/** Une réplique d'un groupe (instance PostgreSQL, nœud Garage, réplique Valkey, nœud Galera). */
export interface Replique {
  readonly famille: FamilleReplique;
  readonly groupe: string;
  /** Nœud qui l'héberge ; null tant que le pod attend un nœud. */
  readonly noeud: string | null;
  readonly saine: boolean;
}

export interface GroupeReplique {
  readonly famille: FamilleReplique;
  readonly groupe: string;
  /** Nombre de répliques voulu (3 pour chaque famille du TDR). */
  readonly souhaitees: number;
  /** Sélecteur de nœuds du groupe (placement par rôle) ; absent : tout nœud éligible. */
  readonly selecteurNoeuds?: Readonly<Record<string, string>>;
}

export interface EtatGrappe {
  readonly noeuds: readonly NoeudGrappe[];
  readonly groupes: readonly GroupeReplique[];
  readonly repliques: readonly Replique[];
  /** Réservations et limites pondérées de la région (CLU-16), pour la capacité de réserve. */
  readonly totaux: Totaux;
}

/** TDR §7.1 : avec n membres etcd, le quorum vaut ⌊n/2⌋ + 1. */
export const quorum = (n: number): number => Math.floor(n / 2) + 1;
/** TDR §7.1 : trois serveurs de contrôle au moins par région. */
export const SERVEURS_MINIMUM = 3;

/**
 * Répliques saines minimales pour que les écritures confirmées restent garanties (INV-04).
 * PostgreSQL (DAT-03, `any 1`, `dataDurability: required`), Garage (DAT-09, mode cohérent) et Galera : la
 * majorité. Valkey : une seule, car le cache est reconstructible (DAT-17) — valeur dérivée de DAT-17, à
 * ratifier par le MOA.
 */
export function ecrituresExigees(famille: FamilleReplique, souhaitees: number): number {
  return famille === 'valkey' ? Math.min(1, souhaitees) : quorum(souhaitees);
}

export type CodeRefusRetrait =
  | 'NOEUD_INCONNU'
  | 'QUORUM_ETCD'
  | 'MINIMUM_SERVEURS'
  | 'REPLIQUES_SOUS_QUORUM'
  | 'REPLICAS_SANS_ACCUEIL'
  | 'RESERVE_INSUFFISANTE';

export interface RefusRetrait {
  readonly code: CodeRefusRetrait;
  readonly detail: string;
}

/**
 * CLU-05 : la vidange (mode `vidange` : le nœud sort de service, puis revient) ou le retrait définitif (mode
 * `retrait`) est refusé s'il viole :
 *  - le quorum d'etcd (E-27 : une maintenance et une panne simultanées doivent rester absorbées) ; le retrait
 *    définitif réduit en plus le nombre de membres et ne laisse jamais moins de trois serveurs ;
 *  - le quorum d'écriture d'un groupe de répliques que le nœud porte ; le retrait définitif exige en plus un
 *    autre nœud libre pour reconstruire chaque réplique (sinon le groupe resterait dégradé pour toujours) ;
 *  - la capacité de réserve : après sortie du nœud, la capacité restante après perte du plus grand domaine
 *    doit rester positive (CLU-17).
 * Renvoie la liste des refus ; vide = permis.
 */
export function evaluerRetrait(etat: EtatGrappe, nom: string, mode: 'vidange' | 'retrait'): RefusRetrait[] {
  const n = etat.noeuds.find((x) => x.nom === nom);
  if (n === undefined) return [{ code: 'NOEUD_INCONNU', detail: `nœud inconnu : ${nom}` }];
  const refus: RefusRetrait[] = [];
  if (n.serveur) {
    const membres = etat.noeuds.filter((x) => x.serveur);
    const taille = mode === 'retrait' ? membres.length - 1 : membres.length;
    const sains = membres.filter((x) => x.nom !== nom && x.pret).length;
    if (mode === 'retrait' && taille < SERVEURS_MINIMUM)
      refus.push({
        code: 'MINIMUM_SERVEURS',
        detail: `retirer ${nom} laisserait ${String(taille)} serveur(s) de contrôle ; ${String(SERVEURS_MINIMUM)} au minimum`,
      });
    if (sains < quorum(taille))
      refus.push({
        code: 'QUORUM_ETCD',
        detail: `${nom} sorti, ${String(sains)} membre(s) etcd sain(s) sur ${String(taille)} ; quorum ${String(quorum(taille))}`,
      });
  }
  for (const g of etat.groupes) {
    const siens = etat.repliques.filter((r) => r.groupe === g.groupe && r.famille === g.famille);
    const surNoeud = siens.filter((r) => r.noeud === nom);
    if (surNoeud.length === 0) continue;
    const sainesApres = siens.filter((r) => r.saine && r.noeud !== null && r.noeud !== nom).length;
    const exigees = ecrituresExigees(g.famille, g.souhaitees);
    if (sainesApres < exigees)
      refus.push({
        code: 'REPLIQUES_SOUS_QUORUM',
        detail: `${g.groupe} (${g.famille}) : ${String(sainesApres)} réplique(s) saine(s) après ${nom}, ${String(exigees)} exigée(s)`,
      });
    if (mode === 'retrait') {
      const occupes = new Set(siens.map((r) => r.noeud));
      const accueil = etat.noeuds.filter(
        (x) =>
          x.nom !== nom &&
          x.pret &&
          x.planifiable &&
          !occupes.has(x.nom) &&
          Object.entries(g.selecteurNoeuds ?? {}).every(([k, v]) => x.etiquettes?.[k] === v),
      );
      if (accueil.length < surNoeud.length)
        refus.push({
          code: 'REPLICAS_SANS_ACCUEIL',
          detail: `${g.groupe} (${g.famille}) : aucun autre nœud libre pour reconstruire la réplique de ${nom}`,
        });
    }
  }
  const apres = etat.noeuds.map((x) => ({
    id: x.nom,
    etat: x.nom !== nom && x.pret && x.planifiable ? 'ACTIF' : 'HORS_SERVICE',
    ...(x.domaine !== undefined ? { domaine: x.domaine } : {}),
    memoireUtileOctets: x.memoireUtileOctets,
    cpuUtileMillicoeurs: x.cpuUtileMillicoeurs,
  }));
  const bilan = bilanCapacite(apres, etat.totaux);
  if (bilan.insuffisante)
    refus.push({
      code: 'RESERVE_INSUFFISANTE',
      detail: `${nom} sorti, la capacité restante après perte du plus grand domaine est négative (E-27, CLU-17)`,
    });
  return refus;
}

/**
 * CLU-05 : « reconstruction vérifiée des répliques » — plus aucune réplique sur le nœud, et chaque groupe de
 * nouveau complet et sain. Une réplique qui existe mais n'est pas encore saine ne compte pas.
 */
export function repliquesReconstruites(etat: EtatGrappe, nom: string): boolean {
  if (etat.repliques.some((r) => r.noeud === nom)) return false;
  return etat.groupes.every(
    (g) =>
      etat.repliques.filter((r) => r.groupe === g.groupe && r.famille === g.famille && r.saine && r.noeud !== null)
        .length >= g.souhaitees,
  );
}

/** CLU-06 : motifs de dégradation de la grappe (vide = saine). */
export function evaluerSante(etat: EtatGrappe): string[] {
  const motifs: string[] = [];
  for (const n of etat.noeuds) if (!n.pret) motifs.push(`nœud ${n.nom} non prêt`);
  for (const g of etat.groupes) {
    const saines = etat.repliques.filter(
      (r) => r.groupe === g.groupe && r.famille === g.famille && r.saine && r.noeud !== null,
    ).length;
    if (saines < g.souhaitees)
      motifs.push(`groupe ${g.groupe} (${g.famille}) : ${String(saines)}/${String(g.souhaitees)} répliques saines`);
  }
  return motifs;
}

/** Accès à la grappe pour agir. Implémentation réelle : kubectl (apps/api/src/infra/maintenance-kubectl.ts). */
export interface PorteMaintenance {
  etat(): Promise<EtatGrappe>;
  cordonner(nom: string): Promise<void>;
  decordonner(nom: string): Promise<void>;
  /**
   * Évince les pods du nœud (respect des budgets d'interruption). `maintenance` : le nœud revient, les volumes
   * locaux sont conservés ; `retrait` : le nœud ne reviendra pas, les répliques sont reconstruites ailleurs.
   */
  vidanger(nom: string, mode: 'maintenance' | 'retrait'): Promise<void>;
  /** Applique la version cible sur le nœud (redémarrage compris). */
  appliquerMiseAJour(nom: string, version: string): Promise<void>;
  /** Remet le nœud dans sa version précédente. */
  retourArriere(nom: string): Promise<void>;
  /** Attend (au plus un délai propre à la porte) que le nœud et les groupes de répliques soient stables. */
  attendreStable(nom: string): Promise<void>;
  revoquer(nom: string): Promise<void>;
  /** Retire le nœud de la grappe (et d'etcd s'il en est membre). */
  retirer(nom: string): Promise<void>;
  /**
   * Effacement cryptographique du support. Sur la simulation, aucun support réel : la porte répond
   * `a_fournir_sur_materiel` ; la preuve n'est jamais simulée (ENG-07).
   */
  effacer(nom: string): Promise<{ readonly preuve: 'a_fournir_sur_materiel' | 'fournie' }>;
  /** Écritures confirmées perdues depuis le début de la charge de contrôle (INV-04) ; 0 sans charge mesurée. */
  ecrituresPerdues(): Promise<number>;
}

export interface ResultatRetrait {
  readonly statut: 'retire' | 'refuse' | 'reconstruction_incomplete';
  readonly refus?: readonly RefusRetrait[];
  readonly effacement?: 'a_fournir_sur_materiel' | 'fournie';
}

const attente = (ms: number): Promise<void> => new Promise((ok) => setTimeout(ok, ms));

/**
 * CLU-05 : cordon, vidange, reconstruction vérifiée des répliques, révocation, retrait, effacement
 * cryptographique. Un retrait dangereux est refusé AVANT tout effet ; sans reconstruction vérifiée avant le
 * délai, le nœud reste cordonné et ni révocation ni effacement n'ont lieu (les données restent récupérables).
 */
export async function retirerNoeud(
  porte: PorteMaintenance,
  nom: string,
  opt: { delaiReconstructionMs?: number; intervalleMs?: number } = {},
): Promise<ResultatRetrait> {
  const refus = evaluerRetrait(await porte.etat(), nom, 'retrait');
  if (refus.length > 0) return { statut: 'refuse', refus };
  await porte.cordonner(nom);
  await porte.vidanger(nom, 'retrait');
  const fin = Date.now() + (opt.delaiReconstructionMs ?? 1_800_000);
  let etat = await porte.etat();
  while (!repliquesReconstruites(etat, nom)) {
    if (Date.now() >= fin) return { statut: 'reconstruction_incomplete' };
    await attente(opt.intervalleMs ?? 5000);
    etat = await porte.etat();
  }
  // Dernier contrôle avant l'irréversible : la grappe a pu changer pendant la reconstruction.
  const encore = evaluerRetrait(etat, nom, 'retrait');
  if (encore.length > 0) return { statut: 'refuse', refus: encore };
  await porte.revoquer(nom);
  await porte.retirer(nom);
  const e = await porte.effacer(nom);
  return { statut: 'retire', effacement: e.preuve };
}

export interface EtapeMiseAJour {
  readonly domaine: string;
  readonly noeud: string;
}

/**
 * CLU-06 : un domaine de panne à la fois, et dans un domaine un nœud à la fois (jamais deux serveurs etcd
 * ensemble). Les domaines qui portent des serveurs de contrôle passent d'abord (k3s : serveurs avant agents),
 * dans chaque domaine les serveurs avant les agents.
 */
export function planifierMiseAJour(noeuds: readonly NoeudGrappe[]): EtapeMiseAJour[] {
  const domaines = new Map<string, NoeudGrappe[]>();
  for (const n of noeuds) {
    const d = n.domaine ?? n.nom;
    domaines.set(d, [...(domaines.get(d) ?? []), n]);
  }
  const ordre = [...domaines.entries()].sort(
    ([a, na], [b, nb]) => Number(nb.some((x) => x.serveur)) - Number(na.some((x) => x.serveur)) || a.localeCompare(b),
  );
  return ordre.flatMap(([domaine, liste]) =>
    [...liste]
      .sort((x, y) => Number(y.serveur) - Number(x.serveur) || x.nom.localeCompare(y.nom))
      .map((n) => ({ domaine, noeud: n.nom })),
  );
}

export interface ResultatMiseAJour {
  readonly statut: 'terminee' | 'arretee';
  readonly misAJour: number;
  readonly motifs?: readonly string[];
  /** Nœuds remis dans leur version précédente (retour arrière du domaine en cours). */
  readonly retablis?: readonly string[];
}

/**
 * CLU-06 : mise à jour progressive avec arrêt automatique. Chaque nœud : garde de vidange (quorum, réserve),
 * cordon, vidange, mise à jour, remise en service, attente de stabilité, contrôle de santé et d'écritures
 * perdues. À la première dégradation : arrêt, retour arrière des nœuds du domaine en cours, aucun nœud suivant
 * touché. Une grappe déjà dégradée au départ n'est pas mise à jour. `opt.noeuds` limite le déroulé à des nœuds
 * nommés (lot de mise à jour) ; les autres ne sont jamais touchés.
 */
export async function deroulerMiseAJour(
  porte: PorteMaintenance,
  version: string,
  opt: { noeuds?: readonly string[] } = {},
): Promise<ResultatMiseAJour> {
  const initial = await porte.etat();
  const depart = evaluerSante(initial);
  if (depart.length > 0)
    return { statut: 'arretee', misAJour: 0, motifs: depart.map((m) => `grappe dégradée au départ : ${m}`) };
  const inconnus = (opt.noeuds ?? []).filter((n) => !initial.noeuds.some((x) => x.nom === n));
  if (inconnus.length > 0)
    return { statut: 'arretee', misAJour: 0, motifs: inconnus.map((n) => `nœud inconnu : ${n}`) };
  const plan = planifierMiseAJour(initial.noeuds).filter(
    (e) => opt.noeuds === undefined || opt.noeuds.includes(e.noeud),
  );
  let misAJour = 0;
  let courant: string | undefined;
  let duDomaine: string[] = [];
  for (const etape of plan) {
    if (etape.domaine !== courant) {
      courant = etape.domaine;
      duDomaine = [];
    }
    const refus = evaluerRetrait(await porte.etat(), etape.noeud, 'vidange');
    if (refus.length > 0) return { statut: 'arretee', misAJour, motifs: refus.map((r) => `${r.code} : ${r.detail}`) };
    await porte.cordonner(etape.noeud);
    await porte.vidanger(etape.noeud, 'maintenance');
    await porte.appliquerMiseAJour(etape.noeud, version);
    duDomaine.push(etape.noeud);
    await porte.decordonner(etape.noeud);
    await porte.attendreStable(etape.noeud);
    const motifs = evaluerSante(await porte.etat());
    const perdues = await porte.ecrituresPerdues();
    if (perdues > 0) motifs.push(`${String(perdues)} écriture(s) confirmée(s) perdue(s)`);
    if (motifs.length > 0) {
      const retablis: string[] = [];
      for (const n of [...duDomaine].reverse()) {
        await porte.cordonner(n);
        await porte.retourArriere(n);
        await porte.decordonner(n);
        retablis.push(n);
      }
      return { statut: 'arretee', misAJour, motifs, retablis };
    }
    misAJour++;
  }
  return { statut: 'terminee', misAJour };
}

export interface FinDeVie {
  readonly date: string;
  readonly methode: 'effacement-cryptographique' | 'destruction-physique';
  /** Référence de la preuve d'effacement signée (chemin sous preuves/), jamais remplie à la place du MOA. */
  readonly preuve: string;
}

export interface Inventaire {
  readonly machines: readonly Readonly<Record<string, unknown>>[];
  readonly retirees?: readonly Readonly<Record<string, unknown>>[];
  readonly [autre: string]: unknown;
}

/**
 * EXP-08 : une machine en fin de vie quitte l'inventaire (INF-03) et entre au registre des machines retirées
 * (JUR-09), avec la méthode et la référence de la preuve d'effacement. Sans preuve, aucun retrait de l'inventaire.
 * L'entrée d'origine n'est pas modifiée.
 */
export function enregistrerFinDeVie(
  inventaire: Inventaire,
  nom: string,
  fin: FinDeVie,
): { ok: true; inventaire: Inventaire } | { ok: false; detail: string } {
  if (!['effacement-cryptographique', 'destruction-physique'].includes(fin.methode))
    return { ok: false, detail: `méthode inconnue : ${fin.methode}` };
  if (!/^\d{4}-\d{2}-\d{2}$/.test(fin.date)) return { ok: false, detail: 'date attendue : AAAA-MM-JJ' };
  if (fin.preuve.trim() === '') return { ok: false, detail: 'preuve d’effacement requise (EXP-08)' };
  const machine = inventaire.machines.find((m) => m['nom'] === nom);
  if (machine === undefined) {
    const deja = inventaire.retirees?.some((m) => m['nom'] === nom) === true;
    return { ok: false, detail: deja ? `${nom} est déjà retirée` : `machine inconnue de l’inventaire : ${nom}` };
  }
  return {
    ok: true,
    inventaire: {
      ...inventaire,
      machines: inventaire.machines.filter((m) => m !== machine),
      retirees: [...(inventaire.retirees ?? []), { ...machine, retrait: fin }],
    },
  };
}
