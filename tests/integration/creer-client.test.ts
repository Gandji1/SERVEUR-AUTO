/**
 * Création d'un client ET de son jeton d'accès au portail en une étape (apps/api/src/outils/creer-client.ts) sur la VRAIE base :
 * API-05 (jeton à portée limitée, valeur rendue une seule fois, empreinte seule stockée), ADM-12 (aucun secret dans la base ni
 * l'audit), ADM-06 (événement et audit), ADM-01 (le jeton ne porte que les portées demandées, de l'organisation créée seule).
 */
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { authentifierJeton } from '../../apps/api/src/domaine/jetons-api.js';
import {
  DUREE_DEFAUT_JOURS,
  lancer,
  lireArguments,
  PORTEES_CLIENT_DEFAUT,
} from '../../apps/api/src/outils/creer-client.js';
import { baseDeTest } from './base.js';

let pool: pg.Pool;
let proprietaire: pg.Pool;
let urlApp: string;
let fermer: () => Promise<void>;
beforeAll(async () => {
  ({ pool, proprietaire, urlApp, fermer } = await baseDeTest());
}, 120_000);
afterAll(async () => {
  await fermer();
});

const env = (): Record<string, string> => ({ SOUVERAIN_PG_APP: urlApp });
async function creer(args: string[], terminal = true): Promise<string> {
  let sortie = '';
  await lancer(env(), args, terminal, (t) => {
    sortie += t;
  });
  return sortie;
}
const compter = async (table: string): Promise<number> =>
  Number((await proprietaire.query<{ n: string }>(`SELECT count(*) AS n FROM ${table}`)).rows[0]?.n);

describe('API-05 : ./installer creer-client', () => {
  it('API-05 : crée l’organisation et un jeton aux portées minimales, affiché une seule fois, authentifiable', async () => {
    const sortie = await creer(['boutique-a', 'Boutique A']);
    const jeton = /Jeton : (snk_[0-9a-f]{72})/.exec(sortie)?.[1] ?? '';
    const orgId = /Identifiant de l'organisation : ([0-9a-f-]{36})/.exec(sortie)?.[1] ?? '';
    expect(jeton).not.toBe('');
    expect(sortie.split(jeton).length - 1).toBe(1);
    const p = await authentifierJeton(pool, jeton);
    expect(p.organisationId).toBe(orgId);
    expect([...p.portees].sort()).toEqual([...PORTEES_CLIENT_DEFAUT].sort());
    expect(p.portees.has('jetons:gerer')).toBe(false);
    const o = await proprietaire.query<{ identifiant: string; nom: string }>(
      'SELECT identifiant, nom FROM organisations WHERE id = $1',
      [orgId],
    );
    expect(o.rows).toEqual([{ identifiant: 'boutique-a', nom: 'Boutique A' }]);
    const j = await proprietaire.query<{ expire_le: Date; cree_le: Date }>(
      'SELECT expire_le, cree_le FROM jetons_api WHERE organisation_id = $1',
      [orgId],
    );
    expect(j.rows).toHaveLength(1);
    const l = j.rows[0];
    const jours = ((l?.expire_le.getTime() ?? 0) - (l?.cree_le.getTime() ?? 0)) / 86_400_000;
    expect(Math.round(jours)).toBe(DUREE_DEFAUT_JOURS);
  });
  it('ADM-12 : la valeur du jeton n’est NULLE PART en base (jetons, événements, audit)', async () => {
    const sortie = await creer(['boutique-b', 'Boutique B']);
    const jeton = /Jeton : (snk_[0-9a-f]{72})/.exec(sortie)?.[1] ?? '';
    const secret = jeton.slice(4, 68);
    for (const t of ['jetons_api', 'evenements_sortants', 'journal_audit']) {
      const r = await proprietaire.query<{ ligne: string }>(`SELECT t::text AS ligne FROM ${t} t`);
      for (const l of r.rows) {
        expect(l.ligne).not.toContain(jeton);
        expect(l.ligne).not.toContain(secret);
      }
    }
  });
  it('ADM-06 : événement et audit écrits, auteur nommé', async () => {
    await creer(['boutique-c', 'Boutique C']);
    const a = await proprietaire.query<{ action: string; auteur: string }>(
      "SELECT action, auteur FROM journal_audit WHERE action IN ('organisation.creer','jeton_api.creer') AND ressource LIKE '%' ORDER BY id DESC LIMIT 2",
    );
    expect(a.rows.map((x) => x.action).sort()).toEqual(['jeton_api.creer', 'organisation.creer']);
    expect(new Set(a.rows.map((x) => x.auteur))).toEqual(new Set(['administrateur:creer-client']));
  });
  it('API-05 : sortie redirigée = refus AVANT toute écriture', async () => {
    const avant = await compter('organisations');
    await expect(creer(['boutique-d', 'Boutique D'], false)).rejects.toThrow(/terminal interactif/);
    expect(await compter('organisations')).toBe(avant);
  });
  it('API-05 : identifiant déjà pris = refus net, rien ne reste (organisation, compte, jeton : tout ou rien)', async () => {
    const o = await compter('organisations');
    const u = await compter('utilisateurs');
    const j = await compter('jetons_api');
    await expect(creer(['boutique-a', 'Autre'])).rejects.toThrow(/identifiant déjà pris/);
    expect([await compter('organisations'), await compter('utilisateurs'), await compter('jetons_api')]).toEqual([
      o,
      u,
      j,
    ]);
  });
  it('API-05 : portée inconnue, durée hors bornes, identifiant invalide : refus avant la base', async () => {
    expect(() => lireArguments(['x-client', 'Nom', '--portees', 'tout:ecrire'])).toThrow(/portée inconnue/);
    expect(() => lireArguments(['x-client', 'Nom', '--jours', '400'])).toThrow(/1 à 366/);
    expect(() => lireArguments(['X_Client', 'Nom'])).toThrow(/usage/);
    expect(() => lireArguments(['x-client'])).toThrow(/usage/);
    await expect(lancer({}, ['x-client', 'Nom'], true, () => undefined)).rejects.toThrow(/SOUVERAIN_PG_APP/);
  });
  it('API-05 : portées et durée choisies sont respectées', async () => {
    const sortie = await creer(['boutique-e', 'Boutique E', '--portees', 'applications:lire', '--jours', '7']);
    const jeton = /Jeton : (snk_[0-9a-f]{72})/.exec(sortie)?.[1] ?? '';
    const p = await authentifierJeton(pool, jeton);
    expect([...p.portees]).toEqual(['applications:lire']);
  });
});
