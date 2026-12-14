/**
 * Banc des tests de médias : une application réelle (registre des noms, événement) pour une organisation du banc.
 */
import { randomBytes } from 'node:crypto';
import { transaction } from '../../apps/api/src/donnees/base.js';
import { enregistrerEvenement } from '../../apps/api/src/donnees/evenements.js';
import { reserver } from '../../apps/api/src/domaine/noms.js';
import type { Banc, Locataire } from './api-base.js';

/** Une application réelle (registre des noms, événement) de l'organisation. */
export async function creerApplication(
  b: Banc,
  l: Locataire,
  technique = `app-${randomBytes(4).toString('hex')}`,
): Promise<{ id: string; technique: string }> {
  const ctx = { auteur: 'essai:medias', correlation: randomBytes(6).toString('hex') };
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
    const e = await c.query<{ id: string }>('INSERT INTO extensions (nom, cree_par) VALUES ($1, $2) RETURNING id', [
      `x${randomBytes(4).toString('hex')}`,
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
    const nom = await reserver(c, ctx, `m${randomBytes(4).toString('hex')}`, extensionId);
    const ins = await c.query<{ id: string }>(
      `INSERT INTO applications (organisation_id, nom_id, identifiant_technique, nom, domaine, classe, manifeste)
       VALUES ($1, $2, $3, $4, $5, 'bronze', '{}') RETURNING id`,
      [l.organisationId, nom.id, technique, 'a', 'a.b'],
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
    return { id, technique };
  });
}
