import type { Redis } from 'iovalkey';

/**
 * API-05 : limitation de débit par seau à jetons. L'état partagé vit dans Valkey (ADR-09 : données
 * reconstructibles) et l'horloge est celle de Valkey : toutes les instances de l'API voient le même seau.
 * Si Valkey est injoignable, chaque instance applique le même seau en mémoire : la limite devient par
 * instance (plus large d'un facteur égal au nombre d'instances) mais n'est jamais levée, et l'API reste
 * disponible. Le mode dégradé est signalé (journal et métrique).
 */
export interface Politique {
  readonly nom: string;
  /** Rafale maximale. */
  readonly capacite: number;
  /** Jetons rendus par seconde. */
  readonly parSeconde: number;
}

export const POLITIQUES = {
  lecture: { nom: 'lecture', capacite: 100, parSeconde: 20 },
  ecriture: { nom: 'ecriture', capacite: 20, parSeconde: 5 },
  anonyme: { nom: 'anonyme', capacite: 20, parSeconde: 2 },
  /** Toute requête, avant la moindre lecture en base : borne la charge des jetons forgés au bon format. */
  preAuthentification: { nom: 'pre-authentification', capacite: 1000, parSeconde: 200 },
  /** SEC-07 : activation de secours — 5 essais, puis 1 par minute et par adresse. */
  secours: { nom: 'secours', capacite: 5, parSeconde: 1 / 60 },
  /** CLU-04 : inscription d'une machine — 10 essais, puis 1 par minute et par adresse. */
  inscriptionNoeud: { nom: 'inscription-noeud', capacite: 10, parSeconde: 1 / 60 },
  /** CLU-07 : agents des nœuds (signal toutes les 10 s, adhésion) — par adresse. */
  agentNoeud: { nom: 'agent-noeud', capacite: 30, parSeconde: 1 },
  /** Seaux de l'organisation, partagés par tous ses jetons (multiplier les jetons ne multiplie pas le débit). */
  organisationLecture: { nom: 'organisation-lecture', capacite: 300, parSeconde: 60 },
  organisationEcriture: { nom: 'organisation-ecriture', capacite: 60, parSeconde: 15 },
} as const satisfies Record<string, Politique>;

export interface Decision {
  readonly permis: boolean;
  readonly restant: number;
  /** Millisecondes avant qu'une requête soit de nouveau permise (0 si permise). */
  readonly attenteMs: number;
  readonly degrade: boolean;
  /** Politique réellement appliquée (réglage à chaud) : les en-têtes de limitation la disent, pas la valeur de code. */
  readonly politique?: Politique;
}

const SCRIPT = `
local capacite = tonumber(ARGV[1])
local debit = tonumber(ARGV[2])
local t = redis.call('TIME')
local maintenant = tonumber(t[1]) * 1000 + math.floor(tonumber(t[2]) / 1000)
local e = redis.call('HMGET', KEYS[1], 'n', 't')
local n = tonumber(e[1]) or capacite
local derniere = tonumber(e[2]) or maintenant
if maintenant > derniere then n = math.min(capacite, n + (maintenant - derniere) * debit / 1000) end
local permis = 0
local attente = 0
if n >= 1 then
  n = n - 1
  permis = 1
else
  attente = math.ceil((1 - n) * 1000 / debit)
end
redis.call('HSET', KEYS[1], 'n', tostring(n), 't', tostring(math.max(maintenant, derniere)))
redis.call('PEXPIRE', KEYS[1], math.ceil(capacite * 1000 / debit) + 1000)
return { permis, math.floor(n), attente }
`;

function controler(p: Politique): void {
  if (!(Number.isInteger(p.capacite) && p.capacite >= 1 && p.parSeconde > 0 && Number.isFinite(p.parSeconde)))
    throw new Error(`politique de débit invalide : ${p.nom}`);
}

/** Seau local : même algorithme, horloge locale, taille bornée (les seaux pleins les plus anciens partent). */
class SeauxLocaux {
  private readonly seaux = new Map<string, { n: number; t: number }>();
  constructor(private readonly max = 100_000) {}

  consommer(cle: string, p: Politique, maintenant: number): Omit<Decision, 'degrade'> {
    const e = this.seaux.get(cle);
    let n = e?.n ?? p.capacite;
    const derniere = e?.t ?? maintenant;
    if (maintenant > derniere) n = Math.min(p.capacite, n + ((maintenant - derniere) * p.parSeconde) / 1000);
    let permis = false;
    let attenteMs = 0;
    if (n >= 1) {
      n -= 1;
      permis = true;
    } else attenteMs = Math.ceil(((1 - n) * 1000) / p.parSeconde);
    this.seaux.delete(cle);
    this.seaux.set(cle, { n, t: Math.max(maintenant, derniere) });
    if (this.seaux.size > this.max) {
      const plusAncienne = this.seaux.keys().next().value;
      if (plusAncienne !== undefined) this.seaux.delete(plusAncienne);
    }
    return { permis, restant: Math.floor(n), attenteMs };
  }
}

export class LimiteurDebit {
  private readonly locaux = new SeauxLocaux();

  constructor(
    private readonly valkey: Redis | undefined,
    private readonly signalerDegrade: (e: unknown) => void = () => undefined,
    private readonly horloge: () => number = Date.now,
    /** Espace de nommage des clés (plusieurs environnements peuvent partager un Valkey). */
    private readonly espace = 'souverain',
    /** P0-1 : politique effective, lue à chaud (réglages de la plateforme) ; absente : la politique du code. */
    private readonly ajuster?: (p: Politique) => Promise<Politique>,
  ) {
    if (!/^[a-z0-9-]{1,32}$/.test(espace)) throw new Error('espace Valkey invalide');
  }

  /** `cle` identifie l'appelant (jeton, utilisateur ou adresse) ; elle est préfixée par la politique. */
  async consommer(cle: string, base: Politique): Promise<Decision> {
    const p = this.ajuster === undefined ? base : await this.ajuster(base).catch(() => base);
    controler(p);
    const k = `${this.espace}:debit:${p.nom}:${cle}`;
    if (this.valkey !== undefined) {
      try {
        const r = (await this.valkey.eval(SCRIPT, 1, k, String(p.capacite), String(p.parSeconde))) as [
          number,
          number,
          number,
        ];
        return { permis: r[0] === 1, restant: r[1], attenteMs: r[2], degrade: false, politique: p };
      } catch (e) {
        this.signalerDegrade(e);
      }
    }
    return { ...this.locaux.consommer(k, p, this.horloge()), degrade: true, politique: p };
  }
}

/**
 * En-têtes de limitation (draft-ietf-httpapi-ratelimit-headers) et Retry-After (RFC 9110) en cas de refus.
 */
export function entetesDebit(base: Politique, d: Decision): Record<string, string> {
  const p = d.politique ?? base;
  const fenetre = Math.ceil(p.capacite / p.parSeconde);
  const e: Record<string, string> = {
    'RateLimit-Policy': `"${p.nom}";q=${String(p.capacite)};w=${String(fenetre)}`,
    RateLimit: `"${p.nom}";r=${String(Math.max(0, d.restant))};t=${String(Math.ceil(d.attenteMs / 1000))}`,
  };
  if (!d.permis) e['Retry-After'] = String(Math.max(1, Math.ceil(d.attenteMs / 1000)));
  return e;
}

/**
 * P0-1 : les politiques « lecture » et « ecriture » (rafale, recharge par seconde) suivent les réglages de la plateforme
 * `debit.lecture.*` et `debit.ecriture.*` ; les autres politiques restent celles du code. Le défaut est la politique du code.
 */
export function politiqueReglable(reglages: {
  lireEntier(cle: string): Promise<number>;
}): (p: Politique) => Promise<Politique> {
  return async (p) => {
    if (p.nom !== 'lecture' && p.nom !== 'ecriture') return p;
    const [capacite, parSeconde] = await Promise.all([
      reglages.lireEntier(`debit.${p.nom}.rafale`),
      reglages.lireEntier(`debit.${p.nom}.par_seconde`),
    ]);
    return { nom: p.nom, capacite, parSeconde };
  };
}
