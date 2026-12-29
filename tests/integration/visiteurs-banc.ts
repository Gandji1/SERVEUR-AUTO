/**
 * Banc de T5-02 : activation d'un service transverse pour l'essai (SVC-13 : essais réussis puis activation, avec le code
 * de production) et administration de Keycloak SIMULÉE EN MÉMOIRE (comptes, consentements, clients). Elle éprouve nos
 * appels ; elle ne dit rien du comportement de Keycloak (non vérifié ici).
 */
import { createHash } from 'node:crypto';
import type pg from 'pg';
import type { AdminIdentite, ClientKeycloak } from '../../apps/api/src/domaine/identite-visiteurs.js';
import {
  activerService,
  CATALOGUE_SERVICES,
  enregistrerEssais,
  enregistrerService,
  essaisRequis,
  type ContexteServices,
} from '../../apps/api/src/domaine/services-transverses.js';
import { transaction } from '../../apps/api/src/donnees/base.js';
import { creerApplicationEssai } from './services-banc.js';

const X = { auteur: 'oidc:operateur-essai', correlation: 'essai-visiteurs' };

export async function activerPourEssai(
  pool: pg.Pool,
  proprietaire: pg.Pool,
  code: 'annuaire' | 'identite',
): Promise<void> {
  const app = await creerApplicationEssai(proprietaire, { classe: 'argent' });
  const r = await pool.query<{ region: string }>('SELECT region_locale() AS region');
  const ctx: ContexteServices = {
    region: r.rows[0]?.region ?? '',
    cycle: { activer: () => Promise.resolve(), desactiver: () => Promise.resolve() },
  };
  const d = CATALOGUE_SERVICES.find((s) => s.code === code);
  await transaction(pool, (c) => enregistrerService(c, X, ctx, { code, region: ctx.region, applicationId: app.id }));
  await transaction(pool, (c) =>
    enregistrerEssais(c, X, ctx, {
      code,
      region: ctx.region,
      rapport: {
        resultat: 'REUSSI',
        couverts: essaisRequis(d as never),
        reference: `rapport-${code}`,
        empreinte: createHash('sha256').update(code).digest('hex'),
      },
    }),
  );
  await transaction(pool, (c) => activerService(c, X, ctx, { code, region: ctx.region }));
}

export class AdminLocal implements AdminIdentite {
  readonly utilisateurs = new Map<string, { profil: Record<string, unknown>; consentements: unknown[] }>();
  readonly clients = new Map<string, ClientKeycloak>();
  readonly appels: string[] = [];
  panne = false;

  private verifier(): void {
    if (this.panne) throw new Error('Keycloak injoignable');
  }
  listerClients(): Promise<readonly { clientId: string; redirectUris: readonly string[] }[]> {
    this.verifier();
    return Promise.resolve(
      [...this.clients.values()].map((c) => ({ clientId: c.clientId, redirectUris: c.redirectUris })),
    );
  }
  enregistrerClient(c: ClientKeycloak): Promise<void> {
    this.verifier();
    this.appels.push(`enregistrer:${c.clientId}`);
    this.clients.set(c.clientId, c);
    return Promise.resolve();
  }
  supprimerClient(id: string): Promise<void> {
    this.verifier();
    this.appels.push(`supprimerClient:${id}`);
    this.clients.delete(id);
    return Promise.resolve();
  }
  lireUtilisateur(sujet: string): Promise<{ profil: Record<string, unknown>; consentements: unknown[] } | null> {
    this.verifier();
    return Promise.resolve(this.utilisateurs.get(sujet) ?? null);
  }
  supprimerUtilisateur(sujet: string): Promise<void> {
    this.verifier();
    this.appels.push(`supprimerUtilisateur:${sujet}`);
    this.utilisateurs.delete(sujet);
    return Promise.resolve();
  }
}
