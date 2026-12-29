/**
 * Paquets du client de bureau (clients/agent/paquets/construire.sh) : le paquet se construit, son contenu se vérifie.
 *
 * Identifiants cités : CLI-08 (taille installée mesurée ≤ 20 Mo), CLI-09 (aucune icône, aucun démarrage automatique
 * graphique, aucun service Windows, aucune connexion VPN), CLI-10 et CLI-16 (le retrait rétablit l'état antérieur :
 * script de retrait présent dans chaque paquet), INV-03 (installer ne modifie rien : aucun script ne lance « activer »),
 * CLI-14 (service sans privilège), CLI-12 (configuration et clés signées embarquées, vérifiées avant d'emballer),
 * CLI-11 (refus d'emballer une configuration non signée par la clé fournie), ENG-01 (reproductible, versions figées).
 *
 * L'INSTALLATION sur l'OS réel (Windows, macOS, magasins d'applications, certificats de signature de code) est « non
 * vérifiée » : seule la construction et le contenu le sont ici. L'installation Linux est essayée dans un conteneur
 * (agent-conteneur.test.ts). Le paquet .pkg exige pkgbuild (macOS) : sans lui, seul son contenu préparé est vérifié.
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import {
  MODULE,
  construirePaquets,
  dossierEssai,
  ecrireConfiguration,
  lancer,
  preparerSignature,
  type Essais,
} from './outils/agent.js';

const MO = 1024 * 1024;

let e: Essais;
let sortie: string;
let conf: { fichier: string; signature: string };

beforeAll(() => {
  e = preparerSignature();
  conf = ecrireConfiguration(e, ['bni', 'afriq', 'zeta', 'souverain']);
  sortie = dossierEssai('agent-paquets');
  const r = construirePaquets(e, 'tous', sortie, conf);
  if (r.status !== 0) throw new Error(`construction des paquets : ${r.stderr}`);
}, 600_000);

/** Les messages affichés (echo) et les commentaires peuvent nommer la commande « activer » : seules les commandes exécutées comptent. */
const sansMessages = (t: string): string =>
  t
    .split('\n')
    .filter((l) => !/\becho\b/.test(l) && !l.trimStart().startsWith('#'))
    .join('\n');

const ls = (d: string): string[] => readdirSync(d);

describe('CLI-08 CLI-09 CLI-10 INV-03 CLI-14 : paquet deb', () => {
  const deb = (): string => join(sortie, 'souverain-agent_1.0.0_amd64.deb');

  it('CLI-08 : le contenu est exactement celui attendu, propriétaire root, aucun bit setuid, taille installée mesurée ≤ 20 Mo', () => {
    const c = lancer('dpkg-deb', ['-c', deb()]).stdout.trim().split('\n');
    const fichiers = c.filter((l) => !l.startsWith('d')).map((l) => l.split(/\s+/).pop() ?? '');
    expect(fichiers.sort()).toEqual([
      './etc/souverain-agent/amorcage.json',
      './etc/souverain-agent/cles-configuration.pem',
      './etc/souverain-agent/configuration-initiale.json',
      './etc/souverain-agent/configuration-initiale.json.sig',
      './usr/lib/souverain-agent/souverain-agent',
      './usr/lib/systemd/system/souverain-agent.service',
      './usr/share/applications/souverain-agent-activer.desktop',
      './usr/share/applications/souverain-agent-desactiver.desktop',
    ]);
    for (const l of c) {
      expect(l, l).toMatch(/^[-d][r-][w-][x-][r-][w-][x-][r-][w-][x-] root\/root /);
      expect(l.split(/\s+/)[0], l).not.toMatch(/[sS]/);
    }
    const taille = Number(/Installed-Size: (\d+)/.exec(lancer('dpkg-deb', ['-I', deb()]).stdout)?.[1]);
    // eslint-disable-next-line no-console -- mesure réelle consignée (ENG-07)
    console.log(`CLI-08 : taille installée du paquet deb = ${String(taille)} Kio`);
    expect(taille * 1024).toBeLessThan(20 * MO);
  });

  it('CLI-09 : aucun démarrage automatique de session, aucun module de réseau privé virtuel, aucun lanceur de zone de notification', () => {
    const c = lancer('dpkg-deb', ['-c', deb()]).stdout;
    expect(c).not.toMatch(/xdg\/autostart|NetworkManager|openvpn|wireguard|systray|appindicator|\.so\b/);
    const d = dossierEssai('agent-deb');
    lancer('dpkg-deb', ['-x', deb(), d]);
    for (const f of ['activer', 'desactiver']) {
      const t = readFileSync(join(d, `usr/share/applications/souverain-agent-${f}.desktop`), 'utf8');
      expect(t).not.toMatch(/X-GNOME-Autostart|StartupNotify=true|NoDisplay=false\nX-/);
      expect(t).toMatch(new RegExp(`Exec=pkexec /usr/lib/souverain-agent/souverain-agent ${f}$`, 'm'));
    }
  });

  it('INV-03 CLI-10 : aucun script du paquet ne lance « activer » ; le retrait appelle le rétablissement avant de supprimer les fichiers', () => {
    const d = dossierEssai('agent-deb-scripts');
    lancer('dpkg-deb', ['-e', deb(), d]);
    for (const s of ['postinst', 'prerm', 'postrm']) {
      const t = sansMessages(readFileSync(join(d, s), 'utf8'));
      expect(t, s).not.toMatch(
        /souverain-agent\s+activer|update-ca-certificates|systemctl\s+(enable|start)|resolvectl|useradd|adduser/,
      );
      expect(lancer('sh', ['-n', join(d, s)]).status, s).toBe(0);
    }
    expect(readFileSync(join(d, 'prerm'), 'utf8')).toMatch(/desinstaller -oui/);
    expect(readFileSync(join(d, 'prerm'), 'utf8')).toMatch(/set -e/);
  });

  it("CLI-14 CLI-08 : l'unité systemd n'a aucun privilège hors le port 53 et plafonne la mémoire", () => {
    const d = dossierEssai('agent-deb-unit');
    lancer('dpkg-deb', ['-x', deb(), d]);
    const u = readFileSync(join(d, 'usr/lib/systemd/system/souverain-agent.service'), 'utf8');
    for (const l of [
      'DynamicUser=yes',
      'NoNewPrivileges=yes',
      'CapabilityBoundingSet=CAP_NET_BIND_SERVICE',
      'AmbientCapabilities=CAP_NET_BIND_SERVICE',
      'ProtectSystem=strict',
      'RestrictAddressFamilies=AF_INET AF_INET6 AF_UNIX',
      'MemoryMax=64M',
    ]) {
      expect(u, l).toContain(l);
    }
    expect(u).not.toMatch(/^User=root|^CapabilityBoundingSet=.*CAP_(SYS|NET_ADMIN|NET_RAW)|PrivilegedUser/m);
    // Seules les deux commandes de routage ont les droits d'administration (préfixe « + »), le service principal non.
    expect(u.match(/^Exec\w+=\+/gm)).toHaveLength(2);
    expect(u).toMatch(/^ExecStart=\/usr\/lib/m);
    expect(u).not.toMatch(/WantedBy=.*graphical/);
  });

  it("CLI-12 CLI-11 : la configuration et les clés embarquées se vérifient ; l'exécutable embarqué les lit sans réseau", () => {
    const d = dossierEssai('agent-deb-conf');
    lancer('dpkg-deb', ['-x', deb(), d]);
    const c = join(d, 'etc/souverain-agent');
    const v = lancer(e.signer, [
      'verifier',
      '-fichier',
      join(c, 'configuration-initiale.json'),
      '-cles',
      join(c, 'cles-configuration.pem'),
    ]);
    expect(v.status, v.stderr).toBe(0);
    expect(JSON.parse(readFileSync(join(c, 'amorcage.json'), 'utf8'))).toMatchObject({
      url_configuration: 'https://acces.exemple.test/configuration.json',
      mise_a_jour_automatique: true,
      intervalle_heures: 6,
    });
    const st = lancer(join(d, 'usr/lib/souverain-agent/souverain-agent'), [
      'statut',
      '-json',
      '-conf',
      c,
      '-donnees',
      join(d, 'donnees'),
      '-journal',
      join(d, 'journal.json'),
    ]);
    expect(st.status, st.stderr).toBe(0);
    expect(JSON.parse(st.stdout)).toMatchObject({
      version: '1.0.0',
      active: false,
      serie_configuration: 1,
      extensions: ['bni', 'afriq', 'zeta', 'souverain'],
    });
  });

  it('ENG-01 : la construction est reproductible (même contenu, même empreinte)', () => {
    const autre = dossierEssai('agent-paquets-bis');
    const r = construirePaquets(e, 'deb', autre, conf);
    expect(r.status, r.stderr).toBe(0);
    const h = (f: string): string => createHash('sha256').update(readFileSync(f)).digest('hex');
    expect(h(join(autre, 'souverain-agent_1.0.0_amd64.deb'))).toBe(h(deb()));
  }, 300_000);
});

describe('CLI-08 CLI-09 CLI-10 INV-03 : paquet rpm', () => {
  const rpm = (): string => join(sortie, 'x86_64/souverain-agent-1.0.0-1.x86_64.rpm');
  it('CLI-08 CLI-09 : contenu, propriétaires et taille ; aucun démarrage automatique', () => {
    expect(existsSync(rpm())).toBe(true);
    const l = lancer('rpm', ['-qplv', rpm()]).stdout;
    expect(l).toContain('/usr/lib/souverain-agent/souverain-agent');
    expect(l).toContain('/usr/lib/systemd/system/souverain-agent.service');
    expect(l).not.toMatch(/autostart|NetworkManager|systray/);
    for (const ligne of l.trim().split('\n')) expect(ligne, ligne).toMatch(/ root +root /);
    const taille = Number(lancer('rpm', ['-qp', '--queryformat', '%{SIZE}', rpm()]).stdout);
    // eslint-disable-next-line no-console -- mesure réelle consignée (ENG-07)
    console.log(`CLI-08 : taille installée du paquet rpm = ${String(taille)} octets`);
    expect(taille).toBeLessThan(20 * MO);
  });
  it("INV-03 CLI-10 : aucun scriptlet n'active ; le retrait définitif rétablit l'état antérieur", () => {
    const s = sansMessages(lancer('rpm', ['-qp', '--scripts', rpm()]).stdout);
    expect(s).not.toMatch(
      /souverain-agent\s+activer|update-ca-certificates|systemctl\s+(enable|start)|resolvectl|useradd/,
    );
    expect(s).toMatch(/\[ "\$1" -eq 0 \]; then \/usr\/lib\/souverain-agent\/souverain-agent desinstaller -oui/);
  });
});

describe('CLI-08 CLI-09 CLI-10 INV-03 : paquet msi', () => {
  const msi = (): string => join(sortie, 'souverain-agent-1.0.0.msi');
  const table = (t: string): string => lancer('msiinfo', ['export', msi(), t]).stdout;
  it('CLI-09 : aucun service Windows, aucune clé de démarrage automatique, aucun dossier de démarrage, deux raccourcis du menu seulement', () => {
    expect(existsSync(msi())).toBe(true);
    expect(table('ServiceInstall').trim().split('\n')).toHaveLength(3); // en-têtes seulement
    expect(table('ServiceControl').trim().split('\n').length).toBeLessThanOrEqual(3);
    expect(table('Registry')).not.toMatch(/CurrentVersion\\Run|Startup/i);
    expect(table('Directory')).not.toMatch(/StartupFolder|StartMenuFolder\t.*Startup/i);
    const raccourcis = table('Shortcut').trim().split('\n').slice(3);
    expect(raccourcis.map((l) => l.split('\t')[0]).sort()).toEqual(['Activer', 'Desactiver']);
    expect(raccourcis.every((l) => l.includes('souverain-agent.exe'))).toBe(true);
  });
  it("CLI-10 INV-03 : le retrait rétablit l'état antérieur AVANT de retirer les fichiers ; l'installation n'active rien", () => {
    const a = table('CustomAction').trim().split('\n').slice(3);
    expect(a).toHaveLength(1);
    expect(a[0]).toMatch(/^Retablir\t3090\tAgentExe\tdesinstaller -oui/);
    const seq = Object.fromEntries(
      table('InstallExecuteSequence')
        .trim()
        .split('\n')
        .slice(3)
        .map((l) => {
          const [nom, , n] = l.split('\t');
          return [nom ?? '', Number(n)];
        }),
    );
    expect(seq['Retablir']).toBeGreaterThan(seq['InstallInitialize'] ?? Infinity);
    expect(seq['Retablir']).toBeLessThan(seq['RemoveFiles'] ?? 0);
    expect(table('InstallExecuteSequence')).not.toMatch(/activer/);
  });
  it('CLI-08 : fichiers attendus et taille mesurée ≤ 20 Mo', () => {
    const f = table('File')
      .trim()
      .split('\n')
      .slice(3)
      .map((l) => l.split('\t'));
    expect(f.map((x) => x[2]).sort()).toEqual([
      'amorcage.json',
      'cles-configuration.pem',
      'configuration-initiale.json',
      'configuration-initiale.json.sig',
      'souverain-agent.exe',
    ]);
    const total = f.reduce((s, x) => s + Number(x[3]), 0);
    // eslint-disable-next-line no-console -- mesure réelle consignée (ENG-07)
    console.log(`CLI-08 : taille installée du paquet msi = ${String(total)} octets`);
    expect(total).toBeLessThan(20 * MO);
    expect(readFileSync(msi()).subarray(0, 8).toString('hex')).toBe('d0cf11e0a1b11ae1'); // conteneur OLE des .msi
  });
});

describe("CLI-08 CLI-09 CLI-10 INV-03 : paquet pkg (contenu ; pkgbuild requis pour l'empaqueter)", () => {
  it("CLI-09 INV-03 : démons système sans icône, rien n'est activé à l'installation, script de retrait présent", () => {
    for (const arch of ['amd64', 'arm64']) {
      const r = join(sortie, `pkg-${arch}`, 'racine');
      expect(ls(join(r, 'Library/LaunchDaemons')).sort()).toEqual([
        'net.souverain.agent.lo.plist',
        'net.souverain.agent.plist',
      ]);
      expect(existsSync(join(r, 'Library/LaunchAgents'))).toBe(false); // un LaunchAgent pourrait porter une icône de barre de menus
      const bin = readFileSync(join(r, 'usr/local/lib/souverain-agent/souverain-agent'));
      expect(bin.subarray(0, 4).toString('hex')).toBe('cffaedfe'); // Mach-O 64 bits
      const post = readFileSync(join(sortie, `pkg-${arch}`, 'scripts/postinstall'), 'utf8');
      expect(post).not.toMatch(/launchctl|security |ifconfig|resolver/);
      expect(readFileSync(join(r, 'usr/local/lib/souverain-agent/desinstaller.sh'), 'utf8')).toMatch(
        /desinstaller -oui/,
      );
      expect(lancer('sh', ['-n', join(r, 'usr/local/lib/souverain-agent/desinstaller.sh')]).status).toBe(0);
      const am = JSON.parse(readFileSync(join(r, 'usr/local/etc/souverain-agent/amorcage.json'), 'utf8')) as Record<
        string,
        unknown
      >;
      expect(am['port']).toBe(5453); // port non privilégié : l'agent ne tourne jamais en administrateur (CLI-14)
    }
    const plist = lancer('python3', [
      '-I',
      '-c',
      'import plistlib,sys;d=plistlib.load(open(sys.argv[1],"rb"));print(d["UserName"],d["Label"])',
      join(sortie, 'pkg-amd64/racine/Library/LaunchDaemons/net.souverain.agent.plist'),
    ]);
    expect(plist.stdout.trim()).toBe('nobody net.souverain.agent');
  });
  it("CLI-08 : l'empaquetage .pkg n'est pas fait ici faute de pkgbuild (macOS) : dit, jamais simulé", () => {
    const pkgbuild = lancer('sh', ['-c', 'command -v pkgbuild']).status === 0;
    const pkgs = ls(sortie).filter((f) => f.endsWith('.pkg'));
    expect(pkgs.length > 0).toBe(pkgbuild);
  });
});

describe("CLI-11 CLI-12 : l'empaquetage refuse ce qu'il ne peut pas prouver", () => {
  const essai = (modif: (a: string[]) => string[], conf2 = conf, cles?: string): ReturnType<typeof lancer> => {
    const d = dossierEssai('agent-refus');
    mkdirSync(d, { recursive: true });
    const args = modif([
      join(MODULE, 'paquets/construire.sh'),
      '--cible',
      'deb',
      '--version',
      '1.0.0',
      '--sortie',
      d,
      '--cles',
      cles ?? e.clePublique,
      '--configuration',
      conf2.fichier,
      '--signature',
      conf2.signature,
      '--url-configuration',
      'https://acces.exemple.test/configuration.json',
    ]);
    const r = lancer('bash', args, { env: { ...process.env, GOTOOLCHAIN: 'local' } });
    expect(ls(d).filter((f) => f.endsWith('.deb'))).toHaveLength(r.status === 0 ? 1 : 0);
    return r;
  };

  it('CLI-12 : configuration signée par une AUTRE clé : paquet refusé', () => {
    const autre = preparerSignature();
    const r = essai((a) => a, conf, autre.clePublique);
    expect(r.status).not.toBe(0);
    expect(r.stderr).toMatch(/pas signée par la clé fournie/);
  }, 300_000);

  it('CLI-11 : configuration altérée après signature : paquet refusé', () => {
    const f = join(dossierEssai('agent-alteree'), 'configuration.json');
    writeFileSync(f, readFileSync(conf.fichier, 'utf8').replace('"serie":1', '"serie":2'));
    writeFileSync(`${f}.sig`, readFileSync(conf.signature));
    const r = essai((a) => a, { fichier: f, signature: `${f}.sig` });
    expect(r.status).not.toBe(0);
  }, 300_000);

  it('CLI-12 : configuration invalide (extension en majuscules) : paquet refusé avant toute signature', () => {
    const bad = ecrireConfiguration(e, ['BNI'], 9);
    const r = essai((a) => a, bad);
    expect(r.status).not.toBe(0);
  }, 300_000);

  it('CLI-08 : amorçage hors des bornes (intervalle inférieur à 1 h, URL http) : paquet refusé', () => {
    expect(essai((a) => [...a, '--intervalle-heures', '0']).status, 'intervalle 0 = défaut 6, accepté').toBe(0);
    expect(essai((a) => [...a, '--intervalle-heures', '-3']).status).not.toBe(0);
    expect(essai((a) => a.map((x) => x.replace('https://acces', 'http://acces'))).status).not.toBe(0);
    expect(essai((a) => a.map((x) => (x === '1.0.0' ? 'v1' : x))).status).not.toBe(0);
  }, 600_000);
});
