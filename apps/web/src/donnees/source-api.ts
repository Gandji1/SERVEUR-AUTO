import {
  RefusSaisie,
  type Client,
  type EtatClient,
  type Extension,
  type SessionOuverte,
  type Source,
} from './source.js';

/**
 * Source API (T1-10) : le panneau parle au plan de contrôle sur la MÊME origine, authentifié par le témoin de
 * session HttpOnly (ADM-05) — aucun jeton n'est lisible par le code de la page. Toute écriture porte une clé
 * d'idempotence (API-04) ; les erreurs sont des Problem Details (API-02) rendus en français.
 */
interface Probleme {
  readonly code?: string;
  readonly detail?: string;
  readonly title?: string;
  readonly erreurs?: readonly { readonly chemin?: string; readonly code?: string }[];
}

export class ErreurApi extends Error {
  constructor(
    readonly statut: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

/** Messages des codes stables du serveur (contracts/openapi.yaml) ; un code inconnu garde le détail reçu. */
const MESSAGES: Readonly<Record<string, string>> = {
  ORGANIZATION_IDENTIFIER_TAKEN: 'Cet identifiant est déjà pris par un autre client.',
  EXTENSION_EXISTS: 'Cette extension existe déjà.',
  FORBIDDEN: 'Votre rôle ne permet pas cette action.',
  APPROVAL_REQUIRED: 'Cette action demande une approbation supplémentaire.',
  RATE_LIMITED: 'Trop de requêtes : patientez quelques secondes.',
  IDP_UNAVAILABLE: 'Le fournisseur d’identité est injoignable.',
};

const CHAMPS: Readonly<Record<string, string>> = { '/nom': 'nom', '/identifiant': 'identifiant' };
const CHAMP_DU_CODE: Readonly<Record<string, string>> = {
  ORGANIZATION_IDENTIFIER_TAKEN: 'identifiant',
  EXTENSION_EXISTS: 'extension',
  EXTENSION_REFUSED: 'extension',
};

export class SourceApi implements Source {
  readonly nom = 'api' as const;

  constructor(
    private readonly base = '/api/v1',
    private readonly allerA: (url: string) => void = (url) => {
      window.location.assign(url);
    },
    private readonly attenteTacheMs = 400,
  ) {}

  private async appel<T>(methode: 'GET' | 'POST', chemin: string, corps?: unknown): Promise<T> {
    const entetes: Record<string, string> = { accept: 'application/json' };
    if (methode === 'POST') {
      entetes['idempotency-key'] = crypto.randomUUID();
      entetes['content-type'] = 'application/json';
    }
    const r = await fetch(`${this.base}${chemin}`, {
      method: methode,
      headers: entetes,
      credentials: 'same-origin',
      cache: 'no-store',
      ...(methode === 'POST' ? { body: JSON.stringify(corps ?? {}) } : {}),
    });
    if (r.status === 401) {
      // Session absente, expirée (15 min d'inactivité, 12 h) ou révoquée : nouvelle connexion.
      this.allerA(`${this.base}/connexion`);
      throw new ErreurApi(401, 'UNAUTHENTICATED', 'Session expirée : reconnexion en cours.');
    }
    const texte = await r.text();
    const json = texte === '' ? undefined : (JSON.parse(texte) as unknown);
    if (!r.ok) {
      const p = (json ?? {}) as Probleme;
      const code = p.code ?? 'ERREUR';
      const message = MESSAGES[code] ?? p.detail ?? p.title ?? `Erreur ${String(r.status)}`;
      const champ = p.erreurs?.map((e) => CHAMPS[e.chemin ?? '']).find((c) => c !== undefined);
      if (r.status === 400 || r.status === 409 || r.status === 422)
        throw new RefusSaisie(champ ?? CHAMP_DU_CODE[code] ?? code.toLowerCase(), message);
      throw new ErreurApi(r.status, code, message);
    }
    return json as T;
  }

  private async tout<T>(chemin: string): Promise<T[]> {
    const elements: T[] = [];
    let suivant: string | null = null;
    do {
      const sep = chemin.includes('?') ? '&' : '?';
      const page: { elements: T[]; suivant: string | null } = await this.appel(
        'GET',
        suivant === null
          ? `${chemin}${sep}limite=200`
          : `${chemin}${sep}limite=200&curseur=${encodeURIComponent(suivant)}`,
      );
      elements.push(...page.elements);
      suivant = page.suivant;
    } while (suivant !== null);
    return elements;
  }

  async clients(): Promise<Client[]> {
    return (await this.tout<Client>('/organizations')).sort((a, b) => b.creeLe.localeCompare(a.creeLe));
  }

  creerClient(nom: string, identifiant: string): Promise<Client> {
    return this.appel('POST', '/organizations', { nom: nom.trim(), identifiant });
  }

  async changerEtatClient(id: string, vers: EtatClient): Promise<void> {
    const action = { ACTIVE: 'reactiver', SUSPENDUE: 'suspendre', SUPPRIMEE: 'supprimer' }[vers];
    const t = await this.appel<{ tacheId: string }>(
      'POST',
      `/organizations/${encodeURIComponent(id)}/actions/${action}`,
      {},
    );
    // API-04 : la tâche 202 est suivie jusqu'à son terme (au plus ~30 s), puis la liste est relue.
    for (let i = 0; i < 75; i++) {
      const etat = await this.appel<{ etat: string; erreur?: { code: string } }>(
        'GET',
        `/jobs/${encodeURIComponent(t.tacheId)}`,
      );
      if (etat.etat === 'REUSSIE') return;
      if (['ECHOUEE', 'COMPENSEE', 'ANNULEE'].includes(etat.etat))
        throw new ErreurApi(500, etat.erreur?.code ?? etat.etat, `L’action a échoué (${etat.etat}).`);
      await new Promise((ok) => setTimeout(ok, this.attenteTacheMs));
    }
    throw new ErreurApi(504, 'TIMEOUT', 'L’action est toujours en cours ; la liste sera à jour sous peu.');
  }

  async extensions(): Promise<Extension[]> {
    return this.tout<Extension>('/extensions');
  }

  creerExtension(nom: string): Promise<Extension> {
    return this.appel('POST', '/extensions', { nom });
  }

  sessions(): Promise<SessionOuverte[]> {
    return this.tout<SessionOuverte>('/sessions');
  }

  async revoquerSession(id: string): Promise<void> {
    await this.appel('POST', `/sessions/${encodeURIComponent(id)}/actions/revoquer`, {});
  }

  async deconnecter(): Promise<void> {
    const r = await this.appel<{ finSession: string }>('POST', '/deconnexion', {});
    this.allerA(r.finSession);
  }
}
