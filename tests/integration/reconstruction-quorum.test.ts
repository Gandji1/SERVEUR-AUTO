/**
 * T3-09 — CLU-22, TST-36, INV-04 : le plan de contrôle perd sa base ; elle est reconstruite depuis la dernière
 * sauvegarde du site de sauvegarde, reprend d'abord en LECTURE SEULE, puis en ÉCRITURE après vérification
 * d'intégrité (sceaux du journal d'audit, ancre hors site, empreintes de sauvegarde, dernier état confirmé).
 * Banc : PostgreSQL 18.6 RÉEL (pg_dump, pg_restore, base réellement détruite), age RÉEL, dépôt du site de sauvegarde
 * en mémoire (Garage hors banc). Non vérifié ici : etcd et grappe (tests/grappe/quorum.test.ts), WAL/PITR.
 */
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import {
  MACHINES,
  transiterReconstruction,
  type ConstatEtcd,
  type EvenementReconstruction,
} from '@souverainnet/contracts';
import { ErreurMetier } from '../../apps/api/src/domaine/erreurs.js';
import {
  analyserManifeste,
  garderRequete,
  lireEtControler,
  lireEtatQuorum,
  lireManifeste,
  reconstruireControle,
  sauvegarderControle,
  teteScellee,
  transiterQuorum,
  verifierEtReprendre,
  type OptionsReconstruction,
} from '../../apps/api/src/domaine/reconstruction-quorum.js';
import { ChiffreurAge } from '../../apps/api/src/domaine/sauvegardes-chiffrement.js';
import { sauvegarder, type MoteurSauvegardes } from '../../apps/api/src/domaine/sauvegardes.js';
import { sourcePostgresqlVerifiable } from '../../apps/api/src/domaine/sauvegardes-restauration.js';
import { executerLocal, type Executeur } from '../../apps/api/src/domaine/sauvegardes-sources.js';
import { ancrer, entrepotDossier } from '../../apps/api/src/donnees/ancre-audit.js';
import { auditer, sceller } from '../../apps/api/src/donnees/audit.js';
import { creerPool, transaction } from '../../apps/api/src/donnees/base.js';
import { baseDeTest } from './base.js';
import { DepotMemoire, genererCles, SourcesMemoire } from './sauvegardes-banc.js';

const port = /:(\d+)\//.exec(inject('pgUrl'))?.[1] ?? '';
const CONTENEUR = execFileSync('docker', ['ps', '--filter', `publish=${port}`, '--format', '{{.Names}}'], {
  encoding: 'utf8',
})
  .trim()
  .split('\n')[0] as string;
const pgExec: Executeur = {
  executer: (argv, entree) =>
    executerLocal(['docker', 'exec', '-i', '-e', 'PGUSER=postgres', CONTENEUR, ...argv], entree),
};
const psql = async (base: string, requete: string): Promise<string> =>
  new TextDecoder().decode(await pgExec.executer(['psql', '-X', '-qAt', '-d', base, '-c', requete])).trim();

const cles = genererCles();
const depot = new DepotMemoire();
const sources = new SourcesMemoire();
let pool: pg.Pool;
let proprietaire: pg.Pool;
let fermer: () => Promise<void> = () => Promise.resolve();
let nomBase = '';
let url = '';
let urlApp = '';
let dossierAncre = '';
const crees: pg.Pool[] = [];
const basesIso: string[] = [];
let compteur = 0;

const moteur = (): MoteurSauvegardes => ({
  pool,
  depot,
  chiffreur: new ChiffreurAge(),
  destinataire: cles.destinataire,
  identite: () => Promise.resolve(cles.identite),
  sources,
});

async function ecrire(n: number, tag: string): Promise<void> {
  for (let i = 0; i < n; i++)
    await transaction(pool, (c) =>
      auditer(c, { auteur: 'essai', action: 'essai.ecriture_confirmee', ressource: `${tag}/${String(i)}` }),
    );
  await sceller(pool);
}

/** Une base du plan de contrôle neuve, avec des écritures confirmées scellées ; sources et ancre rebranchées dessus. */
async function nouveauPlan(): Promise<void> {
  await fermer().catch(() => undefined);
  ({ pool, proprietaire, fermer, nom: nomBase, url, urlApp } = await baseDeTest());
  sources.parSujet.set('plateforme:controle', sourcePostgresqlVerifiable(pgExec, [nomBase]));
  await proprietaire.query('CREATE TABLE essai_registre (id int PRIMARY KEY, v text)');
  await proprietaire.query("INSERT INTO essai_registre VALUES (1, 'a'), (2, 'b')");
  dossierAncre = mkdtempSync(join(tmpdir(), 'h22-ancre-'));
}
const ancre = (): ReturnType<typeof entrepotDossier> => entrepotDossier(dossierAncre);

/** Détruit la base du plan de contrôle (réellement) ; renvoie ce qu'elle contenait. */
async function detruire(): Promise<void> {
  const f = fermer;
  await f();
}

async function opts(
  id: string,
  surcharge: Partial<OptionsReconstruction> = {},
): Promise<{ o: OptionsReconstruction; espace: string }> {
  const espace = `r${String(++compteur)}x${String(process.pid % 1000)}`;
  basesIso.push(`iso_${espace}_${nomBase}`);
  const m = moteur();
  const o: OptionsReconstruction = {
    moteur: m,
    source: sourcePostgresqlVerifiable(pgExec, [nomBase]),
    sauvegardeId: id,
    cible: { lieu: 'isole', espace },
    ouvrirBase: (c) => {
      const p = creerPool(url.replace(/\/[^/]+$/, `/iso_${c.lieu === 'isole' ? c.espace : ''}_${nomBase}`));
      crees.push(p);
      return Promise.resolve(p);
    },
    ancre: ancre(),
    auteur: 'essai:reconstruction',
    ...surcharge,
  };
  return { o, espace };
}
const appPool = (espace: string): pg.Pool => {
  const p = creerPool(urlApp.replace(/\/[^/]+$/, `/iso_${espace}_${nomBase}`));
  crees.push(p);
  return p;
};
const ecritureApp = (p: pg.Pool): Promise<void> =>
  transaction(p, (c) => auditer(c, { auteur: 'essai:app', action: 'essai.ecriture_apres', ressource: 'x/1' }));
const bases = async (): Promise<string[]> =>
  (await psql('postgres', "SELECT datname FROM pg_database WHERE datname LIKE 'iso_r%'")).split('\n').filter(Boolean);
const refus55000 = async (f: Promise<unknown>): Promise<void> => {
  await expect(f).rejects.toMatchObject({ code: '55000' });
};

beforeAll(async () => {
  await nouveauPlan();
}, 120_000);
afterAll(async () => {
  for (const p of crees) await p.end().catch(() => undefined);
  await fermer().catch(() => undefined);
  for (const b of basesIso) await psql('postgres', `DROP DATABASE IF EXISTS ${b} WITH (FORCE)`).catch(() => undefined);
  rmSync(dossierAncre, { recursive: true, force: true });
}, 120_000);

describe('CLU-22, TST-36 : base du plan de contrôle détruite puis reconstruite, lecture seule puis écriture', () => {
  it('CLU-22 : quorum détruit puis reconstruit — lecture seule d’abord (écriture refusée par la base), écriture après vérification ; aucune écriture confirmée perdue (INV-04)', async () => {
    await ecrire(6, 'avant');
    const id = await sauvegarderControle(moteur(), 'essai:sauvegarde', sauvegarder);
    await ancrer(pool, ancre());
    const tete = await teteScellee(pool);
    expect(tete.rang).toBeGreaterThanOrEqual(6);
    await detruire();
    expect(await psql('postgres', `SELECT count(*) FROM pg_database WHERE datname = '${nomBase}'`)).toBe('0');

    const lecteurs: string[] = [];
    const { o, espace } = await opts(id);
    const manifeste = await lireManifeste(depot, id);
    let refusPendantLecture = '';
    const rapport = await reconstruireControle({
      ...o,
      // Appelé PENDANT la vérification : la base est alors en lecture seule, l'écriture doit y être refusée.
      empreintes: async () => {
        lecteurs.push((await lireEtatQuorum(rapportPool())).etat);
        try {
          await ecritureApp(appPool(espace));
        } catch (e) {
          refusPendantLecture = (e as { code?: string }).code ?? 'autre';
        }
        return (await lireEtControler(moteur(), manifeste)).empreintes;
      },
    });
    function rapportPool(): pg.Pool {
      return crees[crees.length - 1] as pg.Pool;
    }
    expect(lecteurs).toEqual(['LECTURE_SEULE']);
    expect(refusPendantLecture).toBe('55000');
    expect(rapport.verdict).toEqual({ ok: true, motifs: [] });
    expect(rapport.etat).toBe('ECRITURE');
    expect(rapport.restaures).toEqual([nomBase]);
    // L'état de la sauvegarde (ECRITURE, génération 0) n'a jamais été repris tel quel : une génération de plus.
    const etat = await lireEtatQuorum(rapport.pool);
    expect(etat).toMatchObject({ etat: 'ECRITURE', generation: 1 });
    expect(etat.verifieRang).not.toBeNull();
    // INV-04 : toutes les écritures confirmées ancrées sont là ; le registre aussi.
    const apres = await teteScellee(rapport.pool);
    expect(apres.rang).toBeGreaterThanOrEqual(tete.rang);
    expect((await rapport.pool.query('SELECT count(*)::int AS n FROM essai_registre')).rows[0]).toEqual({ n: 2 });
    // L'écriture a repris.
    await ecritureApp(appPool(espace));
    const actions = (
      await rapport.pool.query<{ action: string }>(
        "SELECT action FROM journal_audit WHERE action LIKE 'reconstruction.%' ORDER BY numero",
      )
    ).rows.map((r) => r.action);
    expect(actions).toEqual([
      'reconstruction.perdre_quorum',
      'reconstruction.demarrer_reconstruction',
      'reconstruction.reconstruction_terminee',
      'reconstruction.integrite_verifiee',
    ]);
  }, 180_000);

  it('INV-04 : une sauvegarde plus ancienne que le dernier état confirmé ancré est refusée — la base reste en lecture seule', async () => {
    await nouveauPlan();
    await ecrire(4, 'avant');
    const ancienne = await sauvegarderControle(moteur(), 'essai:sauvegarde', sauvegarder);
    await ecrire(3, 'apres-sauvegarde'); // écritures confirmées, ancrées, absentes de la sauvegarde
    await ancrer(pool, ancre());
    await detruire();
    const { o, espace } = await opts(ancienne);
    const r = await reconstruireControle(o);
    expect(r.etat).toBe('INTEGRITE_REFUSEE');
    expect(r.verdict.ok).toBe(false);
    expect(r.verdict.motifs).toEqual(expect.arrayContaining(['ECRITURE_CONFIRMEE_PERDUE', 'ANCRE_EN_ECART']));
    await refus55000(ecritureApp(appPool(espace)));
    // la lecture reste servie, l'écriture HTTP refusée
    const lire = (): ReturnType<typeof lireEtatQuorum> => lireEtatQuorum(r.pool);
    await expect(garderRequete(lire, 'GET')).resolves.toBeUndefined();
    await expect(garderRequete(lire, 'POST')).rejects.toMatchObject({ code: 'RECONSTRUCTION_READ_ONLY', statut: 503 });
    // aucun passage direct à l'écriture, ni par la machine, ni par la base
    await expect(
      transiterQuorum(r.pool, 'integrite_verifiee', { auteur: 'x', verdict: { ok: true, motifs: [] } }),
    ).rejects.toMatchObject({
      code: 'RECONSTRUCTION_TRANSITION_REFUSED',
    });
    await refus55000(r.pool.query("SELECT reconstruction_transiter('integrite_verifiee', 1, '\\x00')"));
    await expect(r.pool.query("UPDATE reconstruction_quorum SET etat = 'ECRITURE'")).rejects.toMatchObject({
      code: '23514',
    });
    await refus55000(ecritureApp(appPool(espace)));
  }, 180_000);

  it('CLU-22 : un journal d’audit corrompu dans la sauvegarde (sceau rompu) est détecté avant l’écriture', async () => {
    await nouveauPlan();
    await ecrire(5, 'avant');
    await ancrer(pool, ancre());
    const c = await proprietaire.connect();
    try {
      await c.query('SET session_replication_role = replica');
      await c.query(
        "UPDATE journal_audit SET contenu_scelle = replace(contenu_scelle, 'essai', 'ESSAI') WHERE rang = 3",
      );
    } finally {
      c.release();
    }
    const id = await sauvegarderControle(moteur(), 'essai:sauvegarde', sauvegarder);
    await detruire();
    const { o, espace } = await opts(id);
    const r = await reconstruireControle(o);
    expect(r.etat).toBe('INTEGRITE_REFUSEE');
    expect(r.verdict.motifs).toContain('CHAINE_ROMPUE');
    await refus55000(ecritureApp(appPool(espace)));
  }, 180_000);

  it('CLU-22 : un contrôle qui ne peut pas s’exécuter (empreintes, ancre) laisse la base en lecture seule', async () => {
    await nouveauPlan();
    await ecrire(4, 'avant');
    const id = await sauvegarderControle(moteur(), 'essai:sauvegarde', sauvegarder);
    await ancrer(pool, ancre());
    await detruire();
    const a = await opts(id, { empreintes: () => Promise.reject(new Error('dépôt injoignable')) });
    const r1 = await reconstruireControle(a.o);
    expect(r1.etat).toBe('INTEGRITE_REFUSEE');
    expect(r1.verdict.motifs).toEqual(['SAUVEGARDE_NON_CONTROLEE']);
    await refus55000(ecritureApp(appPool(a.espace)));
    // ancre vide (site de sauvegarde injoignable ou ancre jamais écrite) : le dernier état confirmé est inconnu
    const vide = mkdtempSync(join(tmpdir(), 'h22-vide-'));
    try {
      const b = await opts(id, { ancre: entrepotDossier(vide) });
      const r2 = await reconstruireControle(b.o);
      expect(r2.etat).toBe('INTEGRITE_REFUSEE');
      expect(r2.verdict.motifs).toContain('ETAT_CONFIRME_INCONNU');
      await refus55000(ecritureApp(appPool(b.espace)));
    } finally {
      rmSync(vide, { recursive: true, force: true });
    }
  }, 180_000);

  it('CLU-22 : etcd exigé — sans constat, refus ; avec un quorum rétabli et un instantané conforme, écriture', async () => {
    await nouveauPlan();
    await ecrire(4, 'avant');
    const id = await sauvegarderControle(moteur(), 'essai:sauvegarde', sauvegarder);
    await ancrer(pool, ancre());
    await detruire();
    const sans = await opts(id);
    const r1 = await reconstruireControle({ ...sans.o, exigerEtcd: true });
    expect(r1.etat).toBe('INTEGRITE_REFUSEE');
    expect(r1.verdict.motifs).toEqual(['ETCD_NON_CONTROLE']);
    const etcd: ConstatEtcd = {
      membresAttendus: 3,
      membresSains: 3,
      instantane: { element: 'etcd', attendue: 'ab'.repeat(32), observee: 'ab'.repeat(32) },
    };
    const avec = await opts(id);
    const r2 = await reconstruireControle({ ...avec.o, exigerEtcd: true, etcd: () => Promise.resolve(etcd) });
    expect(r2.etat).toBe('ECRITURE');
    await ecritureApp(appPool(avec.espace));
  }, 180_000);

  it('CLU-22 : sauvegarde altérée dans le dépôt : refus AVANT la première écriture, aucune base créée', async () => {
    await nouveauPlan();
    await ecrire(3, 'avant');
    const id = await sauvegarderControle(moteur(), 'essai:sauvegarde', sauvegarder);
    await ancrer(pool, ancre());
    await detruire();
    const cle = [...depot.objets.keys()].find((k) => k.includes(id) && k.endsWith('.age')) as string;
    const objet = depot.objets.get(cle) as Uint8Array;
    const abime = objet.slice();
    abime[abime.length - 5] = (abime[abime.length - 5] ?? 0) ^ 0xff;
    depot.objets.set(cle, abime);
    const avant = await bases();
    const { o } = await opts(id);
    await expect(reconstruireControle(o)).rejects.toMatchObject({ code: 'BACKUP_CORRUPTED' });
    expect(await bases()).toEqual(avant);
    depot.objets.set(cle, objet);
    // manifeste absent ou altéré : refus
    await expect(lireManifeste(depot, 'inconnue')).rejects.toMatchObject({ code: 'RECONSTRUCTION_MANIFEST_MISSING' });
    const brut = new TextDecoder().decode(depot.objets.get(`sauvegardes/plateforme/controle/${id}/manifeste.json`));
    expect(() => analyserManifeste(brut, id)).not.toThrow();
    for (const mauvais of [
      '{',
      '{}',
      brut.replace('"version":1', '"version":2'),
      brut.replace(/"sha256_clair":"[0-9a-f]+"/, '"sha256_clair":"zz"'),
    ])
      expect(() => analyserManifeste(mauvais, id)).toThrow(ErreurMetier);
    expect(() => analyserManifeste(brut, 'autre')).toThrow(ErreurMetier);
  }, 180_000);
});

describe('INV-04 : la base tient elle-même la garde d’écriture', () => {
  const evenements: EvenementReconstruction[] = [
    'perdre_quorum',
    'demarrer_reconstruction',
    'reconstruction_terminee',
    'integrite_verifiee',
    'integrite_refusee',
  ];
  it('CLU-22 : la table de transitions SQL est celle de la machine (contracts/machines/reconstruction-quorum.json)', async () => {
    await nouveauPlan();
    await sceller(pool);
    const tete = await teteScellee(pool);
    for (const etat of Object.keys(MACHINES.reconstructionQuorum.etats))
      for (const ev of evenements) {
        await proprietaire.query(
          'UPDATE reconstruction_quorum SET etat = $1, generation = 0, verifie_rang = NULL, verifie_empreinte = NULL, verifie_le = NULL',
          [etat],
        );
        const attendu = transiterReconstruction(etat, ev, { ok: true, motifs: [] });
        const sql = await proprietaire
          .query<{ e: string }>('SELECT reconstruction_transiter($1, $2, $3) AS e', [
            ev,
            tete.rang,
            tete.rang === 0 ? Buffer.from([0]) : Buffer.from(tete.empreinte, 'hex'),
          ])
          .then((r) => r.rows[0]?.e)
          .catch((e: unknown) => (e as { code?: string }).code);
        expect(sql, `${etat} + ${ev}`).toBe(attendu.ok ? attendu.etat : '55000');
      }
  });
  it('INV-04 : le verdict doit viser la tête scellée du journal ; le rôle applicatif ne change jamais l’état', async () => {
    await nouveauPlan();
    await ecrire(2, 'x');
    const tete = await teteScellee(pool);
    await proprietaire.query("UPDATE reconstruction_quorum SET etat = 'LECTURE_SEULE', generation = 1");
    await refus55000(
      proprietaire.query("SELECT reconstruction_transiter('integrite_verifiee', $1, $2)", [
        tete.rang - 1,
        Buffer.from(tete.empreinte, 'hex'),
      ]),
    );
    await refus55000(
      proprietaire.query("SELECT reconstruction_transiter('integrite_verifiee', $1, $2)", [
        tete.rang,
        Buffer.from('00', 'hex'),
      ]),
    );
    await expect(pool.query("SELECT reconstruction_transiter('perdre_quorum')")).rejects.toMatchObject({
      code: '42501',
    });
    await expect(pool.query("UPDATE reconstruction_quorum SET etat = 'ECRITURE'")).rejects.toMatchObject({
      code: '42501',
    });
    await expect(pool.query('DELETE FROM reconstruction_quorum')).rejects.toBeDefined();
    await expect(proprietaire.query('DELETE FROM reconstruction_quorum')).rejects.toMatchObject({ code: '42501' });
    expect((await lireEtatQuorum(pool)).etat).toBe('LECTURE_SEULE');
    // ni l'état perdu ni l'état en reconstruction n'acceptent d'écriture ; une entrée « reconstruction.* » passe
    await refus55000(ecritureApp(pool));
    await transaction(proprietaire, (c) => auditer(c, { auteur: 'op', action: 'reconstruction.note', ressource: 'x' }));
    // et la vérification applicative ne s'exécute que depuis la lecture seule
    await proprietaire.query("UPDATE reconstruction_quorum SET etat = 'QUORUM_PERDU'");
    await expect(
      verifierEtReprendre(proprietaire, { ancre: ancre(), empreintes: () => Promise.resolve([]), auteur: 'x' }),
    ).rejects.toMatchObject({ code: 'RECONSTRUCTION_TRANSITION_REFUSED' });
  });
  it('CLU-22 : garde HTTP — selon l’état ; état illisible : refus', async () => {
    const etat = (e: string) => (): ReturnType<typeof lireEtatQuorum> =>
      Promise.resolve({ etat: e as 'ECRITURE', generation: 0, verifieRang: null, verifieLe: null });
    await expect(garderRequete(etat('ECRITURE'), 'POST')).resolves.toBeUndefined();
    await expect(garderRequete(etat('ECRITURE'), 'get')).resolves.toBeUndefined();
    await expect(garderRequete(etat('LECTURE_SEULE'), 'GET')).resolves.toBeUndefined();
    await expect(garderRequete(etat('LECTURE_SEULE'), 'DELETE')).rejects.toMatchObject({
      code: 'RECONSTRUCTION_READ_ONLY',
    });
    await expect(garderRequete(etat('INTEGRITE_REFUSEE'), 'PUT')).rejects.toMatchObject({
      code: 'RECONSTRUCTION_READ_ONLY',
    });
    await expect(garderRequete(etat('RECONSTRUCTION'), 'GET')).rejects.toMatchObject({
      code: 'RECONSTRUCTION_IN_PROGRESS',
    });
    await expect(garderRequete(etat('QUORUM_PERDU'), 'POST')).rejects.toMatchObject({
      code: 'RECONSTRUCTION_READ_ONLY',
    });
    await expect(garderRequete(etat('INCONNU'), 'POST')).rejects.toMatchObject({ statut: 503 });
    await expect(garderRequete(() => Promise.reject(new Error('base absente')), 'GET')).rejects.toMatchObject({
      code: 'RECONSTRUCTION_STATE_UNAVAILABLE',
    });
  });
});
