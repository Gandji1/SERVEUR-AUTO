/**
 * Banc de T4-07 : un site réel (application EN_SERVICE, route de passerelle active, manifeste avec bloc `offline`) pour
 * une organisation du banc. Les écritures passent par le code de production, jamais par des lignes posées à la main
 * dans le registre des actions.
 */
import { randomBytes } from 'node:crypto';
import { reserver } from '../../apps/api/src/domaine/noms.js';
import { transaction } from '../../apps/api/src/donnees/base.js';
import { enregistrerEvenement } from '../../apps/api/src/donnees/evenements.js';
import type { Banc, Locataire } from './api-base.js';

export interface SiteEssai {
  readonly extension: string;
  readonly applicationId: string;
  readonly nom: string;
}

export async function creerSite(
  b: Banc,
  l: Locataire,
  offline: Record<string, unknown> | undefined,
  etat = 'EN_SERVICE',
): Promise<SiteEssai> {
  const ctx = { auteur: 'essai:hors-connexion', correlation: randomBytes(6).toString('hex') };
  return transaction(b.pool, async (c) => {
    const ident = `essai-${randomBytes(4).toString('hex')}`;
    const u = await c.query<{ id: string }>(
      "INSERT INTO utilisateurs (sujet_oidc, realm) VALUES ($1, 'plateforme') RETURNING id",
      [ident],
    );
    const utilisateurId = u.rows[0]?.id ?? '';
    await enregistrerEvenement(c, {
      agregatType: 'utilisateur',
      agregatId: utilisateurId,
      version: 1,
      type: 'utilisateur.cree',
      donnees: {},
      correlation: ident,
    });
    const ext = `x${randomBytes(4).toString('hex')}`;
    const e = await c.query<{ id: string }>('INSERT INTO extensions (nom, cree_par) VALUES ($1, $2) RETURNING id', [
      ext,
      utilisateurId,
    ]);
    const extensionId = e.rows[0]?.id ?? '';
    await enregistrerEvenement(c, {
      agregatType: 'extension',
      agregatId: extensionId,
      version: 1,
      type: 'extension.creee',
      donnees: {},
      correlation: ident,
    });
    const etiquette = `m${randomBytes(4).toString('hex')}`;
    const nom = await reserver(c, ctx, etiquette, extensionId);
    const manifeste = {
      apiVersion: 'souverain/v1',
      kind: 'Application',
      spec: offline === undefined ? {} : { offline },
    };
    const ins = await c.query<{ id: string }>(
      `INSERT INTO applications (organisation_id, nom_id, identifiant_technique, nom, domaine, classe, etat, manifeste)
       VALUES ($1, $2, $3, $4, $5, 'bronze', $6, $7) RETURNING id`,
      [
        l.organisationId,
        nom.id,
        `app-${randomBytes(4).toString('hex')}`,
        etiquette,
        `${etiquette}.${ext}`,
        etat,
        manifeste,
      ],
    );
    const id = ins.rows[0]?.id ?? '';
    await enregistrerEvenement(c, {
      agregatType: 'application',
      agregatId: id,
      version: 1,
      type: 'application.brouillon',
      donnees: {},
      correlation: ident,
      organisationId: l.organisationId,
    });
    const complet = `${etiquette}.${ext}`;
    await c.query(
      `INSERT INTO routes_application (application_id, nom_complet, espace, service, port, actif) VALUES ($1, $2, $3, 'web', 8080, true)`,
      [id, complet, `t-${etiquette}`],
    );
    return { applicationId: id, nom: complet, extension: ext };
  });
}
