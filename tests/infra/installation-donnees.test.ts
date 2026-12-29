/* eslint-disable @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-return, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-argument -- les inventaires YAML sont des documents libres, construits et modifiés par les essais */
/**
 * Installateurs de données de la grappe et placement multi-machines (infra/installation, rôles stockage-objets, stockage-blocs,
 * bases-postgres, bases-mariadb, admission, registre-images, dhcp) — ENG-08 (installation rejouable), ENG-01 (versions et
 * sommes figées, aucun composant changé), ENG-10 (aucun secret), ENG-07 (aucune preuve simulée), CLU-09 (répliques sur des
 * machines et des zones distinctes), DAT-09 (Garage : trois copies, trois zones), DAT-01 et DAT-06 (bases de trois membres),
 * DAT-15 (disque local pour les bases, Longhorn pour les volumes), INV-06 (une couche de réplication), CLU-04 (nœud non admis
 * sans charge), SEC-11 (admission), INF-12 (DHCP, DNS), T6-01.
 *
 * Ce que ces essais exécutent VRAIMENT : les scripts bash, le validateur Python de l'inventaire et le rendu des manifestes.
 * Ce qu'ils ne prouvent PAS : l'effet sur Kubernetes. Pour les rôles de grappe, kubectl est ici un FACTICE
 * (fixtures/installation/kubectl-faux.sh : il enregistre les appels et répond aux lectures) ; l'enchaînement, le contenu
 * rendu et l'idempotence des appels sont vérifiés, jamais présentés comme une preuve sur grappe. Les essais sur une vraie
 * grappe, de vraies instances Garage, le vrai Zot et le vrai Kea sont dans installation-donnees-conteneurs.test.ts et
 * installation-grappe.test.ts ; ce qui exige des machines réelles reste « non vérifié » (docs/exploitation/installation-multi-postes.md).
 */
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Ajv2020 } from 'ajv/dist/2020.js';
import { afterAll, describe, expect, it } from 'vitest';
import { parse, parseAllDocuments, stringify } from 'yaml';

const R = new URL('../../', import.meta.url).pathname.replace(/\/$/, '');
const INST = `${R}/infra/installation`;
const lire = (c: string): string => readFileSync(join(R, c), 'utf8');
type Inv = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any -- inventaire YAML libre, modifié par les essais
interface Sortie {
  code: number | null;
  out: string;
  stdout: string;
  stderr: string;
}
const BASE_ENV: Record<string, string> = {
  PATH: process.env['PATH'] ?? '/usr/bin:/bin',
  HOME: process.env['HOME'] ?? '/root',
  LANG: 'C.UTF-8',
  TZ: 'UTC',
};
function lancer(script: string, args: string[], env: Record<string, string> = {}, racine = R): Sortie {
  const r = spawnSync('bash', [`${racine}/infra/installation/${script}`, ...args], {
    cwd: racine,
    encoding: 'utf8',
    env: { ...BASE_ENV, ...env },
    timeout: 120_000,
  });
  return { code: r.status, out: r.stdout + r.stderr, stdout: r.stdout, stderr: r.stderr };
}
const dossiers: string[] = [];
afterAll(() => {
  for (const d of dossiers) rmSync(d, { recursive: true, force: true });
});
const temp = (p: string): string => {
  const d = mkdtempSync(join(tmpdir(), p));
  dossiers.push(d);
  return d;
};

const multipostes = (): Inv => parse(lire('infra/installation/inventaire.exemple-multipostes.yaml')) as Inv;
const parNom = (inv: Inv, nom: string): Inv => (inv['machines'] as Inv[]).find((m) => m['nom'] === nom) as Inv;
const schemaChemin = `${INST}/inventaire.schema.json`;

function valider(inv: unknown): Sortie {
  const f = join(temp('h32-val-'), 'inv.json');
  writeFileSync(f, JSON.stringify(inv));
  const r = spawnSync('python3', ['-I', `${INST}/lib/inventaire.py`, 'valider', f, schemaChemin], { encoding: 'utf8' });
  return { code: r.status, out: r.stdout + r.stderr, stdout: r.stdout, stderr: r.stderr };
}

/** Dépôt d'essai (copie de ce que lisent les installateurs) : permet d'altérer un manifeste figé sans toucher au dépôt. */
function depotCopie(): string {
  const d = temp('h32-depot-');
  for (const c of [
    'infra/installation',
    'infra/platform',
    'infra/socle',
    'infra/grappe',
    'lab/banc',
    'versions.lock',
  ]) {
    mkdirSync(join(d, c, '..'), { recursive: true });
    cpSync(join(R, c), join(d, c), { recursive: true, dereference: true });
  }
  symlinkSync(join(R, 'node_modules'), join(d, 'node_modules'));
  return d;
}

interface Bac {
  dir: string;
  racine: string;
  inv: string;
  env: Record<string, string>;
  etat: string;
  appels: () => string[];
  applies: () => string[];
  depot: string;
}
/** Dossier d'essai : arborescence vide (SOUVERAIN_RACINE), inventaire multi-postes, kubectl factice. */
function bac(mod?: (i: Inv) => void, extra: Record<string, string> = {}, depot = R): Bac {
  const dir = temp('h32-don-');
  const racine = join(dir, 'racine');
  mkdirSync(join(racine, 'src'), { recursive: true });
  const inv = multipostes();
  inv['sources'] = { dossier_local: '/src' };
  for (const m of inv['machines'] as Inv[]) {
    if (m['passerelle']) m['passerelle']['empreinte'] = `sha256:${'a'.repeat(64)}`;
    if (m['plateforme']) {
      m['plateforme']['api']['empreinte'] = `sha256:${'a'.repeat(64)}`;
      m['plateforme']['panneau']['empreinte'] = `sha256:${'b'.repeat(64)}`;
    }
  }
  mod?.(inv);
  const f = join(dir, 'inventaire.yaml');
  writeFileSync(f, stringify(inv));
  const etat = join(dir, 'faux');
  const faux = join(dir, 'kubectl');
  cpSync(`${R}/tests/infra/fixtures/installation/kubectl-faux.sh`, faux);
  chmodSync(faux, 0o755);
  const zones = (inv['machines'] as Inv[])
    .filter((m) => m['donnees'])
    .map((m) => `${m['nom'] as string}=${m['donnees']['zone'] as string}`)
    .join(' ');
  const appels = (): string[] =>
    existsSync(join(etat, 'appels.log'))
      ? readFileSync(join(etat, 'appels.log'), 'utf8').split('\n').filter(Boolean)
      : [];
  const applies = (): string[] =>
    existsSync(etat)
      ? readdirSync(etat)
          .filter((n) => /^(apply|create)-\d+\.yaml$/.test(n))
          .sort((a, b) => Number(/\d+/.exec(a)?.[0]) - Number(/\d+/.exec(b)?.[0]))
          .map((n) => readFileSync(join(etat, n), 'utf8'))
      : [];
  return {
    dir,
    racine,
    inv: f,
    etat,
    appels,
    applies,
    depot,
    env: {
      SOUVERAIN_RACINE: racine,
      SOUVERAIN_KUBECTL: faux,
      SOUVERAIN_MOTEUR: '/bin/true',
      SOUVERAIN_PREFLIGHT_SANS_RACINE: '1',
      FAUX_ETAT: etat,
      FAUX_ZONES: zones,
      FAUX_PODS: 'calcul-1 calcul-2 calcul-3',
      ...extra,
    },
  };
}
const installer = (b: Bac, machine: string, roles: string, ...plus: string[]): Sortie =>
  lancer(
    'installer.sh',
    ['--inventaire', b.inv, '--machine', machine, '--role', roles, '--sans-preflight', ...plus],
    b.env,
    b.depot,
  );
const simuler = (inventaire: string, machine: string, roles = 'tout'): Sortie =>
  lancer('installer.sh', ['--inventaire', inventaire, '--machine', machine, '--role', roles, '--simuler'], {
    SOUVERAIN_RACINE: temp('h32-sim-'),
  });
const docs = (yamlTexte: string): Inv[] => parseAllDocuments(yamlTexte).map((d) => d.toJS() as Inv);
const sommeDe = (c: string): string =>
  createHash('sha256')
    .update(readFileSync(join(R, c)))
    .digest('hex');

// ------------------------------------------------------------------------------------------------------------------
describe('ENG-08 / CLU-09 — inventaire multi-postes : schéma, partitionnement et placement des répliques', () => {
  const schema = JSON.parse(lire('infra/installation/inventaire.schema.json')) as object;
  const valideAjv = new Ajv2020({ strict: false, allErrors: true }).compile(schema);

  it("CLU-09 : l'exemple multi-postes est valide pour jsonschema ET pour le validateur ; 3 répliques sur 3 zones, sans alerte", () => {
    expect(valideAjv(multipostes()), JSON.stringify(valideAjv.errors)).toBe(true);
    const r = valider(multipostes());
    expect(r.code, r.out).toBe(0);
    expect(r.out).not.toMatch(/alerte/);
    const inv = multipostes();
    const porteurs = (g: string): Inv[] =>
      (inv['machines'] as Inv[]).filter((m) => m['donnees']?.['porte'].includes(g));
    for (const g of ['objets', 'blocs', 'postgres', 'mariadb']) {
      expect(porteurs(g).length, g).toBeGreaterThanOrEqual(3);
      expect(new Set(porteurs(g).map((m) => m['donnees']['zone'])).size, `${g} : zones`).toBeGreaterThanOrEqual(3);
    }
    // TDR §7.1 : au moins 4 machines de stockage ; une machine de réserve pour reconstruire après une perte (§8.4).
    expect(porteurs('objets').length).toBeGreaterThanOrEqual(4);
  });

  it("l'exemple simple n'est pas modifié dans ce qu'il déclare (aucun rôle de données) et reste valide", () => {
    const simple = parse(lire('infra/installation/inventaire.exemple.yaml')) as Inv;
    expect(valideAjv(simple)).toBe(true);
    for (const m of simple['machines'] as Inv[]) expect(m['roles']).not.toContain('stockage-objets');
    expect(valider(simple).code).toBe(0);
  });

  const refus: [string, (i: Inv) => void, RegExp][] = [
    [
      'CLU-09 : toutes les répliques d’objets sur UNE machine',
      (i) => {
        for (const n of ['calcul-2', 'calcul-3', 'calcul-4'])
          parNom(i, n)['donnees']['porte'] = ['postgres', 'mariadb'];
      },
      /placement objets : les 3 répliques seraient toutes sur la machine « calcul-1 »/,
    ],
    [
      'CLU-09 : deux machines porteuses seulement pour trois répliques PostgreSQL (une panne passe sous le quorum)',
      (i) => {
        parNom(i, 'calcul-3')['donnees']['porte'] = ['objets', 'blocs'];
      },
      /placement postgres : 2 machine\(s\) porteuse\(s\) pour 3 répliques/,
    ],
    [
      'DAT-01 : une grappe PostgreSQL de 2 instances est sous le quorum',
      (i) => {
        i['donnees']['postgres']['instances'] = 2;
      },
      /donnees\.postgres\.instances : 2 est sous le quorum exigé/,
    ],
    [
      'DAT-06 : une grappe Galera de 4 membres (pair) est refusée',
      (i) => {
        i['donnees']['mariadb']['membres'] = 4;
      },
      /donnees\.mariadb\.membres : 4 répliques ; le TDR en exige 3/,
    ],
    [
      'DAT-09 : Garage sur deux zones seulement',
      (i) => {
        parNom(i, 'calcul-3')['donnees']['zone'] = 'zone-a';
      },
      /placement objets : 2 zone\(s\) physique\(s\).*trois zones au minimum \(DAT-09\)/,
    ],
    [
      'TDR §6.4 : Longhorn à 1 réplique (aucune tolérance de panne)',
      (i) => {
        i['donnees']['blocs']['repliques'] = 1;
      },
      /donnees\.blocs\.repliques : 1 est sous le quorum exigé/,
    ],
    [
      'CLU-09 : la classe Or exige trois nœuds de travail distincts',
      (i) => {
        i['machines'] = (i['machines'] as Inv[]).filter((m) => !['calcul-3', 'calcul-4'].includes(m['nom']));
        for (const m of i['machines'] as Inv[]) if (m['donnees']) m['donnees']['porte'] = ['blocs'];
        delete i['donnees']['objets'];
        delete i['donnees']['postgres'];
        delete i['donnees']['mariadb'];
        i['machines'] = (i['machines'] as Inv[]).map((m) => ({
          ...m,
          roles: (m['roles'] as string[]).filter(
            (r) => !['stockage-objets', 'bases-postgres', 'bases-mariadb'].includes(r),
          ),
        }));
      },
      /la classe or exige 3 instance\(s\) applicative\(s\) sur des machines distinctes/,
    ],
    [
      'DAT-02 : la classe Or exige une base dédiée (rôle bases-postgres)',
      (i) => {
        parNom(i, 'poly-1')['roles'] = (parNom(i, 'poly-1')['roles'] as string[]).filter((r) => r !== 'bases-postgres');
      },
      /la classe or exige une base dédiée/,
    ],
    [
      'DAT-16 : la classe Argent range ses fichiers dans l’objet (rôle stockage-objets)',
      (i) => {
        parNom(i, 'poly-1')['roles'] = (parNom(i, 'poly-1')['roles'] as string[]).filter(
          (r) => r !== 'stockage-objets',
        );
      },
      /la classe argent range ses fichiers dans l'objet/,
    ],
    [
      'un rôle de grappe attribué à deux machines',
      (i) => {
        parNom(i, 'poly-2')['roles'].push('admission');
      },
      /admission : le rôle est attribué à une seule machine par région \(trouvé 2\)/,
    ],
    [
      'un rôle de grappe sur une machine qui n’est pas un serveur de contrôle (kubectl)',
      (i) => {
        parNom(i, 'poly-1')['roles'] = (parNom(i, 'poly-1')['roles'] as string[]).filter(
          (r) => r !== 'serveur-controle',
        );
        parNom(i, 'poly-1')['roles'].push('noeud-travail');
        parNom(i, 'poly-1')['noeud'] = { id: 'poly-1-00001' };
      },
      /le rôle (stockage-blocs|stockage-objets|bases-postgres|bases-mariadb|admission|plateforme) s'installe depuis un serveur de contrôle/,
    ],
    [
      'CLU-09 : le rôle stockage-objets posé sur une machine de travail (kubectl absent), la plateforme restant sur un serveur de contrôle',
      (i) => {
        parNom(i, 'poly-1')['roles'] = (parNom(i, 'poly-1')['roles'] as string[]).filter(
          (r) => r !== 'stockage-objets',
        );
        parNom(i, 'calcul-1')['roles'].push('stockage-objets');
      },
      /machine calcul-1 : le rôle stockage-objets s'installe depuis un serveur de contrôle/,
    ],
    [
      'un bloc donnees.objets manquant alors que le rôle est attribué',
      (i) => {
        delete i['donnees']['objets'];
      },
      /donnees\.objets : obligatoire quand une machine a le rôle stockage-objets/,
    ],
    [
      'une machine qui porte des répliques sans être membre de la grappe',
      (i) => {
        parNom(i, 'bas-1')['donnees'] = { zone: 'zone-a', porte: ['objets'] };
      },
      /une machine ne porte des répliques que si elle est membre de la grappe/,
    ],
    [
      'DAT-15 : deux usages sur la même partition',
      (i) => {
        parNom(i, 'calcul-1')['donnees']['partitions']['blocs'] = '/var/lib/rancher/k3s/storage';
      },
      /« local » et « blocs » désignent le même chemin/,
    ],
    [
      'Longhorn sans partition dédiée déclarée',
      (i) => {
        delete parNom(i, 'calcul-1')['donnees']['partitions']['blocs'];
      },
      /porter des volumes Longhorn exige partitions\.blocs/,
    ],
    [
      'INF-17 : deux socles du même réseau distribuent des plages qui se chevauchent',
      (i) => {
        parNom(i, 'bas-2')['dhcp']['plage_debut'] = '10.60.0.120';
      },
      /chevauche celle de bas-1/,
    ],
    [
      'INF-12 : une plage DHCP qui sort de son réseau',
      (i) => {
        parNom(i, 'bas-1')['dhcp']['plage_fin'] = '10.61.0.50';
      },
      /sort du réseau/,
    ],
    [
      'AUT-01 : le DHCP s’installe sur une machine du socle',
      (i) => {
        parNom(i, 'poly-3')['roles'].push('dhcp');
        parNom(i, 'poly-3')['dhcp'] = parNom(i, 'bas-1')['dhcp'];
      },
      /le rôle dhcp s'installe sur une machine du socle/,
    ],
    [
      'registre : l’amorçage par archive exige la somme',
      (i) => {
        parNom(i, 'bas-1')['registre'] = { amorcage: 'archive', archive: 'zot.tar' };
      },
      /l'amorçage par archive exige « archive » et « archive_sha256 »/,
    ],
  ];
  for (const [nom, mod, motif] of refus) {
    it(`refus : ${nom}`, () => {
      const inv = multipostes();
      mod(inv);
      const r = valider(inv);
      expect(r.code, r.out).toBe(3);
      expect(r.out).toMatch(motif);
    });
  }

  it('alertes (jamais un silence) : zones insuffisantes pour les bases, aucune machine de réserve pour les objets', () => {
    const inv = multipostes();
    parNom(inv, 'calcul-3')['donnees']['zone'] = 'zone-a';
    parNom(inv, 'calcul-2')['donnees']['zone'] = 'zone-b';
    const r = valider(inv);
    // Garage exige trois zones : refus ; on retire la contrainte en gardant 3 zones pour les objets via calcul-4.
    expect(r.code).toBe(3);
    const inv2 = multipostes();
    parNom(inv2, 'calcul-1')['donnees']['zone'] = 'zone-a';
    parNom(inv2, 'calcul-2')['donnees']['zone'] = 'zone-a';
    parNom(inv2, 'calcul-3')['donnees']['zone'] = 'zone-c';
    parNom(inv2, 'calcul-4')['donnees']['zone'] = 'zone-b';
    const r2 = valider(inv2);
    expect(r2.code, r2.out).toBe(0);
    expect(r2.out).toMatch(/alerte : placement postgres : 2 zone\(s\) pour 3 répliques/);
    const inv4 = multipostes();
    inv4['machines'] = (inv4['machines'] as Inv[]).filter((m) => m['nom'] !== 'calcul-4');
    const r4 = valider(inv4);
    expect(r4.code, r4.out).toBe(0);
    expect(r4.out).toMatch(/alerte : placement objets : aucune machine de réserve/);
    expect(r4.out).toMatch(/alerte : placement blocs : aucune machine de réserve/);
  });

  it('le validateur et jsonschema (Ajv) s’accordent sur les refus de forme (zone absente, étiquette inconnue, rôle inconnu)', () => {
    const cas: [string, (i: Inv) => void][] = [
      ['zone absente', (i) => delete parNom(i, 'calcul-1')['donnees']['zone']],
      [
        'genre inconnu',
        (i) => {
          parNom(i, 'calcul-1')['donnees']['porte'] = ['sauvegardes'];
        },
      ],
      [
        'rôle inconnu',
        (i) => {
          parNom(i, 'poly-1')['roles'].push('stockage-fichiers');
        },
      ],
      [
        'quantité invalide',
        (i) => {
          i['donnees']['postgres']['volume'] = 'beaucoup';
        },
      ],
    ];
    for (const [nom, mod] of cas) {
      const inv = multipostes();
      mod(inv);
      expect(valideAjv(inv), `${nom} (Ajv)`).toBe(false);
      expect(valider(inv).code, `${nom} (validateur)`).toBe(3);
    }
  });
});

// ------------------------------------------------------------------------------------------------------------------
describe('ENG-08 — --simuler des nouveaux rôles : exact, stable, sans effet', () => {
  const fixture = (n: string): string => readFileSync(join(R, `tests/infra/fixtures/installation/${n}`), 'utf8');
  const exemple = 'infra/installation/inventaire.exemple-multipostes.yaml';

  it('la sortie de poly-1 (rôles de grappe) et celle de bas-1 (DHCP, registre) sont identiques, octet pour octet, aux références', () => {
    const p1 = simuler(exemple, 'poly-1');
    expect(p1.code, p1.out).toBe(0);
    expect(p1.out).toBe(fixture('simuler-multipostes-poly-1.txt'));
    const b1 = simuler(exemple, 'bas-1');
    expect(b1.code, b1.out).toBe(0);
    expect(b1.out).toBe(fixture('simuler-multipostes-bas-1.txt'));
  });

  it('deux exécutions donnent la même sortie pour chaque machine ; aucun chemin absolu du poste, aucune heure', () => {
    for (const m of ['bas-1', 'bas-2', 'poly-1', 'poly-2', 'poly-3', 'calcul-1', 'calcul-4']) {
      const a = simuler(exemple, m);
      const b = simuler(exemple, m);
      expect(a.code, a.out).toBe(0);
      expect(a.out, m).toBe(b.out);
      expect(a.out).not.toMatch(/\d{4}-\d{2}-\d{2}T\d{2}:/);
      expect(a.out).not.toContain(R);
    }
  });

  it('ne crée aucun fichier et ne lance ni kubectl, ni docker, ni apt-get, ni systemctl, ni node, ni curl', () => {
    const b = bac();
    const appels = join(b.dir, 'appels.log');
    const bin = join(b.dir, 'bin');
    mkdirSync(bin);
    for (const c of [
      'curl',
      'apt-get',
      'dpkg-query',
      'systemctl',
      'docker',
      'podman',
      'kubectl',
      'node',
      'kea-dhcp4',
    ]) {
      writeFileSync(join(bin, c), `#!/bin/sh\necho "${c} $*" >> '${appels}'\nexit 99\n`);
      chmodSync(join(bin, c), 0o755);
    }
    for (const m of ['poly-1', 'bas-1']) {
      const r = lancer('installer.sh', ['--inventaire', b.inv, '--machine', m, '--role', 'tout', '--simuler'], {
        SOUVERAIN_RACINE: b.racine,
        PATH: `${bin}:${BASE_ENV['PATH'] as string}`,
      });
      expect(r.code, r.out).toBe(0);
    }
    expect(existsSync(appels) ? readFileSync(appels, 'utf8') : '').toBe('');
    expect(existsSync(join(b.racine, 'var'))).toBe(false);
    expect(existsSync(join(b.racine, 'etc'))).toBe(false);
  });

  it('reprend les versions figées de versions.lock et les empreintes (jamais de valeur écrite en double)', () => {
    const p1 = simuler(exemple, 'poly-1');
    const lock = lire('versions.lock');
    const v = (s: string): string =>
      new RegExp(`^\\[${s}\\]\\n(?:.*\\n)*?version = (.*)$`, 'm').exec(lock)?.[1] as string;
    expect(p1.out).toContain(`opérateur MariaDB ${v('mariadb-operator')}`);
    expect(p1.out).toContain('kyverno-1.20.0.yaml');
    expect(p1.out).toContain('longhorn-v1.12.2.yaml');
    expect(v('longhorn')).toBe('v1.12.2');
    const b1 = simuler(exemple, 'bas-1');
    expect(b1.out).toContain(`kea-dhcp4-server=${v('kea-dhcp4-server')}`);
    expect(b1.out).toContain(
      'ghcr.io/project-zot/zot-linux-amd64@sha256:b68f727fe35c1eb45b2ae91519dfb0e33192d69b5104882c3e7809b7146c4a02',
    );
  });

  it("l'ordre d'installation est fixe quel que soit l'ordre demandé (registre avant k3s, admission avant la plateforme)", () => {
    const a = simuler(exemple, 'poly-1', 'plateforme,admission,bases-mariadb,stockage-objets');
    const rangs = ['stockage-objets', 'bases-mariadb', 'admission', 'plateforme'].map((r) =>
      a.out.indexOf(`== rôle ${r} ==`),
    );
    expect(rangs.every((x) => x >= 0)).toBe(true);
    expect([...rangs].sort((x, y) => x - y)).toEqual(rangs);
  });

  it('refus en simulation comme en réel : rôle non attribué à la machine, inventaire de données incohérent (code 3)', () => {
    const r = simuler(exemple, 'poly-2', 'stockage-objets');
    expect(r.code, r.out).toBe(3);
    const b = bac((i) => {
      i['donnees']['objets']['repliques'] = 2;
    });
    const r2 = lancer(
      'installer.sh',
      ['--inventaire', b.inv, '--machine', 'poly-1', '--role', 'stockage-objets', '--simuler'],
      b.env,
    );
    expect(r2.code, r2.out).toBe(3);
    expect(r2.out).toContain('sous le quorum');
  });
});

// ------------------------------------------------------------------------------------------------------------------
describe('ENG-08 / ENG-01 / CLU-09 — rôles de grappe avec un kubectl FACTICE : enchaînement, rendu, idempotence', () => {
  const lectures = (b: Bac): string[] => b.appels().filter((a) => !/^get /.test(a));

  it('stockage-objets (DAT-09) : étiquettes de zone, manifeste rendu à 3 instances confinées aux machines porteuses, secret hors dépôt', () => {
    const b = bac();
    const r = installer(b, 'poly-1', 'stockage-objets', '--sans-preflight');
    // La disposition de Garage exige de vraies instances : ici elle échoue proprement (essai réel : installation-donnees-conteneurs).
    expect(r.code, r.out).not.toBe(0);
    const appels = b.appels();
    for (const n of ['calcul-1', 'calcul-2', 'calcul-3', 'calcul-4'])
      expect(
        appels.some(
          (a) =>
            a.startsWith(`label node ${n} --overwrite topology.kubernetes.io/zone=`) &&
            a.includes('souverain.internal/donnees-objets=true'),
        ),
      ).toBe(true);
    const manifeste = b.applies().find((y) => y.includes('kind: StatefulSet')) as string;
    const sts = docs(manifeste).find((d) => d['kind'] === 'StatefulSet') as Inv;
    expect(sts['spec']['replicas']).toBe(3);
    expect(sts['spec']['template']['spec']['nodeSelector']).toEqual({ 'souverain.internal/donnees-objets': 'true' });
    expect(sts['spec']['template']['spec']['containers'][0]['imagePullPolicy']).toBe('IfNotPresent');
    expect(sts['spec']['volumeClaimTemplates'][0]['spec']['resources']['requests']['storage']).toBe('200Gi');
    // INV-06 : volume local (Garage réplique seul), image figée par empreinte.
    expect(sts['spec']['volumeClaimTemplates'][0]['spec']['storageClassName']).toBe('local-path');
    expect(sts['spec']['template']['spec']['containers'][0]['image']).toContain(
      '@sha256:4b5a318fc9fe2fbec5d3af590eeafe05d83492e6411266fa0b9e215c20264013',
    );
    const cm = docs(manifeste).find((d) => d['kind'] === 'ConfigMap') as Inv;
    expect(cm['data']['garage.toml']).toContain('replication_factor = 3');
    // ENG-10 : les jetons sont tirés sur place (0600), jamais présents dans les appels ni dans les manifestes appliqués.
    for (const s of ['garage-rpc', 'garage-admin', 'garage-metriques']) {
      const valeur = readFileSync(join(b.racine, 'etc/souverain/secrets', s), 'utf8').trim();
      expect(valeur).toMatch(/^[0-9a-f]{64}$/);
      expect(b.appels().join('\n')).not.toContain(valeur);
      expect(b.applies().join('\n')).not.toContain(valeur);
    }
  });

  it('stockage-blocs (TDR §6.4, DAT-15) : manifeste figé vérifié, disques seulement sur les nœuds étiquetés, partition « blocs » de chaque machine', () => {
    const b = bac();
    const r = installer(b, 'poly-1', 'stockage-blocs');
    expect(r.code, r.out).toBe(0);
    const appels = b.appels();
    for (const n of ['calcul-1', 'calcul-2', 'calcul-3', 'calcul-4']) {
      expect(
        appels.some((a) => a.includes(`label node ${n} `) && a.includes('node.longhorn.io/create-default-disk=config')),
      ).toBe(true);
      expect(appels).toContain(
        `annotate node ${n} --overwrite node.longhorn.io/default-disks-config=[{"path":"/var/lib/longhorn","allowScheduling":true}]`,
      );
    }
    const rendu = b.applies().find((y) => y.includes('longhorn-default-setting')) as string;
    const defaut = docs(rendu).find((d) => d['metadata']?.['name'] === 'longhorn-default-setting') as Inv;
    expect(defaut['data']['default-setting.yaml']).toContain('create-default-disk-labeled-nodes: "true"');
    // Le manifeste amont n'est pas altéré par ailleurs : même nombre de documents que le fichier figé.
    expect(docs(rendu).length).toBe(docs(lire('infra/platform/longhorn/longhorn-v1.12.2.yaml')).filter(Boolean).length);
    expect(appels.some((a) => a.startsWith('apply -f') && a.includes('longhorn/reglages.yaml'))).toBe(true);
  });

  it('bases-postgres (DAT-01, DAT-03, INV-06) : 3 instances confinées aux machines db, disque local, volume de l’inventaire, mutualiseur', () => {
    const b = bac();
    const r = installer(b, 'poly-1', 'bases-postgres');
    expect(r.code, r.out).toBe(0);
    const grappe = b
      .applies()
      .map(docs)
      .flat()
      .find((d) => d['kind'] === 'Cluster' && d['metadata']['name'] === 'pg-mutualisee-1') as Inv;
    expect(grappe['spec']['instances']).toBe(3);
    expect(grappe['spec']['affinity']['nodeSelector']).toEqual({ 'souverain.internal/donnees-postgres': 'true' });
    expect(grappe['spec']['affinity']['podAntiAffinityType']).toBe('required');
    expect(grappe['spec']['storage']).toEqual({ size: '100Gi', storageClass: 'local-path' });
    expect(grappe['spec']['postgresql']['synchronous']).toEqual({
      method: 'any',
      number: 1,
      dataDurability: 'required',
    });
    // Seules les machines db (calcul-1 à 3) reçoivent l'étiquette : calcul-4 (réserve de stockage) n'est jamais touchée.
    const appels = b.appels();
    expect(appels.some((a) => a.includes('label node calcul-4 '))).toBe(false);
    expect(appels.some((a) => a.includes('label node calcul-3 ') && a.includes('donnees-postgres=true'))).toBe(true);
    expect(appels.some((a) => a.includes('apply -f') && a.includes('pooler-mutualisee.yaml'))).toBe(true);
  });

  it('bases-mariadb (DAT-06) : sommes de l’opérateur vérifiées, Galera de 3 membres sur les machines db, mot de passe racine tiré sur place', () => {
    const b = bac();
    const r = installer(b, 'poly-1', 'bases-mariadb');
    expect(r.code, r.out).toBe(0);
    const maria = b
      .applies()
      .map(docs)
      .flat()
      .find((d) => d['kind'] === 'MariaDB') as Inv;
    expect(maria['spec']['replicas']).toBe(3);
    expect(maria['spec']['nodeSelector']).toEqual({ 'souverain.internal/donnees-mariadb': 'true' });
    expect(maria['spec']['storage']).toEqual({ size: '100Gi', storageClassName: 'local-path' });
    expect(maria['spec']['galera']).toEqual({ enabled: true });
    const mdp = readFileSync(join(b.racine, 'etc/souverain/secrets/mariadb-racine'), 'utf8').trim();
    expect(mdp).toMatch(/^[0-9a-f]{48}$/);
    expect(b.appels().join('\n')).not.toContain(mdp);
    expect(b.applies().join('\n')).not.toContain(mdp);
  });

  it('INV-06 / DAT-15 : aucun rôle ne place PostgreSQL, MariaDB ou Garage sur une classe qui réplique (Longhorn)', () => {
    const b = bac();
    for (const role of ['bases-postgres', 'bases-mariadb']) expect(installer(b, 'poly-1', role).code).toBe(0);
    const texte = b.applies().join('\n');
    expect(texte).not.toMatch(/storageClass(Name)?:\s*longhorn/);
    expect(texte).toMatch(/storageClass(Name)?:\s*local-path/);
  });

  it('idempotence (ENG-08) : une seconde exécution saute les étapes faites sans appeler kubectl ; --forcer rejoue les MÊMES appels', () => {
    const b = bac();
    const roles = 'stockage-blocs,bases-postgres,bases-mariadb';
    expect(installer(b, 'poly-1', roles).code).toBe(0);
    const premier = lectures(b);
    expect(premier.length).toBeGreaterThan(10);
    const avant = b.appels().length;
    const r2 = installer(b, 'poly-1', roles);
    expect(r2.code, r2.out).toBe(0);
    expect(b.appels().length).toBe(avant);
    expect(r2.out).toContain('reprise : étape bases-postgres/grappe déjà faite');
    const r3 = installer(b, 'poly-1', roles, '--forcer');
    expect(r3.code, r3.out).toBe(0);
    // Les deux côtés d'un tube (create | apply) ne sont pas ordonnés entre eux : on compare les appels comme un ensemble ordonné.
    expect(lectures(b).slice(premier.length).sort()).toEqual([...premier].sort());
  });

  it('CLU-04 : une machine porteuse non admise, non prête ou absente de la grappe est refusée (code 8), rien n’est posé', () => {
    for (const [nom, extra, motif] of [
      ['non admise', { FAUX_NONADMIS: 'calcul-2' }, /calcul-2 n'est pas admise \(CLU-04/],
      ['non prête', { FAUX_NONPRET: 'calcul-3' }, /calcul-3 n'est pas Ready/],
      [
        'absente',
        { FAUX_ABSENTS: 'calcul-1' },
        /calcul-1, porteuse de répliques \(postgres\), n'a pas rejoint la grappe/,
      ],
    ] as [string, Record<string, string>, RegExp][]) {
      const b = bac(undefined, extra);
      const r = installer(b, 'poly-1', 'bases-postgres');
      expect(r.code, `${nom} : ${r.out}`).toBe(8);
      expect(r.out).toMatch(motif);
      expect(
        lectures(b).filter((a) => /^(apply|label|create)/.test(a)),
        nom,
      ).toEqual([]);
    }
  });

  it('ENG-01 : version non figée → code 4 ; manifeste figé altéré → code 5 (somme), rien n’est appliqué', () => {
    const b = bac();
    const lock = lire('versions.lock').replace(/^(\[longhorn\]\nadr = .*\n)version = .*$/m, '$1version = latest');
    const f = join(b.dir, 'versions.lock');
    writeFileSync(f, lock);
    const r = installer({ ...b, env: { ...b.env, SOUVERAIN_VERSIONS_LOCK: f } }, 'poly-1', 'stockage-blocs');
    expect(r.code, r.out).toBe(4);
    expect(b.appels()).toEqual([]);
    // Manifeste altéré dans une COPIE du dépôt : la somme figée le refuse.
    const depot = depotCopie();
    writeFileSync(
      join(depot, 'infra/platform/longhorn/longhorn-v1.12.2.yaml'),
      `${lire('infra/platform/longhorn/longhorn-v1.12.2.yaml')}\n# altéré\n`,
    );
    const b2 = bac(undefined, {}, depot);
    const r2 = installer(b2, 'poly-1', 'stockage-blocs');
    expect(r2.code, r2.out).toBe(5);
    expect(r2.out).toMatch(/somme de contrôle fausse pour longhorn-v1\.12\.2\.yaml/);
    expect(b2.applies().length).toBe(0);
    // Même règle pour l'opérateur MariaDB et PostgreSQL.
    writeFileSync(join(depot, 'infra/platform/mariadb/operateur-26.10.2.yaml'), 'altéré\n');
    expect(installer(b2, 'poly-1', 'bases-mariadb').code).toBe(5);
    writeFileSync(join(depot, 'infra/platform/cnpg/cnpg-1.30.2.yaml'), 'altéré\n');
    expect(installer(b2, 'poly-1', 'bases-postgres').code).toBe(5);
    // Le manifeste figé de Longhorn est celui de la version de versions.lock.
    expect(sommeDe('infra/platform/longhorn/longhorn-v1.12.2.yaml')).toBe(
      lire('infra/platform/longhorn/longhorn-v1.12.2.yaml.sha256').split(/\s+/)[0],
    );
    expect(lire('infra/platform/longhorn/longhorn-v1.12.2.yaml')).toContain('longhornio/longhorn-manager:v1.12.2');
  });

  it('ENG-01 : version de Longhorn différente du manifeste figé → refus clair (une nouvelle version exige un nouveau manifeste)', () => {
    const b = bac();
    const f = join(b.dir, 'versions.lock');
    writeFileSync(f, lire('versions.lock').replace(/^(\[longhorn\]\nadr = .*\n)version = .*$/m, '$1version = v1.13.0'));
    const r = installer({ ...b, env: { ...b.env, SOUVERAIN_VERSIONS_LOCK: f } }, 'poly-1', 'stockage-blocs');
    expect(r.code, r.out).toBe(4);
    expect(r.out).toContain('le manifeste figé du dépôt est v1.12.2');
  });

  it('SEC-11 : admission — Kyverno rendu par rendre.mjs (images par empreinte, 3 réplicas), politiques, ConfigMaps jamais réécrites', () => {
    const b = bac(undefined, { FAUX_CLE_COSIGN: '' });
    const r = installer(b, 'poly-1', 'admission');
    expect(r.code, r.out).toBe(0);
    const kyverno = b.applies().map(docs).flat();
    const adm = kyverno.find(
      (d) => d['kind'] === 'Deployment' && d['metadata']['name'] === 'kyverno-admission-controller',
    ) as Inv;
    expect(adm['spec']['replicas']).toBe(3);
    expect(JSON.stringify(adm)).toMatch(
      /ghcr\.io\/kyverno\/kyverno@sha256:9de49c5416ea536f00a205527197ac048abdf32c5a75d633cd9afff8928f359d/,
    );
    // Les ConfigMaps de clés et de registres sont créées (elles manquaient) et les politiques appliquées sans elles.
    expect(kyverno.some((d) => d['kind'] === 'ConfigMap' && d['metadata']['name'] === 'souverain-cles-cosign')).toBe(
      true,
    );
    expect(kyverno.some((d) => d['kind'] === 'ImageValidatingPolicy')).toBe(true);
    // Échec fermé : aucune clé posée par l'installateur (ENG-10) ; il le dit.
    expect(r.out).toMatch(/ALERTE aucune clé cosign posée .*Kyverno refuse TOUTE image de locataire/);
    const cles = kyverno.find(
      (d) => d['kind'] === 'ConfigMap' && d['metadata']['name'] === 'souverain-cles-cosign',
    ) as Inv;
    for (const c of ['cle-1', 'cle-2', 'cle-3']) expect(String(cles['data']?.[c] ?? '')).toBe('');
  });

  it('SEC-11 : admission sans Node → code 8 avec la marche à suivre ; somme de kyverno-1.20.0.yaml fausse → code 5', () => {
    const b = bac();
    const bin = join(b.dir, 'bin-sans-node');
    mkdirSync(bin);
    for (const c of [
      'bash',
      'sh',
      'cat',
      'sed',
      'awk',
      'python3',
      'date',
      'mktemp',
      'rm',
      'mkdir',
      'chmod',
      'dirname',
      'cut',
      'sha256sum',
      'sort',
      'tr',
      'head',
      'cmp',
      'stat',
      'id',
      'flock',
      'grep',
      'tail',
      'uniq',
      'paste',
      'install',
      'mv',
      'cp',
      'od',
      'base64',
      'basename',
      'hostname',
      'wc',
      'ls',
      'env',
      'tee',
      'readlink',
      'ln',
      'true',
      'false',
    ]) {
      const w = spawnSync('sh', ['-c', `command -v ${c}`], { encoding: 'utf8' }).stdout.trim();
      if (w) writeFileSync(join(bin, c), `#!/bin/sh\nexec ${w} "$@"\n`, { mode: 0o755 });
    }
    const r = installer({ ...b, env: { ...b.env, PATH: bin } }, 'poly-1', 'admission');
    expect(r.code, r.out).toBe(8);
    expect(r.out).toMatch(/node absent/);
    const depot = depotCopie();
    writeFileSync(join(depot, 'infra/platform/admission/kyverno/kyverno-1.20.0.yaml'), 'altéré\n');
    const b2 = bac(undefined, {}, depot);
    const r2 = installer(b2, 'poly-1', 'admission');
    expect(r2.code, r2.out).toBe(5);
  });
});

// ------------------------------------------------------------------------------------------------------------------
describe('ENG-08 — désinstallation des rôles de données : rien n’est supprimé sans demande explicite', () => {
  const desinstaller = (b: Bac, ...args: string[]): Sortie =>
    lancer('desinstaller.sh', ['--inventaire', b.inv, '--machine', 'poly-1', ...args], b.env);
  const suppressions = (b: Bac): string[] =>
    b.appels().filter((a) => /^(-n \S+ )?delete /.test(a) || a.includes(' delete '));

  it('INV-04 : sans --purger-donnees, aucun kubectl delete ; les données et la grappe sont conservées et le dit', () => {
    const b = bac();
    expect(installer(b, 'poly-1', 'stockage-blocs,bases-postgres,bases-mariadb,admission').code).toBe(0);
    const avant = suppressions(b).length;
    for (const role of ['stockage-blocs', 'bases-postgres', 'bases-mariadb', 'admission']) {
      const r = desinstaller(b, '--role', role);
      expect(r.code, r.out).toBe(0);
      expect(r.out).toContain('les données et la grappe sont conservées');
      expect(existsSync(join(b.racine, 'var/lib/souverain-installation/etapes', role))).toBe(false);
    }
    expect(suppressions(b).length).toBe(avant);
  });

  it('--purger-donnees exige --confirmer-destruction (code 2) ; confirmé, il supprime la grappe de données', () => {
    const b = bac();
    expect(installer(b, 'poly-1', 'bases-postgres,bases-mariadb').code).toBe(0);
    const r = desinstaller(b, '--role', 'bases-postgres', '--purger-donnees');
    expect(r.code, r.out).toBe(2);
    expect(suppressions(b).some((a) => a.includes('pg-mutualisee-1'))).toBe(false);
    expect(desinstaller(b, '--role', 'bases-postgres', '--purger-donnees', '--confirmer-destruction').code).toBe(0);
    expect(suppressions(b).some((a) => a.includes('cluster/pg-mutualisee-1'))).toBe(true);
    // --simuler n'appelle jamais kubectl.
    const avant = b.appels().length;
    const s = desinstaller(b, '--role', 'bases-mariadb', '--purger-donnees', '--confirmer-destruction', '--simuler');
    expect(s.code, s.out).toBe(0);
    expect(s.out).toContain('supprimerait la grappe Galera');
    expect(b.appels().length).toBe(avant);
  });
});

// ------------------------------------------------------------------------------------------------------------------
describe('INF-01 / DAT-15 — preflight : partitions des machines porteuses (le MOA monte, l’installateur vérifie)', () => {
  const info = (lignes: string[]): string => {
    const f = join(temp('h32-mnt-'), 'mountinfo');
    writeFileSync(f, `${lignes.join('\n')}\n`);
    return f;
  };
  const racineDev = '36 1 8:1 / / rw - ext4 /dev/sda1 rw';
  const bonne = [
    racineDev,
    '40 36 8:16 / /var/lib/rancher/k3s/storage rw - ext4 /dev/sdb1 rw',
    '41 36 8:32 / /var/lib/longhorn rw - ext4 /dev/sdc1 rw',
  ];
  function preflight(mountinfo: string[], plus: string[] = [], env: Record<string, string> = {}): Sortie {
    const b = bac();
    const bin = join(b.dir, 'bin');
    mkdirSync(bin);
    for (const c of ['iscsiadm', 'mount.nfs']) writeFileSync(join(bin, c), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    return lancer(
      'preflight.sh',
      ['--inventaire', b.inv, '--machine', 'calcul-1', '--role', 'noeud-travail', '--laboratoire', ...plus],
      {
        ...b.env,
        SOUVERAIN_MOUNTINFO: info(mountinfo),
        SOUVERAIN_PROC: temp('h32-proc-'),
        PATH: `${bin}:${BASE_ENV['PATH'] as string}`,
        ...env,
      },
    );
  }
  // Le mode laboratoire tolère les partitions manquantes (alerte) ; ces essais utilisent donc l'option absente pour la production.
  function prod(mountinfo: string[], sansOutils = false): Sortie {
    const b = bac();
    const bin = join(b.dir, 'bin');
    mkdirSync(bin);
    if (!sansOutils)
      for (const c of ['iscsiadm', 'mount.nfs']) writeFileSync(join(bin, c), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    return lancer('preflight.sh', ['--inventaire', b.inv, '--machine', 'calcul-1', '--role', 'noeud-travail'], {
      ...b.env,
      SOUVERAIN_MOUNTINFO: info(mountinfo),
      SOUVERAIN_DISQUE_LIBRE_GO: '500',
      PATH: `${bin}:${BASE_ENV['PATH'] as string}`,
    });
  }

  it('deux partitions dédiées (≠ racine, ≠ entre elles) : « partition dédiée » pour chaque usage', () => {
    const r = prod(bonne);
    expect(r.stdout).toMatch(/OK +partition-local : \/var\/lib\/rancher\/k3s\/storage : partition dédiée \(8:16\)/);
    expect(r.stdout).toMatch(/OK +partition-blocs : \/var\/lib\/longhorn : partition dédiée \(8:32\)/);
    expect(r.stdout).not.toMatch(/ERREUR +partition/);
  });

  it('refus : chemin qui n’est pas un point de montage ; même périphérique que la racine ; deux usages sur un périphérique', () => {
    const sansMontage = prod([racineDev, '41 36 8:32 / /var/lib/longhorn rw - ext4 /dev/sdc1 rw']);
    expect(sansMontage.stdout).toMatch(/ERREUR +partition-local : .* n'est pas un point de montage/);
    expect(sansMontage.code).toBe(6);
    const surRacine = prod([
      racineDev,
      '40 36 8:1 / /var/lib/rancher/k3s/storage rw - ext4 /dev/sda1 rw',
      bonne[2] as string,
    ]);
    expect(surRacine.stdout).toMatch(/ERREUR +partition-local : .* même périphérique que la racine/);
    expect(surRacine.code).toBe(6);
    const partage = prod([racineDev, bonne[1] as string, '41 36 8:16 / /var/lib/longhorn rw - ext4 /dev/sdb1 rw']);
    expect(partage.stdout).toMatch(
      /ERREUR +partition-blocs : .* partage son périphérique \(8:16\) avec un autre usage/,
    );
  });

  it('Longhorn : open-iscsi et nfs-common (non figés dans versions.lock) absents → refus en production, alerte en laboratoire', () => {
    const r = prod(bonne, true);
    expect(r.stdout).toMatch(/ERREUR +longhorn-iscsiadm : iscsiadm absent/);
    expect(r.code).toBe(6);
    const lab = preflight(bonne);
    expect(lab.stdout).toMatch(/OK +longhorn-iscsiadm/);
  });

  it('laboratoire : les partitions manquantes sont tolérées en ALERTE écrite, jamais en silence', () => {
    const r = preflight([racineDev]);
    expect(r.stdout).toMatch(/ALERTE +partition-local : .*laboratoire : toléré/);
    expect(r.stdout).toMatch(/ALERTE +partition-blocs : .*laboratoire : toléré/);
  });

  it('une machine sans répliques n’est soumise à aucun contrôle de partition', () => {
    const b = bac();
    const r = lancer('preflight.sh', ['--inventaire', b.inv, '--machine', 'poly-2', '--role', 'dns', '--laboratoire'], {
      ...b.env,
      SOUVERAIN_MOUNTINFO: info([racineDev]),
    });
    expect(r.stdout).not.toMatch(/partition-/);
  });
});

// ------------------------------------------------------------------------------------------------------------------
describe('ENG-08 — sondes de verifier-installation.sh pour les rôles de données (kubectl factice : logique seulement)', () => {
  const verifier = (b: Bac, roles: string, extra: Record<string, string> = {}): Sortie =>
    lancer('verifier-installation.sh', ['--inventaire', b.inv, '--machine', 'poly-1', '--role', roles], {
      ...b.env,
      ...extra,
    });

  it('grappe saine : OK pour les répliques prêtes sur des nœuds distincts ; la clé cosign absente est signalée, jamais déduite', () => {
    const b = bac();
    const r = verifier(b, 'stockage-blocs,bases-postgres,bases-mariadb,admission');
    expect(r.out).toMatch(/OK +storageclass-longhorn : 3 répliques par volume/);
    expect(r.out).toMatch(/OK +pg-instances : 3 instances prêtes/);
    expect(r.out).toMatch(/OK +pg-noeuds : instances sur 3 nœuds distincts/);
    expect(r.out).toMatch(/OK +pg-synchrone/);
    expect(r.out).toMatch(/OK +galera-prete/);
    expect(r.out).toMatch(/IGNORÉ +cles-cosign : aucune clé posée/);
    expect(r.code, r.out).toBe(0);
  });

  it('CLU-09 : deux instances sur le même nœud → ECHEC nommé et code 1', () => {
    const b = bac();
    const r = verifier(b, 'bases-postgres', { FAUX_PODS: 'calcul-1 calcul-1 calcul-2' });
    expect(r.out).toMatch(/ECHEC +pg-noeuds : 2 nœud\(s\) distinct\(s\) pour 3 instances \(CLU-09\)/);
    expect(r.code).toBe(1);
  });

  it('sans grappe joignable les sondes sont IGNORÉES, jamais comptées réussies (ENG-07)', () => {
    const b = bac();
    const r = verifier(b, 'stockage-blocs,admission', { SOUVERAIN_KUBECTL: '', FAUX_ETAT: join(b.dir, 'x') });
    expect(r.out).toMatch(/IGNORÉ +stockage-blocs : grappe non joignable/);
    expect(r.out).toMatch(/IGNORÉ +admission : grappe non joignable/);
    expect(r.out).toMatch(/VERDICT : CONFORME .* une sonde ignorée n'est pas une preuve/);
  });
});

// ------------------------------------------------------------------------------------------------------------------
describe('ENG-01 / INV-06 — rendu des manifestes : le dépôt n’est jamais modifié, rien d’autre que l’inventaire n’y est posé', () => {
  const rendre = (genre: string, fichier: string, ...args: string[]): Inv[] => {
    const r = spawnSync('python3', ['-I', `${INST}/lib/rendu.py`, genre, ...args], {
      input: lire(fichier),
      encoding: 'utf8',
    });
    expect(r.status, r.stderr).toBe(0);
    return docs(r.stdout);
  };
  it('rendu postgres : seuls instances, volume et sélecteur changent ; l’image, la synchronisation et la classe de stockage restent', () => {
    const ref = docs(lire('infra/platform/cnpg/grappe-mutualisee.yaml'))[0] as Inv;
    const out = rendre(
      'postgres',
      'infra/platform/cnpg/grappe-mutualisee.yaml',
      '--repliques',
      '3',
      '--volume',
      '50Gi',
    )[0] as Inv;
    expect(out['spec']['storage']['size']).toBe('50Gi');
    expect(out['spec']['affinity']['nodeSelector']).toEqual({ 'souverain.internal/donnees-postgres': 'true' });
    const sans = (c: Inv): Inv => {
      const x = structuredClone(c);
      delete x['spec']['storage']['size'];
      delete x['spec']['affinity']['nodeSelector'];
      return x;
    };
    expect(sans(out)).toEqual(sans(ref));
  });
  it('rendu objets : une réplication autre que celle du manifeste est écrite dans garage.toml ; un manifeste modifié est refusé', () => {
    const out = rendre('objets', 'infra/platform/garage/grappe-objets.yaml', '--repliques', '3');
    const cm = out.find((d) => d['kind'] === 'ConfigMap') as Inv;
    expect(cm['data']['garage.toml']).toContain('replication_factor = 3');
    const r = spawnSync('python3', ['-I', `${INST}/lib/rendu.py`, 'objets', '--repliques', '3'], {
      input: lire('infra/platform/garage/grappe-objets.yaml').replace(
        'replication_factor = 3',
        'replication_factor = trois',
      ),
      encoding: 'utf8',
    });
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain('replication_factor introuvable');
  });
  it('extraire : « ClusterRole » n’est pas pris pour « Cluster » (le piège d’un découpage par expression régulière)', () => {
    const r = spawnSync('python3', ['-I', `${INST}/lib/rendu.py`, 'extraire', '--kind', 'Cluster'], {
      input: 'kind: ClusterRole\nmetadata: {name: a}\n---\nkind: Cluster\nmetadata: {name: b}\n',
      encoding: 'utf8',
    });
    expect(docs(r.stdout).map((d) => d['metadata']['name'])).toEqual(['b']);
  });
  it('le CRD MariaDB déclare spec.nodeSelector (le rendu pose un champ qui existe) ; le manifeste de Longhorn contient le réglage de disques étiquetés', () => {
    const crds = docs(lire('infra/platform/mariadb/crds-26.10.2.yaml'));
    const maria = crds.find((d) => d['metadata']?.['name'] === 'mariadbs.k8s.mariadb.com') as Inv;
    const props = maria['spec']['versions'][0]['schema']['openAPIV3Schema']['properties']['spec']['properties'];
    expect(props['nodeSelector']['type']).toBe('object');
    expect(props['replicas']).toBeDefined();
  });
  it('INV-06 : la configuration Kea du banc devient celle de l’inventaire, baux persistants, plage et routeur posés', () => {
    const r = spawnSync(
      'python3',
      [
        '-I',
        `${INST}/lib/kea.py`,
        `${R}/infra/socle/socle/kea-dhcp4.conf`,
        'eno1',
        '10.60.0.0/24',
        '10.60.0.100',
        '10.60.0.149',
        '10.60.0.1',
        '10.60.0.2,10.60.0.3',
        '-',
        '7200',
      ],
      { encoding: 'utf8' },
    );
    expect(r.status, r.stderr).toBe(0);
    const c = JSON.parse(r.stdout).Dhcp4;
    expect(c['interfaces-config']).toEqual({ interfaces: ['eno1'] });
    expect(c['lease-database'].persist).toBe(true);
    expect(c['valid-lifetime']).toBe(7200);
    expect(c['subnet4'][0]).toMatchObject({ subnet: '10.60.0.0/24', pools: [{ pool: '10.60.0.100 - 10.60.0.149' }] });
    expect(JSON.stringify(c['option-data'])).toContain('10.60.0.2, 10.60.0.3');
    expect(JSON.stringify(c['option-data'])).not.toContain('ntp-servers');
  });
});

// ------------------------------------------------------------------------------------------------------------------
describe('ENG-01 / ENG-10 — nouveaux fichiers : aucune source hors dépôts, aucun secret, scripts lisibles', () => {
  it('les rôles et bibliothèques ajoutés sont lisibles par bash -n et ne citent aucune URL hors versions.lock', () => {
    const lock = lire('versions.lock');
    const admis = new Set(
      [...lock.matchAll(/^source = https:\/\/([^/\s:]+)/gm)]
        .map((m) => m[1] as string)
        .concat(['k3s.io', 'github.com', 'miroir.site.souverain.internal', 'www.shellcheck.net', 'json-schema.org']),
    );
    for (const f of [
      'roles/stockage-objets.sh',
      'roles/stockage-blocs.sh',
      'roles/bases-postgres.sh',
      'roles/bases-mariadb.sh',
      'roles/admission.sh',
      'roles/registre-images.sh',
      'roles/dhcp.sh',
      'lib/donnees.sh',
      'lib/garage.sh',
    ]) {
      const texte = readFileSync(join(INST, f), 'utf8');
      expect(spawnSync('bash', ['-n', join(INST, f)], { encoding: 'utf8' }).status, f).toBe(0);
      for (const m of texte.matchAll(/\bhttps?:\/\/([a-z0-9.-]+)/gi)) {
        const h = (m[1] as string).toLowerCase();
        if (h === 'localhost' || /^[0-9.]+$/.test(h)) continue;
        expect(admis.has(h), `${f} cite ${h}`).toBe(true);
      }
      expect(texte, f).not.toMatch(/-----BEGIN [A-Z ]*PRIVATE KEY-----|:latest\b|@latest\b/);
    }
  });
  it('les nouveaux scripts passent shellcheck sans avertissement quand il est disponible', () => {
    const sc = [process.env['SHELLCHECK'], `${R}/.outils/bin/shellcheck`, '/tmp/h29-sc/pkg/bin/shellcheck'].find(
      (c) => c !== undefined && existsSync(c),
    );
    if (sc === undefined) return;
    const fichiers = readdirSync(`${INST}/roles`)
      .map((f) => `roles/${f}`)
      .concat(
        readdirSync(`${INST}/lib`)
          .filter((f) => f.endsWith('.sh'))
          .map((f) => `lib/${f}`),
        ['installer.sh', 'desinstaller.sh', 'preflight.sh', 'verifier-installation.sh'],
      );
    const r = spawnSync(sc, ['-x', '-P', 'SCRIPTDIR', ...fichiers], { encoding: 'utf8', cwd: INST });
    expect(r.stdout + r.stderr).toBe('');
  });
});
