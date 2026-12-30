/* eslint-disable @typescript-eslint/no-unsafe-member-access -- les inventaires YAML sont des documents libres, modifiés par les essais */
/**
 * Accès de l'administrateur au panneau et création d'un client (docs/exploitation/acces-administrateur.md) :
 * INF-05 et SEC-01 (le panneau n'est jamais public : tunnel local 127.0.0.1, ou réseau d'administration déclaré seulement),
 * ADM-02 et ADM-05 (connexion, compte de secours sans révéler de secret), API-05 (jeton aux portées minimales, jamais écrit),
 * ENG-08 (installation rejouable : idempotence, --simuler), ENG-10 (aucun secret écrit ni affiché), ENG-07 (ce qui exige une grappe
 * réelle n'est pas prétendu : un kubectl FACTICE joue la grappe, le tunnel et le serveur sont réels sur 127.0.0.1).
 */
import { spawn, spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  copyFileSync,
  writeFileSync,
} from 'node:fs';
import { createServer, type Server } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Ajv2020 } from 'ajv/dist/2020.js';
import { afterAll, describe, expect, it } from 'vitest';
import { parse, stringify } from 'yaml';

const R = new URL('../../', import.meta.url).pathname.replace(/\/$/, '');
const INST = `${R}/infra/installation`;
const lire = (c: string): string => readFileSync(join(R, c), 'utf8');
type Inv = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any -- inventaire YAML libre
const BASE_ENV: Record<string, string> = {
  PATH: process.env['PATH'] ?? '/usr/bin:/bin',
  HOME: process.env['HOME'] ?? '/root',
  LANG: 'C.UTF-8',
  TZ: 'UTC',
};
interface Sortie {
  code: number | null;
  out: string;
}
const dossiers: string[] = [];
afterAll(() => {
  for (const d of dossiers) rmSync(d, { recursive: true, force: true });
});
const tmp = (): string => {
  const d = mkdtempSync(join(tmpdir(), 'h52-'));
  dossiers.push(d);
  return d;
};
const sh = (script: string, args: string[], env: Record<string, string> = {}): Sortie => {
  const r = spawnSync('bash', [script, ...args], { encoding: 'utf8', env: { ...BASE_ENV, ...env }, timeout: 60_000 });
  return { code: r.status, out: r.stdout + r.stderr };
};

// ------------------------------------------------------------------------------------------------------------------
// Inventaire : option facultative acces_admin
// ------------------------------------------------------------------------------------------------------------------
const EMPREINTE = `sha256:${'a'.repeat(64)}`;
function inventaire(mod?: (i: Inv) => void): { dir: string; fichier: string; inv: Inv } {
  const dir = tmp();
  const inv = parse(lire('infra/installation/inventaire.exemple.yaml')) as Inv;
  inv['sources'] = { dossier_local: '/src' };
  for (const m of inv['machines'] as Inv[]) {
    if (m['passerelle']) m['passerelle']['empreinte'] = EMPREINTE;
    if (m['plateforme']) {
      m['plateforme']['api']['empreinte'] = EMPREINTE;
      m['plateforme']['panneau']['empreinte'] = `sha256:${'b'.repeat(64)}`;
    }
  }
  mod?.(inv);
  const fichier = join(dir, 'inventaire.yaml');
  writeFileSync(fichier, stringify(inv));
  return { dir, fichier, inv };
}
const valider = (fichier: string): Sortie =>
  ((r) => ({ code: r.status, out: r.stdout + r.stderr }))(
    spawnSync('python3', ['-I', `${INST}/lib/inventaire.py`, 'valider', fichier, `${INST}/inventaire.schema.json`], {
      encoding: 'utf8',
    }),
  );
const ADMIN = { reseau: '10.60.0.0/24', hote: 'admin.exemple.invalid' };

describe('INF-05, SEC-01 : option d’inventaire acces_admin', () => {
  it('INF-05 : absente (cas par défaut) ou valide : l’inventaire est accepté', () => {
    expect(valider(inventaire().fichier).code).toBe(0);
    const v = valider(inventaire((i) => (i['acces_admin'] = ADMIN)).fichier);
    expect(v.code, v.out).toBe(0);
  });
  it.each([
    ['0.0.0.0/0', /tout le monde/],
    ['::/0', /tout le monde/],
    ['203.0.113.0/24', /public/],
    ['8.8.8.0/24', /public/],
    ['10.0.0.0/7', /trop large/],
    ['10.60.0.7/24', /invalide/],
    ['10.60.0.0/24 ', /./],
  ])('SEC-01 : réseau %s refusé net (code 3)', (reseau, motif) => {
    const r = valider(inventaire((i) => (i['acces_admin'] = { ...ADMIN, reseau })).fichier);
    expect(r.code, r.out).toBe(3);
    expect(r.out).toMatch(motif);
  });
  it('SEC-01 : hôte hors du domaine déclaré, ou égal au domaine : refusé', () => {
    for (const hote of ['admin.autre.invalid', 'exemple.invalid', 'admin.exemple.invalid.evil.com']) {
      const r = valider(inventaire((i) => (i['acces_admin'] = { ...ADMIN, hote })).fichier);
      expect(r.code, hote).toBe(3);
      expect(r.out, hote).toMatch(/domaine déclaré|invalide/);
    }
  });
  it('INF-05 : sans machine passerelle ou sans plateforme : refusé (rien à servir)', () => {
    const sans = (role: string) =>
      valider(
        inventaire((i) => {
          i['acces_admin'] = ADMIN;
          for (const m of i['machines'] as Inv[]) {
            m['roles'] = (m['roles'] as string[]).filter((x) => x !== role);
            if (role === 'plateforme') delete m['plateforme'];
            if (role === 'passerelle') delete m['passerelle'];
          }
        }).fichier,
      );
    expect(sans('passerelle').out).toMatch(/aucune machine n'a le rôle passerelle/);
    expect(sans('plateforme').out).toMatch(/aucune machine n'a le rôle plateforme/);
  });
  it('INF-05 : champ manquant ou inconnu : refusé par le schéma, et Ajv (2020-12) donne le même verdict', () => {
    const schema = JSON.parse(lire('infra/installation/inventaire.schema.json')) as object;
    const ajv = new Ajv2020({ strict: false, allErrors: true });
    const v = ajv.compile(schema);
    for (const [acces, attendu] of [
      [ADMIN, true],
      [{ reseau: ADMIN.reseau }, false],
      [{ ...ADMIN, ouvert: true }, false],
      [{ ...ADMIN, hote: 'ADMIN' }, false],
    ] as Array<[Inv, boolean]>) {
      const { inv, fichier } = inventaire((i) => (i['acces_admin'] = acces));
      expect(v(inv), JSON.stringify(acces)).toBe(attendu);
      expect(valider(fichier).code === 0, JSON.stringify(acces)).toBe(attendu);
    }
  });
});

// ------------------------------------------------------------------------------------------------------------------
// Rôles : simulation, absence = rien, idempotence, aucun secret
// ------------------------------------------------------------------------------------------------------------------
interface Bac {
  racine: string;
  inv: string;
  env: Record<string, string>;
  secrets: string;
}
function bac(admin: boolean): Bac {
  const { dir, fichier } = inventaire((i) => {
    if (admin) i['acces_admin'] = ADMIN;
  });
  const racine = join(dir, 'racine');
  mkdirSync(join(racine, 'src'), { recursive: true });
  return {
    racine,
    inv: fichier,
    secrets: join(racine, 'etc/souverain/secrets'),
    env: { SOUVERAIN_RACINE: racine, SOUVERAIN_MOTEUR: '/bin/true', SOUVERAIN_PREFLIGHT_SANS_RACINE: '1' },
  };
}
const installer = (b: Bac, machine: string, roles: string, ...plus: string[]): Sortie =>
  sh(
    `${INST}/installer.sh`,
    ['--inventaire', b.inv, '--machine', machine, '--role', roles, '--sans-preflight', ...plus],
    b.env,
  );
function fichiersSous(d: string): string[] {
  return existsSync(d)
    ? readdirSync(d, { recursive: true, withFileTypes: true })
        .filter((e) => e.isFile())
        .map((e) => join(e.parentPath, e.name))
        .filter((f) => !f.includes('/var/log/') && !f.includes('/var/lib/souverain-installation/'))
        .sort()
    : [];
}
const contenus = (b: Bac): string =>
  fichiersSous(b.racine)
    .map((f) => `${f}\n${readFileSync(f, 'utf8')}`)
    .join('\n--\n');

describe('INF-05 : rôles passerelle, dns et plateforme étendus', () => {
  it('INF-05 : sans option, aucune étape d’accès administrateur n’apparaît (simulation de poly-1 et poly-2)', () => {
    const b = bac(false);
    for (const [machine, roles] of [
      ['poly-1', 'dns,passerelle,plateforme'],
      ['poly-2', 'dns,passerelle'],
    ] as const) {
      const r = installer(b, machine, roles, '--simuler');
      expect(r.code, r.out).toBe(0);
      expect(r.out).not.toMatch(/acces-admin|admin\.exemple|acces_admin/);
    }
  });
  it('ENG-08 : avec l’option, --simuler annonce les trois étapes, ne crée aucun fichier, sortie stable', () => {
    const b = bac(true);
    const a = installer(b, 'poly-1', 'dns,passerelle,plateforme', '--simuler');
    expect(a.code, a.out).toBe(0);
    for (const e of ['passerelle/acces-admin', 'dns/acces-admin', 'plateforme/acces-admin']) expect(a.out).toContain(e);
    expect(a.out).toMatch(/aux seules sources 10\.60\.0\.0\/24/);
    expect(fichiersSous(b.racine)).toEqual([]);
    expect(installer(b, 'poly-1', 'dns,passerelle,plateforme', '--simuler').out).toBe(a.out);
  });
  it('INF-05 : sans option, rien n’est écrit pour l’accès administrateur (exécution réelle en arborescence d’essai)', () => {
    const b = bac(false);
    expect(installer(b, 'poly-1', 'dns,passerelle').code).toBe(0);
    expect(existsSync(join(b.racine, 'etc/souverain/passerelle/acces-admin.env'))).toBe(false);
    expect(existsSync(join(b.racine, 'etc/souverain/dns/interne'))).toBe(false);
    expect(contenus(b)).not.toMatch(/PASSERELLE_ACCES_ADMIN|zone-admin/);
  });
  it('INF-05 : avec l’option, repère de passerelle et zone INTERNE (adresses des passerelles) ; rejouable à l’identique', () => {
    const b = bac(true);
    const un = installer(b, 'poly-1', 'dns,passerelle');
    expect(un.code, un.out).toBe(0);
    const repere = readFileSync(join(b.racine, 'etc/souverain/passerelle/acces-admin.env'), 'utf8');
    expect(repere).toContain('PASSERELLE_ACCES_ADMIN_HOTE=admin.exemple.invalid');
    expect(repere).toContain('PASSERELLE_ACCES_ADMIN_RESEAU=10.60.0.0/24');
    const zone = readFileSync(join(b.racine, 'etc/souverain/dns/interne/zone-admin.zone'), 'utf8');
    expect(zone).toContain('$ORIGIN admin.exemple.invalid.');
    expect(zone).toContain('@ IN A 10.60.0.11');
    expect(zone).toContain('@ IN A 10.60.0.12');
    expect(readFileSync(join(b.racine, 'etc/souverain/dns/interne/recursor-admin.yml'), 'utf8')).toMatch(
      /zone: admin\.exemple\.invalid\n\s+file: \/etc\/souverain\/dns\/interne\/zone-admin\.zone/,
    );
    const avant = contenus(b);
    expect(installer(b, 'poly-1', 'dns,passerelle').code).toBe(0);
    expect(installer(b, 'poly-1', 'dns,passerelle', '--forcer').code).toBe(0);
    expect(contenus(b)).toBe(avant);
  });
  it('ENG-10 : aucun secret dans les fichiers de l’accès administrateur (les secrets de la machine n’y figurent pas)', () => {
    const b = bac(true);
    expect(installer(b, 'poly-1', 'dns,passerelle').code).toBe(0);
    const valeurs = readdirSync(b.secrets)
      .map((n) => readFileSync(join(b.secrets, n), 'utf8').trim())
      .filter((v) => v.length >= 16);
    expect(valeurs.length).toBeGreaterThan(0);
    for (const f of [
      'etc/souverain/passerelle/acces-admin.env',
      'etc/souverain/dns/interne/zone-admin.zone',
      'etc/souverain/dns/interne/recursor-admin.yml',
    ])
      for (const v of valeurs) expect(readFileSync(join(b.racine, f), 'utf8')).not.toContain(v);
  });
  it('INF-05 : la désinstallation du rôle retire les fichiers de l’accès administrateur', () => {
    const b = bac(true);
    expect(installer(b, 'poly-1', 'passerelle').code).toBe(0);
    const d = sh(
      `${INST}/desinstaller.sh`,
      ['--inventaire', b.inv, '--machine', 'poly-1', '--role', 'passerelle'],
      b.env,
    );
    expect(d.code, d.out).toBe(0);
    expect(existsSync(join(b.racine, 'etc/souverain/passerelle/acces-admin.env'))).toBe(false);
  });
});

// ------------------------------------------------------------------------------------------------------------------
// Rôle plateforme : variables de l'API et route du panneau (kubectl factice)
// ------------------------------------------------------------------------------------------------------------------
function kubectlFactice(dir: string): { chemin: string; journal: string; stdin: string } {
  const chemin = join(dir, 'kubectl');
  const journal = join(dir, 'kubectl.log');
  const stdin = join(dir, 'kubectl.stdin');
  writeFileSync(
    chemin,
    `#!/bin/bash
echo "$*" >>'${journal}'
case "$*" in
  *"get service souverain-panneau"*) printf '10.43.0.12' ;;
  *"get pod"*) printf 'pod/souverain-controle-pg-1' ;;
  *" exec "*) cat >>'${stdin}' ;;
esac
exit 0
`,
  );
  chmodSync(chemin, 0o755);
  return { chemin, journal, stdin };
}
describe('INF-05 : rôle plateforme', () => {
  const variables = (b: Bac, admin: boolean, ajout = ''): Sortie => {
    mkdirSync(b.secrets, { recursive: true });
    const obligatoires = lire('infra/installation/variables-api.obligatoires')
      .split('\n')
      .filter((l) => /fourni$/.test(l))
      .map((l) => `${l.split(' ')[0] as string}=valeur-essai`);
    writeFileSync(join(b.secrets, 'variables-api.env'), `${obligatoires.join('\n')}\n${ajout}`);
    const sortie = join(b.secrets, '..', 'env.sortie');
    const a = admin ? `export INV_ACCES_ADMIN_RESEAU='${ADMIN.reseau}' INV_ACCES_ADMIN_HOTE='${ADMIN.hote}';` : '';
    const script = `set -euo pipefail; export INSTALL_DIR='${INST}'; . '${INST}/lib/commun.sh'; . '${INST}/roles/plateforme.sh'; ${a} plateforme_secrets_locaux; plateforme_variables '${sortie}'; cat '${sortie}'`;
    const r = spawnSync('bash', ['-c', script], { encoding: 'utf8', env: { ...BASE_ENV, SOUVERAIN_RACINE: b.racine } });
    return { code: r.status, out: r.stdout + r.stderr };
  };
  it('INF-05 : sans option, les variables PASSERELLE_ACCES_ADMIN_* sont absentes du Secret de l’API', () => {
    const r = variables(bac(false), false);
    expect(r.code, r.out).toBe(0);
    expect(r.out).not.toContain('PASSERELLE_ACCES_ADMIN');
  });
  it('INF-05 : avec l’option, elles sont posées depuis l’inventaire, et l’origine du panneau est https://hôte', () => {
    const r = variables(bac(true), true);
    expect(r.code, r.out).toBe(0);
    expect(r.out).toContain('PASSERELLE_ACCES_ADMIN_HOTE=admin.exemple.invalid');
    expect(r.out).toContain('PASSERELLE_ACCES_ADMIN_RESEAU=10.60.0.0/24');
    expect(r.out).toContain('SOUVERAIN_PANNEAU_ORIGINE=https://admin.exemple.invalid');
    expect(r.out.match(/SOUVERAIN_PANNEAU_ORIGINE=/g)).toHaveLength(1);
  });
  it('INF-05 : le MOA ne peut pas les poser à la main, ni une origine différente du panneau', () => {
    const a = variables(bac(true), true, 'PASSERELLE_ACCES_ADMIN_RESEAU=203.0.113.0/24\n');
    expect(a.code, a.out).toBe(8);
    expect(a.out).toMatch(/posée depuis l'inventaire/);
    const b = variables(bac(true), true, 'SOUVERAIN_PANNEAU_ORIGINE=https://autre.exemple.invalid\n');
    expect(b.code, b.out).toBe(8);
    expect(b.out).toMatch(/doit valoir https:\/\/admin\.exemple\.invalid/);
    const c = variables(bac(true), true, 'SOUVERAIN_PANNEAU_ORIGINE=https://admin.exemple.invalid\n');
    expect(c.code, c.out).toBe(0);
    expect(c.out.match(/SOUVERAIN_PANNEAU_ORIGINE=/g)).toHaveLength(1);
  });
  it('INF-05 : la route du panneau est posée par route-panneau.sql (rejouable), vers l’adresse du Service, dans la région', () => {
    const b = bac(true);
    const k = kubectlFactice(b.racine);
    const script = `set -euo pipefail; export INSTALL_DIR='${INST}'; . '${INST}/lib/commun.sh'; . '${INST}/roles/plateforme.sh'; export INV_ACCES_ADMIN_RESEAU='${ADMIN.reseau}' INV_ACCES_ADMIN_HOTE='${ADMIN.hote}' INV_REGION=mere; plateforme_acces_admin`;
    const r = spawnSync('bash', ['-c', script], {
      encoding: 'utf8',
      env: { ...BASE_ENV, SOUVERAIN_RACINE: b.racine, SOUVERAIN_KUBECTL: k.chemin },
    });
    expect(r.status, r.stdout + r.stderr).toBe(0);
    const journal = readFileSync(k.journal, 'utf8');
    expect(journal).toContain('-v nom=admin.exemple.invalid -v amont=10.43.0.12:8080 -v region=mere -f -');
    expect(readFileSync(k.stdin, 'utf8')).toBe(lire('infra/passerelle/route-panneau.sql'));
  });
});

// ------------------------------------------------------------------------------------------------------------------
// Tunnel : acces-admin.sh contre un kubectl factice ; tunnel et serveur RÉELS sur 127.0.0.1
// ------------------------------------------------------------------------------------------------------------------
function kubectlTunnel(
  dir: string,
  prets: { panneau: number; api: number },
  grappe = true,
): { chemin: string; journal: string } {
  const chemin = join(dir, 'kubectl');
  const journal = join(dir, 'kubectl.log');
  writeFileSync(
    chemin,
    `#!/bin/bash
echo "$*" >>'${journal}'
case "$*" in
  *"get namespace"*) ${grappe ? 'exit 0' : 'exit 1'} ;;
  *"get deployment souverain-panneau"*) printf '%s' '${prets.panneau === 0 ? '' : String(prets.panneau)}'; exit 0 ;;
  *"get deployment souverain-api"*) printf '%s' '${prets.api === 0 ? '' : String(prets.api)}'; exit 0 ;;
  *port-forward*)
    for a in "$@"; do case "$a" in [0-9]*:8080) port=\${a%%:*} ;; esac; done
    exec python3 -I -c '
import http.server, sys
class H(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        self.send_response(200 if self.path == "/sante" else 401); self.end_headers()
    def log_message(self, *a): pass
http.server.HTTPServer(("127.0.0.1", int(sys.argv[1])), H).serve_forever()' "$port" ;;
esac
exit 0
`,
  );
  chmodSync(chemin, 0o755);
  return { chemin, journal };
}
const portLibre = async (): Promise<number> =>
  new Promise((ok) => {
    const s = createServer();
    s.listen(0, '127.0.0.1', () => {
      const p = (s.address() as { port: number }).port;
      s.close(() => {
        ok(p);
      });
    });
  });

describe('INF-05, ADM-05 : ./installer acces-admin (tunnel local)', () => {
  const acces = (args: string[], k: { chemin: string }): Sortie =>
    sh(`${INST}/acces-admin.sh`, args, { SOUVERAIN_KUBECTL: k.chemin });
  it('ENG-08 : --simuler n’appelle ni kubectl ni le réseau, n’ouvre aucun port, n’affiche aucun secret', () => {
    const d = tmp();
    const k = kubectlTunnel(d, { panneau: 2, api: 2 });
    const r = acces(['--simuler', '--port', '19443'], k);
    expect(r.code, r.out).toBe(0);
    expect(r.out).toContain('--address 127.0.0.1');
    expect(r.out).toContain('http://127.0.0.1:19443/');
    expect(existsSync(k.journal)).toBe(false);
    expect(r.out).not.toMatch(/snk_|sec_[A-Za-z0-9]{20}|secours-\d-/);
    expect(acces(['--simuler', '--port', '19443'], k).out).toBe(r.out);
  });
  it('INF-05 : port hors 1024-65535, espace invalide, argument inconnu : refus (code 2) sans appeler kubectl', () => {
    const d = tmp();
    const k = kubectlTunnel(d, { panneau: 2, api: 2 });
    for (const a of [
      ['--port', '80'],
      ['--port', 'abc'],
      ['--port', '70000'],
      ['--espace', 'A;rm'],
      ['--adresse', '0.0.0.0'],
    ])
      expect(acces(a, k).code, a.join(' ')).toBe(2);
    expect(existsSync(k.journal)).toBe(false);
  });
  it('ADM-05 : kubectl absent, grappe injoignable, panneau ou API indisponibles : refus net (code 8), aucun tunnel ouvert', () => {
    const d = tmp();
    expect(sh(`${INST}/acces-admin.sh`, [], { SOUVERAIN_KUBECTL: join(d, 'inexistant') }).code).toBe(8);
    const cas: Array<[string, { panneau: number; api: number }, boolean, RegExp]> = [
      ['grappe', { panneau: 2, api: 2 }, false, /grappe ne répond pas/],
      ['panneau', { panneau: 0, api: 2 }, true, /souverain-panneau n'a aucune réplique prête/],
      ['api', { panneau: 2, api: 0 }, true, /souverain-api n'a aucune réplique prête/],
    ];
    for (const [nom, prets, grappe, motif] of cas) {
      const k = kubectlTunnel(tmp(), prets, grappe);
      const r = acces(['--port', '19444'], k);
      expect(r.code, `${nom} : ${r.out}`).toBe(8);
      expect(r.out, nom).toMatch(/REFUS/);
      expect(r.out, nom).toMatch(motif);
      expect(readFileSync(k.journal, 'utf8'), nom).not.toContain('port-forward');
    }
  });
  it('INF-05 : port déjà pris : refus net (code 8)', async () => {
    const port = await portLibre();
    const occupant: Server = createServer();
    await new Promise<void>((ok) => occupant.listen(port, '127.0.0.1', ok));
    try {
      const k = kubectlTunnel(tmp(), { panneau: 2, api: 2 });
      const r = acces(['--port', String(port)], k);
      expect(r.code, r.out).toBe(8);
      expect(r.out).toMatch(/déjà pris/);
      expect(readFileSync(k.journal, 'utf8')).not.toContain('port-forward');
    } finally {
      occupant.close();
    }
  });
  it('INF-05, ADM-05 : tunnel réel — écoute 127.0.0.1 seulement, santé sondée, adresse affichée, Ctrl+C ferme proprement', async () => {
    const port = await portLibre();
    const k = kubectlTunnel(tmp(), { panneau: 2, api: 2 });
    const enfant = spawn('bash', [`${INST}/acces-admin.sh`, '--port', String(port)], {
      env: { ...BASE_ENV, SOUVERAIN_KUBECTL: k.chemin },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let sortie = '';
    enfant.stdout.on('data', (c: Buffer) => (sortie += c.toString()));
    enfant.stderr.on('data', (c: Buffer) => (sortie += c.toString()));
    const fin = new Promise<number | null>((ok) => enfant.on('close', ok));
    const debut = Date.now();
    while (!sortie.includes("Console d'administration ouverte") && Date.now() - debut < 30_000)
      await new Promise((ok) => setTimeout(ok, 100));
    expect(sortie).toContain(`http://127.0.0.1:${String(port)}/`);
    expect(sortie).toMatch(/Santé : panneau OK .*API OK/);
    expect(sortie).toMatch(/Keycloak/);
    expect(sortie).toMatch(/secours\.md/);
    expect((await fetch(`http://127.0.0.1:${String(port)}/sante`)).status).toBe(200);
    expect((await fetch(`http://127.0.0.1:${String(port)}/api/v1/jobs`)).status).toBe(401);
    expect(readFileSync(k.journal, 'utf8')).toContain(
      `port-forward --address 127.0.0.1 service/souverain-panneau ${String(port)}:8080`,
    );
    expect(readFileSync(k.journal, 'utf8')).not.toContain('0.0.0.0');
    enfant.kill('SIGINT');
    expect(await fin).toBe(0);
    expect(sortie).toMatch(/Tunnel fermé/);
    await expect(fetch(`http://127.0.0.1:${String(port)}/sante`)).rejects.toThrow();
    expect(sortie).not.toMatch(/snk_|sec_[A-Za-z0-9]{20}|secours-\d-/);
  }, 60_000);
  it('ADM-05 : API qui ne répond pas 401 par le tunnel : refus net et tunnel fermé', async () => {
    const port = await portLibre();
    const d = tmp();
    const k = kubectlTunnel(d, { panneau: 2, api: 2 });
    writeFileSync(k.chemin, readFileSync(k.chemin, 'utf8').replace('else 401', 'else 200'));
    const r = acces(['--port', String(port)], k);
    expect(r.code, r.out).toBe(8);
    expect(r.out).toMatch(/l'API ne répond pas/);
    await expect(fetch(`http://127.0.0.1:${String(port)}/sante`)).rejects.toThrow();
  }, 60_000);
});

// ------------------------------------------------------------------------------------------------------------------
// creer-client.sh : appelle l'outil de l'API dans le pod ; aucun secret, aucun fichier
// ------------------------------------------------------------------------------------------------------------------
describe('API-05 : ./installer creer-client', () => {
  const kub = (dir: string, prets: string): { chemin: string; journal: string } => {
    const chemin = join(dir, 'kubectl');
    const journal = join(dir, 'kubectl.log');
    writeFileSync(
      chemin,
      `#!/bin/bash\necho "$*" >>'${journal}'\ncase "$*" in *"get deployment souverain-api"*) printf '%s' '${prets}' ;; esac\nexit 0\n`,
    );
    chmodSync(chemin, 0o755);
    return { chemin, journal };
  };
  const creer = (args: string[], k: { chemin: string }): Sortie =>
    sh(`${INST}/creer-client.sh`, args, { SOUVERAIN_KUBECTL: k.chemin });
  /** Avec un VRAI terminal (pty) : le script exige un terminal. */
  const creerTerminal = (args: string[], k: { chemin: string }): Sortie => {
    const r = spawnSync(
      'script',
      ['-qec', `bash ${INST}/creer-client.sh ${args.map((a) => `'${a}'`).join(' ')}`, '/dev/null'],
      {
        encoding: 'utf8',
        env: { ...BASE_ENV, SOUVERAIN_KUBECTL: k.chemin },
        timeout: 60_000,
      },
    );
    return { code: r.status, out: r.stdout + r.stderr };
  };
  it('ENG-08 : --simuler n’appelle pas kubectl et ne crée rien', () => {
    const k = kub(tmp(), '2');
    const r = creer(['boutique-a', 'Boutique A', '--simuler'], k);
    expect(r.code, r.out).toBe(0);
    expect(r.out).toMatch(/organisation \+ compte propriétaire de service \+ jeton, en une transaction/);
    expect(existsSync(k.journal)).toBe(false);
  });
  it('API-05 : arguments manquants ou identifiant invalide : refus (code 2)', () => {
    const k = kub(tmp(), '2');
    expect(creer(['boutique-a'], k).code).toBe(2);
    expect(creer(['Boutique_A', 'Nom'], k).code).toBe(2);
    expect(creer(['a', 'Nom'], k).code).toBe(2);
    expect(existsSync(k.journal)).toBe(false);
  });
  it('ADM-12 : sortie redirigée : refus (code 8) AVANT tout appel, le jeton ne laisse aucune trace', () => {
    const k = kub(tmp(), '2');
    const r = creer(['boutique-a', 'Boutique A'], k);
    expect(r.code, r.out).toBe(8);
    expect(r.out).toMatch(/terminal interactif/);
    expect(existsSync(k.journal)).toBe(false);
  });
  it('API-05 : avec un terminal, API prête : exécute l’outil de l’API dans le pod, sans secret en argument', () => {
    const k = kub(tmp(), '2');
    const r = creerTerminal(['boutique-a', 'Boutique A', '--jours', '30'], k);
    expect(r.code, r.out).toBe(0);
    const j = readFileSync(k.journal, 'utf8');
    expect(j).toContain(
      '-n souverain-controle exec -it deployment/souverain-api -- node apps/api/dist/outils/creer-client.js boutique-a Boutique A --jours 30',
    );
    expect(j).not.toMatch(/snk_|PG_APP|PG_MIGRATION|postgres:\/\//);
  });
  it('API-05 : API sans réplique prête : refus net (code 8), rien n’est créé', () => {
    const k = kub(tmp(), '');
    const r = creerTerminal(['boutique-a', 'Boutique A'], k);
    expect(r.code, r.out).toBe(8);
    expect(r.out).toMatch(/aucune réplique prête/);
    expect(readFileSync(k.journal, 'utf8')).not.toContain(' exec ');
  });
});

describe('ENG-08 : point d’entrée ./installer', () => {
  it('ENG-08 : acces-admin et creer-client sont acheminés ; le point d’entrée les documente', () => {
    const d = tmp();
    copyFileSync(`${R}/infra/livraison/installer`, join(d, 'installer'));
    chmodSync(join(d, 'installer'), 0o755);
    symlinkSync(`${R}/infra`, join(d, 'infra'));
    const a = sh(join(d, 'installer'), ['acces-admin', '--simuler']);
    expect(a.code, a.out).toBe(0);
    expect(a.out).toContain('--address 127.0.0.1');
    const c = sh(join(d, 'installer'), ['creer-client', 'boutique-a', 'Boutique A', '--simuler']);
    expect(c.code, c.out).toBe(0);
    const aide = readFileSync(join(d, 'installer'), 'utf8');
    expect(aide).toMatch(/\.\/installer acces-admin/);
    expect(aide).toMatch(/\.\/installer creer-client/);
  });
});
