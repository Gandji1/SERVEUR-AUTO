/**
 * Banc des tests de T5-01 (proxy de sortie, services transverses) : applications réelles dans PostgreSQL, avec la classe,
 * l'état et le manifeste voulus (registre des noms, événement). Aucune clé, aucun secret (ENG-10).
 */
import { randomBytes } from 'node:crypto';
import type pg from 'pg';
import { reserver } from '../../apps/api/src/domaine/noms.js';
import { transaction } from '../../apps/api/src/donnees/base.js';
import { enregistrerEvenement } from '../../apps/api/src/donnees/evenements.js';

export interface SortieDeclaree {
  readonly host: string;
  readonly port: number;
  readonly reason?: string;
}

export interface OptionsApplication {
  readonly classe?: 'bronze' | 'argent' | 'or';
  readonly etat?: string;
  readonly sorties?: readonly SortieDeclaree[];
  readonly sauvegarde?: 'daily' | 'hourly' | null;
  readonly limites?: boolean;
  readonly organisationId?: string;
}

export interface ApplicationEssai {
  readonly id: string;
  readonly technique: string;
  readonly organisationId: string;
}

export const manifesteEssai = (o: OptionsApplication): Record<string, unknown> => ({
  spec: {
    ...(o.sorties !== undefined
      ? {
          network: {
            egress: o.sorties.map((s) => ({
              host: s.host,
              port: s.port,
              reason: s.reason ?? 'appel de l’interface du prestataire',
            })),
          },
        }
      : {}),
    ...(o.sauvegarde === null ? {} : { backup: { schedule: o.sauvegarde ?? 'daily', retentionDays: 30 } }),
    ...(o.limites === false ? {} : { resources: { limits: { cpu: '500m', memory: '256Mi' } } }),
  },
});

/** Une application réelle, dans la classe, l'état et avec les sorties demandés. */
export async function creerApplicationEssai(
  proprietaire: pg.Pool,
  o: OptionsApplication = {},
): Promise<ApplicationEssai> {
  const ctx = { auteur: 'essai:t5-01', correlation: randomBytes(6).toString('hex') };
  return transaction(proprietaire, async (c) => {
    const ident = `essai-${randomBytes(4).toString('hex')}`;
    let organisationId = o.organisationId;
    if (organisationId === undefined) {
      const org = await c.query<{ id: string }>(
        'INSERT INTO organisations (identifiant, nom) VALUES ($1, $1) RETURNING id',
        [ident],
      );
      organisationId = org.rows[0]?.id ?? '';
      await enregistrerEvenement(c, {
        agregatType: 'organisation',
        agregatId: organisationId,
        version: 1,
        type: 'organisation.creee',
        donnees: {},
        correlation: ident,
      });
    }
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
    const technique = `app-${randomBytes(4).toString('hex')}`;
    const ins = await c.query<{ id: string }>(
      `INSERT INTO applications (organisation_id, nom_id, identifiant_technique, nom, domaine, classe, etat, manifeste)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING id`,
      [
        organisationId,
        nom.id,
        technique,
        'a',
        'a.b',
        o.classe ?? 'argent',
        o.etat ?? 'EN_SERVICE',
        JSON.stringify(manifesteEssai(o)),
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
      organisationId,
    });
    return { id, technique, organisationId };
  });
}

/** Remplace les sorties déclarées au manifeste (nouvelle version, avec son événement : ADM-13). */
export async function declarerSorties(
  proprietaire: pg.Pool,
  application: ApplicationEssai,
  sorties: readonly SortieDeclaree[],
  o: OptionsApplication = {},
): Promise<void> {
  await transaction(proprietaire, async (c) => {
    const r = await c.query<{ version: string }>(
      'UPDATE applications SET manifeste = $2, version = version + 1 WHERE id = $1 RETURNING version',
      [application.id, JSON.stringify(manifesteEssai({ ...o, sorties }))],
    );
    await enregistrerEvenement(c, {
      agregatType: 'application',
      agregatId: application.id,
      version: Number(r.rows[0]?.version),
      type: 'application.manifeste',
      donnees: {},
      correlation: 'essai',
      organisationId: application.organisationId,
    });
  });
}

export async function changerEtat(proprietaire: pg.Pool, application: ApplicationEssai, etat: string): Promise<void> {
  await transaction(proprietaire, async (c) => {
    const r = await c.query<{ version: string }>(
      'UPDATE applications SET etat = $2, version = version + 1 WHERE id = $1 RETURNING version',
      [application.id, etat],
    );
    await enregistrerEvenement(c, {
      agregatType: 'application',
      agregatId: application.id,
      version: Number(r.rows[0]?.version),
      type: `application.${etat.toLowerCase()}`,
      donnees: {},
      correlation: 'essai',
      organisationId: application.organisationId,
    });
  });
}
