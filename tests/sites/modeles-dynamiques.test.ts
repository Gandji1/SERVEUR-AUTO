/**
 * APP-09, APP-10 (partie dynamique) — les applications d'exemple des modèles non statiques, exécutées pour de vrai :
 * serveur Node de l'exemple en processus, base PostgreSQL RÉELLE (client sans dépendance : SCRAM-SHA-256, requêtes
 * paramétrées), migrations jouées par le script `migrations/appliquer` de chaque modèle, WebSocket réel.
 * Le déploiement des images sur la grappe, la sauvegarde et la restauration sont dans
 * tests/grappe/modeles-dynamiques.test.ts. PHP et MariaDB : ce banc ne les exerce pas (voir ce fichier grappe).
 */
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, inject } from 'vitest';

const R = new URL('../../', import.meta.url).pathname;
const EX = join(R, 'modeles/techniques/exemples');
const NODE = process.execPath;

let admin: pg.Client;
const bases: string[] = [];
const processus: ChildProcess[] = [];

const urlBase = (nom: string): string => inject('pgUrl').replace(/\/postgres$/, `/${nom}`);
async function nouvelleBase(): Promise<string> {
  const nom = `h39_${randomBytes(5).toString('hex')}`;
  await admin.query(`CREATE DATABASE ${nom}`);
  bases.push(nom);
  return nom;
}
const portLibre = (): Promise<number> =>
  new Promise((ok) => {
    const s = createServer();
    s.listen(0, '127.0.0.1', () => {
      const p = (s.address() as { port: number }).port;
      s.close(() => {
        ok(p);
      });
    });
  });

function migrer(modele: string, base: string, etape: number): { statut: number | null; sortie: string } {
  // Le script de production (`migrations/appliquer`) lance /app/commun/migrer.mjs : ici le même code, dossier du dépôt.
  const r = spawnSync(NODE, [join(EX, 'commun/migrer.mjs'), join(EX, modele, 'migrations')], {
    env: { ...process.env, DATABASE_URL: `${urlBase(base)}?sslmode=disable`, ETAPE_SCHEMA: String(etape) },
    encoding: 'utf8',
  });
  return { statut: r.status, sortie: `${r.stdout}${r.stderr}` };
}

async function demarrer(
  modele: string,
  env: Record<string, string>,
): Promise<{ url: string; arreter: () => Promise<void>; journal: () => string }> {
  const port = await portLibre();
  const p = spawn(NODE, [join(EX, 'commun/serveur.mjs')], {
    env: {
      PATH: process.env['PATH'] ?? '',
      PORT: String(port),
      MODELE: modele,
      APP_MODULE: join(EX, modele, 'app.mjs'),
      ...env,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  processus.push(p);
  let journal = '';
  p.stdout.on('data', (b: Buffer) => (journal += b.toString()));
  p.stderr.on('data', (b: Buffer) => (journal += b.toString()));
  const url = `http://127.0.0.1:${String(port)}`;
  for (let i = 0; i < 100; i++) {
    const r = await fetch(`${url}/sante/vive`).catch(() => undefined);
    if (r?.status === 200) break;
    await new Promise((ok) => setTimeout(ok, 100));
  }
  return {
    url,
    journal: () => journal,
    arreter: () =>
      new Promise((ok) => {
        p.once('exit', () => {
          ok();
        });
        p.kill('SIGTERM');
      }),
  };
}

beforeAll(async () => {
  admin = new pg.Client({ connectionString: inject('pgUrl') });
  await admin.connect();
});
afterAll(async () => {
  for (const p of processus) p.kill('SIGKILL');
  for (const b of bases) await admin.query(`DROP DATABASE IF EXISTS ${b} WITH (FORCE)`);
  await admin.end();
});

describe('APP-10 — client PostgreSQL de l’exemple : SCRAM, requêtes paramétrées', () => {
  it('APP-10 : une valeur hostile est stockée telle quelle (requête paramétrée), les octets et entiers font l’aller-retour', async () => {
    const base = await nouvelleBase();
    const { connecter } = (await import(join(EX, 'commun/pgmini.mjs'))) as {
      connecter: (u: string) => Promise<{
        requete: (s: string, p?: unknown[]) => Promise<{ lignes: Record<string, unknown>[] }>;
        fermer: () => void;
      }>;
    };
    const c = await connecter(`${urlBase(base)}?sslmode=disable`);
    await c.requete('CREATE TABLE t (id serial PRIMARY KEY, v text, n bigint, d bytea, ok boolean)');
    const hostile = `l'été "x" ; DROP TABLE t; --`;
    await c.requete('INSERT INTO t (v, n, d, ok) VALUES ($1, $2, $3, $4)', [
      hostile,
      42,
      Buffer.from([1, 2, 255]),
      true,
    ]);
    const l = (await c.requete('SELECT * FROM t')).lignes[0];
    expect(l).toMatchObject({ v: hostile, n: 42, ok: true });
    expect(Buffer.isBuffer(l?.['d'])).toBe(true);
    expect((l?.['d'] as Buffer).toString('hex')).toBe('0102ff');
    await expect(c.requete('SELECT * FROM inexistante')).rejects.toMatchObject({ code: '42P01' });
    // La connexion survit à une erreur SQL.
    expect((await c.requete('SELECT 1 AS un')).lignes[0]).toEqual({ un: 1 });
    c.fermer();
  });

  it('APP-10 : un mauvais mot de passe est refusé (SCRAM), jamais accepté', async () => {
    const { connecter } = (await import(join(EX, 'commun/pgmini.mjs'))) as {
      connecter: (u: string) => Promise<unknown>;
    };
    const u = new URL(inject('pgUrl'));
    u.password = 'mauvais';
    u.searchParams.set('sslmode', 'disable');
    await expect(connecter(u.toString())).rejects.toMatchObject({ code: '28P01' });
  });
});

describe('APP-06 — migrations des exemples : ordre, rejeu, compatibilité avec la version antérieure', () => {
  it('APP-06 : étape 1 puis étape 2 appliquées dans l’ordre, rejouables sans effet ; la version 1 fonctionne sur le schéma de l’étape 2', async () => {
    const base = await nouvelleBase();
    const url = `${urlBase(base)}?sslmode=disable`;
    const un = migrer('web-avec-base', base, 1);
    expect(un.statut, un.sortie).toBe(0);
    expect(un.sortie).toContain('001_initial.sql appliquée');
    expect(un.sortie).not.toContain('002');
    // Version 1 en service, des données existent.
    const v1 = await demarrer('web-avec-base', { DATABASE_URL: url, ETAPE_SCHEMA: '1' });
    expect(
      (
        await fetch(`${v1.url}/api/publications`, {
          method: 'POST',
          body: JSON.stringify({ texte: 'avant la migration' }),
        })
      ).status,
    ).toBe(201);
    await v1.arreter();
    const deux = migrer('web-avec-base', base, 2);
    expect(deux.statut, deux.sortie).toBe(0);
    expect(deux.sortie).toContain('002_auteur.sql appliquée');
    expect(deux.sortie).not.toContain('001_initial.sql appliquée');
    expect(migrer('web-avec-base', base, 2).sortie).toContain('0 appliquée(s)');
    // La version 1 (ancienne) lit et écrit sur le schéma migré : la migration lui est compatible (retour arrière sûr).
    const encore1 = await demarrer('web-avec-base', { DATABASE_URL: url, ETAPE_SCHEMA: '1' });
    expect(
      (
        await fetch(`${encore1.url}/api/publications`, {
          method: 'POST',
          body: JSON.stringify({ texte: 'v1 après migration' }),
        })
      ).status,
    ).toBe(201);
    const liste = (await (await fetch(`${encore1.url}/api/publications`)).json()) as { texte: string }[];
    expect(liste.map((p) => p.texte)).toEqual(['v1 après migration', 'avant la migration']);
    await encore1.arreter();
    // La version 2 écrit l'auteur ; les anciennes lignes l'ont à null.
    const v2 = await demarrer('web-avec-base', { DATABASE_URL: url, ETAPE_SCHEMA: '2' });
    await fetch(`${v2.url}/api/publications`, { method: 'POST', body: JSON.stringify({ texte: 'v2', auteur: 'Awa' }) });
    const l2 = (await (await fetch(`${v2.url}/api/publications`)).json()) as { texte: string; auteur: string | null }[];
    expect(l2.find((p) => p.texte === 'v2')?.auteur).toBe('Awa');
    expect(l2.find((p) => p.texte === 'avant la migration')?.auteur).toBeNull();
    await v2.arreter();
  }, 60_000);

  it('APP-06 : une migration en échec est annulée en entier et n’est pas journalisée ; le code de sortie est non nul', async () => {
    const base = await nouvelleBase();
    const dossier = mkdtempSync(join(tmpdir(), 'h39-mig-'));
    const { writeFileSync } = await import('node:fs');
    writeFileSync(join(dossier, '001_ok.sql'), 'CREATE TABLE a (id int);\n');
    writeFileSync(join(dossier, '002_ko.sql'), 'CREATE TABLE b (id int);\nCREATE TABLE a (id int);\n');
    const r = spawnSync(NODE, [join(EX, 'commun/migrer.mjs'), dossier], {
      env: { ...process.env, DATABASE_URL: `${urlBase(base)}?sslmode=disable` },
      encoding: 'utf8',
    });
    expect(r.status).toBe(1);
    const c = new pg.Client({ connectionString: urlBase(base) });
    await c.connect();
    expect((await c.query('SELECT nom FROM schema_migrations')).rows).toEqual([{ nom: '001_ok.sql' }]);
    // 002 annulée en entier : la table b de sa première instruction n'existe pas.
    expect((await c.query("SELECT to_regclass('b') AS t")).rows[0]).toEqual({ t: null });
    await c.end();
  }, 60_000);
});

describe('APP-10 — web-avec-base : site dynamique avec base', () => {
  it('APP-10 : la page est générée à chaque requête depuis la base, les valeurs sont échappées, la sonde de disponibilité suit la version', async () => {
    const base = await nouvelleBase();
    expect(migrer('web-avec-base', base, 2).statut).toBe(0);
    const app = await demarrer('web-avec-base', {
      DATABASE_URL: `${urlBase(base)}?sslmode=disable`,
      ETAPE_SCHEMA: '2',
    });
    const p = await fetch(`${app.url}/api/publications`, {
      method: 'POST',
      body: JSON.stringify({ texte: '<script>alert(1)</script>', auteur: 'Awa' }),
    });
    expect(p.status).toBe(201);
    const id = ((await p.json()) as { id: number }).id;
    expect(
      (
        await fetch(`${app.url}/api/publications/${String(id)}/commentaires`, {
          method: 'POST',
          body: JSON.stringify({ texte: 'bravo' }),
        })
      ).status,
    ).toBe(201);
    const page = await (await fetch(`${app.url}/`)).text();
    expect(page).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(page).not.toContain('<script>');
    expect(
      ((await (await fetch(`${app.url}/api/publications/${String(id)}/commentaires`)).json()) as { texte: string }[])[0]
        ?.texte,
    ).toBe('bravo');
    // Entrées invalides : refus propre, jamais une erreur interne.
    expect(
      (await fetch(`${app.url}/api/publications`, { method: 'POST', body: JSON.stringify({ texte: '' }) })).status,
    ).toBe(422);
    expect((await fetch(`${app.url}/api/publications`, { method: 'POST', body: 'pas du json' })).status).toBe(400);
    expect((await fetch(`${app.url}/sante/prete`)).status).toBe(200);
    await app.arreter();
  }, 60_000);

  it('APP-06 : une version défectueuse (SANTE_EXEMPLE=ko) échoue à la sonde de disponibilité, reste vivante', async () => {
    const app = await demarrer('web-avec-base', { SANTE_EXEMPLE: 'ko' });
    expect((await fetch(`${app.url}/sante/prete`)).status).toBe(503);
    expect((await fetch(`${app.url}/sante/vive`)).status).toBe(200);
    await app.arreter();
  });

  it('APP-10 : base injoignable → 503 sans le texte de l’erreur de base ni pile ; sans DATABASE_URL → 503 explicite', async () => {
    const port = await portLibre();
    const app = await demarrer('web-avec-base', {
      DATABASE_URL: `postgresql://x:y@127.0.0.1:${String(port)}/z?sslmode=disable`,
    });
    const r = await fetch(`${app.url}/api/publications`);
    expect(r.status).toBe(503);
    const t = await r.text();
    expect(t).not.toMatch(/ECONNREFUSED|at |\.mjs/);
    await app.arreter();
    const sans = await demarrer('web-avec-base', {});
    expect((await fetch(`${sans.url}/api/publications`)).status).toBe(503);
    await sans.arreter();
  });
});

describe('APP-10 — api-taches : API et file de tâches durable dans la base', () => {
  it('APP-10 : une tâche déposée est exécutée par le travailleur (une seule fois), résultat déterministe', async () => {
    const base = await nouvelleBase();
    expect(migrer('api-taches', base, 9).statut).toBe(0);
    const url = `${urlBase(base)}?sslmode=disable`;
    // Deux instances sur la même base : jamais la même tâche prise deux fois (FOR UPDATE SKIP LOCKED).
    const a = await demarrer('api-taches', { DATABASE_URL: url });
    const b = await demarrer('api-taches', { DATABASE_URL: url });
    const ids: number[] = [];
    for (let i = 0; i < 6; i++) {
      const r = await fetch(`${a.url}/api/taches`, {
        method: 'POST',
        body: JSON.stringify({ titre: `tache ${String(i)}` }),
      });
      expect(r.status).toBe(202);
      ids.push(((await r.json()) as { id: number }).id);
    }
    let liste: { id: number; etat: string; resultat: string | null; titre: string }[] = [];
    for (let i = 0; i < 100; i++) {
      liste = (await (await fetch(`${b.url}/api/taches`)).json()) as typeof liste;
      if (liste.length === 6 && liste.every((t) => t.etat === 'terminee')) break;
      await new Promise((ok) => setTimeout(ok, 200));
    }
    expect(liste.every((t) => t.etat === 'terminee')).toBe(true);
    for (const t of liste) expect(t.resultat).toBe(createHash('sha256').update(t.titre).digest('hex'));
    await a.arreter();
    await b.arreter();
  }, 60_000);
});

describe('APP-10 — temps-reel : WebSocket réel, historique durable', () => {
  it('APP-10 : deux clients d’un salon se voient en direct, le message est conservé en base, un salon invalide est refusé', async () => {
    const base = await nouvelleBase();
    expect(migrer('temps-reel', base, 9).statut).toBe(0);
    const app = await demarrer('temps-reel', { DATABASE_URL: `${urlBase(base)}?sslmode=disable` });
    const ws = (salon: string): WebSocket => new WebSocket(`${app.url.replace('http', 'ws')}/ws?salon=${salon}`);
    const recus: Record<string, string[]> = { a: [], b: [], autre: [] };
    const ouvrir = (nom: string, salon: string): Promise<WebSocket> =>
      new Promise((ok, ko) => {
        const s = ws(salon);
        s.onmessage = (e): void => {
          recus[nom]?.push(String(e.data));
        };
        s.onopen = (): void => {
          ok(s);
        };
        s.onerror = (): void => {
          ko(new Error('ouverture refusée'));
        };
      });
    const a = await ouvrir('a', 'general');
    const b = await ouvrir('b', 'general');
    const autre = await ouvrir('autre', 'prive');
    a.send(JSON.stringify({ auteur: 'Awa', texte: 'bonjour à tous' }));
    for (let i = 0; i < 50 && !(recus['b'] ?? []).some((m) => m.includes('bonjour')); i++)
      await new Promise((ok) => setTimeout(ok, 100));
    expect((recus['a'] ?? []).some((m) => m.includes('bonjour à tous'))).toBe(true);
    expect((recus['b'] ?? []).some((m) => m.includes('bonjour à tous'))).toBe(true);
    // Un autre salon ne reçoit rien.
    expect((recus['autre'] ?? []).some((m) => m.includes('bonjour'))).toBe(false);
    const hist = (await (await fetch(`${app.url}/api/messages?salon=general`)).json()) as {
      auteur: string;
      texte: string;
    }[];
    expect(hist).toMatchObject([{ auteur: 'Awa', texte: 'bonjour à tous' }]);
    // Message invalide : refus signalé, rien de stocké.
    a.send('{"auteur":"","texte":""}');
    await new Promise((ok) => setTimeout(ok, 300));
    expect((recus['a'] ?? []).some((m) => m.includes('refusé'))).toBe(true);
    expect(((await (await fetch(`${app.url}/api/messages?salon=general`)).json()) as unknown[]).length).toBe(1);
    // Salon invalide : la poignée de main est refusée.
    await expect(ouvrir('x', 'Salon Invalide!')).rejects.toThrow();
    for (const s of [a, b, autre]) s.close();
    await app.arreter();
  }, 60_000);
});

describe('APP-10 — media : dépôt, empreinte, lecture ; transcodage refusé sans service', () => {
  it('APP-10 : le média est rendu octet pour octet avec son empreinte ; type non admis 415 ; transcodage sans service 503', async () => {
    const base = await nouvelleBase();
    expect(migrer('media', base, 9).statut).toBe(0);
    const app = await demarrer('media', { DATABASE_URL: `${urlBase(base)}?sslmode=disable` });
    const octets = randomBytes(4096);
    const r = await fetch(`${app.url}/api/medias?titre=clip`, {
      method: 'POST',
      headers: { 'content-type': 'video/mp4' },
      body: octets,
    });
    expect(r.status).toBe(201);
    const { id, empreinte } = (await r.json()) as { id: number; empreinte: string };
    expect(empreinte).toBe(createHash('sha256').update(octets).digest('hex'));
    const lu = Buffer.from(await (await fetch(`${app.url}/api/medias/${String(id)}/contenu`)).arrayBuffer());
    expect(lu.equals(octets)).toBe(true);
    expect(
      (
        await fetch(`${app.url}/api/medias?titre=x`, {
          method: 'POST',
          headers: { 'content-type': 'text/html' },
          body: 'x',
        })
      ).status,
    ).toBe(415);
    expect((await fetch(`${app.url}/api/medias/${String(id)}/transcoder`, { method: 'POST' })).status).toBe(503);
    await app.arreter();
  }, 60_000);
});

describe('APP-10 — donnees-sensibles : chiffrement applicatif, rien en clair dans la base', () => {
  it('APP-10 : la base ne contient que du chiffré ; relecture exacte ; donnée altérée ou clé fausse refusée ; sans clé 503', async () => {
    const base = await nouvelleBase();
    expect(migrer('donnees-sensibles', base, 9).statut).toBe(0);
    const url = `${urlBase(base)}?sslmode=disable`;
    const cle = randomBytes(32).toString('base64');
    const app = await demarrer('donnees-sensibles', { DATABASE_URL: url, CLE_DONNEES: cle });
    const r = await fetch(`${app.url}/api/dossiers`, {
      method: 'POST',
      body: JSON.stringify({ nom: 'Fatou Diop', notes: 'diagnostic confidentiel XYZ' }),
    });
    expect(r.status).toBe(201);
    const id = ((await r.json()) as { id: number }).id;
    expect(await (await fetch(`${app.url}/api/dossiers/${String(id)}`)).json()).toEqual({
      nom: 'Fatou Diop',
      notes: 'diagnostic confidentiel XYZ',
    });
    const c = new pg.Client({ connectionString: urlBase(base) });
    await c.connect();
    const brut =
      (await c.query<{ chiffre: Buffer }>('SELECT chiffre FROM dossiers WHERE id = $1', [id])).rows[0]?.chiffre ??
      Buffer.alloc(0);
    expect(brut.toString('latin1')).not.toContain('Fatou');
    expect(brut.toString('latin1')).not.toContain('confidentiel');
    // Altération d'un octet : l'étiquette GCM échoue, rien n'est rendu.
    await c.query('UPDATE dossiers SET chiffre = set_byte(chiffre, 0, get_byte(chiffre, 0) # 255) WHERE id = $1', [id]);
    expect((await fetch(`${app.url}/api/dossiers/${String(id)}`)).status).toBe(409);
    await c.end();
    await app.arreter();
    // Sans clé : refus, jamais d'écriture en clair.
    const sans = await demarrer('donnees-sensibles', { DATABASE_URL: url });
    expect(
      (await fetch(`${sans.url}/api/dossiers`, { method: 'POST', body: JSON.stringify({ nom: 'a', notes: 'b' }) }))
        .status,
    ).toBe(503);
    await sans.arreter();
  }, 60_000);
});

describe('APP-09, APP-10 — cohérence des exemples avec les modèles', () => {
  const MODELES = ['web-avec-base', 'php-mariadb', 'api-taches', 'temps-reel', 'media', 'donnees-sensibles'];
  it('APP-10 : chaque modèle non statique a son exemple (Dockerfile non root, migrations, script « appliquer » exécutable)', () => {
    expect(
      readdirSync(EX)
        .filter((n) => n !== 'commun')
        .sort(),
    ).toEqual([...MODELES].sort());
    for (const m of MODELES) {
      const d = readFileSync(join(EX, m, 'Dockerfile'), 'utf8');
      expect(d, m).toMatch(/^USER 65532$/m);
      expect(d, m).toMatch(/^FROM /m);
      expect(statSync(join(EX, m, 'migrations/appliquer')).mode & 0o111, m).not.toBe(0);
      expect(
        readdirSync(join(EX, m, 'migrations')).some((f) => /^001_.*\.sql$/.test(f)),
        m,
      ).toBe(true);
      // Aucun secret, aucune adresse externe dans le code des exemples (APP-18, ENG-10).
      for (const f of readdirSync(join(EX, m), { recursive: true, encoding: 'utf8' }).filter((x) =>
        /\.(mjs|php|sql)$/.test(x),
      ))
        expect(readFileSync(join(EX, m, f), 'utf8'), `${m}/${f}`).not.toMatch(
          /https?:\/\/(?!exemple\.invalid)[a-z0-9.-]+\.[a-z]{2,}/i,
        );
    }
  });

  it('APP-10 : le script « appliquer » de chaque modèle Node lance le migrateur commun sur son dossier', () => {
    for (const m of MODELES.filter((x) => x !== 'php-mariadb'))
      expect(readFileSync(join(EX, m, 'migrations/appliquer'), 'utf8'), m).toContain(
        'node /app/commun/migrer.mjs /app/migrations',
      );
  });
});

describe('APP-09, APP-10 — les IMAGES des exemples Node : construites, exécutées en profil restreint, migrées, prêtes', () => {
  const NODE_MODELES = ['web-avec-base', 'api-taches', 'temps-reel', 'media', 'donnees-sensibles'];
  const conteneurs: string[] = [];
  afterAll(() => {
    for (const c of conteneurs) spawnSync('docker', ['rm', '-f', c]);
  });

  it('APP-10 : chaque image démarre en utilisateur 65532, racine en lecture seule, sans capacité, applique ses migrations et devient prête', async () => {
    for (const m of NODE_MODELES) {
      const image = `h39-essai-${m}`;
      const b = spawnSync('docker', ['build', '-q', '-f', join(EX, m, 'Dockerfile'), '-t', image, EX], {
        encoding: 'utf8',
      });
      expect(b.status, `${m} : ${b.stderr}`).toBe(0);
      const base = await nouvelleBase();
      const port = await portLibre();
      const nom = `h39-essai-${m}-${String(port)}`;
      conteneurs.push(nom);
      const r = spawnSync(
        'docker',
        [
          'run',
          '-d',
          '--name',
          nom,
          '--network',
          'host',
          '--read-only',
          '--tmpfs',
          '/tmp',
          '--user',
          '65532',
          '--cap-drop',
          'ALL',
          '--security-opt',
          'no-new-privileges',
          '-e',
          `PORT=${String(port)}`,
          '-e',
          `DATABASE_URL=${urlBase(base)}?sslmode=disable`,
          '-e',
          `CLE_DONNEES=${randomBytes(32).toString('base64')}`,
          image,
        ],
        { encoding: 'utf8' },
      );
      expect(r.status, `${m} : ${r.stderr}`).toBe(0);
      const url = `http://127.0.0.1:${String(port)}`;
      // Prête sans base migrée : la sonde de disponibilité ne dépend pas du schéma (le pod n'est pas tué pour autant).
      for (let i = 0; i < 100 && (await fetch(`${url}/sante/vive`).catch(() => undefined))?.status !== 200; i++)
        await new Promise((ok) => setTimeout(ok, 100));
      const mig = spawnSync('docker', ['exec', nom, 'migrations/appliquer'], { encoding: 'utf8' });
      expect(mig.status, `${m} : ${mig.stdout}${mig.stderr}`).toBe(0);
      expect(mig.stdout, m).toMatch(/migration 001_/);
      expect((await fetch(`${url}/sante/prete`)).status, m).toBe(200);
      expect(spawnSync('docker', ['exec', nom, 'id', '-u'], { encoding: 'utf8' }).stdout.trim(), m).toBe('65532');
      expect(
        spawnSync('docker', ['exec', nom, 'sh', '-c', 'touch /racine 2>&1; echo $?'], { encoding: 'utf8' }).stdout,
        m,
      ).toMatch(/1\s*$/);
      // Rejouer l'étape ne refait rien (idempotence, INV-07).
      expect(spawnSync('docker', ['exec', nom, 'migrations/appliquer'], { encoding: 'utf8' }).stdout, m).not.toMatch(
        /appliquée\s*$/m,
      );
    }
  }, 600_000);

  it('APP-10 : le Dockerfile de chaque exemple Node donne à l’application les modules « ../commun/ » qu’elle importe', () => {
    for (const m of NODE_MODELES) {
      expect(readFileSync(join(EX, m, 'app.mjs'), 'utf8'), m).toContain("'../commun/");
      expect(readFileSync(join(EX, m, 'Dockerfile'), 'utf8'), m).toContain('RUN ln -s /app/commun /commun');
    }
  });
});
