/**
 * ENG-09 (T3-14) — migrations versionnées, rejouables sur copie, compatibles pendant une mise à jour progressive.
 *
 * Deux preuves :
 *  1. règle machine : TOUTES les migrations du dépôt passent le contrôle de compatibilité, et chaque règle attrape
 *     le défaut injecté (migration d'essai écrite dans un dossier temporaire, jamais dans apps/api/migrations) ;
 *  2. essai décisif : sur une copie réelle PostgreSQL migrée à l'état N-1 (version précédente de l'API, compilée
 *     depuis l'historique Git), la version N-1 et la version N tournent EN MÊME TEMPS (deux processus, le vrai point
 *     d'entrée), s'écrivent et se relisent mutuellement ; puis retour arrière vers N-1 sur la base migrée. Pour
 *     chaque règle, le même essai échoue quand le défaut est appliqué à la base : l'essai n'est pas complaisant.
 */
import { cpSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import { controlerCompatibilite, controlerMigrations, migrer } from '../../apps/api/src/donnees/migrations.js';
import { MIGRATIONS } from './base.js';
import {
  copierArbre,
  lancer,
  preparerArbre,
  revisionN1,
  type Arbre,
  type Processus,
} from './outils/arbres-versions.js';

const ADR = new Set(['ADR-37', 'ADR-60']);
const CLE = Buffer.alloc(32, 7).toString('base64');

/** Défauts injectés : une migration incompatible par règle, appliquée à des tables réellement utilisées par l'API. */
interface Defaut {
  readonly nom: string;
  readonly sql: string;
  /** La règle statique l'attrape-t-elle ? false : angle mort assumé, que seul l'essai décisif voit. */
  readonly statique: boolean;
  /** Préparation de la copie (hors migration) pour que le défaut s'applique à des lignes réelles. */
  readonly preparation?: string;
  /** Faux : la base elle-même refuse le défaut (déclencheur), l'essai décisif prouve ce refus au lieu d'une casse. */
  readonly refuseParLaBase?: string;
}
const DEFAUTS: readonly Defaut[] = [
  { nom: 'suppression de colonne', sql: 'ALTER TABLE jetons_api DROP COLUMN nom CASCADE;', statique: true },
  { nom: 'renommage de colonne', sql: 'ALTER TABLE jetons_api RENAME COLUMN nom TO libelle;', statique: true },
  {
    nom: 'changement de type',
    sql: 'ALTER TABLE jetons_api ALTER COLUMN nom TYPE varchar(1) USING left(nom, 1);',
    statique: true,
  },
  {
    nom: 'NOT NULL sur colonne existante',
    sql: 'ALTER TABLE idempotence ALTER COLUMN statut SET NOT NULL;',
    statique: true,
  },
  {
    nom: 'colonne NOT NULL sans défaut',
    sql: 'ALTER TABLE idempotence ADD COLUMN zone text NOT NULL;',
    statique: true,
    preparation: 'DELETE FROM idempotence',
  },
  {
    nom: 'contrainte sans NOT VALID',
    sql: 'ALTER TABLE idempotence ADD CONSTRAINT essai_refus CHECK (statut IS NOT NULL);',
    statique: true,
  },
  { nom: 'suppression de table', sql: 'DROP TABLE idempotence CASCADE;', statique: true },
  {
    nom: 'valeur par défaut retirée',
    sql: 'ALTER TABLE idempotence ALTER COLUMN cree_le DROP DEFAULT;',
    statique: true,
  },
  { nom: 'vidage de table', sql: 'TRUNCATE jetons_api CASCADE;', statique: true, refuseParLaBase: 'ADM-11' },
  {
    // Angle mort assumé : NOT VALID est la bonne pratique pour les lignes existantes, mais la contrainte rejette
    // quand même les écritures de l'ancien code. Seul l'essai décisif le voit.
    nom: 'contrainte NOT VALID que l’ancien code viole',
    sql: 'ALTER TABLE idempotence ADD CONSTRAINT essai_refus CHECK (statut IS NOT NULL) NOT VALID;',
    statique: false,
  },
];

interface Hote {
  readonly nom: string;
  readonly adresse: string;
  readonly jeton: string;
  readonly organisationId: string;
}

async function appeler(
  adresse: string,
  methode: 'GET' | 'POST',
  chemin: string,
  jeton: string,
  corps?: unknown,
): Promise<{ statut: number; corps: Record<string, unknown> }> {
  const r = await fetch(`${adresse}/api/v1${chemin}`, {
    method: methode,
    headers: {
      authorization: `Bearer ${jeton}`,
      ...(methode === 'POST' ? { 'idempotency-key': crypto.randomUUID(), 'content-type': 'application/json' } : {}),
    },
    ...(corps !== undefined ? { body: JSON.stringify(corps) } : {}),
  });
  const texte = await r.text();
  let json: Record<string, unknown> = {};
  try {
    json = JSON.parse(texte) as Record<string, unknown>;
  } catch {
    /* corps non JSON */
  }
  return { statut: r.status, corps: json };
}

/**
 * Écritures et lectures croisées : chaque version écrit (jeton d'API) avec le compte de chaque version, chaque
 * version relit ce qu'a écrit l'autre et authentifie le jeton créé par l'autre. Renvoie les anomalies (vide : sain).
 */
async function croiser(versions: readonly Hote[]): Promise<string[]> {
  const anomalies: string[] = [];
  const note = (m: string): void => {
    anomalies.push(m);
  };
  for (const cible of versions) {
    for (const compte of versions) {
      const etape = `${cible.nom} écrit pour le compte de ${compte.nom}`;
      try {
        const ecrit = await appeler(
          cible.adresse,
          'POST',
          `/organizations/${compte.organisationId}/api-tokens`,
          compte.jeton,
          {
            nom: `croise-${cible.nom}-${compte.nom}`,
            portees: ['taches:lire'],
            dureeJours: 30,
          },
        );
        const id = ecrit.corps['id'];
        const jeton = ecrit.corps['jeton'];
        if (ecrit.statut !== 201 || typeof id !== 'string' || typeof jeton !== 'string') {
          note(`${etape} : statut ${String(ecrit.statut)}`);
          continue;
        }
        for (const lecteur of versions) {
          const lu = await appeler(
            lecteur.adresse,
            'GET',
            `/organizations/${compte.organisationId}/api-tokens?limite=100`,
            compte.jeton,
          );
          const elements = (lu.corps['elements'] ?? []) as { id?: string }[];
          if (lu.statut !== 200 || !elements.some((e) => e.id === id))
            note(
              `${lecteur.nom} ne relit pas l'écriture de ${cible.nom} (${compte.nom}) : statut ${String(lu.statut)}`,
            );
          const auth = await appeler(lecteur.adresse, 'GET', '/jobs/00000000-0000-7000-8000-000000000000', jeton);
          if (auth.statut !== 404)
            note(`${lecteur.nom} n'authentifie pas le jeton créé par ${cible.nom} : statut ${String(auth.statut)}`);
        }
      } catch (e) {
        note(`${etape} : ${e instanceof Error ? e.message : String(e)}`);
      }
    }
  }
  return anomalies;
}

let n1: { ref: string; migrations: string[] };
let ancien: Arbre;
let nouveau: Arbre;
const nettoyages: (() => Promise<void> | void)[] = [];

beforeAll(() => {
  n1 = revisionN1();
  ancien = preparerArbre(n1.ref);
  nouveau = preparerArbre();
}, 600_000);

afterAll(async () => {
  for (const f of nettoyages.reverse()) await f();
  ancien.detruire();
  nouveau.detruire();
}, 120_000);

interface Banc {
  readonly urlProprietaire: string;
  readonly env: Record<string, string>;
  readonly proprietaire: pg.Pool;
}

/** Copie réelle d'une base PostgreSQL migrée à l'état N-1 (migrations de la version précédente seulement). */
async function baseN1(): Promise<Banc> {
  const admin = new pg.Client({ connectionString: inject('pgUrl') });
  await admin.connect();
  const nom = `t_${crypto.randomUUID().replaceAll('-', '').slice(0, 12)}`;
  for (let essai = 1; ; essai++) {
    try {
      await admin.query(`CREATE DATABASE ${nom}`);
      break;
    } catch (e) {
      if ((e as { code?: string }).code !== '55006' || essai >= 20) throw e;
      await new Promise((ok) => setTimeout(ok, 100 * essai));
    }
  }
  const urlProprietaire = inject('pgUrl').replace(/\/postgres$/, `/${nom}`);
  const proprietaire = new pg.Pool({ connectionString: urlProprietaire, max: 2 });
  // La suppression forcée de la base à la fin de l'essai coupe les connexions inactives : bruit attendu.
  proprietaire.on('error', () => undefined);
  admin.on('error', () => undefined);
  await admin.query('SELECT pg_advisory_lock(7260002)');
  try {
    // Les migrations N-1 sont appliquées par le migrateur de la version N-1 elle-même (code d'époque).
    const migrateurAncien = (await import(
      /* @vite-ignore */ pathToFileURL(join(ancien.dossier, 'apps/api/dist/donnees/migrations.js')).href
    )) as { migrer: typeof migrer };
    await migrateurAncien.migrer(proprietaire, ancien.migrations);
    await proprietaire.query("ALTER ROLE souverain_app PASSWORD 'essai-app'");
    await proprietaire.query(
      "INSERT INTO grappes_region (grappe, region) SELECT current_setting('cluster_name'), 'mere' ON CONFLICT DO NOTHING",
    );
  } finally {
    await admin.query('SELECT pg_advisory_unlock(7260002)');
  }
  nettoyages.push(async () => {
    await proprietaire.end();
    await admin.query(`DROP DATABASE ${nom} WITH (FORCE)`);
    await admin.end();
  });
  return {
    urlProprietaire,
    proprietaire,
    env: {
      SOUVERAIN_PG_MIGRATION: urlProprietaire,
      SOUVERAIN_PG_APP: urlProprietaire.replace('postgres:essai@', 'souverain_app:essai-app@'),
      SOUVERAIN_VALKEY: inject('valkeyUrl'),
      SOUVERAIN_CLE_CURSEURS: CLE,
      SOUVERAIN_CLE_CROCHETS: CLE,
    },
  };
}

async function demarrer(arbre: Arbre, nom: string, env: Record<string, string>): Promise<Hote & { p: Processus }> {
  const p = await lancer(arbre, env);
  nettoyages.push(() => p.arreter());
  return { nom, adresse: p.adresse, jeton: p.jeton, organisationId: p.organisationId, p };
}

describe('ENG-09 — règle machine de compatibilité, appliquée à toutes les migrations du dépôt', () => {
  it('ENG-09 : chaque migration du dépôt (hors socle initial) est compatible avec la version précédente', () => {
    expect(controlerMigrations(MIGRATIONS, ADR)).toEqual([]);
  });

  for (const d of DEFAUTS) {
    it(`ENG-09 : défaut injecté « ${d.nom} » — ${d.statique ? 'la règle statique le refuse' : 'angle mort de la règle statique (voir essai décisif)'}`, () => {
      // Migration d'essai dans une copie temporaire : jamais dans apps/api/migrations.
      const dossier = mkdtempSync(join(tmpdir(), 'migr-defaut-'));
      try {
        cpSync(MIGRATIONS, dossier, { recursive: true });
        writeFileSync(join(dossier, '0099_defaut_essai.sql'), `${d.sql}\n`);
        const refus = controlerMigrations(dossier, ADR);
        if (d.statique) {
          expect(refus).toHaveLength(1);
          expect(refus[0]).toContain('0099_defaut_essai.sql');
          expect(refus[0]).toContain('ENG-09');
        } else {
          expect(refus).toEqual([]);
        }
      } finally {
        rmSync(dossier, { recursive: true, force: true });
      }
    });
  }

  it('ENG-09 : la rupture approuvée par ADR existant passe, par ADR inexistant est refusée', () => {
    const sql = 'ALTER TABLE a DROP COLUMN b;';
    expect(controlerCompatibilite('0099_x.sql', `-- souverain: rupture-approuvee ADR-37\n${sql}`, ADR)).toEqual([]);
    expect(controlerCompatibilite('0099_x.sql', `-- souverain: rupture-approuvee ADR-99\n${sql}`, ADR)).toHaveLength(1);
  });

  it('ENG-09 : le point d’entrée réel de la nouvelle version refuse de démarrer avec une migration incompatible', async () => {
    const copie = copierArbre(nouveau);
    nettoyages.push(() => {
      copie.detruire();
    });
    writeFileSync(join(copie.migrations, '0099_defaut_essai.sql'), 'ALTER TABLE jetons_api DROP COLUMN nom CASCADE;\n');
    const b = await baseN1();
    await expect(lancer(copie, b.env)).rejects.toThrow('incompatible avec une mise à jour progressive (ENG-09)');
    // Nom exact : la migration réelle 0099_modele_couts.sql (facturation) porte aussi le préfixe 0099.
    const nb = await b.proprietaire.query(
      "SELECT count(*)::int AS n FROM schema_migrations WHERE nom = '0099_defaut_essai.sql'",
    );
    expect((nb.rows[0] as { n: number }).n).toBe(0);
  }, 180_000);
});

describe('ENG-09 — ancienne et nouvelle versions simultanées sur copie réelle', () => {
  it('ENG-09 : base à l’état N-1 ; N-1 tourne, N migre puis démarre à côté ; écritures et lectures croisées saines ; retour arrière sur la base migrée', async () => {
    const b = await baseN1();
    const appliquees0 = (await b.proprietaire.query('SELECT nom FROM schema_migrations ORDER BY nom')).rows.map(
      (r) => (r as { nom: string }).nom,
    );
    expect(appliquees0.length).toBe(n1.migrations.length);

    // 1. L'ancienne version tourne seule sur la base N-1 et la peuple.
    const vieille = await demarrer(ancien, 'N-1', b.env);
    expect(await croiser([vieille])).toEqual([]);

    // 2. La nouvelle version démarre PENDANT que l'ancienne tourne : elle applique les migrations d'expansion.
    const neuve = await demarrer(nouveau, 'N', b.env);
    const appliquees1 = (await b.proprietaire.query('SELECT nom FROM schema_migrations ORDER BY nom')).rows.map(
      (r) => (r as { nom: string }).nom,
    );
    const attendues = nouveau.migrations;
    expect(appliquees1.length).toBeGreaterThan(appliquees0.length);
    expect(appliquees1.length).toBe(readdirSync(attendues).filter((f) => f.endsWith('.sql')).length);

    // 3. Les deux versions, simultanément, contre la même base migrée : écritures et lectures croisées.
    expect(await croiser([vieille, neuve])).toEqual([]);
    // Écritures concurrentes des deux versions.
    const lots = await Promise.all(
      [vieille, neuve, vieille, neuve].map((h) =>
        appeler(h.adresse, 'POST', `/organizations/${h.organisationId}/api-tokens`, h.jeton, {
          nom: `concurrent-${h.nom}`,
          portees: ['taches:lire'],
          dureeJours: 30,
        }),
      ),
    );
    expect(lots.map((l) => l.statut)).toEqual([201, 201, 201, 201]);

    // 4. Retour arrière (APP-06) : l'ancienne version redémarre sur la base déjà migrée vers N.
    await vieille.p.arreter();
    const revenue = await demarrer(ancien, 'N-1 (retour arrière)', b.env);
    expect(await croiser([revenue, neuve])).toEqual([]);
  }, 600_000);

  for (const d of DEFAUTS) {
    it(`ENG-09 : défaut « ${d.nom} » appliqué à la base — l'essai décisif échoue pour l'ancienne version`, async () => {
      const b = await baseN1();
      const vieille = await demarrer(ancien, 'N-1', b.env);
      expect(await croiser([vieille])).toEqual([]);
      // La migration d'essai contourne volontairement le contrôle statique (comme si la porte avait été omise).
      if (d.preparation !== undefined) await b.proprietaire.query(d.preparation);
      if (d.refuseParLaBase !== undefined) {
        // Déjà interdit par la base (déclencheur de 0001) : la défense en profondeur tient, la version N-1 reste saine.
        await expect(b.proprietaire.query(d.sql)).rejects.toThrow(d.refuseParLaBase);
        expect(await croiser([vieille])).toEqual([]);
        return;
      }
      await b.proprietaire.query(d.sql);
      const anomalies = await croiser([vieille]);
      expect(anomalies.length, `défaut non vu par l'essai décisif : ${d.nom}`).toBeGreaterThan(0);
      expect(anomalies.join('\n')).toContain('N-1');
    }, 300_000);
  }
});
