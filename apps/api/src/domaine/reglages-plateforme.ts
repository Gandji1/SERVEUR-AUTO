/**
 * P0-1 (docs/suivi/priorites-p0.md), ADM-06, ADM-12, ADM-13 — réglages de la plateforme modifiables À CHAUD par le
 * super-administrateur (droit `plateforme.configurer`), sans redémarrage de l'API et sans arrêter un site hébergé.
 *
 * Principes :
 * • LISTE FERMÉE : seuls les réglages de `DEFINITIONS` sont modifiables ; tout autre est refusé (422 SETTING_NOT_EDITABLE).
 *   Un réglage est admis ici seulement s'il est sans secret, sûr à changer sans redémarrage, borné (type, bornes ou
 *   énumération) et réellement lu par le code à chaud (voir `lire` : débit de l'API, période de la collecte de consommation).
 * • VALEUR PAR DÉFAUT : celle du code (ou de la variable d'environnement, quand elle existe : `defauts` du service). Le réglage
 *   modifié la surcharge ; la restaurer à la version 0 n'existe pas, on revient à une version antérieure de l'historique.
 * • ÉCRITURE : donnée + événement (agrégat « reglage », ADM-13) + historique en ajout seul + audit (ADM-06) dans la MÊME
 *   transaction, verrouillage optimiste par version (409 CONFLICT_RETRY). L'appelant porte l'idempotence (Idempotency-Key).
 * • LECTURE : cache court (`TTL_MS`) invalidé à chaque changement du même processus ; les autres instances le voient au plus
 *   `TTL_MS` plus tard. Une base injoignable ne casse jamais la lecture : dernière valeur connue, sinon valeur par défaut.
 */
import type pg from 'pg';
import { auditer } from '../donnees/audit.js';
import type { Client } from '../donnees/base.js';
import { enregistrerEvenement } from '../donnees/evenements.js';
import { ErreurMetier } from './erreurs.js';
import type { Contexte } from './organisations.js';

export type ValeurReglage = number | string | boolean;

export interface DefinitionReglage {
  readonly cle: string;
  /** Famille affichée à l'écran. */
  readonly groupe: 'debit' | 'consommation' | 'inscription';
  readonly type: 'entier' | 'enumeration';
  readonly min?: number;
  readonly max?: number;
  readonly valeurs?: readonly string[];
  readonly unite?: string;
  readonly defaut: ValeurReglage;
  /** Variable d'environnement qui donne la valeur par défaut, quand il y en a une (le réglage la surcharge). */
  readonly variable?: string;
  /** Effet, une phrase (documentation et écran). */
  readonly effet: string;
}

/** Liste fermée. Ajouter un réglage : une ligne ici, son lecteur dans le code, un essai, une ligne dans reglages-plateforme.md. */
export const DEFINITIONS: readonly DefinitionReglage[] = [
  {
    cle: 'debit.lecture.rafale',
    groupe: 'debit',
    type: 'entier',
    min: 20,
    max: 1000,
    unite: 'requêtes',
    defaut: 100,
    effet: 'Rafale maximale des lectures par jeton ou compte (seau à jetons, API-05).',
  },
  {
    cle: 'debit.lecture.par_seconde',
    groupe: 'debit',
    type: 'entier',
    min: 1,
    max: 200,
    unite: 'requêtes par seconde',
    defaut: 20,
    effet: 'Débit de recharge des lectures par jeton ou compte.',
  },
  {
    cle: 'debit.ecriture.rafale',
    groupe: 'debit',
    type: 'entier',
    min: 5,
    max: 500,
    unite: 'requêtes',
    defaut: 20,
    effet: 'Rafale maximale des écritures par jeton ou compte.',
  },
  {
    cle: 'debit.ecriture.par_seconde',
    groupe: 'debit',
    type: 'entier',
    min: 1,
    max: 100,
    unite: 'requêtes par seconde',
    defaut: 5,
    effet: 'Débit de recharge des écritures par jeton ou compte.',
  },
  {
    cle: 'consommation.intervalle_s',
    groupe: 'consommation',
    type: 'entier',
    min: 5,
    max: 86_400,
    unite: 'secondes',
    defaut: 300,
    variable: 'SOUVERAIN_CONSOMMATION_INTERVALLE_S',
    effet: 'Période de la collecte de consommation (mémoire, processeur, stockage, trafic, ADM-09).',
  },
  // Portail des clients, inscription ouverte (D32, docs/exploitation/portail-clients.md). Valeurs PRUDENTES posées sans source
  // du TDR : décisions du MOA à signer. Ce sont des plafonds de protection, jamais des prix (les prix sont les plans de FIN-01).
  {
    cle: 'inscription.par_adresse_heure',
    groupe: 'inscription',
    type: 'entier',
    min: 0,
    max: 1000,
    unite: 'inscriptions par heure et par adresse',
    defaut: 3,
    effet:
      'Organisations créées à la première connexion depuis une même adresse source, par heure ; 0 refuse toute inscription.',
  },
  {
    cle: 'inscription.global_jour',
    groupe: 'inscription',
    type: 'entier',
    min: 0,
    max: 100_000,
    unite: 'organisations par jour',
    defaut: 50,
    effet:
      'Plafond de nouvelles organisations créées par inscription, par jour glissant, toutes adresses ; 0 ferme l’inscription.',
  },
  {
    cle: 'inscription.quota_applications',
    groupe: 'inscription',
    type: 'entier',
    min: 1,
    max: 1000,
    unite: 'applications',
    defaut: 3,
    effet:
      'Quota minimal d’applications (sites) d’une organisation créée par inscription (copié à la création ; aucune route ne permet encore de le relever pour une organisation).',
  },
  {
    cle: 'inscription.quota_disque_octets',
    groupe: 'inscription',
    type: 'entier',
    min: 1_048_576,
    max: 1_099_511_627_776,
    unite: 'octets',
    defaut: 1_073_741_824,
    effet: 'Quota minimal de stockage d’une organisation créée par inscription (1 Gio par défaut).',
  },
  {
    cle: 'inscription.quota_deploiements_heure',
    groupe: 'inscription',
    type: 'entier',
    min: 1,
    max: 1000,
    unite: 'déploiements par heure',
    defaut: 6,
    effet:
      'Quota minimal de créations et de mises à jour d’application par heure d’une organisation créée par inscription.',
  },
];

const PAR_CLE = new Map(DEFINITIONS.map((d) => [d.cle, d]));

/** Réglage de la liste fermée, sinon 422 SETTING_NOT_EDITABLE. */
export function definitionDe(cle: string): DefinitionReglage {
  const d = PAR_CLE.get(cle);
  if (d === undefined)
    throw new ErreurMetier('SETTING_NOT_EDITABLE', 422, 'ce réglage n’existe pas ou n’est pas modifiable à chaud');
  return d;
}

/** Valide la valeur contre le schéma du réglage (type, bornes, énumération), sinon 422 SETTING_VALUE_INVALID. */
export function validerValeur(d: DefinitionReglage, valeur: unknown): ValeurReglage {
  const refus = (m: string): never => {
    throw new ErreurMetier('SETTING_VALUE_INVALID', 422, `${d.cle} : ${m}`);
  };
  if (d.type === 'entier') {
    if (typeof valeur !== 'number' || !Number.isInteger(valeur)) return refus('un entier est attendu');
    if ((d.min !== undefined && valeur < d.min) || (d.max !== undefined && valeur > d.max))
      return refus(`entre ${String(d.min)} et ${String(d.max)} attendu`);
    return valeur;
  }
  if (typeof valeur !== 'string' || !(d.valeurs ?? []).includes(valeur))
    return refus(`l’une des valeurs ${(d.valeurs ?? []).join(', ')} est attendue`);
  return valeur;
}

export interface VueReglage {
  readonly cle: string;
  readonly groupe: string;
  readonly type: string;
  readonly min?: number;
  readonly max?: number;
  readonly valeurs?: readonly string[];
  readonly unite?: string;
  readonly effet: string;
  readonly defaut: ValeurReglage;
  readonly valeur: ValeurReglage;
  /** 0 : jamais modifié (valeur par défaut). */
  readonly version: number;
  readonly modifiePar: string | null;
  readonly modifieLe: string | null;
}

export interface EntreeHistorique {
  readonly version: number;
  readonly ancienneValeur: ValeurReglage | null;
  readonly nouvelleValeur: ValeurReglage;
  readonly auteur: string;
  readonly motif: string;
  readonly restaureDepuis: number | null;
  readonly creeLe: string;
}

interface Ligne {
  cle: string;
  valeur: ValeurReglage;
  version: number;
  modifie_par: string;
  modifie_le: Date;
}

const iso = (d: Date): string => d.toISOString();

/** Durée de vie du cache de lecture (les autres instances voient un changement au plus ce délai plus tard). */
export const TTL_MS = 2000;

export class ServiceReglages {
  private cache = new Map<string, { valeur: ValeurReglage; version: number }>();
  private chargeLe = -Infinity;
  private generation = 0;
  private enCours: Promise<void> | undefined;

  constructor(
    private readonly pool: pg.Pool,
    private defauts: Readonly<Record<string, ValeurReglage>> = {},
    private readonly horloge: () => number = Date.now,
  ) {}

  /** Valeur par défaut effective : environnement validé s'il y en a une, sinon celle du code. */
  defautDe(cle: string): ValeurReglage {
    const d = definitionDe(cle);
    return this.defauts[cle] ?? d.defaut;
  }

  /** Valeurs par défaut venues de l'environnement (posées au démarrage, avant la première lecture utile). */
  definirDefauts(defauts: Readonly<Record<string, ValeurReglage>>): void {
    for (const [cle, v] of Object.entries(defauts)) validerValeur(definitionDe(cle), v);
    this.defauts = { ...this.defauts, ...defauts };
  }

  /** Invalide le cache (appelé après chaque validation d'un changement du même processus). */
  invalider(): void {
    this.generation++;
    this.chargeLe = -Infinity;
  }

  private async recharger(): Promise<void> {
    const generation = this.generation;
    try {
      const r = await this.pool.query<Pick<Ligne, 'cle' | 'valeur' | 'version'>>(
        'SELECT cle, valeur, version FROM reglages_plateforme',
      );
      // Un changement survenu pendant la lecture rend ce résultat périmé : on ne le garde pas.
      if (generation !== this.generation) return;
      this.cache = new Map(r.rows.map((l) => [l.cle, { valeur: l.valeur, version: l.version }]));
      this.chargeLe = this.horloge();
    } catch {
      // Base injoignable : dernière valeur connue, sinon valeur par défaut ; nouvel essai au prochain appel.
    }
  }

  /** `lireReglage(cle)` : valeur à chaud (cache court). N'échoue jamais pour une clé de la liste fermée. */
  async lire(cle: string): Promise<ValeurReglage> {
    const defaut = this.defautDe(cle);
    if (this.horloge() - this.chargeLe >= TTL_MS) {
      this.enCours ??= this.recharger().finally(() => {
        this.enCours = undefined;
      });
      await this.enCours;
    }
    const v = this.cache.get(cle)?.valeur;
    if (v === undefined) return defaut;
    // Garde de dernier recours : une valeur devenue invalide en base (liste modifiée) ne remplace pas la valeur sûre.
    try {
      return validerValeur(definitionDe(cle), v);
    } catch {
      return defaut;
    }
  }

  async lireEntier(cle: string): Promise<number> {
    const v = await this.lire(cle);
    return typeof v === 'number' ? v : Number(this.defautDe(cle));
  }

  private vue(d: DefinitionReglage, l: Ligne | undefined): VueReglage {
    const defaut = this.defautDe(d.cle);
    return {
      cle: d.cle,
      groupe: d.groupe,
      type: d.type,
      ...(d.min !== undefined ? { min: d.min } : {}),
      ...(d.max !== undefined ? { max: d.max } : {}),
      ...(d.valeurs !== undefined ? { valeurs: d.valeurs } : {}),
      ...(d.unite !== undefined ? { unite: d.unite } : {}),
      effet: d.effet,
      defaut,
      valeur: l?.valeur ?? defaut,
      version: l?.version ?? 0,
      modifiePar: l?.modifie_par ?? null,
      modifieLe: l === undefined ? null : iso(l.modifie_le),
    };
  }

  async lister(c: pg.Pool | Client): Promise<VueReglage[]> {
    const r = await c.query<Ligne>('SELECT cle, valeur, version, modifie_par, modifie_le FROM reglages_plateforme');
    const parCle = new Map(r.rows.map((l) => [l.cle, l]));
    return DEFINITIONS.map((d) => this.vue(d, parCle.get(d.cle)));
  }

  async consulter(c: pg.Pool | Client, cle: string): Promise<VueReglage> {
    const d = definitionDe(cle);
    const r = await c.query<Ligne>(
      'SELECT cle, valeur, version, modifie_par, modifie_le FROM reglages_plateforme WHERE cle = $1',
      [cle],
    );
    return this.vue(d, r.rows[0]);
  }

  async historique(
    pool: pg.Pool,
    cle: string,
    limite: number,
    avant?: number,
  ): Promise<{ elements: EntreeHistorique[]; suivant: number | null }> {
    definitionDe(cle);
    const r = await pool.query<{
      version: number;
      ancienne_valeur: ValeurReglage | null;
      nouvelle_valeur: ValeurReglage;
      auteur: string;
      motif: string;
      restaure_depuis: number | null;
      cree_le: Date;
    }>(
      `SELECT version, ancienne_valeur, nouvelle_valeur, auteur, motif, restaure_depuis, cree_le
         FROM reglages_plateforme_historique
        WHERE cle = $1 AND ($2::int IS NULL OR version < $2) ORDER BY version DESC LIMIT $3`,
      [cle, avant ?? null, limite + 1],
    );
    const page = r.rows.slice(0, limite);
    const dernier = page[page.length - 1];
    return {
      elements: page.map((l) => ({
        version: l.version,
        ancienneValeur: l.ancienne_valeur,
        nouvelleValeur: l.nouvelle_valeur,
        auteur: l.auteur,
        motif: l.motif,
        restaureDepuis: l.restaure_depuis,
        creeLe: iso(l.cree_le),
      })),
      suivant: r.rows.length > limite && dernier !== undefined ? dernier.version : null,
    };
  }

  /**
   * Écrit la valeur (version attendue = version vue par l'appelant, 0 si jamais modifié) : ligne, événement, historique et
   * audit dans la transaction de `c`. Version périmée : 409 CONFLICT_RETRY (l'appelant relit, puis rejoue).
   */
  async ecrire(
    c: Client,
    x: Contexte,
    o: { cle: string; valeur: unknown; versionAttendue: number; motif: string; restaureDepuis?: number },
  ): Promise<VueReglage> {
    const d = definitionDe(o.cle);
    const valeur = validerValeur(d, o.valeur);
    const conflit = (): ErreurMetier =>
      new ErreurMetier('CONFLICT_RETRY', 409, 'le réglage a changé depuis votre lecture : relisez-le puis réessayez');
    let ligne: Ligne | undefined;
    if (o.versionAttendue === 0) {
      const r = await c.query<Ligne & { id: string }>(
        `INSERT INTO reglages_plateforme (cle, valeur, modifie_par) VALUES ($1, $2::jsonb, $3)
         ON CONFLICT (cle) DO NOTHING RETURNING id, cle, valeur, version, modifie_par, modifie_le`,
        [o.cle, JSON.stringify(valeur), x.auteur],
      );
      if (r.rows[0] === undefined) throw conflit();
      ligne = r.rows[0];
      await this.suite(c, x, o, r.rows[0].id, ligne, null);
    } else {
      const avant = await c.query<{ id: string; valeur: ValeurReglage }>(
        'SELECT id, valeur FROM reglages_plateforme WHERE cle = $1 AND version = $2 FOR UPDATE',
        [o.cle, o.versionAttendue],
      );
      const a = avant.rows[0];
      if (a === undefined) throw conflit();
      const ancienne = a.valeur;
      const r = await c.query<Ligne>(
        `UPDATE reglages_plateforme SET valeur = $2::jsonb, version = version + 1, modifie_par = $3, modifie_le = now()
          WHERE id = $1 RETURNING cle, valeur, version, modifie_par, modifie_le`,
        [a.id, JSON.stringify(valeur), x.auteur],
      );
      ligne = r.rows[0];
      if (ligne === undefined) throw conflit();
      await this.suite(c, x, o, a.id, ligne, ancienne);
    }
    return this.vue(d, ligne);
  }

  private async suite(
    c: Client,
    x: Contexte,
    o: { cle: string; motif: string; restaureDepuis?: number },
    id: string,
    l: Ligne,
    ancienne: ValeurReglage | null,
  ): Promise<void> {
    const type = o.restaureDepuis === undefined ? 'reglage.modifie' : 'reglage.restaure';
    await enregistrerEvenement(c, {
      agregatType: 'reglage',
      agregatId: id,
      version: l.version,
      type,
      donnees: { cle: o.cle, version: l.version, valeur: l.valeur },
      correlation: x.correlation,
    });
    await c.query(
      `INSERT INTO reglages_plateforme_historique
         (reglage_id, cle, version, ancienne_valeur, nouvelle_valeur, auteur, motif, restaure_depuis)
       VALUES ($1, $2, $3, $4::jsonb, $5::jsonb, $6, $7, $8)`,
      [
        id,
        o.cle,
        l.version,
        ancienne === null ? null : JSON.stringify(ancienne),
        JSON.stringify(l.valeur),
        x.auteur,
        o.motif,
        o.restaureDepuis ?? null,
      ],
    );
    await auditer(c, {
      auteur: x.auteur,
      action: type,
      ressource: `reglage/${o.cle}`,
      avant: { valeur: ancienne ?? this.defautDe(o.cle), version: l.version - 1 },
      apres: { valeur: l.valeur, version: l.version, motif: o.motif },
      ...(x.adresse !== undefined ? { adresse: x.adresse } : {}),
    });
  }

  /** Retour à la valeur d'une version antérieure : nouvelle version, historique et audit ; rien n'est effacé. */
  async restaurer(
    c: Client,
    x: Contexte,
    o: { cle: string; version: number; versionAttendue: number; motif: string },
  ): Promise<VueReglage> {
    definitionDe(o.cle);
    const h = await c.query<{ nouvelle_valeur: ValeurReglage }>(
      'SELECT nouvelle_valeur FROM reglages_plateforme_historique WHERE cle = $1 AND version = $2',
      [o.cle, o.version],
    );
    const cible = h.rows[0];
    if (cible === undefined) throw new ErreurMetier('SETTING_VERSION_NOT_FOUND', 404, 'version du réglage introuvable');
    return this.ecrire(c, x, {
      cle: o.cle,
      valeur: cible.nouvelle_valeur,
      versionAttendue: o.versionAttendue,
      motif: o.motif,
      restaureDepuis: o.version,
    });
  }
}

const services = new WeakMap<pg.Pool, ServiceReglages>();

/** Le service d'un pool (un par base) : API et collecte de fond d'un même processus partagent le même cache. */
export function serviceReglages(pool: pg.Pool): ServiceReglages {
  let s = services.get(pool);
  if (s === undefined) {
    s = new ServiceReglages(pool);
    services.set(pool, s);
  }
  return s;
}
