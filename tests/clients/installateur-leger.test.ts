/**
 * Installateur léger du client (clients/agent/installateur-leger) : UN petit fichier par système, qui télécharge le
 * paquet signé de l'agent depuis la plateforme du MOA, vérifie son SHA-256 AVANT toute exécution, puis l'installe.
 *
 * Identifiants cités : CLI-03 (amorçage de repli : fichier distribué avec empreinte vérifiable, mode hors ligne),
 * CLI-08 (l'installateur reste très en deçà d'un Mio ; le paquet garde ses 20 Mo installés), CLI-10 (la désinstallation
 * rétablit l'état antérieur : essayée après l'installateur léger), CLI-11 (pas de retour en arrière par l'installateur :
 * une version plus récente déjà installée est refusée), CLI-19 (jamais d'installation sans confirmation visible),
 * CLI-26 (un paquet N3 ne passe jamais par un installateur léger), INV-03 (installer n'active rien), INV-07
 * (idempotence : rejouer = même état), ENG-10 (aucune clé ni secret dans un installateur).
 *
 * Essayé en conteneurs RÉELS (Docker) : Debian vierge (curl, puis wget) et AlmaLinux 9 contre un serveur HTTP local, avec
 * les vrais paquets deb et rpm construits ici. macOS : logique rejouée sous Linux avec des doublures de `uname`,
 * `pkgutil`, `installer`, `shasum`. Windows : NON VÉRIFIÉ à l'exécution (aucun PowerShell ici) ; seule la forme et l'ordre
 * des gestes sont contrôlés. SmartScreen, Gatekeeper, signature de code du MOA : NON VÉRIFIÉS (aucun certificat ici).
 */
import { spawn, spawnSync } from 'node:child_process';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join, dirname } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  MODULE,
  RACINE,
  construirePaquets,
  dossierEssai,
  ecrireConfiguration,
  lancer,
  preparerSignature,
} from './outils/agent.js';

const LEGER = join(MODULE, 'installateur-leger');
const PUBLIER = join(LEGER, 'publier.sh');
const MIO = 1024 * 1024;
const DEB = 'souverain-agent_1.0.0_amd64.deb';
const RPM = 'souverain-agent-1.0.0-1.x86_64.rpm';
const MSI = 'souverain-agent-1.0.0.msi';
const PKG = 'souverain-agent-1.0.0-darwin-arm64.pkg';
const IMAGE_DEBIAN = 'mirror.gcr.io/library/debian:bookworm-slim';
const IMAGE_RPM = 'mirror.gcr.io/library/almalinux:9';
const SOMME_RE = /^[0-9a-f]{64}$/;

interface Resultat {
  status: number | null;
  stdout: string;
  stderr: string;
}
/** Exécution ASYNCHRONE : le serveur HTTP de l'essai vit dans ce processus et doit répondre pendant que Docker tourne. */
const asynchrone = (cmd: string, args: string[], timeout = 300_000): Promise<Resultat> =>
  new Promise((resolve) => {
    const p = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    p.stdout.on('data', (b: Buffer) => (out += b.toString()));
    p.stderr.on('data', (b: Buffer) => (err += b.toString()));
    const t = setTimeout(() => p.kill('SIGKILL'), timeout);
    p.on('close', (status) => {
      clearTimeout(t);
      resolve({ status, stdout: out, stderr: err });
    });
  });

const publier = (paquet: string, url: string, sortie: string, extra: string[] = []): ReturnType<typeof lancer> =>
  lancer('bash', [PUBLIER, paquet, url, '--sortie', sortie, ...extra]);
const octets = (f: string): number => statSync(f).size;
const lire = (f: string): string => readFileSync(f, 'utf8');

let travail: string;
let paquets: string;
let pkgFictif: string;
const plateformes: { serveur: Server; port: number; accessions: Map<string, number> }[] = [];
let altere = false;
let contenus: Map<string, Buffer>;

async function demarrerServeur(): Promise<{ serveur: Server; port: number; accessions: Map<string, number> }> {
  const accessions = new Map<string, number>();
  const serveur = createServer((req, res) => {
    const chemin = req.url ?? '/';
    accessions.set(chemin, (accessions.get(chemin) ?? 0) + 1);
    const nom = chemin.split('/').pop() ?? '';
    const corps = contenus.get(nom);
    if (chemin.startsWith('/redir/') && corps) {
      res.writeHead(302, { Location: `/p/${nom}` }).end();
      return;
    }
    if (!chemin.startsWith('/p/') || !corps) {
      res.writeHead(404).end();
      return;
    }
    const sortie = Buffer.from(corps);
    if (altere) sortie[sortie.length - 1] = (sortie[sortie.length - 1] ?? 0) ^ 1;
    res.writeHead(200, { 'Content-Length': sortie.length }).end(sortie);
  });
  await new Promise<void>((ok) => serveur.listen(0, '127.0.0.1', ok));
  const entree = { serveur, port: (serveur.address() as AddressInfo).port, accessions };
  plateformes.push(entree);
  return entree;
}

/** curl et wget de CETTE machine, avec leurs bibliothèques et leur chargeur : des outils « du système » pour un conteneur qui n'en a pas. */
function preparerOutilsReseau(dossier: string): void {
  mkdirSync(join(dossier, 'lib'), { recursive: true });
  mkdirSync(join(dossier, 'curl'), { recursive: true });
  mkdirSync(join(dossier, 'wget'), { recursive: true });
  for (const nom of ['curl', 'wget']) {
    const chemin = spawnSync('which', [nom], { encoding: 'utf8' }).stdout.trim();
    const ldd = spawnSync('ldd', [chemin], { encoding: 'utf8' }).stdout;
    copyFileSync(chemin, join(dossier, 'lib', nom));
    let chargeur = '';
    for (const l of ldd.split('\n')) {
      const m = /(?:=>\s+)?(\/\S+)\s+\(0x/.exec(l);
      if (!m?.[1]) continue;
      copyFileSync(m[1], join(dossier, 'lib', m[1].split('/').pop() ?? ''));
      if (m[1].includes('ld-linux')) chargeur = m[1].split('/').pop() ?? '';
    }
    writeFileSync(
      join(dossier, nom, nom),
      `#!/bin/sh\nexec /outils/lib/${chargeur} --library-path /outils/lib /outils/lib/${nom} "$@"\n`,
    );
    chmodSync(join(dossier, nom, nom), 0o755);
  }
}

beforeAll(async () => {
  travail = dossierEssai('h46-leger');
  chmodSync(travail, 0o755);
  paquets = join(travail, 'paquets');
  const e = preparerSignature();
  const conf = ecrireConfiguration(e, ['bni', 'afriq', 'zeta', 'souverain']);
  for (const cible of ['deb', 'rpm', 'msi']) {
    const r = construirePaquets(e, cible, paquets, conf);
    if (r.status !== 0) throw new Error(`construction ${cible} : ${r.stderr}`);
  }
  // Un .pkg ne se construit que sous macOS : un fichier d'essai (contenu quelconque) sert à la logique de l'installateur.
  pkgFictif = join(paquets, PKG);
  writeFileSync(pkgFictif, Buffer.from('paquet macOS fictif pour la logique de l installateur\n'.repeat(40)));
  contenus = new Map([
    [DEB, readFileSync(join(paquets, DEB))],
    [RPM, readFileSync(join(paquets, 'x86_64', RPM))],
    [PKG, readFileSync(pkgFictif)],
  ]);
  preparerOutilsReseau(join(travail, 'outils'));
}, 900_000);

afterAll(async () => {
  for (const p of plateformes)
    await new Promise<void>((ok) => {
      p.serveur.close(() => {
        ok();
      });
    });
  for (const c of ['h46-deb', 'h46-rpm', 'h46-mac']) await asynchrone('docker', ['rm', '-f', c], 60_000);
});

describe('CLI-08 ENG-10 : taille et publication des installateurs légers', () => {
  it('CLI-08 : chaque installateur léger générique tient en quelques Kio, très en deçà de 1 048 576 octets', () => {
    for (const f of ['installer-linux.sh', 'installer-macos.sh', 'installer-windows.ps1', 'publier.sh']) {
      expect(octets(join(LEGER, f)), f).toBeLessThan(32 * 1024);
      expect(octets(join(LEGER, f)), f).toBeLessThan(MIO);
    }
    expect(octets(join(LEGER, 'LISEZMOI-UTILISATEUR.md'))).toBeLessThan(4 * 1024);
  });

  it("CLI-08 : un installateur publié (deb, rpm, msi, pkg) est écrit avec l'adresse, la somme et la taille INCRUSTÉES et pèse < 1 Mio", () => {
    const sortie = join(travail, 'pub-tous');
    const cas: [string, string, string][] = [
      [join(paquets, DEB), `https://plateforme.exemple.test/agent/${DEB}`, 'installer-linux-deb.sh'],
      [join(paquets, 'x86_64', RPM), `https://plateforme.exemple.test/agent/${RPM}`, 'installer-linux-rpm.sh'],
      [join(paquets, MSI), `https://plateforme.exemple.test:8443/agent/${MSI}`, 'installer-windows.ps1'],
      [pkgFictif, `https://plateforme.exemple.test/agent/${PKG}`, 'installer-macos-arm64.sh'],
    ];
    for (const [paquet, url, nom] of cas) {
      const r = publier(paquet, url, sortie);
      expect(r.status, r.stderr).toBe(0);
      const f = join(sortie, nom);
      const t = lire(f);
      expect(octets(f), nom).toBeLessThan(32 * 1024);
      expect(t, nom).toContain(url);
      const somme = spawnSync('sha256sum', [paquet], { encoding: 'utf8' }).stdout.slice(0, 64);
      expect(somme).toMatch(SOMME_RE);
      expect(t, nom).toContain(somme);
      expect(t, nom).toContain(String(octets(paquet)));
      expect(t, nom).not.toMatch(/@(URL|SOMME|TAILLE|NOM|VERSION|TYPE|ARCH)@/);
      // ENG-10 : ni clé privée ni jeton ; seules des valeurs publiques entrent dans l'installateur.
      expect(t, nom).not.toMatch(/BEGIN [A-Z ]*PRIVATE KEY|snk_[0-9a-f]{16}|pst_[0-9a-f]{16}/);
    }
    const sommes = lire(join(sortie, 'SHA256SUMS')).trim().split('\n');
    expect(sommes).toHaveLength(4);
    expect(spawnSync('sha256sum', ['-c', 'SHA256SUMS'], { cwd: sortie }).status).toBe(0);
    // Reproductible : même paquet, même adresse, mêmes octets.
    const sortie2 = join(travail, 'pub-tous-2');
    expect(publier(join(paquets, DEB), cas[0]?.[1] ?? '', sortie2).status).toBe(0);
    expect(lire(join(sortie2, 'installer-linux-deb.sh'))).toBe(lire(join(sortie, 'installer-linux-deb.sh')));
  });

  it("CLI-03 CLI-26 : la publication refuse une adresse http, avec identifiants, d'un autre nom, hors forme, et un paquet N3 ou inconnu", () => {
    const sortie = join(travail, 'pub-refus');
    const deb = join(paquets, DEB);
    const refus: [string, string, RegExp][] = [
      [deb, `http://plateforme.exemple.test/${DEB}`, /https exigé/],
      [deb, `https://moa:secret@plateforme.exemple.test/${DEB}`, /forme/],
      [deb, `https://plateforme.exemple.test/${DEB}?x=1`, /forme/],
      [deb, `https://plateforme.exemple.test/a/../${DEB}`, /\.\./],
      [deb, 'https://plateforme.exemple.test/agent/autre-nom.deb', /nom du paquet/],
      [deb, "https://plateforme.exemple.test/a'b/" + DEB, /forme/],
      [deb, `https://plateforme.exemple.test/${DEB};id`, /forme/],
      [deb, `https://plateforme.exemple.test`, /forme/],
    ];
    for (const [p, u, motif] of refus) {
      const r = publier(p, u, sortie);
      expect(r.status, u).toBe(1);
      expect(r.stderr, u).toMatch(motif);
    }
    // Un paquet N3 (parc administré) ou au nom inconnu n'a pas d'installateur léger : jamais proposé à un visiteur (CLI-26).
    for (const nom of ['souverain-agent-n3-1.0.0.msi', 'souverain-agent-n3-1.0.0-darwin-arm64.pkg', 'autre.deb']) {
      const f = join(travail, nom);
      writeFileSync(f, 'x');
      const r = publier(f, `https://plateforme.exemple.test/${nom}`, sortie);
      expect(r.status, nom).toBe(1);
      expect(r.stderr, nom).toContain('nom de paquet non reconnu');
    }
    expect(existsSync(join(sortie, 'installer-linux-deb.sh'))).toBe(false);
    // http n'est admis qu'avec --essai-http, et l'installateur le dit dans ses valeurs.
    const r = publier(deb, `http://127.0.0.1:9/p/${DEB}`, join(travail, 'pub-http'), ['--essai-http']);
    expect(r.status, r.stderr).toBe(0);
    expect(lire(join(travail, 'pub-http', 'installer-linux-deb.sh'))).toContain("HTTP_ESSAI='oui'");
  });
});

describe('CLI-03 : un installateur générique (adresse non renseignée) refuse net', () => {
  it('Linux et macOS : code 3, rien ne se passe, même avec --oui et même hors ligne', () => {
    for (const f of ['installer-linux.sh', 'installer-macos.sh']) {
      for (const args of [[], ['--oui'], ['--oui', '--hors-ligne']]) {
        const r = spawnSync('sh', [join(LEGER, f), ...args], { encoding: 'utf8', cwd: travail });
        expect(r.status, `${f} ${args.join(' ')}`).toBe(3);
        expect(r.stderr).toContain('installateur non publié');
      }
    }
  });

  it("Linux : une adresse http sans mode essai est refusée par l'installateur lui-même (https exigé)", () => {
    const f = join(travail, 'http-sans-essai.sh');
    writeFileSync(
      f,
      lire(join(LEGER, 'installer-linux.sh')).replace("URL_PAQUET='@URL@'", `URL_PAQUET='http://127.0.0.1:9/p/${DEB}'`),
    );
    const r = spawnSync('sh', [f, '--oui'], { encoding: 'utf8' });
    expect(r.status).toBe(3);
    expect(r.stderr).toContain('https exigé');
  });

  it('CLI-19 CLI-08 : le script Windows refuse sans adresse, ne vérifie rien après avoir exécuté, jamais en mode muet', () => {
    const t = lire(join(LEGER, 'installer-windows.ps1'));
    // Forme et ordre des gestes (pwsh est absent ici : exécution NON VÉRIFIÉE).
    expect(t.charCodeAt(0)).toBe(0xfeff); // BOM : PowerShell 5.1 lit alors l'UTF-8
    expect(t).toMatch(/\$UrlPaquet -notmatch '\^https:\/\/'/);
    expect(t).toContain('installateur non publié');
    const iVerif = t.indexOf('Get-FileHash');
    const iRefusSomme = t.indexOf('Refus 5');
    const iInstall = t.indexOf('msiexec.exe');
    expect(iVerif).toBeGreaterThan(0);
    expect(iRefusSomme).toBeGreaterThan(iVerif);
    expect(iInstall).toBeGreaterThan(iRefusSomme); // la somme est vérifiée AVANT msiexec
    expect(t).toContain('-MaximumRedirection 0');
    expect(t).toMatch(/'\/qb'/); // fenêtre de progression visible
    expect(t).not.toMatch(/\/qn|\/quiet|\/passive/);
    expect(t).toContain('Read-Host'); // accord demandé (CLI-19)
    expect(t).toMatch(/\$deja\.DisplayVersion -eq \$VersionPaquet/); // idempotence
    expect(t).not.toMatch(/Invoke-Expression|\biex\b|DownloadString/); // rien n'est exécuté sans être vérifié
  });
});

/** Mise en place d'un dossier d'installateurs publiés pour une plateforme de l'essai. */
function installateurs(nom: string, paquet: string, url: string, extra: string[] = []): string {
  const d = join(travail, nom);
  mkdirSync(d, { recursive: true });
  const r = publier(paquet, url, d, ['--essai-http', ...extra]);
  if (r.status !== 0) throw new Error(`publication ${nom} : ${r.stderr}`);
  chmodSync(d, 0o755);
  return d;
}

describe('CLI-03 CLI-10 CLI-11 CLI-19 INV-03 INV-07 : Linux deb, conteneur Debian vierge, plateforme HTTP locale', () => {
  const C = 'h46-deb';
  const dx = (script: string): Promise<Resultat> => asynchrone('docker', ['exec', C, 'sh', '-c', script], 240_000);
  const EMPREINTE = "find /etc /usr -xdev -printf '%p %m %s\\n' | sort | sha256sum | cut -c1-64";
  let a: { port: number; accessions: Map<string, number> };
  let b: { port: number; accessions: Map<string, number> };
  let avant = '';
  let apres = '';

  beforeAll(async () => {
    const d = spawnSync('bash', [join(RACINE, 'infra/dev/docker.sh')], { encoding: 'utf8' });
    if (d.status !== 0) throw new Error(`Docker indisponible : ${d.stderr}`);
    a = await demarrerServeur();
    b = await demarrerServeur();
    const urlA = `http://127.0.0.1:${String(a.port)}/p/${DEB}`;
    installateurs('deb-normal', join(paquets, DEB), urlA);
    installateurs('deb-redir', join(paquets, DEB), `http://127.0.0.1:${String(a.port)}/redir/${DEB}`);
    installateurs('deb-hors', join(paquets, DEB), `http://127.0.0.1:1/p/${DEB}`);
    // Hors ligne : le paquet à côté du script (bon), et une copie altérée d'un octet.
    mkdirSync(join(travail, 'hl-bon'), { recursive: true });
    mkdirSync(join(travail, 'hl-altere'), { recursive: true });
    copyFileSync(
      join(travail, 'deb-hors', 'installer-linux-deb.sh'),
      join(travail, 'hl-bon', 'installer-linux-deb.sh'),
    );
    copyFileSync(
      join(travail, 'deb-hors', 'installer-linux-deb.sh'),
      join(travail, 'hl-altere', 'installer-linux-deb.sh'),
    );
    copyFileSync(join(paquets, DEB), join(travail, 'hl-bon', DEB));
    const mauvais = Buffer.from(contenus.get(DEB) ?? '');
    mauvais[mauvais.length - 1] = (mauvais[mauvais.length - 1] ?? 0) ^ 1;
    writeFileSync(join(travail, 'hl-altere', DEB), mauvais);
    copyFileSync(join(LEGER, 'installer-linux.sh'), join(travail, 'generique-linux.sh'));
    for (const rep of ['hl-bon', 'hl-altere']) chmodSync(join(travail, rep), 0o755);
    const run = await asynchrone('docker', [
      'run',
      '-d',
      '--name',
      C,
      '--network',
      'host',
      '-v',
      `${travail}:/t:ro`,
      '-v',
      `${join(travail, 'outils')}:/outils:ro`,
      IMAGE_DEBIAN,
      'sleep',
      '3600',
    ]);
    if (run.status !== 0) throw new Error(`conteneur : ${run.stderr}`);
    // Aucun curl ni wget d'origine : Debian vierge. Les outils de CETTE machine sont donnés par dossiers séparés.
    const v = await dx('command -v curl wget; command -v dpkg sha256sum; echo FIN');
    expect(v.stdout).not.toMatch(/\/curl|\/wget/);
    avant = (await dx(EMPREINTE)).stdout.trim();
    expect(avant).toMatch(SOMME_RE);
  }, 600_000);

  const installer = (dossier: string, options = '--oui', env = ''): Promise<Resultat> =>
    dx(`PATH=/outils/curl:$PATH ${env} sh /t/${dossier}/installer-linux-deb.sh ${options} </dev/null; echo "CODE=$?"`);
  const code = (r: Resultat): number => Number(/CODE=(\d+)/.exec(r.stdout)?.[1]);
  const installe = async (): Promise<boolean> =>
    (await dx('dpkg -s souverain-agent >/dev/null 2>&1; echo $?')).stdout.trim() === '0';

  it("CLI-19 : sans --oui et sans terminal, rien ne s'installe (code 8) ; avec la plateforme jamais jointe", async () => {
    const r = await installer('deb-normal', '');
    expect(code(r), r.stdout + r.stderr).toBe(8);
    expect(a.accessions.size).toBe(0);
    expect(await installe()).toBe(false);
  });

  it("INV-03 : le paquet altéré d'un octet est REFUSÉ avant toute installation (code 5), rien n'est installé, rien ne reste", async () => {
    altere = true;
    const r = await installer('deb-normal');
    altere = false;
    expect(code(r), r.stdout + r.stderr).toBe(5);
    expect(r.stderr).toContain('SOMME FAUSSE');
    expect(await installe()).toBe(false);
    expect((await dx('ls /usr/lib/souverain-agent 2>&1; ls /tmp | grep -c souverain || true')).stdout).toMatch(
      /No such file|0/,
    );
    expect((await dx(EMPREINTE)).stdout.trim()).toBe(avant);
  });

  it("CLI-03 : une redirection (vers une autre adresse) n'est jamais suivie : refus, rien d'installé", async () => {
    a.accessions.clear();
    const r = await installer('deb-redir');
    // curl rend la page de redirection (vide) : la somme la refuse ; wget échoue au téléchargement. Dans les deux cas :
    // l'adresse vers laquelle on était redirigé n'est JAMAIS jointe et rien n'est installé.
    expect([5, 9], r.stdout + r.stderr).toContain(code(r));
    expect(a.accessions.get(`/p/${DEB}`)).toBeUndefined();
    expect(await installe()).toBe(false);
  });

  it("CLI-03 : l'adresse incrustée ne se change ni par l'environnement ni par une option : la seconde plateforme n'est jamais jointe", async () => {
    const urlB = `http://127.0.0.1:${String(b.port)}/p/${DEB}`;
    a.accessions.clear();
    const r = await installer(
      'deb-normal',
      `--oui --url ${urlB}`,
      `URL_PAQUET=${urlB} URL_EXTERNE=${urlB} SOUVERAIN_URL=${urlB} URL=${urlB}`,
    );
    expect(code(r), r.stdout + r.stderr).toBe(2);
    const r2 = await installer(
      'deb-normal',
      '--oui',
      `URL_PAQUET=${urlB} URL_EXTERNE=${urlB} SOUVERAIN_URL=${urlB} URL=${urlB}`,
    );
    expect(code(r2), r2.stdout + r2.stderr).toBe(0);
    expect(b.accessions.size).toBe(0);
    expect(a.accessions.get(`/p/${DEB}`)).toBe(1);
    expect((await dx('dpkg -P souverain-agent >/dev/null 2>&1; echo $?')).stdout.trim()).toBe('0');
  });

  it("INV-03 : l'installation réussit, l'agent s'exécute (version, auto-test), le client n'est PAS activé", async () => {
    a.accessions.clear();
    const r = await installer('deb-normal');
    expect(code(r), r.stdout + r.stderr).toBe(0);
    expect(r.stdout).toContain('somme conforme');
    expect(r.stdout).toContain('NON activé');
    expect(a.accessions.get(`/p/${DEB}`)).toBe(1);
    const v = await dx(
      '/usr/lib/souverain-agent/souverain-agent version; /usr/lib/souverain-agent/souverain-agent auto-test >/dev/null; echo "AUTOTEST=$?"',
    );
    expect(v.stdout).toContain('1.0.0');
    expect(v.stdout).toContain('AUTOTEST=0');
    expect(
      (
        await dx('ls /etc/systemd/system/multi-user.target.wants 2>/dev/null | grep -c souverain || true')
      ).stdout.trim(),
    ).toBe('0');
    apres = (await dx(EMPREINTE)).stdout.trim();
    expect(apres).not.toBe(avant);
  });

  it("INV-07 : rejouer = même état, sans nouveau téléchargement ; un retour en arrière par l'installateur est refusé (CLI-11)", async () => {
    const r = await installer('deb-normal');
    expect(code(r), r.stdout + r.stderr).toBe(0);
    expect(r.stdout).toContain('déjà installé');
    expect(a.accessions.get(`/p/${DEB}`)).toBe(1);
    expect((await dx(EMPREINTE)).stdout.trim()).toBe(apres);
    // Une version plus récente est déjà là : un installateur d'une version plus ancienne refuse (version simulée dans un script copié).
    const ancien = lire(join(travail, 'deb-normal', 'installer-linux-deb.sh')).replace(
      "VERSION_PAQUET='1.0.0'",
      "VERSION_PAQUET='0.9.0'",
    );
    writeFileSync(join(travail, 'deb-normal', 'installer-ancien.sh'), ancien);
    const r2 = await dx('sh /t/deb-normal/installer-ancien.sh --oui </dev/null; echo "CODE=$?"');
    expect(code(r2), r2.stdout + r2.stderr).toBe(6);
    expect(r2.stderr).toContain('plus récente');
  });

  it("CLI-10 : la désinstallation rétablit l'état antérieur de l'appareil (empreinte de /etc et /usr identique à celle d'avant)", async () => {
    const r = await dx('dpkg -P souverain-agent >/dev/null 2>&1; echo $?');
    expect(r.stdout.trim()).toBe('0');
    expect((await dx(EMPREINTE)).stdout.trim()).toBe(avant);
  });

  it('CLI-03 : hors ligne, le paquet à côté du script est vérifié par la même somme ; absent ou altéré : refus', async () => {
    // Plateforme injoignable (port 1) : sans paquet local, téléchargement impossible (9), rien d'installé.
    let r = await installer('deb-hors');
    expect(code(r), r.stdout + r.stderr).toBe(9);
    // --hors-ligne sans paquet à côté : refus, sans même essayer le réseau.
    r = await installer('deb-hors', '--oui --hors-ligne');
    expect(code(r), r.stdout + r.stderr).toBe(9);
    expect(r.stderr).toContain('hors ligne');
    expect(await installe()).toBe(false);
    // Paquet altéré à côté du script : refus net.
    r = await installer('hl-altere', '--oui --hors-ligne');
    expect(code(r), r.stdout + r.stderr).toBe(5);
    expect(await installe()).toBe(false);
    // Paquet bon à côté du script : installé, avec ou sans l'option.
    r = await installer('hl-bon', '--oui --hors-ligne');
    expect(code(r), r.stdout + r.stderr).toBe(0);
    expect(r.stdout).toContain('paquet local');
    expect(await installe()).toBe(true);
    expect((await dx('dpkg -P souverain-agent >/dev/null 2>&1; echo $?')).stdout.trim()).toBe('0');
    r = await installer('hl-bon');
    expect(code(r), r.stdout + r.stderr).toBe(0);
    expect(await installe()).toBe(true);
    expect((await dx('dpkg -P souverain-agent >/dev/null 2>&1; echo $?')).stdout.trim()).toBe('0');
  });

  it('CLI-03 : sans curl, wget fait le même travail (somme vérifiée, redirection refusée)', async () => {
    const wget = (dossier: string): Promise<Resultat> =>
      dx(`PATH=/outils/wget:$PATH sh /t/${dossier}/installer-linux-deb.sh --oui </dev/null; echo "CODE=$?"`);
    altere = true;
    let r = await wget('deb-normal');
    altere = false;
    expect(code(r), r.stdout + r.stderr).toBe(5);
    expect(await installe()).toBe(false);
    a.accessions.clear();
    r = await wget('deb-redir');
    expect(code(r), r.stdout + r.stderr).not.toBe(0);
    expect(a.accessions.get(`/p/${DEB}`)).toBeUndefined();
    expect(await installe()).toBe(false);
    r = await wget('deb-normal');
    expect(code(r), r.stdout + r.stderr).toBe(0);
    expect(await installe()).toBe(true);
    expect((await dx('dpkg -P souverain-agent >/dev/null 2>&1; echo $?')).stdout.trim()).toBe('0');
  });

  it('Un installateur générique (non publié) copié dans le conteneur vierge refuse net (3) et ne touche à rien', async () => {
    const r = await dx('sh /t/generique-linux.sh --oui </dev/null; echo "CODE=$?"');
    expect(code(r), r.stdout + r.stderr).toBe(3);
    expect((await dx(EMPREINTE)).stdout.trim()).toBe(avant);
  });
});

describe('CLI-03 INV-07 : Linux rpm, conteneur AlmaLinux 9 réel', () => {
  const C = 'h46-rpm';
  const dx = (script: string): Promise<Resultat> => asynchrone('docker', ['exec', C, 'sh', '-c', script], 240_000);
  let a: { port: number; accessions: Map<string, number> };
  const code = (r: Resultat): number => Number(/CODE=(\d+)/.exec(r.stdout)?.[1]);

  beforeAll(async () => {
    a = await demarrerServeur();
    installateurs('rpm-normal', join(paquets, 'x86_64', RPM), `http://127.0.0.1:${String(a.port)}/p/${RPM}`);
    const run = await asynchrone('docker', [
      'run',
      '-d',
      '--name',
      C,
      '--network',
      'host',
      '-v',
      `${travail}:/t:ro`,
      IMAGE_RPM,
      'sleep',
      '3600',
    ]);
    if (run.status !== 0) throw new Error(`conteneur rpm : ${run.stderr}`);
  }, 600_000);

  it('paquet altéré refusé (5) ; installation réelle ; rejeu sans téléchargement ; retrait', async () => {
    altere = true;
    let r = await dx('sh /t/rpm-normal/installer-linux-rpm.sh --oui </dev/null; echo "CODE=$?"');
    altere = false;
    expect(code(r), r.stdout + r.stderr).toBe(5);
    expect((await dx('rpm -q souverain-agent >/dev/null 2>&1; echo $?')).stdout.trim()).not.toBe('0');
    r = await dx('sh /t/rpm-normal/installer-linux-rpm.sh --oui </dev/null; echo "CODE=$?"');
    expect(code(r), r.stdout + r.stderr).toBe(0);
    expect((await dx('/usr/lib/souverain-agent/souverain-agent version')).stdout.trim()).toBe('1.0.0');
    const n = a.accessions.get(`/p/${RPM}`);
    r = await dx('sh /t/rpm-normal/installer-linux-rpm.sh --oui </dev/null; echo "CODE=$?"');
    expect(code(r), r.stdout + r.stderr).toBe(0);
    expect(r.stdout).toContain('déjà installé');
    expect(a.accessions.get(`/p/${RPM}`)).toBe(n);
    expect((await dx('rpm -e souverain-agent; echo $?')).stdout.trim()).toMatch(/0$/);
    expect((await dx('ls /usr/lib/souverain-agent 2>&1')).stdout).toContain('No such file');
  }, 300_000);

  it("un installateur deb refuse net sur un système sans dpkg (4), rien n'est modifié", async () => {
    installateurs('deb-sur-rpm', join(paquets, DEB), `http://127.0.0.1:${String(a.port)}/p/${DEB}`);
    const r = await dx('sh /t/deb-sur-rpm/installer-linux-deb.sh --oui </dev/null; echo "CODE=$?"');
    expect(code(r), r.stdout + r.stderr).toBe(4);
    expect(r.stderr).toContain('dpkg absent');
  });
});

describe('CLI-03 CLI-11 CLI-19 : macOS, logique rejouée avec des doublures des outils du système', () => {
  const C = 'h46-mac';
  const dx = (script: string): Promise<Resultat> => asynchrone('docker', ['exec', C, 'sh', '-c', script], 120_000);
  const code = (r: Resultat): number => Number(/CODE=(\d+)/.exec(r.stdout)?.[1]);
  let a: { port: number; accessions: Map<string, number> };

  beforeAll(async () => {
    a = await demarrerServeur();
    const stubs = join(travail, 'stubs');
    mkdirSync(stubs, { recursive: true });
    const ecrire = (nom: string, texte: string): void => {
      writeFileSync(join(stubs, nom), `#!/bin/sh\n${texte}\n`);
      chmodSync(join(stubs, nom), 0o755);
    };
    ecrire('uname', 'case "$1" in -s) echo Darwin;; -m) echo "${STUB_ARCH:-arm64}";; *) echo Darwin;; esac');
    ecrire('shasum', 'shift 2; exec sha256sum "$@"');
    ecrire(
      'pkgutil',
      '[ -f /etat/pkginfo ] && { echo "package-id: net.souverain.agent"; cat /etat/pkginfo; exit 0; }; echo "No receipt" >&2; exit 1',
    );
    ecrire(
      'installer',
      'echo "installer $*" >>/etat/journal; mkdir -p /usr/local/lib/souverain-agent; printf \'#!/bin/sh\\necho 1.0.0\\n\' >/usr/local/lib/souverain-agent/souverain-agent; chmod 755 /usr/local/lib/souverain-agent/souverain-agent; echo "version: 1.0.0" >/etat/pkginfo',
    );
    installateurs('mac-normal', pkgFictif, `http://127.0.0.1:${String(a.port)}/p/${PKG}`);
    const run = await asynchrone('docker', [
      'run',
      '-d',
      '--name',
      C,
      '--network',
      'host',
      '-v',
      `${travail}:/t:ro`,
      '-v',
      `${join(travail, 'outils')}:/outils:ro`,
      IMAGE_DEBIAN,
      'sh',
      '-c',
      'mkdir -p /etat; sleep 3600',
    ]);
    if (run.status !== 0) throw new Error(`conteneur mac : ${run.stderr}`);
  }, 600_000);

  const lancerMac = (dossier: string, options = '--oui', env = ''): Promise<Resultat> =>
    dx(
      `${env} PATH=/t/stubs:/outils/curl:/usr/bin:/bin sh /t/${dossier}/installer-macos-arm64.sh ${options} </dev/null; echo "CODE=$?"`,
    );

  it("paquet altéré : refus (5), l'outil d'installation n'est JAMAIS appelé ; sans accord : refus (8)", async () => {
    altere = true;
    let r = await lancerMac('mac-normal');
    altere = false;
    expect(code(r), r.stdout + r.stderr).toBe(5);
    expect((await dx('cat /etat/journal 2>/dev/null | wc -l')).stdout.trim()).toBe('0');
    r = await lancerMac('mac-normal', '');
    expect(code(r), r.stdout + r.stderr).toBe(8);
    expect((await dx('cat /etat/journal 2>/dev/null | wc -l')).stdout.trim()).toBe('0');
  });

  it('mauvaise architecture : refus (4) ; système autre que macOS : refus (4)', async () => {
    const r = await lancerMac('mac-normal', '--oui', 'STUB_ARCH=x86_64');
    expect(code(r), r.stdout + r.stderr).toBe(4);
    expect(r.stderr).toContain('architecture');
    const r2 = await dx(
      `PATH=/outils/curl:/usr/bin:/bin sh /t/mac-normal/installer-macos-arm64.sh --oui </dev/null; echo "CODE=$?"`,
    );
    expect(code(r2), r2.stdout + r2.stderr).toBe(4);
    expect(r2.stderr).toContain('macOS');
  });

  it("installation (somme vérifiée, puis l'outil du système), rejeu = rien à faire, version plus récente = refus", async () => {
    let r = await lancerMac('mac-normal');
    expect(code(r), r.stdout + r.stderr).toBe(0);
    expect(r.stdout).toContain('NON activé');
    const journal = (await dx('cat /etat/journal')).stdout.trim().split('\n');
    expect(journal).toHaveLength(1);
    expect(journal[0]).toMatch(/^installer -pkg \/\S+souverain-agent-1\.0\.0-darwin-arm64\.pkg -target \/$/);
    r = await lancerMac('mac-normal');
    expect(code(r), r.stdout + r.stderr).toBe(0);
    expect(r.stdout).toContain('déjà installé');
    expect((await dx('wc -l </etat/journal')).stdout.trim()).toBe('1');
    await dx('echo "version: 1.2.0" >/etat/pkginfo');
    r = await lancerMac('mac-normal');
    expect(code(r), r.stdout + r.stderr).toBe(6);
    expect((await dx('wc -l </etat/journal')).stdout.trim()).toBe('1');
  });
});

describe('construction de la livraison utilisateur', () => {
  it('CLI-08 : construire.sh écrit utilisateur/ (trois installateurs génériques, LISEZMOI, sommes) sans toucher aux archives', () => {
    const texte = lire(join(RACINE, 'infra/livraison/construire.sh'));
    expect(texte).toContain('utilisateur()');
    expect(texte).toContain('installer-linux.sh installer-macos.sh installer-windows.ps1 LISEZMOI-UTILISATEUR.md');
    expect(texte).toContain("de plus d'un Mio");
    expect(readdirSync(LEGER).sort()).toEqual(
      expect.arrayContaining([
        'LISEZMOI-UTILISATEUR.md',
        'installer-linux.sh',
        'installer-macos.sh',
        'installer-windows.ps1',
        'publier.sh',
      ]),
    );
    expect(existsSync(dirname(PUBLIER))).toBe(true);
  });
});
