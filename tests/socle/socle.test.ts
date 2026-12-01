/**
 * T1-04 — socle de site, simulé (infra/socle/simulation.sh) : deux socles et le miroir d'images sur un réseau
 * Docker INTERNE, sans Internet et sans grappe. Vérifie AUT-01 (deux socles portant temps, noms, Tang, miroirs ;
 * service maintenu à la perte d'un socle), AUT-02 (aucune dépendance à la grappe, graphe sans cycle, TST-31),
 * INF-08 (source de temps locale), OBS-07 (installation sans Internet depuis les miroirs).
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse } from 'yaml';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const R = new URL('../../', import.meta.url).pathname;
const docker = (...a: string[]): string =>
  execFileSync('docker', a, { encoding: 'utf8', stdio: 'pipe', maxBuffer: 64 << 20 }).trim();
const client = (cmd: string): { code: number; sortie: string } => {
  const r = spawnSync('docker', ['exec', 'socle-client', 'sh', '-c', cmd], { encoding: 'utf8', timeout: 60_000 });
  return { code: r.status ?? -1, sortie: `${r.stdout}${r.stderr}` };
};

interface Graphe {
  noeuds: Record<string, { couche: 'site' | 'socle' | 'grappe'; depend: string[] }>;
  ordre: string[];
}

/** Ordre topologique ; lève une erreur si le graphe a un cycle ou une dépendance inconnue. */
export function ordreTopologique(g: Graphe['noeuds']): string[] {
  const etat = new Map<string, 'encours' | 'fait'>();
  const ordre: string[] = [];
  const visiter = (n: string, chemin: string[]): void => {
    const x = g[n];
    if (x === undefined) throw new Error(`dépendance inconnue : ${n}`);
    if (etat.get(n) === 'fait') return;
    if (etat.get(n) === 'encours') throw new Error(`cycle : ${[...chemin, n].join(' → ')}`);
    etat.set(n, 'encours');
    for (const d of x.depend) visiter(d, [...chemin, n]);
    etat.set(n, 'fait');
    ordre.push(n);
  };
  for (const n of Object.keys(g)) visiter(n, []);
  return ordre;
}

const fermeture = (g: Graphe['noeuds'], n: string, vus = new Set<string>()): Set<string> => {
  for (const d of g[n]?.depend ?? []) if (!vus.has(d)) fermeture(g, d, vus.add(d));
  return vus;
};

describe('AUT-02 et TST-31 — graphe de démarrage du site', () => {
  const g = parse(readFileSync(join(R, 'infra/socle/demarrage.yaml'), 'utf8')) as Graphe;

  it('AUT-02 : le contrôle repère un cycle et une dépendance inconnue (témoins)', () => {
    expect(() =>
      ordreTopologique({ a: { couche: 'socle', depend: ['b'] }, b: { couche: 'socle', depend: ['a'] } }),
    ).toThrow(/cycle : a → b → a/);
    expect(() => ordreTopologique({ a: { couche: 'socle', depend: ['z'] } })).toThrow(/inconnue : z/);
  });

  it('AUT-02 et TST-31 : graphe sans cycle ; aucun service du socle ne dépend, même indirectement, de la grappe', () => {
    const ordre = ordreTopologique(g.noeuds);
    for (const [n, x] of Object.entries(g.noeuds))
      if (x.couche !== 'grappe')
        for (const d of fermeture(g.noeuds, n)) expect(g.noeuds[d]?.couche, `${n} → ${d}`).not.toBe('grappe');
    // Les paliers d'E-06 §2 se succèdent dans l'ordre : chacun dépend (transitivement) du précédent.
    for (let i = 1; i < g.ordre.length; i++) {
      const [avant, apres] = [g.ordre[i - 1] ?? '', g.ordre[i] ?? ''];
      expect(fermeture(g.noeuds, apres).has(avant), `${avant} avant ${apres}`).toBe(true);
      expect(ordre.indexOf(avant)).toBeLessThan(ordre.indexOf(apres));
    }
  });
});

describe('ENG-01 — versions du socle', () => {
  it('ENG-01 : chaque paquet du socle est installé à la version figée dans versions.lock', () => {
    const lock = readFileSync(join(R, 'versions.lock'), 'utf8');
    const image = readFileSync(join(R, 'infra/socle/Dockerfile'), 'utf8');
    for (const p of ['chrony', 'pdns-recursor', 'kea-dhcp4-server', 'tang', 'clevis']) {
      const fige = new RegExp(`^\\[${p}\\]\\nadr = \\S+\\nversion = (\\S+)$`, 'm').exec(lock)?.[1];
      expect(fige, p).toBeDefined();
      expect(image, p).toContain(`${p}=${fige ?? ''}`);
    }
  });
});

describe('T1-04 — socle de site simulé, sans Internet ni grappe', () => {
  beforeAll(() => {
    execFileSync(join(R, 'infra/socle/simulation.sh'), ['creer'], { stdio: 'pipe', timeout: 900_000 });
  }, 900_000);
  afterAll(() => {
    execFileSync(join(R, 'infra/socle/simulation.sh'), ['detruire'], { stdio: 'pipe' });
  });

  it('AUT-02 : le réseau du site est interne et ne porte aucun nœud de grappe', () => {
    const reseau = JSON.parse(docker('network', 'inspect', 'souverain-socle')) as {
      Internal: boolean;
      Containers: Record<string, { Name: string }>;
    }[];
    expect(reseau[0]?.Internal).toBe(true);
    const noms = Object.values(reseau[0]?.Containers ?? {}).map((c) => c.Name);
    expect(noms.sort()).toEqual([
      'socle-a',
      'socle-b',
      'socle-client',
      'socle-forgejo',
      'socle-miroir',
      'socle-miroir-b',
    ]);
    // Témoin : Internet est bien hors d'atteinte depuis le site.
    const dehors = client('timeout 10 skopeo inspect docker://docker.io/library/busybox:1.37.0');
    expect(dehors.code).not.toBe(0);
  });

  it('AUT-01 et INF-08 : chaque socle sert l’heure (écart < 100 ms, E-29), les noms internes et Tang', () => {
    for (const ip of ['10.70.0.11', '10.70.0.12']) {
      const t = client(`chronyd -Q -t 20 'server ${ip} iburst'`);
      const ecart = /wrong by (-?[0-9.]+) seconds/.exec(t.sortie)?.[1];
      expect(ecart, t.sortie).toBeDefined();
      expect(Math.abs(Number(ecart))).toBeLessThan(0.1);
      expect(client(`dig +short @${ip} miroir.site.souverain.internal`).sortie.trim().split('\n').sort()).toEqual([
        '10.70.0.20',
        '10.70.0.21',
      ]);
      const tang = client(
        `echo clair-${ip} | clevis encrypt tang '{"url":"http://${ip}:7500"}' -y > /tmp/t.jwe && clevis decrypt < /tmp/t.jwe`,
      );
      expect(tang.sortie.trim()).toBe(`clair-${ip}`);
    }
  }, 120_000);

  it('AUT-01 : la perte d’un socle n’interrompt ni l’heure, ni les noms, ni le déverrouillage (un Tang suffit)', () => {
    // Liaison sur les deux Tang du site, l'un suffisant (forme d'E-04, sans TPM en simulation).
    const lie = client(
      `echo cle-disque | clevis encrypt sss '{"t":1,"pins":{"tang":[{"url":"http://10.70.0.11:7500"},{"url":"http://10.70.0.12:7500"}]}}' -y > /tmp/d.jwe`,
    );
    expect(lie.code, lie.sortie).toBe(0);
    docker('stop', 'socle-a');
    try {
      expect(client('clevis decrypt < /tmp/d.jwe').sortie.trim()).toBe('cle-disque');
      expect(client('dig +short @10.70.0.12 tang-b.site.souverain.internal').sortie.trim()).toBe('10.70.0.12');
      expect(client(`chronyd -Q -t 20 'server 10.70.0.12 iburst'`).sortie).toMatch(/wrong by -?[0-9.]+ seconds/);
      // Les deux socles arrêtés : plus de déverrouillage (refus attendu).
      docker('stop', 'socle-b');
      expect(client('timeout 20 clevis decrypt < /tmp/d.jwe').code).not.toBe(0);
    } finally {
      docker('start', 'socle-a', 'socle-b');
      // Un socle redémarré reprend seul tous ses services (aucune intervention).
      for (const s of ['socle-a', 'socle-b']) {
        for (let i = 0; i < 60 && (docker('logs', s).match(/socle prêt/g) ?? []).length < 2; i++)
          execFileSync('sleep', ['1']);
        expect((docker('logs', s).match(/socle prêt/g) ?? []).length, s).toBe(2);
      }
    }
  }, 180_000);

  it('OBS-07 : un paquet système s’installe depuis le dépôt SIGNÉ du socle, sans Internet ; un dépôt falsifié est refusé', () => {
    const source =
      "rm -f /etc/apt/sources.list.d/*; echo 'deb [signed-by=/usr/share/keyrings/souverain-depot.gpg] http://IP:8080/deb ./' > /etc/apt/sources.list.d/miroir.list";
    const apt = client(
      `${source.replace('IP', '10.70.0.11')}; apt-get update -qq && apt-get install -y -qq hello >/dev/null && hello`,
    );
    expect(apt.sortie).toContain('Hello, world!');
    // Témoin : liste des paquets altérée sur le miroir de socle-b → apt refuse (empreinte signée différente).
    docker('exec', 'socle-b', 'sh', '-c', 'echo "Package: piege" >> /srv/miroir/deb/Packages');
    const falsifie = client(`${source.replace('IP', '10.70.0.12')}; apt-get update 2>&1`);
    expect(falsifie.sortie).toMatch(/Hash Sum mismatch|Hashes do not match|Size mismatch|File has unexpected size/);
  }, 120_000);

  it('OBS-07 et AUT-01 : une image s’installe depuis le miroir d’images, même à la perte du miroir d’un socle', () => {
    const tirer = (ip: string) =>
      client(
        `rm -rf /tmp/bb && skopeo copy -q --src-tls-verify=false docker://${ip}:5000/library/busybox:1.37.0 oci:/tmp/bb:1.37.0 && ls /tmp/bb/blobs/sha256 | wc -l`,
      );
    expect(Number(tirer('10.70.0.20').sortie.trim())).toBeGreaterThan(1);
    docker('stop', 'socle-miroir');
    try {
      expect(Number(tirer('10.70.0.21').sortie.trim())).toBeGreaterThan(1);
    } finally {
      docker('start', 'socle-miroir');
    }
  }, 120_000);

  it('OBS-07 : une dépendance npm s’installe depuis le registre interne (Forgejo), le registre public étant injoignable', () => {
    const node = 'mirror.gcr.io/library/node@sha256:0b8e30cad39525bc7475b098af04fae90f37a981945a51bc129288087ec9129f';
    const npm = (args: string): { code: number; sortie: string } => {
      const r = spawnSync(
        'docker',
        [
          'run',
          '--rm',
          '--network',
          'souverain-socle',
          '-e',
          'npm_config_update_notifier=false',
          node,
          'sh',
          '-c',
          `cd /tmp && npm init -y >/dev/null && ${args}`,
        ],
        { encoding: 'utf8', timeout: 180_000 },
      );
      return { code: r.status ?? -1, sortie: `${r.stdout}${r.stderr}` };
    };
    const interne = npm(
      'npm install --registry http://10.70.0.30:3000/api/packages/souverain/npm/ ms@2.1.3 && node -e "console.log(require(\'ms\')(60000))"',
    );
    expect(interne.code, interne.sortie).toBe(0);
    expect(interne.sortie).toContain('1m');
    // Témoin : le registre public n'est pas joignable depuis le site.
    const publique = npm('npm install --fetch-retries=0 --fetch-timeout=10000 ms@2.1.3');
    expect(publique.code).not.toBe(0);
  }, 400_000);

  it('OBS-07 : une dépendance Go se construit depuis le registre interne (sommes go.sum vérifiées), sans Internet', () => {
    const go = 'mirror.gcr.io/library/golang@sha256:70bd7ddea8b6cbe5d6943cde279d6b67feb10cc924fb9100d1d8757c1575b280';
    const fichiers: Record<string, string> = {
      'go.mod': 'module essai/m\n\ngo 1.24\n\nrequire golang.org/x/text v0.21.0\n',
      'go.sum':
        'golang.org/x/text v0.21.0 h1:zyQAAkrwaneQ066sspRyJaG9VNi/YJ1NfzcGB3hZ/qo=\n' +
        'golang.org/x/text v0.21.0/go.mod h1:4IBbMaMmOPCJ8SecivzSH54+73PCFmPWxNTLm+vZkEQ=\n',
      'main.go':
        'package main\n\nimport (\n\t"fmt"\n\n\t"golang.org/x/text/cases"\n\t"golang.org/x/text/language"\n)\n\n' +
        'func main() { fmt.Println(cases.Title(language.French).String("souverain")) }\n',
    };
    const source = ['mkdir -p /tmp/m && cd /tmp/m']
      .concat(Object.entries(fichiers).map(([n, c]) => `echo ${Buffer.from(c).toString('base64')} | base64 -d > ${n}`))
      .join(' && ');
    const construire = (proxy: string): { code: number; sortie: string } => {
      const r = spawnSync(
        'docker',
        [
          'run',
          '--rm',
          '--network',
          'souverain-socle',
          '-e',
          `GOPROXY=${proxy}`,
          '-e',
          'GOTOOLCHAIN=local',
          go,
          'sh',
          '-c',
          `${source} && go run .`,
        ],
        { encoding: 'utf8', timeout: 300_000 },
      );
      return { code: r.status ?? -1, sortie: `${r.stdout}${r.stderr}` };
    };
    const interne = construire('http://10.70.0.30:3000/api/packages/souverain/go');
    expect(interne.code, interne.sortie).toBe(0);
    expect(interne.sortie).toContain('Souverain');
    // Témoin : le proxy public n'est pas joignable depuis le site.
    expect(construire('https://proxy.golang.org').code).not.toBe(0);
  }, 600_000);
});
