/**
 * Banc des essais de facturation (T5-06, T5-07) : organisations, applications, mesures de consommation, paramètres,
 * plans et séries sur une VRAIE base PostgreSQL. Aucune valeur de production : devise, taux, prix et délais sont ceux de
 * l'essai (le MOA fixe les siens). Les mesures sont inscrites dans le registre d'ADM-09 comme le fait la collecte.
 */
import { randomBytes } from 'node:crypto';
import type pg from 'pg';
import { creerOrganisation, type Contexte } from '../../apps/api/src/domaine/organisations.js';
import { reserver } from '../../apps/api/src/domaine/noms.js';
import {
  creerSerie,
  publierParametres,
  publierPlan,
  type Classe,
  type NouveauxParametres,
} from '../../apps/api/src/domaine/facturation-tarifs.js';
import { transaction } from '../../apps/api/src/donnees/base.js';
import { enregistrerEvenement } from '../../apps/api/src/donnees/evenements.js';

export const ctx = (): Contexte => ({ auteur: 'essai:facturation', correlation: randomBytes(8).toString('hex') });
export const sfx = (): string => randomBytes(3).toString('hex');

/** Mois UTC « AAAA-MM » situé `n` mois avant le mois courant (toujours clos). */
export function moisPasse(n: number): string {
  const d = new Date();
  const t = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() - n, 1));
  return t.toISOString().slice(0, 7);
}
export const debutDe = (mois: string): Date => new Date(`${mois}-01T00:00:00Z`);

export const PARAMETRES_ESSAI: NouveauxParametres = {
  devise: 'XOF',
  decimales: 0,
  taxes: [{ code: 'TVA', libelle: 'Taxe essai', taux_pb: 1800 }],
  mentions: ['Mention légale d’essai'],
  echeanceJours: 30,
  rappelJours: 0,
  preavisJours: 7,
  limitationJours: 14,
  suspensionJours: 21,
  suppressionJours: 90,
};
/** Prix d'essai en millionièmes d'unité par unité de facturation (un Gio-mois à 1 000 XOF = 1 000 000 000). */
export const PRIX_ESSAI: Readonly<
  Record<Classe, Readonly<Record<'processeur' | 'memoire' | 'stockage' | 'trafic' | 'sauvegardes', number>>>
> = {
  statique: { processeur: 0, memoire: 0, stockage: 500_000_000, trafic: 100_000_000, sauvegardes: 100_000_000 },
  bronze: {
    processeur: 8_000_000_000,
    memoire: 2_000_000_000,
    stockage: 600_000_000,
    trafic: 150_000_000,
    sauvegardes: 100_000_000,
  },
  argent: {
    processeur: 12_000_000_000,
    memoire: 3_000_000_000,
    stockage: 700_000_000,
    trafic: 200_000_000,
    sauvegardes: 100_000_000,
  },
  or: {
    processeur: 20_000_000_000,
    memoire: 5_000_000_000,
    stockage: 900_000_000,
    trafic: 250_000_000,
    sauvegardes: 100_000_000,
  },
};

export interface BancFacturation {
  readonly plateforme: { utilisateurId: string; extensionId: string };
}

export async function preparerPlateforme(pool: pg.Pool): Promise<BancFacturation['plateforme']> {
  return transaction(pool, async (c) => {
    const ident = `fact-${sfx()}`;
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
      `f${sfx()}`,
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
    return { utilisateurId, extensionId };
  });
}

export async function nouvelleOrganisation(pool: pg.Pool): Promise<string> {
  const ident = `org-${sfx()}${sfx()}`;
  return transaction(pool, (c) => creerOrganisation(c, ctx(), ident, `Organisation ${ident}`));
}

export async function nouvelleApplication(
  pool: pg.Pool,
  p: BancFacturation['plateforme'],
  organisationId: string,
  classe: Classe,
  nom = `app${sfx()}`,
): Promise<string> {
  return transaction(pool, async (c) => {
    const n = await reserver(c, ctx(), `n${sfx()}${sfx()}`, p.extensionId);
    const r = await c.query<{ id: string }>(
      `INSERT INTO applications (organisation_id, nom_id, identifiant_technique, nom, domaine, classe, etat, manifeste)
       VALUES ($1, $2, $3, $4, $5, $6, 'EN_SERVICE', '{}'::jsonb) RETURNING id`,
      [organisationId, n.id, `${nom}-${randomBytes(4).toString('hex')}`, nom, `${nom}.essai`, classe],
    );
    const id = r.rows[0]?.id ?? '';
    await enregistrerEvenement(c, {
      agregatType: 'application',
      agregatId: id,
      version: 1,
      type: 'application.brouillon',
      donnees: {},
      correlation: 'essai',
      organisationId,
    });
    return nom;
  });
}

export interface MesuresMois {
  readonly memoire?: number;
  readonly processeur?: number;
  readonly stockage?: number;
  readonly trafic?: number;
}
/** Inscrit une mesure de chaque grandeur donnée, au milieu du mois (fin de période dans ]début, fin]). */
export async function poserMesures(
  pool: pg.Pool,
  organisationId: string,
  application: string,
  mois: string,
  m: MesuresMois,
): Promise<void> {
  const milieu = new Date(debutDe(mois).getTime() + 14 * 86_400_000);
  const grandeurs = Object.entries(m) as ['memoire' | 'processeur' | 'stockage' | 'trafic', number][];
  for (const [grandeur, valeur] of grandeurs)
    await pool.query(
      `INSERT INTO mesures_consommation (organisation_id, application, grandeur, unite, valeur, periode_debut, periode_fin, source)
       VALUES ($1, $2, $3, $4, $5, $6, $6, 'essai')`,
      [organisationId, application, grandeur, grandeur === 'processeur' ? 'millicoeur' : 'octet', valeur, milieu],
    );
}

/** Paramètres, un plan par classe (première version, antidatée : mise en service) et les deux séries de la région « mere ». */
export async function configurerFacturation(
  pool: pg.Pool,
  p: Partial<NouveauxParametres> = {},
  options: { series?: boolean } = {},
): Promise<void> {
  const x = ctx();
  await transaction(pool, async (c) => {
    await publierParametres(c, x, { ...PARAMETRES_ESSAI, ...p }, new Date());
    for (const classe of ['statique', 'bronze', 'argent', 'or'] as const)
      await publierPlan(
        c,
        x,
        { classe, libelle: `Plan ${classe}`, effetLe: new Date('2020-01-01T00:00:00Z'), prix: PRIX_ESSAI[classe] },
        new Date(),
      );
    if (options.series !== false) {
      await creerSerie(c, x, { code: 'f-mere', type: 'facture', region: 'mere', prefixe: 'FAC-MERE', largeur: 6 });
      await creerSerie(c, x, { code: 'a-mere', type: 'avoir', region: 'mere', prefixe: 'AVO-MERE', largeur: 6 });
    }
  });
}

/** Un locataire mesuré sur `mois` : une application « bronze » avec 1 Gio de mémoire moyenne, 500 millicœurs, 2 Gio, 3 Gio de trafic. */
export async function locataireMesure(
  pool: pg.Pool,
  p: BancFacturation['plateforme'],
  mois: string,
  classe: Classe = 'bronze',
): Promise<{ organisationId: string; application: string }> {
  const organisationId = await nouvelleOrganisation(pool);
  const application = await nouvelleApplication(pool, p, organisationId, classe);
  await poserMesures(pool, organisationId, application, mois, {
    memoire: 2 ** 30,
    processeur: 500,
    stockage: 2 * 2 ** 30,
    trafic: 3 * 2 ** 30,
  });
  return { organisationId, application };
}
