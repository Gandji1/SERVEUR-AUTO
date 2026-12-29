import { readFileSync } from 'node:fs';
import type { AdminIdentite, ClientKeycloak } from '../domaine/identite-visiteurs.js';

/**
 * T5-02 — administration de Keycloak (realm `visiteurs`) par l'API REST d'administration : clients des applications
 * adoptantes, lecture et suppression d'un compte (JUR-07). Compte de service du realm (client_credentials) dont le
 * secret est dans un FICHIER monté depuis un Secret : jamais dans l'environnement ni dans le dépôt (ENG-10).
 *
 * NON VÉRIFIÉ contre Keycloak (quay.io bloqué ici) : ce code est éprouvé contre un serveur d'administration de
 * test (tests/integration/admin-keycloak.test.ts) qui reproduit les chemins et les statuts documentés de l'API.
 */
export interface OptionsAdminKeycloak {
  /** Origine interne de Keycloak, ex. http://keycloak.souverain-identite:8080 (sans chemin). */
  readonly base: string;
  readonly realm: string;
  readonly client: string;
  /** Lecteur du secret du client (fichier monté) ; appelé à chaque obtention de jeton. */
  readonly secret: () => string;
  readonly fetch?: typeof fetch;
  readonly horloge?: () => number;
}

const SUJET = /^[A-Za-z0-9._:@|-]{1,255}$/;
const TAILLE_MAX = 1_048_576;

export class AdminKeycloakHttp implements AdminIdentite {
  private jeton: { valeur: string; expire: number } | undefined;
  constructor(private readonly o: OptionsAdminKeycloak) {
    if (!/^https?:\/\/[^/\s]+$/.test(o.base)) throw new Error('administration Keycloak : origine invalide');
    if (!/^[a-z0-9-]{1,63}$/.test(o.realm)) throw new Error('administration Keycloak : realm invalide');
  }

  private get f(): typeof fetch {
    return this.o.fetch ?? fetch;
  }
  private maintenant(): number {
    return (this.o.horloge ?? Date.now)();
  }

  private async acces(): Promise<string> {
    if (this.jeton !== undefined && this.jeton.expire > this.maintenant() + 30_000) return this.jeton.valeur;
    const r = await this.f(`${this.o.base}/realms/${this.o.realm}/protocol/openid-connect/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'client_credentials',
        client_id: this.o.client,
        client_secret: this.o.secret(),
      }),
      redirect: 'error',
      signal: AbortSignal.timeout(5000),
    });
    if (!r.ok) throw new Error(`administration Keycloak : jeton ${String(r.status)}`);
    const j = (await r.json()) as { access_token?: unknown; expires_in?: unknown };
    if (typeof j.access_token !== 'string' || typeof j.expires_in !== 'number')
      throw new Error('administration Keycloak : jeton illisible');
    this.jeton = { valeur: j.access_token, expire: this.maintenant() + j.expires_in * 1000 };
    return j.access_token;
  }

  private async appeler(methode: string, chemin: string, corps?: unknown): Promise<{ statut: number; json: unknown }> {
    const r = await this.f(`${this.o.base}/admin/realms/${this.o.realm}${chemin}`, {
      method: methode,
      headers: {
        authorization: `Bearer ${await this.acces()}`,
        ...(corps !== undefined ? { 'content-type': 'application/json' } : {}),
      },
      ...(corps !== undefined ? { body: JSON.stringify(corps) } : {}),
      redirect: 'error',
      signal: AbortSignal.timeout(10_000),
    });
    const texte = await r.text();
    if (texte.length > TAILLE_MAX) throw new Error('administration Keycloak : réponse trop grande');
    return { statut: r.status, json: texte === '' ? null : (JSON.parse(texte) as unknown) };
  }

  private async cherche(
    clientId: string,
  ): Promise<{ id: string; clientId: string; redirectUris: string[] } | undefined> {
    const r = await this.appeler('GET', `/clients?clientId=${encodeURIComponent(clientId)}&max=2`);
    if (r.statut !== 200) throw new Error(`administration Keycloak : clients ${String(r.statut)}`);
    return (r.json as { id: string; clientId: string; redirectUris: string[] }[]).find((c) => c.clientId === clientId);
  }

  async listerClients(): Promise<readonly { clientId: string; redirectUris: readonly string[] }[]> {
    const r = await this.appeler('GET', '/clients?max=10000');
    if (r.statut !== 200) throw new Error(`administration Keycloak : clients ${String(r.statut)}`);
    return (r.json as { clientId: string; redirectUris?: string[] }[]).map((c) => ({
      clientId: c.clientId,
      redirectUris: c.redirectUris ?? [],
    }));
  }

  async enregistrerClient(client: ClientKeycloak): Promise<void> {
    const existant = await this.cherche(client.clientId);
    const r =
      existant === undefined
        ? await this.appeler('POST', '/clients', client)
        : await this.appeler('PUT', `/clients/${encodeURIComponent(existant.id)}`, client);
    if (r.statut !== 201 && r.statut !== 204) throw new Error(`administration Keycloak : client ${String(r.statut)}`);
  }

  async supprimerClient(clientId: string): Promise<void> {
    const existant = await this.cherche(clientId);
    if (existant === undefined) return;
    const r = await this.appeler('DELETE', `/clients/${encodeURIComponent(existant.id)}`);
    if (r.statut !== 204 && r.statut !== 404) throw new Error(`administration Keycloak : client ${String(r.statut)}`);
  }

  async lireUtilisateur(sujet: string): Promise<{ profil: Record<string, unknown>; consentements: unknown[] } | null> {
    if (!SUJET.test(sujet)) throw new Error('administration Keycloak : sujet invalide');
    const u = await this.appeler('GET', `/users/${encodeURIComponent(sujet)}`);
    if (u.statut === 404) return null;
    if (u.statut !== 200) throw new Error(`administration Keycloak : compte ${String(u.statut)}`);
    const c = await this.appeler('GET', `/users/${encodeURIComponent(sujet)}/consents`);
    if (c.statut !== 200) throw new Error(`administration Keycloak : consentements ${String(c.statut)}`);
    return { profil: u.json as Record<string, unknown>, consentements: c.json as unknown[] };
  }

  async supprimerUtilisateur(sujet: string): Promise<void> {
    if (!SUJET.test(sujet)) throw new Error('administration Keycloak : sujet invalide');
    const r = await this.appeler('DELETE', `/users/${encodeURIComponent(sujet)}`);
    // 404 : déjà supprimé (idempotence) ; tout autre échec laisse la suppression « en attente ».
    if (r.statut !== 204 && r.statut !== 404)
      throw new Error(`administration Keycloak : suppression ${String(r.statut)}`);
  }
}

export const secretDeFichier = (chemin: string) => (): string => readFileSync(chemin, 'utf8').trim();
