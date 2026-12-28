/**
 * T3-04 — TST-11 (suite) : restauration d'une APPLICATION entière (BAK-03) — base, volume, objets, secrets,
 * configuration et noms — à l'origine puis dans un espace isolé, avec contrôle des données.
 * Banc : PostgreSQL 18.6 RÉEL (image figée par empreinte), restic RÉEL (image figée) qui sauvegarde un volume et des
 * objets vers un rest-server en ajout seul, age RÉEL, registre des noms et configuration de la plateforme dans la base
 * de test. Dépôt du site de sauvegarde en mémoire (Garage hors banc, comme T3-03). Non vérifié ici : Kubernetes Secrets,
 * instantané de volume Longhorn, ZFS.
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ErreurMetier } from '../../apps/api/src/domaine/erreurs.js';
import { ChiffreurAge } from '../../apps/api/src/domaine/sauvegardes-chiffrement.js';
import { sauvegarder, type MoteurSauvegardes, type Sujet } from '../../apps/api/src/domaine/sauvegardes.js';
import { SourceRestic } from '../../apps/api/src/domaine/sauvegardes-restic.js';
import {
  combinerVerifiables,
  RegistreApplication,
  restaurerApplication,
  secretsDossier,
  SourceDocuments,
  sourcePostgresqlVerifiable,
  type SourceVerifiable,
} from '../../apps/api/src/domaine/sauvegardes-restauration.js';
import { executerLocal, type Executeur } from '../../apps/api/src/domaine/sauvegardes-sources.js';
import { baseDeTest } from './base.js';
import { creerApplicationEtat, DepotMemoire, genererCles, SourcesMemoire } from './sauvegardes-banc.js';
import {
  demarrerBancRestic,
  dansConteneur,
  docker,
  pause,
  retirer,
  type BancRestic,
} from './sauvegardes-restauration-banc.js';

const NOM = `h11-app-${String(process.pid)}`;
const PG = `${NOM}-pg`;
const verrou = readFileSync(new URL('../../versions.lock', import.meta.url), 'utf8');
const section = /\[postgresql\][^[]*?image = (\S+)\s+empreinte = (\S+)/.exec(verrou);
const IMAGE_PG = `${section?.[1] ?? ''}@${section?.[2] ?? ''}`;
const cles = genererCles();
const pgExec: Executeur = {
  executer: (argv, entree) => executerLocal(['docker', 'exec', '-i', '-e', 'PGUSER=postgres', PG, ...argv], entree),
};
const sql = async (base: string, requete: string): Promise<string> =>
  new TextDecoder().decode(await pgExec.executer(['psql', '-X', '-qAt', '-d', base, '-c', requete])).trim();
const empreinteBase = (base: string): Promise<string> =>
  sql(base, "SELECT coalesce(md5(string_agg(id::text || ':' || v, ',' ORDER BY id)), 'vide') FROM t");
const decode = (o: Uint8Array): string => new TextDecoder().decode(o);

let banc: BancRestic;
let pool: pg.Pool;
let proprietaire: pg.Pool;
let fermer: () => Promise<void>;
let secrets: string;
let appId = '';
let source: SourceVerifiable;
const depot = new DepotMemoire();
const sources = new SourcesMemoire();
const moteur = (): MoteurSauvegardes => ({
  pool,
  depot,
  chiffreur: new ChiffreurAge(),
  destinataire: cles.destinataire,
  identite: () => Promise.resolve(cles.identite),
  sources,
});

/** Empreinte d'un dossier du conteneur de la grappe (fichiers et contenus) ; 'absent' si le dossier n'existe pas. */
const empreinteVolume = async (chemin: string): Promise<string> =>
  decode(
    await banc.grappe.executer([
      'sh',
      '-c',
      `[ -d '${chemin}' ] && (cd '${chemin}' && find . -type f | sort | xargs -r sha256sum | sha256sum) || echo absent`,
    ]),
  ).trim();
const empreinteDossier = (d: string): string => {
  if (!existsSync(d)) return 'absent';
  const h = createHash('sha256');
  for (const f of readdirSync(d).sort()) h.update(`${f}\0`).update(readFileSync(join(d, f)));
  return h.digest('hex');
};
const basesIso = async (): Promise<string[]> =>
  (await sql('postgres', "SELECT datname FROM pg_database WHERE datname LIKE 'iso_%'")).split('\n').filter(Boolean);

beforeAll(async () => {
  ({ pool, proprietaire, fermer } = await baseDeTest());
  retirer(PG);
  docker(
    'run',
    '-d',
    '--rm',
    '--name',
    PG,
    IMAGE_PG,
    'bash',
    '-c',
    'initdb -D /tmp/d -U postgres --auth=trust --encoding=UTF8 --locale=C >/dev/null && exec postgres -D /tmp/d -c listen_addresses=localhost',
  );
  banc = await demarrerBancRestic(NOM);
  for (let i = 0; i < 60; i++) {
    try {
      await pgExec.executer(['pg_isready', '-h', 'localhost']);
      break;
    } catch {
      await pause(1000);
    }
  }
  await sql('postgres', 'CREATE DATABASE app_x');
  await sql('app_x', 'CREATE TABLE t (id int PRIMARY KEY, v text)');
  await sql('app_x', "INSERT INTO t SELECT g, 'x-' || g FROM generate_series(1, 300) g");
  await banc.grappe.executer(['restic', 'init']);
  await banc.grappe.executer([
    'sh',
    '-c',
    'mkdir -p /donnees/vol/sous /donnees/objets && for i in 1 2 3 4 5; do head -c 20000 /dev/urandom > /donnees/vol/f$i.bin; done && echo configuration > /donnees/vol/sous/c.txt && for i in 1 2 3; do head -c 5000 /dev/urandom > /donnees/objets/o$i; done',
  ]);
  secrets = mkdtempSync(join(tmpdir(), `${NOM}-secrets-`));
  writeFileSync(join(secrets, 'cle-api'), `jeton-essai-${Math.random().toString(36).slice(2)}-SECRET-A`, {
    mode: 0o600,
  });
  writeFileSync(join(secrets, 'mot-de-passe-base'), `mdp-essai-${Math.random().toString(36).slice(2)}-SECRET-B`, {
    mode: 0o600,
  });
  appId = await creerApplicationEtat(proprietaire, 'EN_SERVICE');
  const registre = new RegistreApplication(pool, appId);
  source = combinerVerifiables(
    sourcePostgresqlVerifiable(pgExec, ['app_x']),
    new SourceRestic(
      banc.grappe,
      [
        { nature: 'volume', nom: 'donnees', chemin: '/donnees/vol' },
        { nature: 'objets', nom: 'objets', chemin: '/donnees/objets' },
      ],
      `app-${appId.slice(0, 8)}`,
    ),
    new SourceDocuments({
      secrets: secretsDossier(secrets),
      configuration: registre.porteConfiguration(),
      noms: registre.porteNoms(),
    }),
  );
  sources.parSujet.set(`application:${appId}`, source);
}, 240_000);
afterAll(async () => {
  retirer(PG);
  banc.arreter();
  rmSync(secrets, { recursive: true, force: true });
  rmSync(`${secrets}.isole-x`, { recursive: true, force: true });
  await fermer();
});

describe('TST-11 — restauration d’une application entière (BAK-03)', () => {
  const avant = { base: '', volume: '', objets: '', secrets: '' };
  let sauvegardeId = '';

  it('BAK-03 TST-11 : une sauvegarde porte base, volume, objets, secrets, configuration et noms, chiffrés', async () => {
    avant.base = await empreinteBase('app_x');
    avant.volume = await empreinteVolume('/donnees/vol');
    avant.objets = await empreinteVolume('/donnees/objets');
    avant.secrets = empreinteDossier(secrets);
    const r = await sauvegarder(moteur(), `application:${appId}` as Sujet, {
      declencheur: 'manuelle',
      auteur: 'essai',
    });
    sauvegardeId = r.id;
    expect([...r.elements].sort()).toEqual(['app_x', 'configuration', 'donnees', 'noms', 'objets', 'secrets']);
    const natures = await pool.query<{ nom: string; nature: string }>(
      'SELECT nom, nature FROM elements_sauvegarde WHERE sauvegarde_id = $1 ORDER BY nom',
      [sauvegardeId],
    );
    expect(Object.fromEntries(natures.rows.map((l) => [l.nom, l.nature]))).toEqual({
      app_x: 'base-logique',
      configuration: 'configuration',
      donnees: 'volume',
      noms: 'noms',
      objets: 'objets',
      secrets: 'secrets',
    });
    // BAK-04 : aucun secret en clair dans le dépôt de sauvegarde.
    for (const o of depot.objets.values()) {
      const t = Buffer.from(o).toString('latin1');
      expect(t).not.toContain('SECRET-A');
      expect(t).not.toContain('SECRET-B');
    }
  }, 120_000);

  it('BAK-03 TST-11 : restauration dans un espace isolé : tout est recréé et contrôlé, RIEN n’est écrit à l’origine', async () => {
    // Perte simulée à l'origine : la donnée en service diverge de la sauvegarde ; l'isolé ne doit pas l'écraser.
    await sql('app_x', "UPDATE t SET v = 'modifie' WHERE id <= 10");
    await banc.grappe.executer(['sh', '-c', 'rm /donnees/vol/f1.bin && echo intrus > /donnees/vol/intrus.txt']);
    writeFileSync(join(secrets, 'cle-api'), 'valeur-changee-apres-sauvegarde', { mode: 0o600 });
    const origine = {
      base: await empreinteBase('app_x'),
      volume: await empreinteVolume('/donnees/vol'),
      secrets: empreinteDossier(secrets),
    };
    expect(origine.base).not.toBe(avant.base);

    const rapport = await restaurerApplication(moteur(), source, {
      applicationId: appId,
      cible: { lieu: 'isole', espace: 'x' },
      auteur: 'essai',
    });
    expect(rapport.verifications.filter((v) => !v.conforme)).toEqual([]);
    expect(rapport.conforme).toBe(true);
    expect(rapport.restaures).toEqual(
      ['noms', 'secrets', 'configuration', 'app_x', 'donnees', 'objets'].sort(() => 0).map((n) => n),
    );
    expect(rapport.verifications.every((v) => v.conforme)).toBe(true);
    // Les six éléments contrôlés.
    expect(rapport.verifications.map((v) => v.element).sort()).toEqual([
      'app_x',
      'configuration',
      'donnees',
      'noms',
      'objets',
      'secrets',
    ]);
    // Contenu isolé = contenu de la SAUVEGARDE (pas celui de l'origine modifiée).
    expect(await empreinteBase('iso_x_app_x')).toBe(avant.base);
    expect(await empreinteVolume('/donnees/vol.isole-x')).toBe(avant.volume);
    expect(await empreinteVolume('/donnees/objets.isole-x')).toBe(avant.objets);
    expect(empreinteDossier(`${secrets}.isole-x`)).toBe(avant.secrets);
    // L'origine est INTACTE (INV-04 : rien n'est perdu ni écrasé par un essai isolé).
    expect(await empreinteBase('app_x')).toBe(origine.base);
    expect(await empreinteVolume('/donnees/vol')).toBe(origine.volume);
    expect(empreinteDossier(secrets)).toBe(origine.secrets);
    const audit = await pool.query("SELECT 1 FROM journal_audit WHERE action = 'sauvegarde.restaurer_application'");
    expect(audit.rowCount).toBeGreaterThanOrEqual(1);
  }, 240_000);

  it('BAK-03 TST-11 : un écart sur la cible isolée est DÉTECTÉ par le contrôle (pas de succès affirmé sans contrôle)', async () => {
    await sql('iso_x_app_x', "UPDATE t SET v = 'corrompu' WHERE id = 7");
    writeFileSync(join(`${secrets}.isole-x`, 'cle-api'), 'autre', { mode: 0o600 });
    const t = await pool.query<{ nom: string; cle_depot: string }>(
      'SELECT nom, cle_depot FROM elements_sauvegarde WHERE sauvegarde_id = $1',
      [sauvegardeId],
    );
    const clair = async (nom: string): Promise<Uint8Array> => {
      const l = t.rows.find((x) => x.nom === nom);
      const chiffre = depot.objets.get(l?.cle_depot ?? '') ?? new Uint8Array();
      return new ChiffreurAge().dechiffrer(chiffre, cles.identite);
    };
    const cible = { lieu: 'isole', espace: 'x' } as const;
    expect(
      (await source.verifier({ nature: 'base-logique', nom: 'app_x' }, await clair('app_x'), cible)).conforme,
    ).toBe(false);
    expect((await source.verifier({ nature: 'secrets', nom: 'secrets' }, await clair('secrets'), cible)).conforme).toBe(
      false,
    );
    expect((await source.verifier({ nature: 'volume', nom: 'donnees' }, await clair('donnees'), cible)).conforme).toBe(
      true,
    );
  }, 120_000);

  it('BAK-03 TST-11 : un instantané restic purgé du dépôt : refus AVANT toute écriture (aucune restauration à moitié)', async () => {
    const sauvegardeSecondaire = await sauvegarder(moteur(), `application:${appId}` as Sujet, {
      declencheur: 'manuelle',
      auteur: 'essai',
    });
    const man = await pool.query<{ cle_depot: string }>(
      "SELECT cle_depot FROM elements_sauvegarde WHERE sauvegarde_id = $1 AND nom = 'objets'",
      [sauvegardeSecondaire.id],
    );
    const clair = JSON.parse(
      decode(
        await new ChiffreurAge().dechiffrer(
          depot.objets.get(man.rows[0]?.cle_depot ?? '') ?? new Uint8Array(),
          cles.identite,
        ),
      ),
    ) as { snapshot: string };
    // Le site de sauvegarde purge cet instantané (seule identité qui le peut).
    await banc.site.executer(['restic', 'forget', clair.snapshot, '--prune']);
    for (const d of await basesIso()) await sql('postgres', `DROP DATABASE ${d}`);
    rmSync(`${secrets}.isole-x`, { recursive: true, force: true });
    await expect(
      restaurerApplication(moteur(), source, {
        applicationId: appId,
        sauvegardeId: sauvegardeSecondaire.id,
        cible: { lieu: 'isole', espace: 'x' },
        auteur: 'essai',
      }),
    ).rejects.toMatchObject({ code: 'RESTORE_SNAPSHOT_MISSING' });
    // Rien n'a été écrit : ni base isolée, ni dossier de secrets isolé.
    expect(await basesIso()).toEqual([]);
    expect(existsSync(`${secrets}.isole-x`)).toBe(false);
  }, 240_000);

  it('BAK-03 TST-11 : un élément altéré dans le dépôt : refus avant toute écriture (somme de contrôle)', async () => {
    const l = await pool.query<{ cle_depot: string }>(
      "SELECT cle_depot FROM elements_sauvegarde WHERE sauvegarde_id = $1 AND nom = 'app_x'",
      [sauvegardeId],
    );
    const cle = l.rows[0]?.cle_depot ?? '';
    const original = depot.objets.get(cle) ?? new Uint8Array();
    const altere = original.slice();
    altere[altere.length - 5] = (altere[altere.length - 5] ?? 0) ^ 0xff;
    depot.objets.set(cle, altere);
    try {
      await expect(
        restaurerApplication(moteur(), source, {
          applicationId: appId,
          sauvegardeId,
          cible: { lieu: 'isole', espace: 'x' },
          auteur: 'essai',
        }),
      ).rejects.toMatchObject({ code: 'BACKUP_CORRUPTED' });
      expect(await basesIso()).toEqual([]);
      expect(existsSync(`${secrets}.isole-x`)).toBe(false);
    } finally {
      depot.objets.set(cle, original);
    }
  }, 120_000);

  it('BAK-03 TST-11 : restauration À L’ORIGINE : base, volume (extras retirés), objets et secrets reviennent à l’état sauvegardé', async () => {
    const rapport = await restaurerApplication(moteur(), source, {
      applicationId: appId,
      sauvegardeId,
      cible: { lieu: 'origine' },
      auteur: 'essai',
    }).catch((e: unknown) => {
      // Le registre est inchangé (source de vérité) : seule une divergence de configuration ferait échouer ici.
      throw e instanceof ErreurMetier ? new Error(`${e.code} ${e.message}`) : e;
    });
    expect(rapport.verifications.filter((v) => !v.conforme)).toEqual([]);
    expect(rapport.conforme).toBe(true);
    expect(await empreinteBase('app_x')).toBe(avant.base);
    expect(await empreinteVolume('/donnees/vol')).toBe(avant.volume);
    expect(await empreinteVolume('/donnees/objets')).toBe(avant.objets);
    expect(empreinteDossier(secrets)).toBe(avant.secrets);
    expect(readdirSync(secrets).sort()).toEqual(['cle-api', 'mot-de-passe-base']);
  }, 240_000);

  it('BAK-03 TST-11 : la restauration ne réécrit pas le registre : une configuration divergente est refusée à l’origine (INV-05)', async () => {
    const c = await proprietaire.connect();
    try {
      // Divergence fabriquée hors des garde-fous de l'API (propriétaire des tables) : le registre ne correspond plus.
      await c.query('SET session_replication_role = replica');
      await c.query("UPDATE applications SET domaine = 'autre.exemple' WHERE id = $1", [appId]);
    } finally {
      c.release();
    }
    mkdirSync(secrets, { recursive: true });
    await expect(
      restaurerApplication(moteur(), source, {
        applicationId: appId,
        sauvegardeId,
        cible: { lieu: 'origine' },
        auteur: 'essai',
      }),
    ).rejects.toMatchObject({ code: 'RESTORE_REGISTRY_DIVERGENT' });
  }, 120_000);
});
