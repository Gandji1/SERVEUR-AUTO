/* eslint-disable @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-explicit-any, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-argument, @typescript-eslint/no-unsafe-return, @typescript-eslint/no-non-null-assertion -- états de grille et fiches : documents JSON libres construits et modifiés par les essais */
/**
 * Ajouter une machine à une grille EN SERVICE (docs/exploitation/ajouter-une-machine.md) : code de jonction, placement incrémental,
 * admission, retrait. Exigences : DAT-09 (trois copies sur trois zones : jamais abaissé), CLU-09 (machines distinctes), CLU-04
 * (admission : la teinte non-admis bloque), INV-04 (aucune copie perdue au retrait), INV-06 (une technologie : Garage, Longhorn,
 * k3s ; les téléphones minoritaires), ENG-10 (aucun secret dans le code, le journal ni le dépôt), ENG-08 (idempotence, --simuler
 * sans effet, reprise), INV-07.
 *
 * Ce que ces essais exécutent VRAIMENT : lib/jonction.py (code, MAC, expiration, registre, placement, lecture d'état), les scripts
 * bash (jonction.sh, noeud-travail.sh via installer.sh) contre un FAUX kubectl, un FAUX k3s et un FAUX Garage (scripts d'essai,
 * état dans un dossier). NON VÉRIFIÉ : sur une grappe réelle (k3s, Garage, Longhorn réels), au-delà de la grappe d'essai à 2 nœuds
 * prêts : rien n'est mesuré à l'échelle de centaines de machines.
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
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { parse, stringify } from 'yaml';

const R = new URL('../../', import.meta.url).pathname.replace(/\/$/, '');
const INST = `${R}/infra/installation`;
const PY = `${INST}/lib/jonction.py`;
const JONCTION = `${INST}/jonction.sh`;
const BASE_PATH = process.env['PATH'] ?? '/usr/bin:/bin';
type J = Record<string, any>;
interface Sortie {
  code: number | null;
  out: string;
  stdout: string;
}
const dossiers: string[] = [];
function tmp(): string {
  const d = mkdtempSync(join(tmpdir(), 'h54-jonction-'));
  dossiers.push(d);
  return d;
}
afterAll(() => {
  for (const d of dossiers) rmSync(d, { recursive: true, force: true });
});
function py(args: string[], env: Record<string, string> = {}): Sortie {
  const r = spawnSync('python3', ['-I', PY, ...args], { encoding: 'utf8', env: { PATH: BASE_PATH, ...env } });
  return { code: r.status, out: `${r.stdout}${r.stderr}`, stdout: r.stdout };
}
function sh(args: string[], env: Record<string, string> = {}, entree?: string): Sortie {
  const r = spawnSync('bash', [JONCTION, ...args], {
    encoding: 'utf8',
    env: { PATH: BASE_PATH, ...env },
    input: entree ?? '',
    cwd: tmpdir(),
  });
  return { code: r.status, out: `${r.stdout}${r.stderr}`, stdout: r.stdout };
}

// --- Grille factice -----------------------------------------------------------------------------------------------------------
const machine = (nom: string, zone: string, porte: string[] = ['objets', 'blocs'], extra: J = {}): J => ({
  nom,
  type: 'noeud',
  zone,
  roles: ['noeud-travail', ...porte.map((p) => `stockage-${p}`)],
  porte,
  pret: true,
  admis: true,
  capacite: '500G',
  ...extra,
});
const natif = (id: string, zone: string, pret = true): J => ({
  nom: id,
  type: 'natif',
  zone,
  roles: ['noeud-stockage-android'],
  porte: [],
  pret,
  admis: true,
  capacite: '64G',
});
const grille = (...m: J[]): J => ({
  version: 1,
  replication: { objets: 3, blocs: 3 },
  instances_objets: m.filter((x) => x['porte']?.includes('objets')).length,
  machines: [machine('ctl-1', 'zone-a', [], { roles: ['serveur-controle'] }), ...m],
});
const G3 = (): J => grille(machine('w1', 'zone-a'), machine('w2', 'zone-b'), machine('w3', 'zone-c'));
const demande = (nom: string, zone: string, roles: string[], capacite = '500G'): J => ({ nom, zone, roles, capacite });
function ecrire(d: string, nom: string, contenu: unknown): string {
  const f = join(d, nom);
  writeFileSync(f, typeof contenu === 'string' ? contenu : JSON.stringify(contenu));
  return f;
}
const maintenant = (): number => Math.floor(Date.now() / 1000);

let pem = '';
beforeAll(() => {
  const d = tmp();
  const r = spawnSync(
    'openssl',
    [
      'req',
      '-x509',
      '-newkey',
      'ec',
      '-pkeyopt',
      'ec_paramgen_curve:prime256v1',
      '-nodes',
      '-keyout',
      join(d, 'k'),
      '-out',
      join(d, 'c.pem'),
      '-subj',
      '/CN=ca-essai',
      '-days',
      '2',
    ],
    { encoding: 'utf8' },
  );
  expect(r.status).toBe(0);
  pem = join(d, 'c.pem');
});

// --- Code de jonction ---------------------------------------------------------------------------------------------------------
describe('code de jonction : forme, MAC, expiration, aucun secret (ENG-10)', () => {
  const charge = (exp: number, extra: J = {}): J => ({
    v: 1,
    id: '0123456789ab',
    api: 'https://10.60.0.10:6443',
    ca: 'c'.repeat(64),
    zone: 'zone-d',
    roles: ['noeud-travail', 'stockage-objets'],
    exp,
    region: 'mere',
    domaine: 'exemple.invalide',
    registre: 'registre.site:5000',
    ...extra,
  });
  function emettre(c: J, d = tmp()): { code: string; cle: string; sortie: Sortie } {
    const maitre = ecrire(d, 'maitre', 'ab'.repeat(16));
    const sortie = py([
      'code-emettre',
      '--cle-maitre',
      maitre,
      '--id',
      c['id'],
      '--api',
      c['api'],
      '--ca',
      c['ca'],
      '--zone',
      c['zone'],
      '--roles',
      c['roles'].join(','),
      '--exp',
      String(c['exp']),
      '--region',
      c['region'],
      '--domaine',
      c['domaine'],
      '--registre',
      c['registre'],
    ]);
    const cle = ecrire(d, 'cle', py(['cle-code', '--cle-maitre', maitre, '--id', c['id']]).stdout.trim());
    return { code: sortie.stdout.trim(), cle, sortie };
  }
  it('ENG-10 : émission puis lecture avec la clé du code : la charge est intacte, le code ne contient que des champs publics', () => {
    const { code, cle, sortie } = emettre(charge(maintenant() + 3600));
    expect(sortie.code).toBe(0);
    expect(code).toMatch(/^SNJ1\.[A-Za-z0-9_-]+\.[0-9a-f]{32}$/);
    const lu = py(['code-lire', code, '--cle-code', cle]);
    expect(lu.code).toBe(0);
    expect(JSON.parse(lu.stdout).zone).toBe('zone-d');
    const decode = Buffer.from(code.split('.')[1]!, 'base64url').toString();
    expect(Object.keys(JSON.parse(decode)).sort()).toEqual([
      'api',
      'ca',
      'domaine',
      'exp',
      'id',
      'region',
      'registre',
      'roles',
      'v',
      'zone',
    ]);
    expect(decode).not.toMatch(/K10|::server:|jeton|secret|token/i);
  });
  it('ENG-10 : un code falsifié (zone changée) est refusé par le contrôle MAC (code 9) ; sans clé, la falsification de forme est refusée aussi', () => {
    const { code, cle } = emettre(charge(maintenant() + 3600));
    const [v, p, mac] = code.split('.') as [string, string, string];
    const f = JSON.parse(Buffer.from(p, 'base64url').toString());
    f.zone = 'zone-z';
    const falsifie = `${v}.${Buffer.from(JSON.stringify(f)).toString('base64url')}.${mac}`;
    const r = py(['code-lire', falsifie, '--cle-code', cle]);
    expect(r.code).toBe(9);
    expect(r.out).toContain('falsifié');
    const autreCle = ecrire(tmp(), 'k', 'f'.repeat(64));
    expect(py(['code-lire', code, '--cle-code', autreCle]).code).toBe(9);
    expect(py(['code-lire', `${v}.${p}.${'0'.repeat(32)}`, '--cle-code', cle]).code).toBe(9);
    expect(py(['code-lire', 'SNJ1.pas-un-code']).code).toBe(9);
  });
  it("ENG-10 : un code expiré est refusé (code 9) ; valide à la seconde avant, refusé à la seconde de l'expiration", () => {
    const exp = maintenant() + 100;
    const { code, cle } = emettre(charge(exp));
    expect(py(['code-lire', code, '--cle-code', cle, '--maintenant', String(exp - 1)]).code).toBe(0);
    const r = py(['code-lire', code, '--cle-code', cle, '--maintenant', String(exp)]);
    expect(r.code).toBe(9);
    expect(r.out).toContain('expiré');
  });
  it("ENG-10 : un secret dans le code est refusé à l'émission ET à la lecture (jeton k3s, champ ajouté, hexadécimal long)", () => {
    const jeton = `K10${'a'.repeat(40)}::server:${'b'.repeat(20)}`;
    expect(emettre(charge(maintenant() + 3600, { registre: jeton })).sortie.code).toBe(9);
    expect(emettre(charge(maintenant() + 3600, { zone: 'a'.repeat(64) })).sortie.code).toBe(9);
    const forge = `SNJ1.${Buffer.from(JSON.stringify(charge(maintenant() + 3600, { jeton_k3s: 'x' }))).toString('base64url')}.${'0'.repeat(32)}`;
    const r = py(['code-lire', forge]);
    expect(r.code).toBe(9);
    expect(r.out).toContain('aucune donnée secrète');
  });
  it('CLU-04 : serveur-controle ne se joint jamais par un code ; un rôle inconnu non plus', () => {
    expect(emettre(charge(maintenant() + 3600, { roles: ['serveur-controle'] })).sortie.out).toContain('jamais');
    expect(emettre(charge(maintenant() + 3600, { roles: ['bases-postgres'] })).sortie.code).toBe(9);
  });
  it("ENG-10 : la durée d'un code est bornée (1 minute à 30 jours) ; une durée valide est acceptée", () => {
    const b = banc();
    const g = ecrire(b.dir, 'g.json', G3());
    for (const d of ['0s', '31d', 'abc', '10']) {
      const r = sh(
        [
          'jeton-jonction',
          '--zone',
          'zone-d',
          '--roles',
          'noeud-travail',
          '--duree',
          d,
          '--simuler',
          '--inventaire',
          b.inv,
          '--machine',
          'poly-1',
          '--etat-grille',
          g,
        ],
        b.env,
      );
      expect(r.code, d).toBe(2);
      expect(r.out, d).toMatch(/hors de 1 minute à 30 jours|invalide/);
    }
    for (const d of ['1m', '24h', '30d']) {
      const r = sh(
        [
          'jeton-jonction',
          '--zone',
          'zone-d',
          '--roles',
          'noeud-travail',
          '--duree',
          d,
          '--simuler',
          '--inventaire',
          b.inv,
          '--machine',
          'poly-1',
          '--etat-grille',
          g,
        ],
        b.env,
      );
      expect(r.code, `${d} ${r.out}`).toBe(0);
    }
  });
});

// --- Placement incrémental ----------------------------------------------------------------------------------------------------
describe('placement incrémental : grille existante + machine qui arrive (DAT-09, CLU-09, INV-06)', () => {
  const ajout = (g: J, d: J): Sortie => {
    const dir = tmp();
    return py(['ajout', ecrire(dir, 'g.json', g), ecrire(dir, 'd.json', d)]);
  };
  it("DAT-09 : un quatrième serveur d'objets en zone existante est accepté sans l'inventaire des autres (machine de réserve)", () => {
    const r = ajout(G3(), demande('w4', 'zone-a', ['noeud-travail', 'stockage-objets']));
    expect(r.code).toBe(0);
  });
  it('DAT-09 : une nouvelle zone est acceptée ; une zone en trop ne baisse rien', () => {
    expect(ajout(G3(), demande('w4', 'zone-d', ['noeud-travail', 'stockage-objets', 'stockage-blocs'])).code).toBe(0);
  });
  it('DAT-09 : une grille dégradée à deux zones reste refusée même avec une machine en plus dans une de ces zones (trois zones exigées)', () => {
    const g = grille(machine('w1', 'zone-a'), machine('w2', 'zone-b'), machine('w3', 'zone-b'));
    const r = ajout(g, demande('w4', 'zone-a', ['noeud-travail', 'stockage-objets']));
    expect(r.code).toBe(3);
    expect(r.out).toContain('trois zones');
  });
  it('DAT-09 : la machine qui apporte la troisième zone à une grille dégradée est acceptée (le remède)', () => {
    const g = grille(machine('w1', 'zone-a'), machine('w2', 'zone-b'), machine('w3', 'zone-b'));
    expect(ajout(g, demande('w4', 'zone-c', ['noeud-travail', 'stockage-objets'])).code).toBe(0);
  });
  it('CLU-09 : sous trois machines porteuses, refus net (une réplique par machine distincte)', () => {
    const g = grille(machine('w1', 'zone-a'));
    const r = ajout(g, demande('w2', 'zone-c', ['noeud-travail', 'stockage-objets']));
    expect(r.code).toBe(3);
    expect(r.out).toContain('2 machine(s) porteuse(s) pour 3 répliques');
  });
  it('CLU-04 : serveur-controle refusé ; rôle hors liste refusé', () => {
    const r = ajout(G3(), demande('c2', 'zone-a', ['serveur-controle']));
    expect(r.code).toBe(3);
    expect(r.out).toContain('cérémonie séparée');
    expect(ajout(G3(), demande('c2', 'zone-a', ['bases-postgres'])).code).toBe(3);
  });
  it("INV-06 : les téléphones restent minoritaires : jusqu'à autant que de serveurs d'objets, jamais plus", () => {
    const g = grille(
      machine('w1', 'zone-a'),
      machine('w2', 'zone-b'),
      machine('w3', 'zone-c'),
      natif('1'.repeat(16), 'zone-a'),
      natif('2'.repeat(16), 'zone-b'),
    );
    expect(ajout(g, demande('tel-3', 'zone-c', ['noeud-stockage-android'], '64G')).code).toBe(0);
    const g4 = grille(
      machine('w1', 'zone-a'),
      machine('w2', 'zone-b'),
      machine('w3', 'zone-c'),
      natif('1'.repeat(16), 'zone-a'),
      natif('2'.repeat(16), 'zone-b'),
      natif('3'.repeat(16), 'zone-c'),
    );
    const r = ajout(g4, demande('tel-4', 'zone-a', ['noeud-stockage-android'], '64G'));
    expect(r.code).toBe(3);
    expect(r.out).toContain('majoritaires');
  });
  it('ENG-08 : une machine déjà présente avec les mêmes rôles est idempotente (code 0, aucune erreur) ; une autre zone est refusée', () => {
    const g = G3();
    expect(ajout(g, demande('w2', 'zone-b', ['noeud-travail', 'stockage-objets'])).code).toBe(0);
    const r = ajout(g, demande('w2', 'zone-d', ['noeud-travail', 'stockage-objets']));
    expect(r.code).toBe(3);
    expect(r.out).toContain('déjà dans la grille');
  });
  it('DAT-09 : alerte (pas de refus) quand la capacité utile est bornée par la plus petite zone', () => {
    const g = grille(
      machine('w1', 'zone-a', ['objets'], { capacite: '100G' }),
      machine('w2', 'zone-b'),
      machine('w3', 'zone-c'),
    );
    const r = ajout(g, demande('w4', 'zone-b', ['noeud-travail', 'stockage-objets']));
    expect(r.code).toBe(0);
    expect(r.out).toContain('PLUS PETITE zone');
  });
  it('INV-06 : un nœud natif ne porte pas k3s (rôles exclusifs) : la fiche mêle les deux, refus', () => {
    const d = tmp();
    const fiche = ecrire(d, 'f.json', {
      nom: 'x1',
      adresse: '10.0.0.9',
      interface: 'eth0',
      zone: 'zone-a',
      roles: ['noeud-travail', 'noeud-stockage-android'],
      capacite: '10G',
    });
    const r = py(['fiche', fiche, '-']);
    expect(r.code).toBe(3);
    expect(r.out).toContain('exclusifs');
  });
});

describe('retrait : jamais sous trois copies (INV-04, DAT-09)', () => {
  const retrait = (g: J, nom: string): Sortie => py(['retrait', ecrire(tmp(), 'g.json', g), nom]);
  it("INV-04 : à trois serveurs, retirer l'un d'eux est refusé (code 10)", () => {
    const r = retrait(G3(), 'w2');
    expect(r.code).toBe(10);
    expect(r.out).toContain('trois');
  });
  it("INV-04 : à quatre serveurs en trois zones, retirer la machine de réserve passe ; retirer la seule machine d'une zone, non", () => {
    const g = grille(
      machine('w1', 'zone-a'),
      machine('w2', 'zone-b'),
      machine('w3', 'zone-c'),
      machine('w4', 'zone-a'),
    );
    expect(retrait(g, 'w4').code).toBe(0);
    const r = retrait(g, 'w2');
    expect(r.code).toBe(10);
  });
  it('INV-04 : si une autre machine est déjà hors service, retirer fait passer sous trois copies vivantes : refus', () => {
    const g = grille(
      machine('w1', 'zone-a'),
      machine('w2', 'zone-b'),
      machine('w3', 'zone-c'),
      machine('w4', 'zone-a', ['objets', 'blocs'], { pret: false }),
    );
    const r = retrait(g, 'w1');
    expect(r.code).toBe(10);
    expect(r.out).toContain('prête');
  });
  it("INV-06 : retirer un téléphone est toujours possible ; retirer un serveur de contrôle ne l'est jamais par cette voie", () => {
    const g = grille(
      machine('w1', 'zone-a'),
      machine('w2', 'zone-b'),
      machine('w3', 'zone-c'),
      natif('1'.repeat(16), 'zone-a'),
    );
    expect(retrait(g, '1'.repeat(16)).code).toBe(0);
    expect(retrait(g, 'ctl-1').code).toBe(10);
    expect(retrait(g, 'inconnue').code).toBe(10);
  });
  it('CLU-09 : la classe or exige trois machines de travail : un retrait qui en laisserait deux est refusé', () => {
    const g = grille(
      machine('w1', 'zone-a'),
      machine('w2', 'zone-b'),
      machine('w3', 'zone-c'),
      machine('w4', 'zone-a', []),
    );
    g['classes'] = ['or'];
    const r = retrait(g, 'w4');
    expect(r.code).toBe(0);
    g['machines'].push(machine('w5', 'zone-b', []));
    expect(retrait(g, 'w5').code).toBe(0);
  });
});

describe("lecture de l'état de la grille (nœuds Kubernetes + disposition Garage)", () => {
  it("INV-06 : nœuds, étiquettes, teinte d'admission, instances Garage et nœuds natifs lus tels quels", () => {
    const d = tmp();
    const noeud = (nom: string, lab: J, teintes: string[] = [], ready = 'True'): J => ({
      metadata: { name: nom, labels: lab, annotations: {} },
      spec: { taints: teintes.map((key) => ({ key })) },
      status: { conditions: [{ type: 'Ready', status: ready }] },
    });
    const noeuds = {
      items: [
        noeud('ctl-1', { 'node-role.kubernetes.io/control-plane': 'true', 'topology.kubernetes.io/zone': 'zone-a' }),
        noeud('w1', { 'topology.kubernetes.io/zone': 'zone-a', 'souverain.internal/donnees-objets': 'true' }),
        noeud('w2', {
          'topology.kubernetes.io/zone': 'zone-b',
          'souverain.internal/donnees-objets': 'true',
          'souverain.internal/donnees-blocs': 'true',
        }),
        noeud(
          'w9',
          {
            'souverain.internal/jonction': 'abc',
            'souverain.internal/zone-declaree': 'zone-d',
            'souverain.internal/roles-declares': 'noeud-travail.stockage-objets',
          },
          ['souverain.internal/non-admis'],
        ),
        noeud('w8', { 'topology.kubernetes.io/zone': 'zone-c' }, [], 'False'),
      ],
    };
    const layout = `==== CURRENT CLUSTER LAYOUT ====\nID                Tags  Zone    Capacity   Usable capacity\n${'1'.repeat(16)}  []    zone-a  500.0 GB   500.0 GB (100.0%)\n${'2'.repeat(16)}  []    zone-b  500.0 GB   500.0 GB (100.0%)\n${'3'.repeat(16)}  []    zone-c  64.0 GB    64.0 GB (100.0%)\n`;
    const statut = `==== HEALTHY NODES ====\nID  Hostname\n${'1'.repeat(16)}  garage-0\n==== FAILED NODES ====\nID  Hostname  Last seen\n${'3'.repeat(16)}  tel  10 min ago\n`;
    const r = py([
      'etat',
      ecrire(d, 'n.json', noeuds),
      '--layout',
      ecrire(d, 'l.txt', layout),
      '--statut',
      ecrire(d, 's.txt', statut),
      '--instances',
      '2',
      '--pods',
      `${'1'.repeat(16)}=w1,${'2'.repeat(16)}=w2`,
    ]);
    expect(r.code).toBe(0);
    const e = JSON.parse(r.stdout);
    const par = (n: string): J => e.machines.find((m: J) => m['nom'] === n);
    expect(par('ctl-1')['roles']).toEqual(['serveur-controle']);
    expect(par('w2')['roles']).toEqual(['noeud-travail', 'stockage-objets', 'stockage-blocs']);
    expect(par('w9')['pret']).toBe(false);
    expect(par('w9')['admis']).toBe(false);
    expect(par('w9')['roles_declares']).toEqual(['noeud-travail', 'stockage-objets']);
    expect(par('w8')['pret']).toBe(false);
    expect(par('3'.repeat(16))).toMatchObject({ type: 'natif', zone: 'zone-c', pret: false });
    expect(e.machines.some((m: J) => m['nom'] === '1'.repeat(16))).toBe(false); // une instance de pod n'est pas un natif
    const liste = py(['machines', ecrire(d, 'e.json', e)]);
    expect(liste.out).toContain("en attente d'admission");
    expect(liste.out).toContain('HORS SERVICE');
  });
});

describe('inventaire réduit à une machine (SOUVERAIN_INVENTAIRE_REDUIT)', () => {
  const fiche = (extra: J = {}): J => ({
    nom: 'calcul-5',
    adresse: '10.60.0.25',
    interface: 'eno1',
    zone: 'zone-d',
    roles: ['noeud-travail', 'stockage-objets'],
    capacite: '500G',
    dossier_donnees: '/srv/souverain/objets',
    ...extra,
  });
  const charge = (): J => ({
    v: 1,
    id: '0123456789ab',
    api: 'https://10.60.0.10:6443',
    ca: 'c'.repeat(64),
    zone: 'zone-d',
    roles: ['noeud-travail', 'stockage-objets', 'stockage-blocs'],
    exp: maintenant() + 99,
    region: 'mere',
    domaine: 'exemple.invalide',
    registre: 'registre.site:5000',
  });
  it("une fiche valide donne un inventaire valide pour le validateur complet ; sans le mode réduit, l'absence de serveur de contrôle est refusée", () => {
    const d = tmp();
    const r = py(['inventaire-reduit', ecrire(d, 'f.json', fiche()), ecrire(d, 'c.json', charge())]);
    expect(r.code).toBe(0);
    const f = ecrire(d, 'i.json', r.stdout);
    const v = (env: Record<string, string>): Sortie => {
      const x = spawnSync(
        'python3',
        ['-I', `${INST}/lib/inventaire.py`, 'valider', f, `${INST}/inventaire.schema.json`],
        { encoding: 'utf8', env: { PATH: BASE_PATH, ...env } },
      );
      return { code: x.status, out: `${x.stdout}${x.stderr}`, stdout: x.stdout };
    };
    expect(v({ SOUVERAIN_INVENTAIRE_REDUIT: '1' }).code).toBe(0);
    const sans = v({});
    expect(sans.code).toBe(3);
    expect(sans.out).toContain('aucun serveur de contrôle');
  });
  it('fiche refusée : zone absente, zone autre que celle du code, rôle non autorisé par le code, propriété inconnue, capacité absente', () => {
    const d = tmp();
    const c = ecrire(d, 'c.json', charge());
    const cas: [string, J, string][] = [
      [
        'zone absente',
        (() => {
          const f = fiche();
          delete f['zone'];
          return f;
        })(),
        'zone',
      ],
      ['autre zone', fiche({ zone: 'zone-e' }), 'diffère de la zone autorisée'],
      ['rôle interdit', fiche({ roles: ['noeud-travail', 'bases-postgres'] }), 'non joignable'],
      ['serveur-controle', fiche({ roles: ['serveur-controle'] }), 'serveur-controle'],
      ['propriété inconnue', fiche({ secret: 'x' }), 'inconnue'],
      [
        'capacité absente',
        (() => {
          const f = fiche();
          delete f['capacite'];
          return f;
        })(),
        'capacité',
      ],
      [
        'dossier absent',
        (() => {
          const f = fiche();
          delete f['dossier_donnees'];
          return f;
        })(),
        'dossier_donnees',
      ],
    ];
    for (const [nom, f, motif] of cas) {
      const r = py(['fiche', ecrire(d, 'f.json', f), c]);
      expect(r.code, nom).toBe(3);
      expect(r.out, nom).toContain(motif);
    }
    const peu = JSON.parse(readFileSync(c, 'utf8')) as J;
    peu['roles'] = ['noeud-travail'];
    const r = py(['fiche', ecrire(d, 'f.json', fiche()), ecrire(d, 'c2.json', peu)]);
    expect(r.code).toBe(3);
    expect(r.out).toContain("n'est pas autorisé par le code");
  });
});

// --- Commandes de l'installateur (bash) ---------------------------------------------------------------------------------------
const FAUX_K3S = `#!/bin/bash
echo "k3s $*" >>"\${STUB_DIR:?}/k3s.log"
case "$1 $2" in
  "token create") echo "K10$(printf 'd%.0s' $(seq 1 40))::abcdef.0123456789abcdef" ;;
  "token delete") ;;
esac
`;
/** Faux kubectl + faux Garage : journalise les appels, garde l'état de la disposition dans STUB_DIR. */
const FAUX_KUBECTL = `#!/bin/bash
D=\${STUB_DIR:?}
echo "$*" >>"$D/kubectl.log"
id() { printf '%016x' "$(( $1 + 1 ))" | tr '0-9a-f' '0-9a-f'; }
args="$*"
case "$args" in
  "get --raw /readyz") exit 0 ;;
  *"get secret garage-secrets"*) printf 'cnBjLXNlY3JldC1lc3NhaQ=='; exit 0 ;;
  *"get statefulset garage -o jsonpath"*) cat "$D/replicas"; exit 0 ;;
  *"scale statefulset/garage --replicas="*) echo "\${args##*--replicas=}" >"$D/replicas"; exit 0 ;;
  *"get pod -l app=garage"*) n=\${NOEUD_RETRAIT:-}; [ -n "$n" ] && grep "=$n\\$" "$D/pods" | cut -d= -f1; exit 0 ;;
  *"get pod garage-"*"jsonpath"*) p=$(sed -n 's/.*get pod \\(garage-[0-9]*\\).*/\\1/p' <<<"$args"); grep "^$p=" "$D/pods" | cut -d= -f2; exit 0 ;;
  *"get node "*"topology"*) n=$(awk '{print $3}' <<<"$args"); cat "$D/zone-$n" 2>/dev/null; exit 0 ;;
  *"label node "*"topology.kubernetes.io/zone="*) n=$(awk '{print $3}' <<<"$args"); sed -n 's/.*zone=\\([^ ]*\\).*/\\1/p' <<<"$args" >"$D/zone-$n"; exit 0 ;;
  *" exec garage-"*)
    i=$(sed -n 's/.* exec garage-\\([0-9]*\\) .*/\\1/p' <<<"$args")
    sub=\${args#*-- /garage }
    ver=$(cat "$D/version")
    case "$sub" in
      "node id -q") echo "$(id "$i")$(printf '0%.0s' $(seq 1 48))@10.0.0.$i:3901" ;;
      "status")
        for j in $(seq 0 $(( $(cat "$D/replicas") - 1 ))); do
          x=$(id "$j"); if grep -q "^$x " "$D/layout" 2>/dev/null; then echo "$x garage-$j 10.0.0.$j:3901 [] $(awk -v x="$x" '$1==x{print $2}' "$D/layout") 500GB"; else echo "$x garage-$j 10.0.0.$j:3901 NO ROLE ASSIGNED"; fi
        done ;;
      "layout show") echo "Current cluster layout version: $ver"; echo "==== CURRENT CLUSTER LAYOUT ===="; echo "ID Tags Zone Capacity Usable"; awk '{print $1, "[]", $2, "500.0", "GB"}' "$D/layout" 2>/dev/null ;;
      "layout assign "*) set -- $sub; echo "$3 $5 $7" >>"$D/layout.nouveau"; echo "assign $sub" >>"$D/garage.log" ;;
      "layout remove "*) set -- $sub; echo "remove $3" >>"$D/garage.log"; grep -v "^$3 " "$D/layout" >"$D/layout.tmp" || true; mv "$D/layout.tmp" "$D/layout" ;;
      "layout apply "*) cat "$D/layout.nouveau" >>"$D/layout" 2>/dev/null; rm -f "$D/layout.nouveau"; echo $(( ver + 1 )) >"$D/version"; echo "apply $sub" >>"$D/garage.log" ;;
      "layout history") c=$(cat "$D/historique" 2>/dev/null || echo 0); echo $(( c + 1 )) >"$D/historique"; if [ "$c" -lt "\${RECOPIE_APPELS:-2}" ]; then echo "2 historical 4 0"; fi; echo "3 current 4 0" ;;
      "node connect "*) echo "connect" >>"$D/garage.log" ;;
    esac
    exit 0 ;;
  *) exit 0 ;;
esac
`;

interface Banc {
  dir: string;
  racine: string;
  stub: string;
  env: Record<string, string>;
  inv: string;
  secrets: string;
}
/** Relevés fournis au preflight (comme tests/infra/installation.test.ts) : l'hôte d'essai n'est pas une machine de production. */
function releves(dir: string): Record<string, string> {
  const p = join(dir, 'proc');
  mkdirSync(p, { recursive: true });
  writeFileSync(join(p, 'cpuinfo'), Array.from({ length: 32 }, (_, i) => `processor\t: ${String(i)}\n`).join(''));
  writeFileSync(join(p, 'meminfo'), `MemTotal:       ${String(128 * 1024 * 1024)} kB\nMemFree: 1 kB\n`);
  writeFileSync(join(p, 'swaps'), 'Filename Type Size Used Priority\n');
  writeFileSync(join(dir, 'os-release'), 'ID=ubuntu\nVERSION_ID="26.04"\n');
  writeFileSync(
    join(dir, 'ss'),
    '#!/bin/sh\ncase "$*" in *-ltn*) printf \'LISTEN 0 128 127.0.0.53%%lo:53 0.0.0.0:*\\n\';; esac\n',
  );
  chmodSync(join(dir, 'ss'), 0o755);
  return {
    SOUVERAIN_PROC: p,
    SOUVERAIN_OS_RELEASE: join(dir, 'os-release'),
    SOUVERAIN_NOYAU: '6.18.0-generic',
    SOUVERAIN_ARCH: 'x86_64',
    SOUVERAIN_CGROUP_TYPE: 'cgroup2fs',
    SOUVERAIN_DISQUE_LIBRE_GO: '900',
    SOUVERAIN_SS: join(dir, 'ss'),
    SOUVERAIN_PREFLIGHT_SANS_RACINE: '1',
  };
}
function banc(): Banc {
  const dir = tmp();
  const racine = join(dir, 'racine');
  const stub = join(dir, 'stub');
  mkdirSync(join(racine, 'src'), { recursive: true });
  mkdirSync(stub, { recursive: true });
  writeFileSync(join(stub, 'replicas'), '3');
  writeFileSync(join(stub, 'version'), '1');
  for (const [n, z] of [
    ['w1', 'zone-a'],
    ['w2', 'zone-b'],
    ['w3', 'zone-c'],
    ['w4', 'zone-d'],
  ] as const)
    writeFileSync(join(stub, `zone-${n}`), `${z}\n`);
  writeFileSync(join(stub, 'pods'), 'garage-0=w1\ngarage-1=w2\ngarage-2=w3\n');
  writeFileSync(join(stub, 'layout'), `${'1'.padStart(16, '0').replace(/^0/, '0')} zone-a 500G\n`);
  const k3s = join(dir, 'k3s');
  const kc = join(dir, 'kubectl');
  writeFileSync(k3s, FAUX_K3S);
  writeFileSync(kc, FAUX_KUBECTL);
  chmodSync(k3s, 0o755);
  chmodSync(kc, 0o755);
  // Binaire k3s d'essai pour le rôle noeud-travail (sources locales).
  const binaire = '#!/bin/sh\necho k3s essai\n';
  writeFileSync(join(racine, 'src', 'k3s'), binaire);
  const somme = spawnSync('sha256sum', [join(racine, 'src', 'k3s')], { encoding: 'utf8' }).stdout.split(' ')[0]!;
  writeFileSync(join(racine, 'src', 'sha256sum-amd64.txt'), `${somme}  k3s\n`);
  // Inventaire de la région (porte domaine, région, registre du code) : l'exemple multi-postes, machine poly-1.
  const inv = parse(readFileSync(`${INST}/inventaire.exemple-multipostes.yaml`, 'utf8')) as J;
  const f = join(dir, 'inventaire.yaml');
  writeFileSync(f, stringify(inv));
  const env = {
    SOUVERAIN_RACINE: racine,
    SOUVERAIN_K3S: k3s,
    SOUVERAIN_KUBECTL: kc,
    STUB_DIR: stub,
    SOUVERAIN_CA_FICHIER: pem,
    SOUVERAIN_CACERTS_FICHIER: pem,
    ...releves(dir),
    SOUVERAIN_SOURCES_LOCALES: '/src',
    SOUVERAIN_GARAGE_PAUSE: '0',
    SOUVERAIN_PAUSE: '0',
    SOUVERAIN_ID_JETON: 'a1b2c3d4e5f6',
  };
  return { dir, racine, stub, env, inv: f, secrets: join(racine, 'etc/souverain/secrets') };
}
const FICHE = (extra: J = {}): J => ({
  nom: 'calcul-5',
  adresse: '10.60.0.25',
  interface: 'eno1',
  zone: 'zone-d',
  roles: ['noeud-travail', 'stockage-objets'],
  capacite: '500G',
  dossier_donnees: '/srv/souverain/objets',
  ...extra,
});

function emettreReel(b: Banc, args: string[], extraEnv: Record<string, string> = {}): Sortie {
  const g = ecrire(b.dir, 'etat.json', G3());
  return sh(['jeton-jonction', '--inventaire', b.inv, '--machine', 'poly-1', '--etat-grille', g, ...args], {
    ...b.env,
    ...extraEnv,
  });
}

describe('./installer jeton-jonction (serveur de contrôle)', () => {
  it("ENG-10 : émet un code sans secret ; la part secrète est un fichier 0600 hors dépôt ; l'émission est consignée dans le journal d'audit", () => {
    const b = banc();
    const r = emettreReel(b, ['--zone', 'zone-d', '--roles', 'noeud-travail,stockage-objets', '--duree', '2h']);
    expect(r.code).toBe(0);
    const code = r.stdout.trim();
    expect(code).toMatch(/^SNJ1\./);
    const secret = join(b.racine, 'var/lib/souverain-installation/jonction/secrets/a1b2c3d4e5f6.secret');
    expect((statSync(secret).mode & 0o777).toString(8)).toBe('600');
    const contenu = readFileSync(secret, 'utf8');
    expect(contenu).toMatch(/^jeton-agent-k3s=K10d+::abcdef/m);
    const jeton = contenu.match(/jeton-agent-k3s=(.*)/)![1]!;
    const cle = contenu.match(/cle-code=(.*)/)![1]!;
    expect(r.out).not.toContain(jeton);
    expect(r.out).not.toContain(cle);
    expect(code).not.toContain(jeton);
    expect(Buffer.from(code.split('.')[1]!, 'base64url').toString()).not.toContain('K10');
    const journal = readFileSync(join(b.racine, 'var/log/souverain-installation/installation.log'), 'utf8');
    expect(journal).toMatch(
      /AUDIT code de jonction a1b2c3d4e5f6 émis : zone zone-d, rôles noeud-travail,stockage-objets/,
    );
    expect(journal).not.toContain(jeton);
    expect(journal).not.toContain(cle);
    expect(readFileSync(join(b.stub, 'k3s.log'), 'utf8')).toContain('token create --ttl 7200s');
    expect(sh(['jeton-jonction', '--liste'], b.env).stdout).toContain('a1b2c3d4e5f6 valide zone=zone-d');
  });
  it('ENG-10 : --secret-vers dans le dépôt est refusé', () => {
    const b = banc();
    const r = emettreReel(b, [
      '--zone',
      'zone-d',
      '--roles',
      'noeud-travail',
      '--secret-vers',
      `${R}/build/essai-secret`,
    ]);
    expect(r.code).toBe(2);
    expect(r.out).toContain('dans le dépôt');
  });
  it('CLU-04 : serveur-controle, rôle inconnu : aucun code émis (code 3), aucun jeton k3s créé', () => {
    const b = banc();
    for (const roles of ['serveur-controle', 'noeud-travail,bases-postgres']) {
      const r = emettreReel(b, ['--zone', 'zone-d', '--roles', roles]);
      expect(r.code, roles).toBe(3);
    }
    expect(existsSync(join(b.stub, 'k3s.log'))).toBe(false);
  });
  it("DAT-09 : un code qui ne peut pas être honoré (téléphones majoritaires) n'est pas émis", () => {
    const b = banc();
    const g = ecrire(
      b.dir,
      'etat.json',
      grille(
        machine('w1', 'zone-a'),
        machine('w2', 'zone-b'),
        machine('w3', 'zone-c'),
        natif('1'.repeat(16), 'zone-a'),
        natif('2'.repeat(16), 'zone-b'),
        natif('3'.repeat(16), 'zone-c'),
      ),
    );
    const r = sh(
      [
        'jeton-jonction',
        '--inventaire',
        b.inv,
        '--machine',
        'poly-1',
        '--etat-grille',
        g,
        '--zone',
        'zone-a',
        '--roles',
        'noeud-stockage-android',
      ],
      b.env,
    );
    expect(r.code).toBe(3);
    expect(r.out).toContain('majoritaires');
  });
  it("ENG-08 : --simuler n'écrit rien (ni registre, ni secret, ni journal) et sa sortie est stable", () => {
    const b = banc();
    const a1 = emettreReel(b, ['--zone', 'zone-d', '--roles', 'noeud-travail', '--simuler']);
    const a2 = emettreReel(b, ['--zone', 'zone-d', '--roles', 'noeud-travail', '--simuler']);
    expect(a1.code).toBe(0);
    expect(a1.out).toBe(a2.out);
    expect(existsSync(join(b.racine, 'var/lib/souverain-installation'))).toBe(false);
    expect(existsSync(join(b.stub, 'k3s.log'))).toBe(false);
  });
  it("INV-01 : un code révoqué est refusé à l'admission et son jeton k3s est supprimé ; la révocation est consignée", () => {
    const b = banc();
    expect(emettreReel(b, ['--zone', 'zone-d', '--roles', 'noeud-travail,stockage-objets']).code).toBe(0);
    const rev = sh(['jeton-jonction', '--revoquer', 'a1b2c3d4e5f6'], b.env);
    expect(rev.code).toBe(0);
    expect(readFileSync(join(b.stub, 'k3s.log'), 'utf8')).toContain('token delete abcdef');
    expect(readFileSync(join(b.racine, 'var/log/souverain-installation/installation.log'), 'utf8')).toContain(
      'REVOQUÉ',
    );
    const etat = grille(
      machine('w1', 'zone-a'),
      machine('w2', 'zone-b'),
      machine('w3', 'zone-c'),
      machine('w4', 'zone-d', [], {
        admis: true,
        jonction: 'a1b2c3d4e5f6',
        zone_declaree: 'zone-d',
        roles_declares: ['noeud-travail', 'stockage-objets'],
      }),
    );
    const r = sh(['admettre-machine', 'w4', '--etat-grille', ecrire(b.dir, 'e2.json', etat)], b.env);
    expect(r.code).toBe(9);
    expect(r.out).toContain('révoqué');
  });
});

describe('./installer joindre (nouvelle machine, inventaire réduit)', () => {
  function pret(b: Banc, extraCode: string[] = []): { code: string; secret: string; fiche: string } {
    const r = emettreReel(b, ['--zone', 'zone-d', '--roles', 'noeud-travail,stockage-objets', ...extraCode]);
    expect(r.code).toBe(0);
    return {
      code: r.stdout.trim(),
      secret: join(b.racine, 'var/lib/souverain-installation/jonction/secrets/a1b2c3d4e5f6.secret'),
      fiche: ecrire(b.dir, 'fiche.yaml', stringify(FICHE())),
    };
  }
  const joindre = (
    b: Banc,
    p: { code: string; secret: string; fiche: string },
    plus: string[] = [],
    env: Record<string, string> = {},
  ): Sortie =>
    sh(
      [
        'joindre',
        p.code,
        '--fiche',
        p.fiche,
        '--secret-depuis',
        p.secret,
        '--etat-grille',
        ecrire(b.dir, 'g-joindre.json', G3()),
        '--laboratoire',
        ...plus,
      ],
      { ...b.env, ...env },
    );

  it('ENG-08 : --simuler affiche le plan, ne change rien, sortie stable', () => {
    const b = banc();
    const p = pret(b);
    const avant = readdirSync(join(b.racine, 'etc'), { recursive: true }).length;
    const a1 = joindre(b, p, ['--simuler']);
    const a2 = joindre(b, p, ['--simuler']);
    expect(a1.code, a1.out).toBe(0);
    expect(a1.out).toContain('rôle noeud-travail');
    expect(a1.out).toContain('effet sur la grille contrôlé');
    const stable = (t: string): string => t.replace(/\/tmp\/tmp\.[A-Za-z0-9]+/g, '/tmp/X');
    expect(stable(a1.out)).toBe(stable(a2.out));
    expect(readdirSync(join(b.racine, 'etc'), { recursive: true }).length).toBe(avant);
    expect(existsSync(join(b.racine, 'etc/rancher'))).toBe(false);
  });
  it("INV-07, CLU-04 : jonction réelle (arborescence d'essai) : agent k3s sous admission avec ses déclarations, secret en 0600, idempotente", () => {
    const b = banc();
    const p = pret(b);
    const r = joindre(b, p);
    expect(r.code, r.out).toBe(0);
    const conf = readFileSync(join(b.racine, 'etc/rancher/k3s/config.yaml'), 'utf8');
    expect(conf).toContain('souverain.internal/non-admis=true:NoExecute');
    expect(conf).toContain('souverain.internal/jonction=a1b2c3d4e5f6');
    expect(conf).toContain('souverain.internal/zone-declaree=zone-d');
    expect(conf).toContain('souverain.internal/roles-declares=noeud-travail.stockage-objets');
    expect(conf).toContain('souverain.internal/capacite-declaree=500G');
    expect(conf).toContain('server: https://10.60.0.10:6443');
    const jeton = join(b.secrets, 'jeton-amorcage-k3s');
    expect((statSync(jeton).mode & 0o777).toString(8)).toBe('600');
    const journal = readFileSync(join(b.racine, 'var/log/souverain-installation/installation.log'), 'utf8');
    expect(journal).not.toContain(readFileSync(jeton, 'utf8'));
    const apres1 = readFileSync(join(b.racine, 'etc/rancher/k3s/config.yaml'), 'utf8');
    const r2 = joindre(b, p);
    expect(r2.code, r2.out).toBe(0);
    expect(r2.out).toContain('reprise : étape noeud-travail/configuration déjà faite');
    expect(readFileSync(join(b.racine, 'etc/rancher/k3s/config.yaml'), 'utf8')).toBe(apres1);
  });
  it('ENG-10 : code falsifié, expiré, clé fausse, secret absent, fichier de secrets trop ouvert ou dans le dépôt : refus avant toute écriture', () => {
    const b = banc();
    const p = pret(b);
    const [v, c, mac] = p.code.split('.') as [string, string, string];
    const f = JSON.parse(Buffer.from(c, 'base64url').toString()) as J;
    f['zone'] = 'zone-z';
    const falsifie = `${v}.${Buffer.from(JSON.stringify(f)).toString('base64url')}.${mac}`;
    let r = joindre(b, { ...p, code: falsifie });
    expect(r.code).toBe(9);
    expect(r.out).toContain('falsifié');
    // expiré : même clé, expiration passée
    const cleCode = readFileSync(p.secret, 'utf8').match(/cle-code=(.*)/)![1]!;
    const maitre = readFileSync(join(b.secrets, 'cle-jonction'), 'utf8');
    const pasM = ecrire(b.dir, 'm', maitre);
    const vieux = py([
      'code-emettre',
      '--cle-maitre',
      pasM,
      '--id',
      'a1b2c3d4e5f6',
      '--api',
      'https://10.60.0.10:6443',
      '--ca',
      'c'.repeat(64),
      '--zone',
      'zone-d',
      '--roles',
      'noeud-travail,stockage-objets',
      '--exp',
      String(maintenant() - 10),
      '--region',
      'mere',
      '--domaine',
      'exemple.invalid',
      '--registre',
      'registre.site:5000',
    ]).stdout.trim();
    r = joindre(b, { ...p, code: vieux });
    expect(r.code).toBe(9);
    expect(r.out).toContain('expiré');
    expect(cleCode).toHaveLength(64);
    // secret trop ouvert
    chmodSync(p.secret, 0o644);
    r = joindre(b, p);
    expect(r.code).toBe(2);
    expect(r.out).toContain('600 exigés');
    chmodSync(p.secret, 0o600);
    // secret dans le dépôt
    const dansDepot = join(R, 'build', `h54-secret-${String(process.pid)}`);
    mkdirSync(join(R, 'build'), { recursive: true });
    writeFileSync(dansDepot, readFileSync(p.secret));
    chmodSync(dansDepot, 0o600);
    try {
      r = joindre(b, { ...p, secret: dansDepot });
      expect(r.code).toBe(2);
      expect(r.out).toContain('dans le dépôt');
    } finally {
      rmSync(dansDepot, { force: true });
    }
    // secret absent (pas de terminal)
    r = sh(['joindre', p.code, '--fiche', p.fiche, '--etat-grille', ecrire(b.dir, 'g.json', G3())], b.env);
    expect(r.code).toBe(8);
    expect(existsSync(join(b.racine, 'etc/rancher'))).toBe(false);
  });
  it('CLU-04 : fiche en zone autre que celle du code, rôle non autorisé, serveur-controle : refus (code 3), rien installé', () => {
    const b = banc();
    const p = pret(b);
    for (const extra of [
      { zone: 'zone-e' },
      { roles: ['noeud-travail', 'stockage-blocs'], dossier_blocs: '/b' },
      { roles: ['serveur-controle'] },
    ]) {
      const r = joindre(b, { ...p, fiche: ecrire(b.dir, 'f2.yaml', stringify(FICHE(extra))) });
      expect(r.code, JSON.stringify(extra)).toBe(3);
    }
    expect(existsSync(join(b.racine, 'etc/rancher'))).toBe(false);
  });
  it("DAT-09 : l'effet sur la grille est contrôlé : la machine qui ferait passer sous les règles est refusée avant toute installation", () => {
    const b = banc();
    const p = pret(b);
    const grilleMajoritaire = grille(machine('w1', 'zone-a'), machine('w2', 'zone-b'), machine('w3', 'zone-c'));
    for (const c of '12345') grilleMajoritaire['machines'].push(natif(c.repeat(16), 'zone-a'));
    const r = sh(
      [
        'joindre',
        p.code,
        '--fiche',
        p.fiche,
        '--secret-depuis',
        p.secret,
        '--etat-grille',
        ecrire(b.dir, 'gm.json', grilleMajoritaire),
        '--laboratoire',
      ],
      b.env,
    );
    // cinq téléphones pour quatre serveurs après l'arrivée : l'état final resterait invalide, la machine est refusée.
    expect(r.code).toBe(3);
    expect(existsSync(join(b.racine, 'etc/rancher'))).toBe(false);
  });
  it('INV-06 : un rôle natif (téléphone, poste) ne passe pas par joindre : renvoi vers leur installateur', () => {
    const b = banc();
    const r0 = emettreReel(b, ['--zone', 'zone-a', '--roles', 'noeud-stockage-android'], {
      SOUVERAIN_ID_JETON: 'ffffffffffff',
    });
    expect(r0.code, r0.out).toBe(0);
    const secret = join(b.racine, 'var/lib/souverain-installation/jonction/secrets/ffffffffffff.secret');
    expect(readFileSync(secret, 'utf8')).toContain('secret-rpc-garage='); // le secret RPC se remet à part, avec le code, jamais dedans
    expect(r0.stdout).not.toMatch(/secret-rpc/);
    const fiche = ecrire(
      b.dir,
      'ft.yaml',
      stringify({
        nom: 'tel-9',
        adresse: '10.60.0.77',
        interface: 'wlan0',
        zone: 'zone-a',
        roles: ['noeud-stockage-android'],
        capacite: '64G',
      }),
    );
    const r = sh(
      [
        'joindre',
        r0.stdout.trim(),
        '--fiche',
        fiche,
        '--secret-depuis',
        secret,
        '--simuler',
        '--etat-grille',
        ecrire(b.dir, 'g.json', G3()),
      ],
      b.env,
    );
    expect(r.code).toBe(2);
    expect(r.out).toContain('ajouter-une-machine.md');
  });
});

describe('./installer admettre-machine, machines, retirer-machine (serveur de contrôle)', () => {
  function admis(b: Banc, extra: J = {}, roles = ['noeud-travail', 'stockage-objets']): { etat: string; code: string } {
    const r = emettreReel(b, ['--zone', 'zone-d', '--roles', 'noeud-travail,stockage-objets,stockage-blocs']);
    expect(r.code, r.out).toBe(0);
    const w4 = machine('w4', 'zone-d', [], {
      zone: '',
      roles: ['noeud-travail'],
      jonction: 'a1b2c3d4e5f6',
      zone_declaree: 'zone-d',
      roles_declares: roles,
      capacite: '500G',
      ...extra,
    });
    return {
      etat: ecrire(
        b.dir,
        'etat-adm.json',
        grille(machine('w1', 'zone-a'), machine('w2', 'zone-b'), machine('w3', 'zone-c'), w4),
      ),
      code: r.stdout.trim(),
    };
  }
  it("CLU-04 : un nœud encore sous la teinte non-admis n'est pas admis (code 8) : approuver d'abord son empreinte", () => {
    const b = banc();
    const { etat } = admis(b, { admis: false, pret: false });
    const r = sh(['admettre-machine', 'w4', '--etat-grille', etat], b.env);
    expect(r.code).toBe(8);
    expect(r.out).toContain('inscription-noeuds.md');
  });
  it('CLU-04 : un nœud sans étiquette de jonction (entré sans code) est refusé ; un nœud inconnu aussi', () => {
    const b = banc();
    const { etat } = admis(b, { jonction: '' });
    expect(sh(['admettre-machine', 'w4', '--etat-grille', etat], b.env).code).toBe(9);
    expect(sh(['admettre-machine', 'inconnu', '--etat-grille', etat], b.env).code).toBe(8);
  });
  it("INV-01 : zone ou rôles déclarés par le nœud autres que ceux du code : refus (code 9) et consigné ; le registre est l'autorité", () => {
    const b = banc();
    const { etat } = admis(b, { zone_declaree: 'zone-a' });
    let r = sh(['admettre-machine', 'w4', '--etat-grille', etat], b.env);
    expect(r.code).toBe(9);
    expect(r.out).toContain('zone autorisée par le code');
    const b2 = banc();
    const m = admis(b2, { roles_declares: ['noeud-travail', 'bases-postgres'] });
    r = sh(['admettre-machine', 'w4', '--etat-grille', m.etat], b2.env);
    expect(r.code).toBe(9);
    expect(r.out).toContain('non autorisé');
    expect(readFileSync(join(b2.racine, 'var/log/souverain-installation/installation.log'), 'utf8')).toContain(
      'REFUSÉE',
    );
  });
  it("INV-06 : admission d'un serveur d'objets : étiquette, instance Garage en plus (facteur inchangé), disposition posée avec la capacité déclarée ; --simuler n'a aucun effet ; idempotente", () => {
    const b = banc();
    const { etat } = admis(b);
    writeFileSync(join(b.stub, 'pods'), 'garage-0=w1\ngarage-1=w2\ngarage-2=w3\ngarage-3=w4\n');
    // Le faux Garage connaît trois rôles posés ; la quatrième instance n'en a pas.
    writeFileSync(
      join(b.stub, 'layout'),
      `${(1).toString(16).padStart(16, '0')} zone-a 500G\n${(2).toString(16).padStart(16, '0')} zone-b 500G\n${(3).toString(16).padStart(16, '0')} zone-c 500G\n`,
    );
    const sim = sh(['admettre-machine', 'w4', '--simuler', '--etat-grille', etat], b.env);
    expect(sim.code, sim.out).toBe(0);
    expect(existsSync(join(b.stub, 'kubectl.log'))).toBe(false);
    const r = sh(['admettre-machine', 'w4', '--etat-grille', etat], b.env);
    expect(r.code, r.out).toBe(0);
    const kube = readFileSync(join(b.stub, 'kubectl.log'), 'utf8');
    expect(kube).toContain('label node w4 --overwrite topology.kubernetes.io/zone=zone-d');
    expect(kube).toContain('label node w4 --overwrite souverain.internal/donnees-objets=true');
    expect(kube).toContain('scale statefulset/garage --replicas=4');
    expect(readFileSync(join(b.stub, 'garage.log'), 'utf8')).toMatch(/assign layout assign 0{15}4 -z zone-d -c 500G/);
    expect(readFileSync(join(b.stub, 'garage.log'), 'utf8')).toContain('apply layout apply --version 2');
    expect(readFileSync(join(b.stub, 'replicas'), 'utf8').trim()).toBe('4');
    const journal = readFileSync(join(b.racine, 'var/log/souverain-installation/installation.log'), 'utf8');
    expect(journal).toContain('AUDIT machine w4 admise');
    // deuxième passage : même machine, même code : aucune nouvelle disposition, aucune instance en plus
    const lignes = readFileSync(join(b.stub, 'garage.log'), 'utf8')
      .split('\n')
      .filter((l) => l.startsWith('assign')).length;
    const r2 = sh(['admettre-machine', 'w4', '--etat-grille', etat], b.env);
    expect(r2.code, r2.out).toBe(0);
    expect(
      readFileSync(join(b.stub, 'garage.log'), 'utf8')
        .split('\n')
        .filter((l) => l.startsWith('assign')).length,
    ).toBe(lignes);
  });
  it('INV-01 : un code à usage unique ne sert pas une seconde machine', () => {
    const b = banc();
    const { etat } = admis(b);
    writeFileSync(join(b.stub, 'pods'), 'garage-0=w1\ngarage-1=w2\ngarage-2=w3\ngarage-3=w4\n');
    expect(sh(['admettre-machine', 'w4', '--etat-grille', etat], b.env).code).toBe(0);
    const e = JSON.parse(readFileSync(etat, 'utf8')) as J;
    e['machines'].push(
      machine('w5', 'zone-d', [], {
        roles: ['noeud-travail'],
        porte: [],
        jonction: 'a1b2c3d4e5f6',
        zone_declaree: 'zone-d',
        roles_declares: ['noeud-travail'],
      }),
    );
    const r = sh(['admettre-machine', 'w5', '--etat-grille', ecrire(b.dir, 'e5.json', e)], b.env);
    expect(r.code).toBe(9);
    expect(r.out).toContain('déjà utilisé');
  });
  it("INV-06 : stockage-blocs exige la fiche (dossier du disque Longhorn) et pose l'étiquette et le disque", () => {
    const b = banc();
    const { etat } = admis(b, {}, ['noeud-travail', 'stockage-blocs']);
    const sans = sh(['admettre-machine', 'w4', '--etat-grille', etat], b.env);
    expect(sans.code).toBe(2);
    const fiche = ecrire(
      b.dir,
      'fb.json',
      FICHE({
        roles: ['noeud-travail', 'stockage-blocs'],
        dossier_blocs: '/srv/souverain/blocs',
        dossier_donnees: undefined,
      }),
    );
    const r = sh(['admettre-machine', 'w4', '--fiche', fiche, '--etat-grille', etat], b.env);
    expect(r.code, r.out).toBe(0);
    const kube = readFileSync(join(b.stub, 'kubectl.log'), 'utf8');
    expect(kube).toContain('souverain.internal/donnees-blocs=true node.longhorn.io/create-default-disk=config');
    expect(kube).toContain('default-disks-config=[{"path":"/srv/souverain/blocs","allowScheduling":true}]');
  });
  it('machines : liste les nœuds avec zone, rôles, état et capacité', () => {
    const b = banc();
    const g = grille(
      machine('w1', 'zone-a'),
      machine('w2', 'zone-b', ['objets'], { pret: false }),
      natif('1'.repeat(16), 'zone-c'),
    );
    const r = sh(['machines', '--etat-grille', ecrire(b.dir, 'g.json', g)], b.env);
    expect(r.code).toBe(0);
    expect(r.stdout).toMatch(/w1 +zone-a +noeud-travail,stockage-objets,stockage-blocs +prête +500G/);
    expect(r.stdout).toContain('HORS SERVICE');
    expect(r.stdout).toContain('noeud-stockage-android');
    expect(
      JSON.parse(sh(['machines', '--json', '--etat-grille', ecrire(b.dir, 'g.json', g)], b.env).stdout),
    ).toHaveLength(4);
  });
  const quatre = (): J =>
    grille(
      machine('w1', 'zone-a'),
      machine('w2', 'zone-b'),
      machine('w3', 'zone-c'),
      machine('w4', 'zone-d', ['objets']),
    );
  it('INV-04 : retrait sous trois copies : refusé AVANT toute action (code 10, aucun appel à la grille)', () => {
    const b = banc();
    const r = sh(['retirer-machine', 'w2', '--etat-grille', ecrire(b.dir, 'g.json', G3())], b.env);
    expect(r.code).toBe(10);
    expect(existsSync(join(b.stub, 'kubectl.log'))).toBe(false);
  });
  it("INV-04 : retrait de la dernière instance : layout remove, apply, ATTENTE de la recopie, puis seulement l'arrêt, le drain et la suppression du nœud", () => {
    const b = banc();
    writeFileSync(join(b.stub, 'replicas'), '4');
    writeFileSync(join(b.stub, 'pods'), 'garage-0=w1\ngarage-1=w2\ngarage-2=w3\ngarage-3=w4\n');
    writeFileSync(
      join(b.stub, 'layout'),
      [1, 2, 3, 4].map((i) => `${i.toString(16).padStart(16, '0')} zone-x 500G`).join('\n') + '\n',
    );
    const sim = sh(['retirer-machine', 'w4', '--simuler', '--etat-grille', ecrire(b.dir, 'g.json', quatre())], b.env);
    expect(sim.code, sim.out).toBe(0);
    expect(existsSync(join(b.stub, 'kubectl.log'))).toBe(false);
    const r = sh(['retirer-machine', 'w4', '--etat-grille', ecrire(b.dir, 'g.json', quatre())], {
      ...b.env,
      NOEUD_RETRAIT: 'w4',
      RECOPIE_APPELS: '2',
    });
    expect(r.code, r.out).toBe(0);
    const garage = readFileSync(join(b.stub, 'garage.log'), 'utf8');
    expect(garage).toContain(`remove ${(4).toString(16).padStart(16, '0')}`);
    expect(garage).toContain('apply layout apply --version 2');
    const kube = readFileSync(join(b.stub, 'kubectl.log'), 'utf8').split('\n');
    const iHist = kube.reduce((a, l, i) => (l.includes('layout history') ? i : a), -1);
    const iScale = kube.findIndex((l) => l.includes('scale statefulset/garage --replicas=3'));
    const iDrain = kube.findIndex((l) => l.startsWith('drain w4'));
    const iDelete = kube.findIndex((l) => l.startsWith('delete node w4'));
    expect(iHist).toBeGreaterThan(-1);
    expect(iScale).toBeGreaterThan(iHist);
    expect(iDrain).toBeGreaterThan(iScale);
    expect(iDelete).toBeGreaterThan(iDrain);
    expect(readFileSync(join(b.stub, 'historique'), 'utf8').trim()).toBe('3'); // deux sondes « historique », puis fini
    expect(readFileSync(join(b.racine, 'var/log/souverain-installation/installation.log'), 'utf8')).toContain(
      'AUDIT machine w4 retirée',
    );
  });
  it("INV-04 : si la recopie ne finit pas dans le délai, RIEN n'est supprimé : pas de scale, pas de drain, pas de suppression du nœud", () => {
    const b = banc();
    writeFileSync(join(b.stub, 'replicas'), '4');
    writeFileSync(join(b.stub, 'pods'), 'garage-0=w1\ngarage-1=w2\ngarage-2=w3\ngarage-3=w4\n');
    writeFileSync(
      join(b.stub, 'layout'),
      [1, 2, 3, 4].map((i) => `${i.toString(16).padStart(16, '0')} zone-x 500G`).join('\n') + '\n',
    );
    const r = sh(['retirer-machine', 'w4', '--attente', '10', '--etat-grille', ecrire(b.dir, 'g.json', quatre())], {
      ...b.env,
      NOEUD_RETRAIT: 'w4',
      RECOPIE_APPELS: '1000',
    });
    expect(r.code).toBe(10);
    expect(r.out).toContain("rien n'a été supprimé");
    const kube = readFileSync(join(b.stub, 'kubectl.log'), 'utf8');
    expect(kube).not.toContain('scale statefulset/garage --replicas=3');
    expect(kube).not.toContain('drain');
    expect(kube).not.toContain('delete node');
  });
  it("INV-04 : retirer une instance qui n'est pas la dernière du StatefulSet est refusé (limite documentée) avant toute disposition modifiée", () => {
    const b = banc();
    writeFileSync(join(b.stub, 'replicas'), '4');
    writeFileSync(join(b.stub, 'pods'), 'garage-0=w1\ngarage-1=w2\ngarage-2=w3\ngarage-3=w4\n');
    const g = grille(
      machine('w1', 'zone-a'),
      machine('w2', 'zone-b'),
      machine('w3', 'zone-c'),
      machine('w4', 'zone-a'),
    );
    const r = sh(['retirer-machine', 'w1', '--etat-grille', ecrire(b.dir, 'g.json', g)], {
      ...b.env,
      NOEUD_RETRAIT: 'w1',
    });
    expect(r.code).toBe(10);
    expect(r.out).toContain('la dernière');
    expect(existsSync(join(b.stub, 'garage.log'))).toBe(false);
  });
});

describe('garde du rôle stockage-objets sur une grille étendue (INV-04, INV-06)', () => {
  it("rejouer l'installation avec l'inventaire d'origine (3) sur une grille à 5 instances n'en réduit aucune ; le facteur de réplication reste 3", () => {
    const d = tmp();
    const capture = join(d, 'apply.yaml');
    const kc = join(d, 'kc');
    writeFileSync(
      kc,
      `#!/bin/bash\ncase "$*" in\n  *"get statefulset garage -o jsonpath"*) echo 5 ;;\n  *"apply -f -"*) cat >>"${capture}" ;;\nesac\nexit 0\n`,
    );
    chmodSync(kc, 0o755);
    const script = `set -e; export INSTALL_DIR=${INST}; . ${INST}/lib/commun.sh; . ${INST}/lib/donnees.sh; . ${INST}/roles/stockage-objets.sh
INV_OBJETS_REPLIQUES=3; INV_OBJETS_VOLUME=1Gi; NS_OBJETS=objets; objets_manifeste`;
    const r = spawnSync('bash', ['-c', script], {
      encoding: 'utf8',
      env: { PATH: BASE_PATH, SOUVERAIN_RACINE: d, SOUVERAIN_KUBECTL: kc },
    });
    expect(r.status, r.stderr).toBe(0);
    expect(r.stderr).toContain('Garage compte 5 instances');
    const rendu = readFileSync(capture, 'utf8');
    expect(rendu).toContain('replicas: 5');
    expect(rendu).toContain('replication_factor = 3');
    expect(rendu).not.toContain('replication_factor = 5');
  });
});
