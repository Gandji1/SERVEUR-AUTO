/**
 * T5-02, SVC-01 — annuaire et recherche interne des sites actifs, sur PostgreSQL réel et sous le rôle applicatif :
 * recherche par nom, catégorie et mots-clés déclarés ; aucune indexation sans consentement ; retrait à tout moment ;
 * seuls les sites actifs sont servis ; service inactif tant que ses essais n'ont pas réussi (SVC-13, T5-01).
 */
import { createHash, randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  consentirAnnuaire,
  lireDeclaration,
  rechercherAnnuaire,
  retirerAnnuaire,
  serviceActif,
  validerDeclaration,
} from '../../apps/api/src/domaine/annuaire.js';
import {
  activerService,
  enregistrerEssais,
  enregistrerService,
  essaisRequis,
  CATALOGUE_SERVICES,
  type ContexteServices,
} from '../../apps/api/src/domaine/services-transverses.js';
import { transaction } from '../../apps/api/src/donnees/base.js';
import { baseDeTest } from './base.js';
import { creerApplicationEssai, type ApplicationEssai } from './services-banc.js';

const X = { auteur: 'oidc:locataire-essai', correlation: 'essai-annuaire' };
let base: Awaited<ReturnType<typeof baseDeTest>>;
const tx = <T>(f: Parameters<typeof transaction<T>>[1]): Promise<T> => transaction(base.pool, f);
const sfx = randomBytes(3).toString('hex');

beforeAll(async () => {
  base = await baseDeTest();
}, 120_000);
afterAll(async () => {
  await base.fermer();
});

const declarer = (
  a: ApplicationEssai,
  titre: string,
  categorie = 'education',
  motsCles: string[] = [],
): ReturnType<typeof consentirAnnuaire> =>
  tx((c) => consentirAnnuaire(c, X, a.organisationId, a.id, { titre, categorie, motsCles }));
const chercher = (q?: string, categorie?: string, limite = 50) =>
  rechercherAnnuaire(base.pool, {
    ...(q !== undefined ? { q } : {}),
    ...(categorie !== undefined ? { categorie } : {}),
    limite,
  });
const titres = async (q?: string, categorie?: string): Promise<string[]> =>
  (await chercher(q, categorie)).map((r) => r.titre).sort();

describe('SVC-01 — consentement et retrait', () => {
  it('SVC-01 : sans consentement, un site actif n’est ni dans l’index ni dans les résultats', async () => {
    const a = await creerApplicationEssai(base.proprietaire);
    expect(await lireDeclaration(base.pool, a.organisationId, a.id)).toBeNull();
    expect(await titres(`rien${sfx}`)).toEqual([]);
    const n = await base.pool.query('SELECT 1 FROM annuaire_sites WHERE application_id = $1', [a.id]);
    expect(n.rowCount).toBe(0);
  });

  it('SVC-01 : le consentement indexe le site (nom, catégorie, mots-clés) ; le retrait supprime tout, à tout moment', async () => {
    const a = await creerApplicationEssai(base.proprietaire);
    const v = await declarer(a, `Bibliothèque ${sfx}`, 'culture', ['Lecture', 'prêt']);
    expect(v).toMatchObject({ indexe: true, consentiPar: X.auteur, motsCles: ['lecture', 'prêt'] });
    expect(await titres(`bibliotheque ${sfx}`)).toEqual([`Bibliothèque ${sfx}`]);
    expect(await titres('lecture', 'culture')).toContain(`Bibliothèque ${sfx}`);
    expect(await titres('lecture', 'sante')).not.toContain(`Bibliothèque ${sfx}`);
    expect(await tx((c) => retirerAnnuaire(c, X, a.organisationId, a.id))).toBe(true);
    expect(await titres(`bibliotheque ${sfx}`)).toEqual([]);
    const reste = await base.pool.query('SELECT 1 FROM annuaire_sites WHERE application_id = $1', [a.id]);
    expect(reste.rowCount).toBe(0);
    // Un second retrait est sans effet (idempotent).
    expect(await tx((c) => retirerAnnuaire(c, X, a.organisationId, a.id))).toBe(false);
  });

  it('SVC-01 : le consentement se donne pour SA propre application seulement (404 sinon, sans fuite d’existence)', async () => {
    const a = await creerApplicationEssai(base.proprietaire);
    const autre = await creerApplicationEssai(base.proprietaire);
    await expect(
      tx((c) => consentirAnnuaire(c, X, autre.organisationId, a.id, { titre: 'Vol', categorie: 'x1', motsCles: [] })),
    ).rejects.toMatchObject({ code: 'APPLICATION_NOT_FOUND', statut: 404 });
    await expect(tx((c) => retirerAnnuaire(c, X, autre.organisationId, a.id))).rejects.toMatchObject({ statut: 404 });
    await expect(lireDeclaration(base.pool, autre.organisationId, a.id)).rejects.toMatchObject({ statut: 404 });
    const n = await base.pool.query('SELECT 1 FROM annuaire_sites WHERE application_id = $1', [a.id]);
    expect(n.rowCount).toBe(0);
  });

  it('SVC-01 : consentement et retrait sont audités', async () => {
    const a = await creerApplicationEssai(base.proprietaire);
    await declarer(a, `Audité ${sfx}`);
    await tx((c) => retirerAnnuaire(c, X, a.organisationId, a.id));
    const r = await base.proprietaire.query<{ action: string }>(
      'SELECT action FROM journal_audit WHERE ressource = $1 ORDER BY date',
      [`application/${a.id}`],
    );
    expect(r.rows.map((l) => l.action)).toEqual(['annuaire.consentement', 'annuaire.retrait']);
  });
});

describe('SVC-01 — seuls les sites actifs sont servis', () => {
  it.each(['ARRETEE', 'DESACTIVEE', 'SUSPENDUE', 'BROUILLON', 'ECHEC'])(
    'SVC-01 : une application %s consentante n’apparaît pas',
    async (etat) => {
      const a = await creerApplicationEssai(base.proprietaire, { etat });
      const v = await declarer(a, `Inactif ${etat} ${sfx}`);
      expect(v.indexe).toBe(false);
      expect(await titres(`inactif ${etat.toLowerCase()} ${sfx}`)).toEqual([]);
    },
  );

  it('SVC-01 : une application dégradée reste servie ; une organisation suspendue ne l’est plus', async () => {
    const a = await creerApplicationEssai(base.proprietaire, { etat: 'DEGRADEE' });
    await declarer(a, `Degradee ${sfx}`);
    expect(await titres(`degradee ${sfx}`)).toHaveLength(1);
    await base.proprietaire.query('ALTER TABLE organisations DISABLE TRIGGER ALL');
    await base.proprietaire.query("UPDATE organisations SET etat = 'SUSPENDUE' WHERE id = $1", [a.organisationId]);
    await base.proprietaire.query('ALTER TABLE organisations ENABLE TRIGGER ALL');
    expect(await titres(`degradee ${sfx}`)).toEqual([]);
  });

  it('SVC-01 : une application qui s’arrête sort des résultats puis y revient, sans nouvelle action du locataire', async () => {
    const a = await creerApplicationEssai(base.proprietaire);
    await declarer(a, `Cycle ${sfx}`);
    expect(await titres(`cycle ${sfx}`)).toHaveLength(1);
    const maj = async (etat: string) => {
      await base.proprietaire.query('ALTER TABLE applications DISABLE TRIGGER ALL');
      await base.proprietaire.query('UPDATE applications SET etat = $2 WHERE id = $1', [a.id, etat]);
      await base.proprietaire.query('ALTER TABLE applications ENABLE TRIGGER ALL');
    };
    await maj('ARRETEE');
    expect(await titres(`cycle ${sfx}`)).toEqual([]);
    await maj('EN_SERVICE');
    expect(await titres(`cycle ${sfx}`)).toHaveLength(1);
  });
});

describe('SVC-01 — recherche', () => {
  it('SVC-01 : accents repliés, préfixe du dernier terme, titre avant mots-clés, tri stable et page suivante', async () => {
    const k = `zq${sfx}`;
    const a1 = await creerApplicationEssai(base.proprietaire);
    const a2 = await creerApplicationEssai(base.proprietaire);
    const a3 = await creerApplicationEssai(base.proprietaire);
    await declarer(a1, `École ${k}`, 'education', []);
    await declarer(a2, 'Autre site', 'education', [k]);
    await declarer(a3, `Marché ${k} central`, 'commerce', []);
    expect(await titres(`ecole ${k}`)).toEqual([`École ${k}`]);
    expect(await titres(`ECOLE ${k}`)).toEqual([`École ${k}`]);
    expect(await titres(`écol`)).toContain(`École ${k}`);
    const res = await chercher(k);
    expect(res.map((r) => r.titre)).toHaveLength(3);
    // Un terme du titre pèse plus qu'un mot-clé.
    expect(res[2]?.titre).toBe('Autre site');
    expect(await titres(k, 'commerce')).toEqual([`Marché ${k} central`]);
    // Pages de 1 : chaque site une fois, dans l'ordre.
    const vus: string[] = [];
    let apres: readonly [string, string] | undefined;
    for (let i = 0; i < 5; i++) {
      const p = await rechercherAnnuaire(base.pool, { q: k, limite: 1, ...(apres !== undefined ? { apres } : {}) });
      if (p.length === 0) break;
      vus.push(p[0]?.titre ?? '');
      apres = [p[0]?.rang ?? '', p[0]?.applicationId ?? ''];
    }
    expect(vus).toEqual(res.map((r) => r.titre));
  });

  it('SVC-01 : la syntaxe de requête n’est jamais exécutée ; requêtes hostiles sans erreur ni fuite', async () => {
    const a = await creerApplicationEssai(base.proprietaire);
    await declarer(a, `Sûr ${sfx}`);
    for (const q of ["'; DROP TABLE annuaire_sites; --", '& | !', '(((', '\\', 'a'.repeat(100), '":*', "' OR 1=1 --"])
      await expect(chercher(q), q).resolves.toBeDefined();
    expect(await titres(`sur ${sfx} | !zzz`)).toEqual([]); // `|` n'est pas un OU de tsquery : opérateur ignoré, terme exigé
    await expect(chercher('a'.repeat(101))).rejects.toMatchObject({ statut: 400 });
    await expect(chercher('x', 'Pas Valide')).rejects.toMatchObject({ statut: 400 });
    const n = await base.pool.query<{ n: number }>('SELECT count(*)::int AS n FROM annuaire_sites');
    expect(n.rows[0]?.n).toBeGreaterThan(0);
  });

  it('SVC-01 : la recherche ne renvoie que des champs publics (pas d’organisation, pas de consentement)', async () => {
    const a = await creerApplicationEssai(base.proprietaire);
    await declarer(a, `Public ${sfx}`);
    const [r] = await chercher(`public ${sfx}`);
    expect(Object.keys(r ?? {}).sort()).toEqual(
      ['applicationId', 'categorie', 'domaine', 'motsCles', 'nom', 'rang', 'titre'].sort(),
    );
  });
});

describe('SVC-01 — validation et base', () => {
  it('SVC-01 : titre, catégorie et mots-clés hors forme sont refusés ; les mots-clés sont dédoublonnés', () => {
    expect(() => validerDeclaration({ titre: 'a', categorie: 'ok', motsCles: [] })).toThrow();
    expect(() => validerDeclaration({ titre: 'ok', categorie: 'Pas Ok', motsCles: [] })).toThrow();
    expect(() => validerDeclaration({ titre: 'ok', categorie: 'ok', motsCles: ['a,b'] })).toThrow();
    expect(() =>
      validerDeclaration({
        titre: 'ok',
        categorie: 'ok',
        motsCles: Array.from({ length: 11 }, (_, i) => `mot${String(i)}`),
      }),
    ).toThrow();
    expect(validerDeclaration({ titre: ' ok ', categorie: 'ok', motsCles: ['Mot', 'mot'] })).toEqual({
      titre: 'ok',
      categorie: 'ok',
      motsCles: ['mot'],
    });
  });

  it('SVC-01 : la base refuse en SQL direct un mot-clé trop long, un secret reconnaissable et un titre à contrôle', async () => {
    const a = await creerApplicationEssai(base.proprietaire);
    const ins = (titre: string, mots: string[]) =>
      base.pool.query(
        "INSERT INTO annuaire_sites (application_id, titre, categorie, mots_cles, consenti_par) VALUES ($1, $2, 'x1', $3, 'essai')",
        [a.id, titre, mots],
      );
    await expect(ins('ok ok', ['x'.repeat(31)])).rejects.toThrow(/annuaire_sites/);
    await expect(ins('ok ok', ['a'])).rejects.toThrow(/annuaire_sites/);
    await expect(ins('ok\u0007ok', [])).rejects.toThrow(/annuaire_sites/);
    await expect(
      ins(
        'ok ok',
        Array.from({ length: 11 }, () => 'motmot'),
      ),
    ).rejects.toThrow(/annuaire_sites/);
    await expect(ins('AKIAIOSFODNN7EXAMPLE', [])).rejects.toThrow(/sans_secret/);
  });
});

describe('SVC-01 et SVC-13 — activation du service', () => {
  it('SVC-13 : le service annuaire n’est servi qu’une fois actif dans la région (essais réussis)', async () => {
    expect(await serviceActif(base.pool, 'annuaire')).toBe(false);
    const app = await creerApplicationEssai(base.proprietaire, { classe: 'argent' });
    const r = await base.pool.query<{ region: string }>('SELECT region_locale() AS region');
    const ctx: ContexteServices = {
      region: r.rows[0]?.region ?? '',
      cycle: { activer: () => Promise.resolve(), desactiver: () => Promise.resolve() },
    };
    await tx((c) => enregistrerService(c, X, ctx, { code: 'annuaire', region: ctx.region, applicationId: app.id }));
    expect(await serviceActif(base.pool, 'annuaire')).toBe(false);
    const d = CATALOGUE_SERVICES.find((s) => s.code === 'annuaire');
    await tx((c) =>
      enregistrerEssais(c, X, ctx, {
        code: 'annuaire',
        region: ctx.region,
        rapport: {
          resultat: 'REUSSI',
          couverts: essaisRequis(d as never),
          reference: 'rapport-annuaire',
          empreinte: createHash('sha256').update('annuaire').digest('hex'),
        },
      }),
    );
    await tx((c) => activerService(c, X, ctx, { code: 'annuaire', region: ctx.region }));
    expect(await serviceActif(base.pool, 'annuaire')).toBe(true);
  });
});
