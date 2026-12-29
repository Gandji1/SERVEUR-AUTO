/**
 * Images de l'API et du panneau (infra/images/*) et leurs manifestes (infra/platform/deploiement/*).
 *
 * Identifiants cités : ENG-08 (infrastructure décrite en code, procédure rejouable : construire, lancer, joindre),
 * ENG-01 (la version de Node de l'image est celle de versions.lock : aucun composant changé en silence) et SEC-11
 * (partie « bases figées par empreinte, miroir hors Docker Hub, non root, manifeste par empreinte » seulement : la
 * SIGNATURE cosign et le dépôt dans le registre relèvent de la chaîne de publication, non livrée). Le ticket de
 * cette chaîne est cité « T2-06 » par les documents du dépôt ; dans plan/exigences.csv, T2-06 est le lot PostgreSQL :
 * aucune exigence ne porte la chaîne d'images, ce que ces essais ne prétendent donc pas couvrir.
 *
 * Section 1 : contrôles de fichiers (rapides). Section 2 : essai réel avec Docker : construction des deux images par
 * infra/images/construire.sh, lancement de l'API contre un PostgreSQL d'essai (même version que versions.lock), requête
 * HTTP réelle, panneau devant l'API. L'API n'a pas de route de santé dédiée : « répond » veut dire 401 sans jeton et
 * 200 avec le jeton de démonstration (la requête interroge la base).
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { parseAllDocuments } from 'yaml';

const R = new URL('../../', import.meta.url).pathname;
const lire = (c: string): string => readFileSync(join(R, c), 'utf8');
type Doc = Record<string, unknown>;
/** Descend dans un document par un chemin « a.b.0.c » ; undefined si un maillon manque. */
// eslint-disable-next-line @typescript-eslint/no-unnecessary-type-parameters -- le type est celui que l'appelant attend
function au<T>(d: unknown, chemin: string): T {
  let c: unknown = d;
  for (const k of chemin.split('.')) c = typeof c === 'object' && c !== null ? (c as Doc)[k] : undefined;
  return c as T;
}
const docs = (c: string): Doc[] => parseAllDocuments(lire(c)).map((d) => d.toJSON() as Doc);

/** Valeur d'un champ d'une section de versions.lock. */
function lock(section: string, champ: string, texte = lire('versions.lock')): string {
  const m = new RegExp(`^\\[${section}\\]\\n((?:(?!\\[).*\\n)*)`, 'm').exec(texte);
  const l = m?.[1]?.split('\n').find((x) => x.startsWith(`${champ} = `));
  return l?.slice(champ.length + 3) ?? '';
}

const DOCKERFILES = { api: 'infra/images/api/Dockerfile', panneau: 'infra/images/panneau/Dockerfile' } as const;

/** Défauts que le contrôle d'un Dockerfile doit refuser ; vide si le fichier est conforme. */
function defautsDockerfile(texte: string, versionNode: string, empreinteCaddy: string): string[] {
  const d: string[] = [];
  const lignes = texte.split('\n').filter((l) => !l.trimStart().startsWith('#'));
  const code = lignes.join('\n');
  for (const l of lignes.filter((x) => x.startsWith('FROM '))) {
    if (l.includes('${')) continue; // FROM ${NODE} : l'ARG correspondant est contrôlé
    d.push(`FROM sans ARG figé : ${l}`);
  }
  for (const l of lignes.filter((x) => /^ARG (NODE|CADDY)=/.test(x))) {
    if (!/^ARG [A-Z]+=mirror\.gcr\.io\/library\/[a-z0-9.:@-]+@sha256:[0-9a-f]{64}$/.test(l))
      d.push(`base hors miroir ou sans empreinte : ${l}`);
  }
  if (/docker\.io|quay\.io|index\.docker/.test(code)) d.push('registre bloqué ou saturé employé');
  if (
    !new RegExp(`^ARG NODE=mirror\\.gcr\\.io/library/node:${versionNode.replaceAll('.', '\\.')}-slim@`, 'm').test(code)
  )
    d.push(`Node ${versionNode} (versions.lock) absent`);
  if (/^ARG CADDY=/m.test(code) && !code.includes(`@${empreinteCaddy}`))
    d.push('empreinte Caddy différente de versions.lock');
  const utilisateur = [...code.matchAll(/^USER (\S+)/gm)].at(-1)?.[1] ?? 'root';
  if (!/^[1-9]\d*(:[1-9]\d*)?$/.test(utilisateur)) d.push(`utilisateur final non numérique ou root : ${utilisateur}`);
  if (
    /^(ENV|ARG)\s+\S*(SECRET|PASSWORD|MOT_DE_PASSE|TOKEN|PRIVATE|CLE_(CURSEURS|CROCHETS)|PG_(MIGRATION|APP))\S*/im.test(
      code,
    )
  )
    d.push('variable de secret dans l’image');
  if (/^COPY\s+(\.|\*)\s/m.test(code) || /^ADD\s/m.test(code)) d.push('COPY global ou ADD');
  if (/^ENV\b[^\n]*SOUVERAIN_PROFIL/m.test(code))
    d.push('SOUVERAIN_PROFIL fixé dans l’image (le défaut prod doit rester)');
  return d;
}

describe('ENG-01 / SEC-11 — Dockerfiles : bases figées, non root, sans secret', () => {
  for (const [nom, f] of Object.entries(DOCKERFILES)) {
    it(`SEC-11 : ${nom} — bases par empreinte du miroir, utilisateur numérique, aucun secret ; ENG-01 : Node = versions.lock`, () => {
      expect(defautsDockerfile(lire(f), lock('node', 'version'), lock('caddy', 'empreinte'))).toEqual([]);
    });
    it(`SEC-11 : ${nom} — le contexte est une liste blanche (aucun secret, .git ni node_modules ne peut y entrer)`, () => {
      const t = lire(`${f}.dockerignore`).split('\n');
      expect(t).toContain('*');
      expect(t).toContain('**/node_modules');
      expect(t.filter((l) => l.startsWith('!')).every((l) => !/(\.env|secret|\.git|wt)\b/.test(l))).toBe(true);
    });
  }

  it('ENG-01 : le contrôle refuse un Dockerfile en root, avec une base sans empreinte ou une autre version de Node (défauts injectés)', () => {
    const bon = lire(DOCKERFILES.api);
    const v = lock('node', 'version');
    const c = lock('caddy', 'empreinte');
    expect(defautsDockerfile(bon.replace(/^USER .*$/m, 'USER root'), v, c)).not.toEqual([]);
    expect(defautsDockerfile(bon.replace(/^USER .*$/m, 'USER node'), v, c)).not.toEqual([]);
    expect(defautsDockerfile(bon.replace(/@sha256:[0-9a-f]{64}/, ''), v, c)).not.toEqual([]);
    expect(defautsDockerfile(bon.replace('mirror.gcr.io/library', 'docker.io/library'), v, c)).not.toEqual([]);
    expect(defautsDockerfile(bon.replace('node:26.13.1-slim', 'node:26.12.0-slim'), v, c)).not.toEqual([]);
    expect(defautsDockerfile(`${bon}\nENV SOUVERAIN_CLE_CURSEURS=abc\n`, v, c)).not.toEqual([]);
    expect(defautsDockerfile(`${bon}\nENV SOUVERAIN_PROFIL=dev\n`, v, c)).not.toEqual([]);
    const caddy = lire(DOCKERFILES.panneau);
    expect(defautsDockerfile(caddy.replace(/(ARG CADDY=.*@sha256:)[0-9a-f]{3}/, '$1000'), v, c)).not.toEqual([]);
  });

  it('ENG-01 : construire.sh refuse une version de Node différente de versions.lock, et une cible inconnue', () => {
    const dossier = mkdtempSync(join(tmpdir(), 'images-lock-'));
    const autre = join(dossier, 'versions.lock');
    writeFileSync(autre, lire('versions.lock').replace(/(\[node\]\n(?:.*\n)*?version = )26\.13\.1/, '$126.12.0'));
    const r = spawnSync('bash', [join(R, 'infra/images/construire.sh'), 'api'], {
      cwd: R,
      env: { ...process.env, VERSIONS_LOCK: autre },
      encoding: 'utf8',
    });
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/versions\.lock.*écart refusé/);
    const inconnue = spawnSync('bash', [join(R, 'infra/images/construire.sh'), 'autre'], { cwd: R, encoding: 'utf8' });
    expect(inconnue.status).toBe(2);
  });
});

describe('ENG-08 — manifestes du panneau et de l’API', () => {
  const deployment = (c: string): Doc => docs(c).find((d) => d['kind'] === 'Deployment') ?? {};

  it('ENG-08 : le panneau tourne sans privilège (non root, système de fichiers en lecture seule, sans jeton, deux instances sur des nœuds distincts)', () => {
    const d = deployment('infra/platform/deploiement/panneau.yaml');
    const base = 'spec.template.spec';
    expect(au<number>(d, 'spec.replicas')).toBeGreaterThanOrEqual(2);
    expect(au<boolean>(d, `${base}.automountServiceAccountToken`)).toBe(false);
    expect(au<Doc>(d, `${base}.securityContext`)).toMatchObject({ runAsNonRoot: true, runAsUser: 10001 });
    expect(au<Doc>(d, `${base}.topologySpreadConstraints.0`)).toMatchObject({
      topologyKey: 'kubernetes.io/hostname',
      whenUnsatisfiable: 'DoNotSchedule',
    });
    const c = `${base}.containers.0`;
    expect(au<Doc>(d, `${c}.securityContext`)).toMatchObject({
      allowPrivilegeEscalation: false,
      readOnlyRootFilesystem: true,
    });
    expect(au<string[]>(d, `${c}.securityContext.capabilities.drop`)).toEqual(['ALL']);
    expect(Object.keys(au<Doc>(d, `${c}.resources.limits`)).sort()).toEqual(['cpu', 'memory']);
    expect(au<string>(d, `${c}.image`)).toBe('souverainnet/panneau:essai');
    expect(JSON.stringify(d)).not.toMatch(/secretRef|secretKeyRef|password/i);
  });

  it('ENG-08 : le Service de l’API vise le Deployment du plan de contrôle, sur le port que l’image écoute', () => {
    const s = docs('infra/platform/deploiement/api-service.yaml')[0] ?? {};
    const api = deployment('infra/grappe/plan-de-controle.yaml');
    expect(au<Doc>(s, 'spec.selector')).toEqual(au<Doc>(api, 'spec.selector.matchLabels'));
    expect(au<number>(s, 'spec.ports.0.targetPort')).toBe(
      au<number>(api, 'spec.template.spec.containers.0.ports.0.containerPort'),
    );
    expect(lire(DOCKERFILES.api)).toMatch(/SOUVERAIN_ECOUTE=0\.0\.0\.0:8080/);
    expect(au<string>(s, 'metadata.namespace')).toBe('souverain-controle');
  });

  it('SEC-11 : rendre.sh pose l’image PAR EMPREINTE du registre et refuse une empreinte ou un dépôt invalides', () => {
    const empreinte = `sha256:${'ab'.repeat(32)}`;
    const rendu = execFileSync(
      'bash',
      [
        join(R, 'infra/platform/deploiement/rendre.sh'),
        'panneau',
        'miroir.souverain.internal/souverainnet/panneau',
        empreinte,
      ],
      { encoding: 'utf8' },
    );
    expect(rendu).toContain(`image: miroir.souverain.internal/souverainnet/panneau@${empreinte}`);
    expect(rendu).not.toMatch(/image: \S+:essai/);
    const api = execFileSync(
      'bash',
      [join(R, 'infra/platform/deploiement/rendre.sh'), 'api', 'miroir.souverain.internal/souverainnet/api', empreinte],
      { encoding: 'utf8' },
    );
    expect(api).toContain(`image: miroir.souverain.internal/souverainnet/api@${empreinte}`);
    for (const args of [
      ['panneau', 'registre/x', 'sha256:abc'],
      ['panneau', 'registre/x', 'latest'],
      ['panneau', 'Registre invalide', empreinte],
      ['inconnu', 'r/x', empreinte],
    ])
      expect(spawnSync('bash', [join(R, 'infra/platform/deploiement/rendre.sh'), ...args]).status).toBe(2);
  });
});

describe('ENG-08 — docs/exploitation/variables-api.md couvre toutes les variables que le code lit', () => {
  it('ENG-08 : chaque variable SOUVERAIN_*, PASSERELLE_* et KUBERNETES_SERVICE_* lue par apps/api/src figure dans le document', () => {
    const doc = lire('docs/exploitation/variables-api.md');
    const fichiers = (d: string): string[] =>
      readdirSync(join(R, d), { withFileTypes: true }).flatMap((e) =>
        e.isDirectory() ? fichiers(join(d, e.name)) : e.name.endsWith('.ts') ? [join(d, e.name)] : [],
      );
    const noms = new Set<string>();
    for (const f of fichiers('apps/api/src'))
      for (const m of lire(f).matchAll(/\b((?:SOUVERAIN|PASSERELLE|KUBERNETES_SERVICE)_[A-Z0-9_]*[A-Z0-9])\b/g))
        noms.add(m[1] as string);
    const groupes = ['SOUVERAIN_STATIQUE_', 'SOUVERAIN_SAUVEGARDES_', 'SOUVERAIN_MEDIAS_'];
    const absents = [...noms].filter((n) => {
      if (doc.includes(n)) return false;
      const g = groupes.find((p) => n.startsWith(p));
      return g === undefined || !doc.includes(`\`${n.slice(g.length - 1)}\``);
    });
    expect(absents).toEqual([]);
  });

  it('ENG-08 : le document ne contient aucune valeur secrète (aucune clé PEM, URL avec mot de passe ni jeton snk_)', () => {
    const doc = lire('docs/exploitation/variables-api.md');
    expect(doc).not.toMatch(/BEGIN [A-Z ]*PRIVATE KEY|snk_[0-9a-f]{16}|postgres:\/\/[^\s/]*:[^\s/@]+@/);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// Section 2 : essai réel avec Docker.
const agent = (process.env['SOUVERAIN_AGENT'] ?? 'local').replace(/[^a-z0-9]/g, '');
const suffixe = `${agent}-${randomBytes(3).toString('hex')}`;
const reseau = `${agent}-img-${suffixe}`;
const conteneurs: string[] = [];
const etiquettes = { api: `souverainnet/api:essai-${suffixe}`, panneau: `souverainnet/panneau:essai-${suffixe}` };
const docker = (...a: string[]): string =>
  execFileSync('docker', a, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }).trim();
const ESSAI_LONG = 900_000;

const pause = (ms: number): Promise<void> => new Promise((ok) => setTimeout(ok, ms));
async function jusqua<T>(f: () => Promise<T | undefined> | T | undefined, ms: number, quoi: string): Promise<T> {
  const fin = Date.now() + ms;
  for (;;) {
    try {
      const v = await f();
      if (v !== undefined) return v;
    } catch {
      /* pas encore prêt */
    }
    if (Date.now() > fin) throw new Error(`délai dépassé : ${quoi}`);
    await pause(500);
  }
}
const portPublie = (c: string): string => docker('port', c, '8080/tcp').split('\n')[0]?.replace(/^.*:/, '') ?? '';

afterAll(() => {
  for (const c of conteneurs) spawnSync('docker', ['rm', '-f', c]);
  spawnSync('docker', ['network', 'rm', reseau]);
  for (const e of Object.values(etiquettes)) spawnSync('docker', ['rmi', e]);
});

describe('ENG-08 — construire, lancer et joindre l’API et le panneau (Docker réel)', () => {
  let jeton = '';
  let organisation = '';

  it(
    'ENG-08 : construire.sh construit l’API et le panneau et imprime leur empreinte ; les images tournent sans privilège',
    () => {
      for (const cible of ['api', 'panneau'] as const) {
        const r = spawnSync('bash', [join(R, 'infra/images/construire.sh'), cible, etiquettes[cible]], {
          cwd: R,
          env: { ...process.env, SOUVERAIN_ARBRE_SALE: 'oui' },
          encoding: 'utf8',
          maxBuffer: 64 * 1024 * 1024,
        });
        expect(r.status, `${r.stdout}\n${r.stderr}`.slice(-3000)).toBe(0);
        expect(r.stdout).toMatch(/^empreinte : sha256:[0-9a-f]{64}$/m);
        expect(r.stdout).toContain('non publiée, non signée');
        expect(r.stdout).toContain(docker('image', 'inspect', '--format', '{{.Id}}', etiquettes[cible]));
        const cfg = JSON.parse(docker('image', 'inspect', '--format', '{{json .Config}}', etiquettes[cible])) as {
          User: string;
          Env: string[];
        };
        expect(cfg.User).toMatch(/^[1-9]\d*(:[1-9]\d*)?$/);
        expect(cfg.Env.join('\n')).not.toMatch(/SECRET|PASSWORD|TOKEN|SOUVERAIN_PROFIL|SOUVERAIN_PG|SOUVERAIN_CLE_/);
      }
    },
    ESSAI_LONG,
  );

  it('ENG-08 : sans configuration, l’API refuse de démarrer (profil prod par défaut, échec fermé) en nommant la variable manquante', () => {
    const r = spawnSync('docker', ['run', '--rm', etiquettes.api], { encoding: 'utf8' });
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/démarrage refusé : variable d'environnement requise : SOUVERAIN_PG_MIGRATION/);
    // Même refus en prod déclarée, base présente mais le reste de la configuration manquant : jamais de démarrage partiel.
  }, 120_000);

  it(
    'ENG-08 : l’API de l’image se lance contre un PostgreSQL d’essai, applique les migrations et répond (401 sans jeton, 200 avec)',
    async () => {
      docker('network', 'create', reseau);
      const pgImage = `${lock('postgresql', 'image')}@${lock('postgresql', 'empreinte')}`;
      const pg = `${agent}-pg-${suffixe}`;
      conteneurs.push(pg);
      docker(
        'run',
        '-d',
        '--name',
        pg,
        '--network',
        reseau,
        pgImage,
        'bash',
        '-c',
        'echo essai > /tmp/pw && initdb -D /tmp/d -U postgres --encoding=UTF8 --locale=C --auth-local=trust --auth-host=scram-sha-256 --pwfile=/tmp/pw >/dev/null && echo "host all all 0.0.0.0/0 scram-sha-256" >> /tmp/d/pg_hba.conf && exec postgres -D /tmp/d -c listen_addresses="*" -c timezone=UTC',
      );
      await jusqua(
        () => {
          try {
            docker('exec', pg, 'pg_isready', '-h', '127.0.0.1', '-U', 'postgres');
            return true;
          } catch {
            return undefined;
          }
        },
        60_000,
        'PostgreSQL',
      );
      // Le rôle applicatif est créé sans mot de passe par les migrations : essai seulement, mot de passe jetable.
      const mdp = `app${randomBytes(6).toString('hex')}`;
      docker(
        'exec',
        pg,
        'psql',
        '-U',
        'postgres',
        '-c',
        `CREATE ROLE souverain_app LOGIN NOSUPERUSER NOINHERIT PASSWORD '${mdp}'`,
      );

      const api = `${agent}-api-${suffixe}`;
      conteneurs.push(api);
      docker(
        'run',
        '-d',
        '--name',
        api,
        '--network',
        reseau,
        '-p',
        '127.0.0.1::8080',
        '-e',
        'SOUVERAIN_PROFIL=dev',
        '-e',
        'SOUVERAIN_APERCU_DEMO=oui',
        '-e',
        `SOUVERAIN_PG_MIGRATION=postgres://postgres:essai@${pg}:5432/postgres`,
        '-e',
        `SOUVERAIN_PG_APP=postgres://souverain_app:${mdp}@${pg}:5432/postgres`,
        etiquettes.api,
      );
      const port = portPublie(api);
      const reponse = await jusqua(
        async () => {
          const r = await fetch(`http://127.0.0.1:${port}/api/v1/jobs`);
          return r.status === 401 ? r : undefined;
        },
        90_000,
        'réponse HTTP de l’API',
      );
      expect(reponse.headers.get('content-type')).toContain('application/problem+json');
      const journal = docker('logs', api);
      jeton = /snk_[0-9a-f]+/.exec(journal)?.[0] ?? '';
      organisation = /organisation ([0-9a-f-]{36})/.exec(journal)?.[1] ?? '';
      expect(jeton).not.toBe('');
      const avecJeton = await fetch(`http://127.0.0.1:${port}/api/v1/organizations/${organisation}`, {
        headers: { Authorization: `Bearer ${jeton}` },
      });
      expect(avecJeton.status).toBe(200); // la requête traverse l'API, le jeton et la base migrée
      const sain = await jusqua(
        () => (docker('inspect', '--format', '{{.State.Health.Status}}', api) === 'healthy' ? true : undefined),
        90_000,
        'sonde de l’image',
      );
      expect(sain).toBe(true);
      expect(docker('exec', api, 'id', '-u')).toBe('1000');
      const migrations = docker(
        'exec',
        pg,
        'psql',
        '-U',
        'postgres',
        '-Atc',
        "SELECT count(*) FROM information_schema.tables WHERE table_name = 'routes_passerelle'",
      );
      expect(migrations).toBe('1');
    },
    ESSAI_LONG,
  );

  it(
    'ENG-08 : le panneau sert l’application et relaie /api vers l’API (même origine) ; une route inconnue retombe sur index.html',
    async () => {
      const api = conteneurs.find((c) => c.includes('-api-')) ?? '';
      expect(api).not.toBe('');
      const panneau = `${agent}-panneau-${suffixe}`;
      conteneurs.push(panneau);
      docker(
        'run',
        '-d',
        '--name',
        panneau,
        '--network',
        reseau,
        '-p',
        '127.0.0.1::8080',
        '-e',
        `SOUVERAIN_API_AMONT=${api}:8080`,
        etiquettes.panneau,
      );
      const port = portPublie(panneau);
      const base = `http://127.0.0.1:${port}`;
      await jusqua(
        async () => ((await fetch(`${base}/sante`)).status === 200 ? true : undefined),
        60_000,
        'sonde du panneau',
      );
      const index = await fetch(`${base}/`);
      const html = await index.text();
      expect(index.status).toBe(200);
      expect(html).toContain('SouverainNet');
      expect(index.headers.get('x-content-type-options')).toBe('nosniff');
      const actif = /src="(\.\/assets\/[^"]+\.js)"/.exec(html)?.[1];
      expect(actif).toBeDefined();
      expect((await fetch(`${base}/${(actif ?? '').replace('./', '')}`)).status).toBe(200);
      expect((await fetch(`${base}/ecrans/inexistant`)).status).toBe(200);
      const viaPanneau = await fetch(`${base}/api/v1/organizations/${organisation}`, {
        headers: { Authorization: `Bearer ${jeton}` },
      });
      expect(viaPanneau.status).toBe(200);
      expect((await fetch(`${base}/api/v1/jobs`)).status).toBe(401);
      expect(docker('exec', panneau, 'id', '-u')).toBe('10001');
    },
    ESSAI_LONG,
  );
});
