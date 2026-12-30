/* eslint-disable @typescript-eslint/no-unsafe-member-access -- les inventaires YAML sont des documents libres, modifiés par les essais */
/**
 * D32 (décision de l'utilisateur, à signer) — option d'inventaire `portail_clients` (lien PUBLIC du portail des clients) :
 * INF-05 et SEC-01 (rien n'est exposé sans l'option ; l'hôte reste sous le domaine déclaré et distinct du panneau), ENG-08 (rejouable,
 * --simuler), ENG-10 (aucun secret écrit), ENG-07 (la grappe est jouée par un kubectl FACTICE, le certificat public n'est pas prétendu).
 */
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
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
  const d = mkdtempSync(join(tmpdir(), 'h55-'));
  dossiers.push(d);
  return d;
};
const sh = (script: string, args: string[], env: Record<string, string> = {}): Sortie => {
  const r = spawnSync('bash', [script, ...args], { encoding: 'utf8', env: { ...BASE_ENV, ...env }, timeout: 60_000 });
  return { code: r.status, out: r.stdout + r.stderr };
};
const EMPREINTE = `sha256:${'a'.repeat(64)}`;
const PORTAIL = { hote: 'portail.exemple.invalid' };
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

describe('INF-05, SEC-01 : option d’inventaire portail_clients', () => {
  it('INF-05 : absente (cas par défaut) ou valide : l’inventaire est accepté ; les exemples livrés restent valides', () => {
    expect(valider(inventaire().fichier).code).toBe(0);
    const v = valider(inventaire((i) => (i['portail_clients'] = PORTAIL)).fichier);
    expect(v.code, v.out).toBe(0);
    for (const exemple of ['inventaire.exemple.yaml', 'inventaire.exemple-multipostes.yaml'])
      expect(lire(`infra/installation/${exemple}`)).toMatch(/# portail_clients:\n#\s+hote: portail\./);
  });
  it('SEC-01 : hôte hors du domaine déclaré, égal au domaine, ou le même que le panneau : refusé net (code 3)', () => {
    for (const hote of ['portail.autre.invalid', 'exemple.invalid', 'portail.exemple.invalid.evil.com']) {
      const r = valider(inventaire((i) => (i['portail_clients'] = { hote })).fichier);
      expect(r.code, hote).toBe(3);
      expect(r.out, hote).toMatch(/domaine déclaré|invalide/);
    }
    const meme = valider(
      inventaire((i) => {
        i['acces_admin'] = { reseau: '10.60.0.0/24', hote: 'portail.exemple.invalid' };
        i['portail_clients'] = PORTAIL;
      }).fichier,
    );
    expect(meme.code, meme.out).toBe(3);
    expect(meme.out).toMatch(/même hôte que acces_admin/);
  });
  it('INF-05 : sans machine passerelle, plateforme ou identité : refusé (rien à servir, personne pour se connecter)', () => {
    for (const role of ['passerelle', 'plateforme', 'identite']) {
      const r = valider(
        inventaire((i) => {
          i['portail_clients'] = PORTAIL;
          for (const m of i['machines'] as Inv[]) {
            m['roles'] = (m['roles'] as string[]).filter((x) => x !== role);
            if (role === 'plateforme') delete m['plateforme'];
            if (role === 'passerelle') delete m['passerelle'];
            if (role === 'identite') delete m['identite'];
          }
        }).fichier,
      );
      expect(r.out, role).toMatch(new RegExp(`aucune machine n'a le rôle ${role}`));
    }
  });
  it('INF-05 : champ manquant ou inconnu : refusé par le schéma, et Ajv (2020-12) donne le même verdict', () => {
    const ajv = new Ajv2020({ strict: false, allErrors: true });
    const v = ajv.compile(JSON.parse(lire('infra/installation/inventaire.schema.json')) as object);
    for (const [bloc, attendu] of [
      [PORTAIL, true],
      [{}, false],
      [{ ...PORTAIL, ouvert: true }, false],
      [{ hote: 'PORTAIL' }, false],
    ] as Array<[Inv, boolean]>) {
      const { inv, fichier } = inventaire((i) => (i['portail_clients'] = bloc));
      expect(v(inv), JSON.stringify(bloc)).toBe(attendu);
      expect(valider(fichier).code === 0, JSON.stringify(bloc)).toBe(attendu);
    }
  });
});

interface Bac {
  racine: string;
  inv: string;
  env: Record<string, string>;
  secrets: string;
}
function bac(portail: boolean): Bac {
  const { dir, fichier } = inventaire((i) => {
    if (portail) i['portail_clients'] = PORTAIL;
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

describe('INF-05 : rôles dns, passerelle, identité et plateforme étendus', () => {
  it('INF-05 : sans option, aucune étape du portail des clients n’apparaît, et le realm locataires n’est pas installé', () => {
    const b = bac(false);
    for (const [machine, roles] of [
      ['poly-1', 'dns,passerelle,identite,plateforme'],
      ['poly-2', 'dns,passerelle'],
    ] as const) {
      const r = installer(b, machine, roles, '--simuler');
      expect(r.code, r.out).toBe(0);
      expect(r.out).not.toMatch(/portail-clients|portail\.exemple|locataires/);
    }
  });
  it('ENG-08 : avec l’option, --simuler annonce les étapes, ne crée aucun fichier, sortie stable', () => {
    const b = bac(true);
    const a = installer(b, 'poly-1', 'dns,passerelle,identite,plateforme', '--simuler');
    expect(a.code, a.out).toBe(0);
    for (const e of ['dns/portail-clients', 'passerelle/portail-clients', 'plateforme/portail-clients'])
      expect(a.out).toContain(e);
    expect(a.out).toMatch(/realm locataires\.json/);
    expect(a.out).toMatch(/ouverte à toute source/);
    expect(fichiersSous(b.racine)).toEqual([]);
    expect(installer(b, 'poly-1', 'dns,passerelle,identite,plateforme', '--simuler').out).toBe(a.out);
  });
  it('INF-05 : sans option, rien n’est écrit (exécution réelle en arborescence d’essai)', () => {
    const b = bac(false);
    expect(installer(b, 'poly-1', 'dns,passerelle').code).toBe(0);
    expect(existsSync(join(b.racine, 'etc/souverain/passerelle/portail-clients.env'))).toBe(false);
    expect(existsSync(join(b.racine, 'etc/souverain/dns/portail'))).toBe(false);
    expect(contenus(b)).not.toMatch(/PASSERELLE_PORTAIL_CLIENTS|enregistrements-portail/);
  });
  it('INF-05 : avec l’option, repère de passerelle (sans liste blanche) et enregistrement A du portail ; rejouable à l’identique', () => {
    const b = bac(true);
    const un = installer(b, 'poly-1', 'dns,passerelle');
    expect(un.code, un.out).toBe(0);
    const repere = readFileSync(join(b.racine, 'etc/souverain/passerelle/portail-clients.env'), 'utf8');
    expect(repere).toContain('PASSERELLE_PORTAIL_CLIENTS_HOTE=portail.exemple.invalid');
    expect(repere).not.toMatch(/RESEAU/);
    const enr = JSON.parse(
      readFileSync(join(b.racine, 'etc/souverain/dns/portail/enregistrements-portail.json'), 'utf8'),
    ) as { name: string; type: string; records: { content: string }[] };
    expect([enr.name, enr.type]).toEqual(['portail.exemple.invalid.', 'A']);
    expect(enr.records.map((r) => r.content).sort()).toEqual(['10.60.0.11', '10.60.0.12']);
    const avant = contenus(b);
    expect(installer(b, 'poly-1', 'dns,passerelle').code).toBe(0);
    expect(installer(b, 'poly-1', 'dns,passerelle', '--forcer').code).toBe(0);
    expect(contenus(b)).toBe(avant);
  });
  it('ENG-10 : aucun secret dans les fichiers du portail (les secrets de la machine n’y figurent pas)', () => {
    const b = bac(true);
    expect(installer(b, 'poly-1', 'dns,passerelle').code).toBe(0);
    const valeurs = readdirSync(b.secrets)
      .map((n) => readFileSync(join(b.secrets, n), 'utf8').trim())
      .filter((v) => v.length >= 16);
    expect(valeurs.length).toBeGreaterThan(0);
    for (const f of [
      'etc/souverain/passerelle/portail-clients.env',
      'etc/souverain/dns/portail/enregistrements-portail.json',
    ])
      for (const v of valeurs) expect(readFileSync(join(b.racine, f), 'utf8')).not.toContain(v);
  });
  it('INF-05 : la désinstallation des rôles retire les fichiers du portail', () => {
    const b = bac(true);
    expect(installer(b, 'poly-1', 'dns,passerelle').code).toBe(0);
    for (const role of ['passerelle', 'dns']) {
      const d = sh(`${INST}/desinstaller.sh`, ['--inventaire', b.inv, '--machine', 'poly-1', '--role', role], b.env);
      expect(d.code, d.out).toBe(0);
    }
    expect(existsSync(join(b.racine, 'etc/souverain/passerelle/portail-clients.env'))).toBe(false);
    expect(existsSync(join(b.racine, 'etc/souverain/dns/portail/enregistrements-portail.json'))).toBe(false);
  });
});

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
  const variables = (
    b: Bac,
    portail: boolean,
    ajout = '',
    emetteur = 'https://id.exemple.invalid:8443/realms/plateforme',
  ): Sortie => {
    mkdirSync(b.secrets, { recursive: true });
    const obligatoires = lire('infra/installation/variables-api.obligatoires')
      .split('\n')
      .filter((l) => /fourni$/.test(l))
      .map(
        (l) => `${l.split(' ')[0] as string}=${l.startsWith('SOUVERAIN_OIDC_EMETTEUR ') ? emetteur : 'valeur-essai'}`,
      );
    writeFileSync(join(b.secrets, 'variables-api.env'), `${obligatoires.join('\n')}\n${ajout}`);
    const sortie = join(b.secrets, '..', 'env.sortie');
    const a = portail ? `export INV_PORTAIL_CLIENTS_HOTE='${PORTAIL.hote}';` : '';
    const script = `set -euo pipefail; export INSTALL_DIR='${INST}'; . '${INST}/lib/commun.sh'; . '${INST}/roles/plateforme.sh'; ${a} plateforme_secrets_locaux; plateforme_variables '${sortie}'; cat '${sortie}'`;
    const r = spawnSync('bash', ['-c', script], { encoding: 'utf8', env: { ...BASE_ENV, SOUVERAIN_RACINE: b.racine } });
    return { code: r.status, out: r.stdout + r.stderr };
  };
  it('INF-05 : sans option, aucune variable du portail n’est posée dans le Secret de l’API', () => {
    const r = variables(bac(false), false);
    expect(r.code, r.out).toBe(0);
    expect(r.out).not.toMatch(/PASSERELLE_PORTAIL_CLIENTS|SOUVERAIN_PORTAIL_ORIGINE|EMETTEUR_LOCATAIRES/);
  });
  it('INF-05 : avec l’option, hôte, origine et émetteur du realm locataires sont posés depuis l’inventaire', () => {
    const r = variables(bac(true), true);
    expect(r.code, r.out).toBe(0);
    expect(r.out).toContain('PASSERELLE_PORTAIL_CLIENTS_HOTE=portail.exemple.invalid');
    expect(r.out).toContain('SOUVERAIN_PORTAIL_ORIGINE=https://portail.exemple.invalid');
    expect(r.out).toContain('SOUVERAIN_OIDC_EMETTEUR_LOCATAIRES=https://id.exemple.invalid:8443/realms/locataires');
  });
  it('INF-05 : le MOA ne peut pas les poser à la main ; un émetteur d’un autre schéma est refusé net', () => {
    for (const ajout of [
      'PASSERELLE_PORTAIL_CLIENTS_HOTE=autre.exemple.invalid\n',
      'SOUVERAIN_PORTAIL_ORIGINE=https://autre.exemple.invalid\n',
      'SOUVERAIN_OIDC_EMETTEUR_LOCATAIRES=https://autre.exemple.invalid/realms/locataires\n',
    ]) {
      const a = variables(bac(true), true, ajout);
      expect(a.code, a.out).toBe(8);
      expect(a.out).toMatch(/posée depuis l'inventaire/);
    }
    const b = variables(bac(true), true, '', 'https://id.exemple.invalid/realms/autre');
    expect(b.code, b.out).not.toBe(0);
    expect(b.out).toMatch(/realms\/plateforme/);
  });
  it('INF-05 : la route du portail est posée par route-portail.sql (rejouable), vers l’adresse du Service du panneau, dans la région', () => {
    const b = bac(true);
    const k = kubectlFactice(b.racine);
    const script = `set -euo pipefail; export INSTALL_DIR='${INST}'; . '${INST}/lib/commun.sh'; . '${INST}/roles/plateforme.sh'; export INV_PORTAIL_CLIENTS_HOTE='${PORTAIL.hote}' INV_REGION=mere; plateforme_portail_clients`;
    const r = spawnSync('bash', ['-c', script], {
      encoding: 'utf8',
      env: { ...BASE_ENV, SOUVERAIN_RACINE: b.racine, SOUVERAIN_KUBECTL: k.chemin },
    });
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(readFileSync(k.journal, 'utf8')).toContain(
      '-v nom=portail.exemple.invalid -v amont=10.43.0.12:8080 -v region=mere -f -',
    );
    expect(readFileSync(k.stdin, 'utf8')).toBe(lire('infra/passerelle/route-portail.sql'));
  });
});

describe('INF-05 : rôle identité et vérification', () => {
  it('INF-05 : le realm locataires n’est monté dans l’unité Keycloak que si l’option est présente', () => {
    for (const portail of [false, true]) {
      const b = bac(portail);
      const r = installer(b, 'poly-1', 'identite');
      // Le rôle exige des fichiers fournis (jar, certificat) : seul le texte de l'unité, s'il est écrit, nous intéresse ici.
      const unite = join(b.racine, 'etc/systemd/system/souverain-keycloak.service');
      if (existsSync(unite)) {
        const t = readFileSync(unite, 'utf8');
        expect(t.includes('locataires.json'), r.out).toBe(portail);
      }
    }
    const ident = lire('infra/installation/roles/identite.sh');
    expect(ident).toMatch(
      /if \[ -n "\$\{INV_PORTAIL_CLIENTS_HOTE:-\}" \]; then ecrire_fichier \/etc\/souverain\/identite\/locataires\.json/,
    );
  });
  it('INF-05 : ./installer verifier montre le lien public et exige 404 pour la console et la plateforme (curl factice)', () => {
    const b = bac(true);
    const curl = join(b.racine, 'curl');
    writeFileSync(
      curl,
      `#!/bin/bash
url=""; for a in "$@"; do case "$a" in https://*) url=$a ;; esac; done
case "$url" in
  https://*.invalid/) printf '200' ;;
  *) printf '%s' "\${H55_CODE_FERME:-404}" ;;
esac
`,
    );
    chmodSync(curl, 0o755);
    const exec = (code: string): Sortie => {
      const r = spawnSync(
        'bash',
        [`${INST}/verifier-installation.sh`, '--inventaire', b.inv, '--machine', 'poly-1', '--role', 'passerelle'],
        { encoding: 'utf8', env: { ...BASE_ENV, ...b.env, SOUVERAIN_CURL: curl, H55_CODE_FERME: code } },
      );
      return { code: r.status, out: r.stdout + r.stderr };
    };
    const bon = exec('404');
    expect(bon.out).toContain('lien public des clients : https://portail.exemple.invalid/');
    expect(bon.out).toMatch(/OK\s+portail-page/);
    expect(bon.out).toMatch(/OK\s+portail-ferme\/index\.html/);
    expect(bon.out).not.toMatch(/ECHEC\s+portail/);
    const mauvais = exec('200');
    expect(mauvais.out).toMatch(/ECHEC\s+portail-ferme\/plateforme\//);
    expect(mauvais.code).toBe(1);
  });
});
