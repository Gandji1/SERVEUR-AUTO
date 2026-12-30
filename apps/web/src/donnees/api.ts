import { t, tSi } from '../messages.js';
import { ErreurApi } from './source-api.js';

/**
 * Client HTTP des écrans de la console (A4) : le plan de contrôle sur la MÊME origine (/api/v1), authentifié par le
 * témoin de session HttpOnly (ADM-05) — aucun jeton n'est lisible par la page. Une route qui ne sert que les jetons d'API
 * de locataire (applications, consommation, jetons : voir le contrat) s'appelle avec un jeton tenu EN MÉMOIRE
 * seulement (portail locataire) : il n'est ni stocké, ni journalisé, ni envoyé ailleurs que sur cette origine.
 *
 * Toute écriture porte une clé d'idempotence (API-04) ; les erreurs sont des Problem Details (API-02) rendus en
 * français ; 403 est un refus de DROIT (le serveur décide, ADM-01), 401 une session absente ou expirée.
 */
interface Probleme {
  readonly code?: string;
  readonly detail?: string;
  readonly title?: string;
}

export interface Page<T> {
  readonly elements: T[];
  readonly suivant: string | null;
}

export interface TacheAcceptee {
  readonly tacheId: string;
  readonly etat: string;
  readonly ressourceId?: string;
}

export type Corps = Record<string, unknown>;

const TERMINALES = ['ECHOUEE', 'COMPENSEE', 'ANNULEE'];

export class ClientApi {
  constructor(
    private readonly options: {
      readonly base?: string;
      /** Jeton d'API de locataire tenu en mémoire (portail) ; absent : session du panneau. */
      readonly jeton?: string;
      readonly allerA?: (url: string) => void;
      readonly attenteTacheMs?: number;
    } = {},
  ) {}

  get base(): string {
    return this.options.base ?? '/api/v1';
  }

  /** Vrai si l'appelant s'authentifie par jeton d'API (portail) plutôt que par session du panneau. */
  get parJeton(): boolean {
    return this.options.jeton !== undefined;
  }

  private entetes(ecriture: boolean, accept: string): Record<string, string> {
    const e: Record<string, string> = { accept };
    if (this.options.jeton !== undefined) e['authorization'] = `Bearer ${this.options.jeton}`;
    if (ecriture) {
      e['idempotency-key'] = crypto.randomUUID();
      e['content-type'] = 'application/json';
    }
    return e;
  }

  private async erreurDe(r: Response): Promise<ErreurApi> {
    if (r.status === 401 && !this.parJeton) {
      // Session absente, expirée (15 min d'inactivité, 12 h) ou révoquée : nouvelle connexion.
      const aller =
        this.options.allerA ??
        ((u: string): void => {
          window.location.assign(u);
        });
      aller(`${this.base}/connexion`);
      return new ErreurApi(401, 'UNAUTHENTICATED', t('erreur.session_expiree'));
    }
    let p: Probleme = {};
    try {
      p = (await r.json()) as Probleme;
    } catch {
      /* corps absent ou illisible : le statut seul parle */
    }
    const code = p.code ?? (r.status === 401 ? 'TOKEN_INVALID' : 'ERREUR');
    const parStatut = r.status === 403 ? t('erreur.droit_refuse') : r.status >= 500 ? t('erreur.serveur') : undefined;
    const message =
      tSi(`erreur.${code}`) ?? p.detail ?? parStatut ?? p.title ?? t('erreur.http', { statut: String(r.status) });
    return new ErreurApi(r.status, code, message);
  }

  private async appeler(methode: 'GET' | 'POST' | 'PUT', chemin: string, corps?: unknown, accept = 'application/json') {
    const r = await fetch(`${this.base}${chemin}`, {
      method: methode,
      headers: this.entetes(methode !== 'GET', accept),
      credentials: 'same-origin',
      cache: 'no-store',
      ...(methode !== 'GET' ? { body: JSON.stringify(corps ?? {}) } : {}),
    });
    if (!r.ok) throw await this.erreurDe(r);
    return r;
  }

  async lire<T>(chemin: string): Promise<T> {
    return (await (await this.appeler('GET', chemin)).json()) as T;
  }

  async ecrire<T>(chemin: string, corps: unknown = {}): Promise<T> {
    const r = await this.appeler('POST', chemin, corps);
    const texte = await r.text();
    return (texte === '' ? undefined : JSON.parse(texte)) as T;
  }

  /** Remplacement d'une ressource (PUT, avec clé d'idempotence). */
  async remplacer<T>(chemin: string, corps: unknown = {}): Promise<T> {
    const r = await this.appeler('PUT', chemin, corps);
    const texte = await r.text();
    return (texte === '' ? undefined : JSON.parse(texte)) as T;
  }

  /** Toutes les pages d'une liste paginée par curseur (API-03), au plus `max` éléments. */
  async tout<T>(chemin: string, max = 2000): Promise<T[]> {
    const elements: T[] = [];
    let suivant: string | null = null;
    do {
      const sep = chemin.includes('?') ? '&' : '?';
      const page: Page<T> = await this.lire(
        suivant === null
          ? `${chemin}${sep}limite=200`
          : `${chemin}${sep}limite=200&curseur=${encodeURIComponent(suivant)}`,
      );
      elements.push(...page.elements);
      suivant = page.suivant;
    } while (suivant !== null && elements.length < max);
    return elements;
  }

  /** Texte brut d'une route (export NDJSON, CSV, métriques). */
  async texte(chemin: string): Promise<string> {
    return (await this.appeler('GET', chemin, undefined, '*/*')).text();
  }

  /** Texte brut d'une route et un en-tête de la réponse (paquet de diagnostic : son empreinte). */
  async texteEtEntete(chemin: string, entete: string): Promise<{ texte: string; entete: string | null }> {
    const r = await this.appeler('GET', chemin, undefined, '*/*');
    return { texte: await r.text(), entete: r.headers.get(entete) };
  }

  /** Octets d'une route (téléchargement d'un élément chiffré) avec la somme annoncée par le serveur. */
  async octets(chemin: string): Promise<{ octets: Blob; sha256: string | null }> {
    const r = await this.appeler('GET', chemin, undefined, '*/*');
    return { octets: await r.blob(), sha256: r.headers.get('x-content-sha256') };
  }

  /** API-04 : suit une tâche 202 jusqu'à son terme (au plus ~30 s). */
  async suivreTache(tacheId: string): Promise<void> {
    const attente = this.options.attenteTacheMs ?? 400;
    for (let i = 0; i < 75; i++) {
      const etat = await this.lire<{ etat: string; erreur?: { code: string } }>(`/jobs/${encodeURIComponent(tacheId)}`);
      if (etat.etat === 'REUSSIE') return;
      if (TERMINALES.includes(etat.etat) || etat.etat === 'ECHOUEE')
        throw new ErreurApi(
          500,
          etat.erreur?.code ?? etat.etat,
          t('erreur.action_echouee', { etat: tSi(`etat.${etat.etat}`) ?? etat.etat }),
        );
      await new Promise((ok) => setTimeout(ok, attente));
    }
    throw new ErreurApi(504, 'TIMEOUT', t('erreur.action_en_cours'));
  }

  /** Écriture qui répond 202 : la tâche est suivie jusqu'à son terme. */
  async ecrireEtSuivre(chemin: string, corps: unknown = {}): Promise<void> {
    const tache = await this.ecrire<TacheAcceptee>(chemin, corps);
    await this.suivreTache(tache.tacheId);
  }
}

/** Message d'une erreur quelconque, sinon le message générique donné. */
/** Erreur dont le message est déjà du catalogue français (jamais une trace technique du navigateur). */
export class ErreurLocale extends Error {}

/** Message affichable : celui du serveur (français, via le catalogue) ou de l'écran ; tout autre échec (réseau…) : `defaut`. */
export const messageErreur = (e: unknown, defaut: string): string =>
  e instanceof ErreurApi || e instanceof ErreurLocale ? e.message : defaut;
