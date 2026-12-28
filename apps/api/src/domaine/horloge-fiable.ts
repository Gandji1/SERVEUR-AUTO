import { ErreurMetier } from './erreurs.js';

/**
 * AUT-15 (T3-12, erratum E-29) — garde d'horloge d'UN nœud. Aucune échéance critique (bail de remédiation, pause, certificat, jeton)
 * ne doit être jugée sur une horloge murale qui a pu sauter ou dériver : la garde fournit, à chaque lecture, un INTERVALLE [tot, tard]
 * qui contient l'heure vraie et une référence qui ne recule jamais (repli sur l'horloge MONOTONE, insensible aux sauts).
 *  - écart de l'horloge murale à l'estimation monotone > 100 ms : alerte ; > 1 s : saut (avant ou arrière) → horloge INCERTAINE ;
 *  - source de temps coupée (ou muette depuis `delaiSourceMs`) : la dérive est bornée (≤ 1 s par 72 h, E-29 pt 2) et l'intervalle
 *    s'élargit d'autant ; au-delà de 72 h sans source, l'horloge devient INCERTAINE (échec fermé, escalade) ;
 *  - source qui s'écarte de plus de 1 s : source REJETÉE (leurrage présumé, E-29 pt 3), alerte de sécurité, aucun recalage ;
 *  - redémarrage avec une horloge murale en dessous du plancher persisté : saut arrière, INCERTAINE.
 * Jugements : « certainement expiré » = `tot` ≥ échéance (reprise d'un bail, fin de pause : jamais trop tôt) ; « peut-être expiré » =
 * `tard` ≥ échéance (acceptation d'un certificat ou d'un jeton, renouvellement : jamais trop tard).
 * Le module est pur (aucune E/S) : horloges injectées ; l'écriture au journal d'audit est dans horloge-fond.ts.
 */
export const ECART_ALERTE_MS = 100;
export const ECART_CRITIQUE_MS = 1000;
export const DERIVE_MAX_MS = 1000;
export const FENETRE_DERIVE_MS = 72 * 3_600_000;
/** Silence de la source au-delà duquel elle est tenue pour perdue. Valeur SANS SOURCE : décision MOA (docs/suivi/coordination.md). */
export const DELAI_SOURCE_MS = 5 * 60_000;
/** Marge de renouvellement des certificats de courte durée avant la fin de fiabilité de l'horloge. Valeur SANS SOURCE : décision MOA. */
export const MARGE_RENOUVELLEMENT_MS = 24 * 3_600_000;

export type EtatHorloge = 'FIABLE' | 'SOURCE_PERDUE' | 'INCERTAINE';

export type CodeEvenementHorloge =
  | 'ecart_alerte'
  | 'saut_avant'
  | 'saut_arriere'
  | 'retour_arriere_redemarrage'
  | 'ecart_murale'
  | 'source_perdue'
  | 'source_rejetee'
  | 'derive_depassee'
  | 'source_retrouvee'
  | 'horloge_retablie';

export interface EvenementHorloge {
  readonly code: CodeEvenementHorloge;
  /** `info` : journalisé seulement ; `alerte` / `critique` : aussi émis vers les astreintes. */
  readonly niveau: 'info' | 'alerte' | 'critique';
  readonly message: string;
  readonly champs: Readonly<Record<string, unknown>>;
}

export interface Instant {
  readonly etat: EtatHorloge;
  /** Faux seulement si l'horloge est INCERTAINE : toute échéance critique doit alors échouer fermée (`exigerHorlogeFiable`). */
  readonly fiable: boolean;
  /** Estimation monotone : ne recule jamais, ne saute jamais. */
  readonly reference: Date;
  /** Borne basse de l'heure vraie (jamais décroissante). */
  readonly tot: Date;
  /** Borne haute de l'heure vraie. */
  readonly tard: Date;
  readonly incertitudeMs: number;
}

export interface OptionsGarde {
  readonly murale: () => Date;
  /** Horloge monotone en millisecondes (process.hrtime / performance.now) : insensible aux sauts de l'horloge murale. */
  readonly monotone: () => number;
  /** Plancher persisté au dernier arrêt (horloge_reperes) ; absent au premier démarrage. */
  readonly plancher?: Date | null;
  readonly delaiSourceMs?: number;
}

export class GardeHorloge {
  private readonly murale: () => Date;
  private readonly monotone: () => number;
  private readonly delaiSourceMs: number;
  private etat: EtatHorloge = 'FIABLE';
  private ancreMurale: number;
  private ancreMono: number;
  private synchroMurale: number;
  private synchroMono: number;
  private ecartMax = 0;
  /** Décalage CONNU de l'horloge murale à la référence (mesuré au dernier recalage) : un saut se juge par rapport à lui. */
  private decalage = 0;
  private plancherMs: number;
  private alerteEmise = false;
  private rejetEmis = false;
  /** Vrai après un redémarrage sous le plancher : l'heure vraie est seulement minorée par le plancher. */
  private ancreInconnue = false;
  private readonly file: EvenementHorloge[] = [];

  constructor(o: OptionsGarde) {
    this.murale = o.murale;
    this.monotone = o.monotone;
    this.delaiSourceMs = o.delaiSourceMs ?? DELAI_SOURCE_MS;
    const w = o.murale().getTime();
    const m = o.monotone();
    const plancher = o.plancher?.getTime() ?? 0;
    this.plancherMs = plancher;
    this.ancreMurale = w;
    this.ancreMono = m;
    this.synchroMono = m;
    if (o.plancher !== undefined && o.plancher !== null && w < plancher - ECART_CRITIQUE_MS) {
      // Coupure d'énergie sans source de temps : l'horloge matérielle est revenue en arrière. Meilleure borne connue : le plancher.
      this.etat = 'INCERTAINE';
      this.ancreInconnue = true;
      this.ancreMurale = plancher;
      this.ecartMax = plancher - w;
      this.pousser(
        'retour_arriere_redemarrage',
        'critique',
        'horloge murale en dessous du plancher persisté au redémarrage : saut arrière, horloge incertaine (AUT-15)',
        { reculMs: plancher - w },
      );
    }
    this.synchroMurale = this.ancreMurale;
  }

  private pousser(
    code: CodeEvenementHorloge,
    niveau: EvenementHorloge['niveau'],
    message: string,
    champs: Record<string, unknown>,
  ): void {
    this.file.push({ code, niveau, message, champs });
  }

  private estimation(m: number): number {
    return this.ancreMurale + (m - this.ancreMono);
  }

  /** Lecture de l'horloge : détecte les sauts, la perte de source et le dépassement de la dérive bornée. */
  evaluer(): Instant {
    const m = this.monotone();
    const w = this.murale().getTime();
    const estim = this.estimation(m);
    const ecart = w - estim - this.decalage;
    const absolu = Math.abs(ecart);
    if (this.etat !== 'INCERTAINE') {
      if (absolu > ECART_CRITIQUE_MS) {
        this.etat = 'INCERTAINE';
        this.ecartMax = Math.max(this.ecartMax, absolu);
        this.pousser(
          ecart > 0 ? 'saut_avant' : 'saut_arriere',
          'critique',
          `saut d'horloge ${ecart > 0 ? 'en avant' : 'en arrière'} de ${String(Math.round(absolu))} ms : horloge incertaine, repli sur l'horloge monotone (AUT-15)`,
          { ecartMs: Math.round(ecart) },
        );
      } else if (absolu > ECART_ALERTE_MS) {
        this.ecartMax = Math.max(this.ecartMax, absolu);
        if (!this.alerteEmise) {
          this.alerteEmise = true;
          this.pousser(
            'ecart_alerte',
            'alerte',
            `écart d'horloge de ${String(Math.round(absolu))} ms (> 100 ms, AUT-15)`,
            {
              ecartMs: Math.round(ecart),
            },
          );
        }
      }
    }
    if (this.etat === 'FIABLE' && m - this.synchroMono > this.delaiSourceMs)
      this.perdreSource('source de temps muette');
    const derive = (DERIVE_MAX_MS * (m - this.synchroMono)) / FENETRE_DERIVE_MS;
    if (this.etat === 'SOURCE_PERDUE' && derive > DERIVE_MAX_MS) {
      this.etat = 'INCERTAINE';
      this.pousser(
        'derive_depassee',
        'critique',
        'plus de 72 h sans source de temps : dérive bornée dépassée, horloge incertaine, escalade vers les administrateurs (AUT-15, AUT-17)',
        { sansSourceMs: Math.round(m - this.synchroMono) },
      );
    }
    const incertitudeMs =
      (this.etat === 'INCERTAINE' ? Math.max(this.ecartMax, ECART_CRITIQUE_MS) : this.ecartMax) + derive;
    // `tot` ne décroît jamais : un élargissement soudain de l'incertitude (saut détecté) ne fait pas reculer la borne basse.
    this.plancherMs = Math.max(this.plancherMs, estim - incertitudeMs);
    return {
      etat: this.etat,
      fiable: this.etat !== 'INCERTAINE',
      reference: new Date(estim),
      tot: new Date(this.plancherMs),
      tard: new Date(estim + incertitudeMs),
      incertitudeMs,
    };
  }

  private perdreSource(cause: string): void {
    if (this.etat !== 'FIABLE') return;
    this.etat = 'SOURCE_PERDUE';
    this.pousser(
      'source_perdue',
      'alerte',
      `${cause} : dérive bornée à 1 s par 72 h, certificats de courte durée à renouveler avant l'écart critique (AUT-15)`,
      { finDeFiabilite: new Date(this.synchroMurale + FENETRE_DERIVE_MS).toISOString() },
    );
  }

  /**
   * Résultat d'une mesure de la source de temps : `ecartMs` = horloge locale moins source (positif : locale en avance) ;
   * `null` : source coupée ou illisible. La source est confrontée à l'estimation MONOTONE (qui ne saute pas) : si elle s'en écarte de
   * plus de 1 s, elle est rejetée (leurrage présumé, E-29 pt 3) ; si elle s'en écarte de 100 ms à 1 s, alerte, sans recalage.
   * Horloge incertaine : la source est acceptée si elle confirme l'horloge murale (écart ≤ 100 ms, ex. retour d'énergie) ou
   * l'estimation monotone (ex. saut de l'horloge murale), et ne ramène jamais en dessous du plancher.
   * Limite : une seule source ; la comparaison aux serveurs NTP des deux socles (E-29 pt 3) est du ressort de l'exploitation.
   */
  observerSource(ecartMs: number | null): void {
    const m = this.monotone();
    if (ecartMs === null) {
      this.perdreSource('source de temps coupée');
      return;
    }
    const estim = this.estimation(m);
    const vrai = this.murale().getTime() - ecartMs;
    const ecart = vrai - estim;
    const accordMonotone = Math.abs(ecart) <= ECART_ALERTE_MS;
    const confirmeMurale = Math.abs(ecartMs) <= ECART_ALERTE_MS;
    const acceptee =
      this.etat === 'INCERTAINE'
        ? vrai >= this.plancherMs - ECART_CRITIQUE_MS && (accordMonotone || confirmeMurale || this.ancreInconnue)
        : accordMonotone;
    if (!acceptee) {
      if (this.etat !== 'INCERTAINE' && Math.abs(ecart) <= ECART_CRITIQUE_MS) {
        this.ecartMax = Math.max(this.ecartMax, Math.abs(ecart));
        if (!this.alerteEmise) {
          this.alerteEmise = true;
          this.pousser(
            'ecart_alerte',
            'alerte',
            `écart à la source de ${String(Math.round(Math.abs(ecart)))} ms (> 100 ms, AUT-15)`,
            { ecartMs: Math.round(ecart) },
          );
        }
        return;
      }
      if (!this.rejetEmis) {
        this.rejetEmis = true;
        this.pousser(
          'source_rejetee',
          'critique',
          `source de temps rejetée : écart de ${String(Math.round(Math.abs(ecart)))} ms avec l'horloge monotone (> 1 s), leurrage présumé, alerte de sécurité (E-29 pt 3)`,
          { ecartMs: Math.round(ecart) },
        );
      }
      this.perdreSource('source de temps rejetée');
      return;
    }
    // Source saine : recalage. La référence ne recule jamais (max avec l'estimation courante).
    const nouvelle = Math.max(vrai, estim);
    const avant = this.etat;
    this.ancreMurale = nouvelle;
    this.ancreMono = m;
    this.synchroMurale = nouvelle;
    this.synchroMono = m;
    this.ecartMax = 0;
    this.alerteEmise = false;
    this.rejetEmis = false;
    this.ancreInconnue = false;
    this.etat = 'FIABLE';
    this.decalage = this.murale().getTime() - nouvelle;
    if (Math.abs(this.decalage) > ECART_CRITIQUE_MS)
      this.pousser(
        'ecart_murale',
        'critique',
        `horloge murale du nœud à ${String(Math.round(Math.abs(this.decalage)))} ms de la référence (> 1 s) : nœud à cordonner, la référence reste fiable (E-29 pt 2)`,
        { decalageMs: Math.round(this.decalage) },
      );
    if (avant === 'SOURCE_PERDUE')
      this.pousser('source_retrouvee', 'info', 'source de temps retrouvée et saine : horloge recalée (AUT-15)', {});
    if (avant === 'INCERTAINE')
      this.pousser('horloge_retablie', 'info', 'horloge rétablie par une source saine (AUT-15)', {});
  }

  /** Date estimée à laquelle la dérive bornée atteindrait l'écart critique faute de nouvelle source. */
  finDeFiabilite(): Date {
    return new Date(
      this.etat === 'INCERTAINE' ? this.estimation(this.monotone()) : this.synchroMurale + FENETRE_DERIVE_MS,
    );
  }

  /** Plancher à persister (horloge_reperes) : plus petit instant que l'horloge ne doit plus jamais descendre sous. */
  plancher(): Date {
    return this.evaluer().tot;
  }

  evenementsEnAttente(): readonly EvenementHorloge[] {
    return [...this.file];
  }

  /** À appeler une fois l'événement écrit au journal : il ne sera plus rendu. */
  acquitter(n: number): void {
    this.file.splice(0, n);
  }
}

/** Horloge à injecter dans `Deps.horloge` (remédiation) : borne BASSE, donc aucune reprise de bail ni fin de pause prématurée. */
export const horlogePrudente =
  (g: GardeHorloge): (() => Date) =>
  () =>
    g.evaluer().tot;

/** Horloge de référence (monotone) : horodatage d'un fait, jamais décisive pour une échéance quand l'horloge est incertaine. */
export const horlogeReference =
  (g: GardeHorloge): (() => Date) =>
  () =>
    g.evaluer().reference;

/** Échec fermé : une échéance critique (certificat, jeton, bail) ne se juge pas sur une horloge incertaine. */
export function exigerHorlogeFiable(g: GardeHorloge, usage: string): Instant {
  const i = g.evaluer();
  if (!i.fiable)
    throw new ErreurMetier('HORLOGE_INCERTAINE', 503, `horloge incertaine : ${usage} refusé (échec fermé, AUT-15)`);
  return i;
}

/** L'échéance est CERTAINEMENT passée (même au plus tôt) : seul cas où l'on reprend un bail ou lève une pause. */
export const certainementExpiree = (i: Instant, fin: Date): boolean => i.tot.getTime() >= fin.getTime();
/** L'échéance est PEUT-ÊTRE passée (au plus tard) : refus d'un jeton ou d'un certificat, déclenchement d'un renouvellement. */
export const peutEtreExpiree = (i: Instant, fin: Date): boolean => i.tard.getTime() >= fin.getTime();

export interface CertificatSuivi {
  readonly empreinte: string;
  readonly finValidite: Date;
}

/**
 * AUT-15 : certificats à renouveler AVANT l'écart critique. Source saine : seulement ceux qui peuvent déjà être expirés. Source perdue ou
 * horloge incertaine : tout certificat qui échoit avant la fin de fiabilité de l'horloge (+ marge), car après elle plus aucune échéance
 * ne pourra être jugée. Le renouvellement lui-même est fait par step-ca (PKI-10) : non vérifié ici.
 */
export function certificatsARenouveler(
  g: GardeHorloge,
  certs: readonly CertificatSuivi[],
  margeMs: number = MARGE_RENOUVELLEMENT_MS,
): CertificatSuivi[] {
  const i = g.evaluer();
  const limite = g.finDeFiabilite().getTime() + margeMs;
  return certs.filter(
    (c) => peutEtreExpiree(i, c.finValidite) || (i.etat !== 'FIABLE' && c.finValidite.getTime() <= limite),
  );
}
