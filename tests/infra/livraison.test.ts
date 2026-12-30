/**
 * Livraison : les deux archives (infra/livraison/construire.sh) se construisent, sont reproductibles, complètes, sans secret,
 * se vérifient, REFUSENT toute altération, et s'installent (en simulation pour l'administration, réellement pour le paquet
 * deb du client) dans un conteneur Debian vierge.
 *
 * Identifiants cités : ENG-08 (installation rejouable depuis une machine vierge, rien à coder), ENG-01 (version lue du
 * dépôt, versions figées respectées, aucun composant changé), ENG-10 (aucune clé privée, aucun secret ; la signature est
 * celle du MOA : essayée ici avec une clé JETABLE), ENG-07 (ce qui n'est pas exécuté est écrit « NON VÉRIFIÉ »), INV-03
 * (le paquet s'installe sans activer le client).
 *
 * Section Docker : ignorée avec le message « NON VÉRIFIÉ » quand Docker, l'image ou PyYAML manque. Le conteneur est une
 * Debian vierge (python:3.13-slim) : sans systemd, sans Ubuntu 26.04 : le verdict de preflight.sh y est donc REFUSÉ (écrit,
 * attendu), et seule la SIMULATION de l'administration y est jouée (rien de réel n'est posé, ENG-07).
 */
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
  appendFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const R = new URL('../../', import.meta.url).pathname.replace(/\/$/, '');
const lire = (c: string): string => readFileSync(join(R, c), 'utf8');
const VERSION = (JSON.parse(lire('apps/api/package.json')) as { version: string }).version;
const ADMIN = `souverainnet-administration-${VERSION}`;
const CLIENT = `souverainnet-client-${VERSION}`;
const racineTmp = mkdtempSync(join(tmpdir(), 'h42-livraison-'));
const travail = join(racineTmp, 'travail');
const sortie1 = join(racineTmp, 'liv1');
const sortie2 = join(racineTmp, 'liv2');
afterAll(() => {
  rmSync(racineTmp, { recursive: true, force: true });
});

const sh = (cmd: string, args: string[], opts: { cwd?: string; env?: NodeJS.ProcessEnv; timeout?: number } = {}) =>
  spawnSync(cmd, args, {
    encoding: 'utf8',
    cwd: opts.cwd,
    env: opts.env ?? process.env,
    timeout: opts.timeout ?? 120_000,
    maxBuffer: 64 << 20,
  });
const sha = (f: string): string => createHash('sha256').update(readFileSync(f)).digest('hex');
const construire = (sortie: string) =>
  sh('bash', [join(R, 'infra/livraison/construire.sh')], {
    env: {
      ...process.env,
      SOUVERAIN_LIVRAISON_SORTIE: sortie,
      SOUVERAIN_LIVRAISON_TRAVAIL: travail,
      SOUVERAIN_ARBRE_SALE: 'oui',
    },
    timeout: 900_000,
  });
const extraire = (sortie: string, archive: string, vers: string): string => {
  mkdirSync(vers, { recursive: true });
  const r = sh('tar', ['xzf', join(sortie, `${archive}.tar.gz`), '-C', vers]);
  if (r.status !== 0) throw new Error(`extraction de ${archive} : ${r.stderr}`);
  return join(vers, archive);
};
const fichiersDe = (d: string, rel = ''): string[] =>
  readdirSync(join(d, rel), { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? fichiersDe(d, join(rel, e.name)) : [join(rel, e.name)],
  );

let construction: { status: number | null; stderr: string };
beforeAll(() => {
  construction = construire(sortie1);
  if (construction.status !== 0) throw new Error(`construction : ${construction.stderr}`);
}, 900_000);

describe('ENG-08 ENG-01 : construction des deux archives', () => {
  it('ENG-01 : les deux archives portent la version lue de apps/api/package.json, et le dossier porte les sommes des deux', () => {
    expect(VERSION).toMatch(/^\d+\.\d+\.\d+$/);
    for (const a of [ADMIN, CLIENT]) expect(existsSync(join(sortie1, `${a}.tar.gz`))).toBe(true);
    const sommes = readFileSync(join(sortie1, 'SHA256SUMS'), 'utf8').trim().split('\n');
    expect(sommes).toHaveLength(2);
    for (const l of sommes) {
      const [h, f] = l.split(/\s+/) as [string, string];
      expect(sha(join(sortie1, f))).toBe(h);
    }
    expect(sh('sha256sum', ['-c', 'SHA256SUMS'], { cwd: sortie1 }).status).toBe(0);
  });

  it('ENG-08 : chaque archive porte SHA256SUMS et un MANIFESTE qui liste CHAQUE fichier (et seulement eux)', () => {
    for (const a of [ADMIN, CLIENT]) {
      const d = extraire(sortie1, a, join(racineTmp, `x-${a}`));
      const presents = fichiersDe(d)
        .filter((f) => f !== 'SHA256SUMS' && f !== 'MANIFESTE')
        .sort();
      const manifeste = readFileSync(join(d, 'MANIFESTE'), 'utf8')
        .split('\n')
        .filter((l) => l !== '' && !l.startsWith('#'))
        .map((l) => l.split(' ')[2] as string)
        .sort();
      expect(manifeste).toEqual(presents);
      const sommes = readFileSync(join(d, 'SHA256SUMS'), 'utf8')
        .split('\n')
        .filter((l) => l !== '')
        .map((l) => l.slice(66))
        .sort();
      expect(sommes).toEqual([...presents, 'MANIFESTE'].sort());
      expect(presents.length).toBeGreaterThan(20);
    }
  });

  it('ENG-08 : la construction est reproductible (même commit, mêmes octets, deux fois)', () => {
    const r = construire(sortie2);
    expect(r.status, r.stderr).toBe(0);
    expect(readFileSync(join(sortie2, 'SHA256SUMS'), 'utf8')).toBe(readFileSync(join(sortie1, 'SHA256SUMS'), 'utf8'));
  }, 900_000);

  it('ENG-10 : aucune clé privée, aucun secret, aucun .env, aucun node_modules dans les archives', () => {
    for (const a of [ADMIN, CLIENT]) {
      const d = extraire(sortie1, a, join(racineTmp, `s-${a}`));
      const fichiers = fichiersDe(d);
      expect(fichiers.filter((f) => /(^|\/)(node_modules|\.outils|\.env[^/]*|secrets)(\/|$)/.test(f))).toEqual([]);
      const suspects: string[] = [];
      for (const f of fichiers) {
        const b = readFileSync(join(d, f));
        if (b.includes(0)) continue; // binaire
        const t = b.toString('utf8');
        if (
          /BEGIN [A-Z ]*PRIVATE KEY|snk_[0-9a-f]{16}|(?:postgres(?:ql)?|mysql|mariadb|redis|valkey|amqp):\/\/[^\s/:@]+:[^\s/@%$<{][^\s/@]*@/.test(
            t,
          )
        )
          suspects.push(f);
      }
      expect(suspects).toEqual([]);
    }
    // La clé d'essai des paquets est jetable, dans le dossier de travail : elle n'entre dans AUCUNE archive.
    const privee = readFileSync(join(travail, 'cle-essai/cle.pem'), 'utf8');
    for (const a of [ADMIN, CLIENT]) {
      const lot = sh('bash', [
        '-c',
        `tar xzOf '${join(sortie1, `${a}.tar.gz`)}' | grep -c -F -e '${privee.split('\n')[1] ?? 'x'}' || true`,
      ]);
      expect(lot.stdout.trim()).toBe('0');
    }
  });

  it("ENG-08 : l'archive d'administration est complète : chaque fichier que les rôles lisent dans le dépôt y figure, et les rôles sont énumérés depuis l'archive", () => {
    const d = extraire(sortie1, ADMIN, join(racineTmp, 'c-admin'));
    const roles = readdirSync(join(d, 'infra/installation/roles'))
      .filter((f) => f.endsWith('.sh'))
      .map((f) => f.replace(/\.sh$/, ''))
      .sort();
    // les mêmes que ceux du dépôt (aucun rôle perdu à l'archivage), énumérés dynamiquement (h43 en ajoute sans toucher ce test)
    expect(roles).toEqual(
      readdirSync(join(R, 'infra/installation/roles'))
        .filter((f) => f.endsWith('.sh'))
        .map((f) => f.replace(/\.sh$/, ''))
        .sort(),
    );
    expect(roles.length).toBeGreaterThanOrEqual(14);
    expect(sh(join(d, 'installer'), ['roles']).stdout.trim().split('\n').sort()).toEqual(roles);
    const lisezmoi = readFileSync(join(d, 'LISEZMOI-INSTALLATION.md'), 'utf8');
    for (const r of roles) expect(lisezmoi).toContain(r);
    // fichiers lus par les scripts : $DEPOT/chemin (sans variable ni dossier de construction du MOA)
    const manquants: string[] = [];
    for (const f of fichiersDe(d, 'infra/installation').filter((x) => /\.(sh|py)$/.test(x))) {
      for (const m of readFileSync(join(d, f), 'utf8').matchAll(/\$DEPOT\/([A-Za-z0-9_./-]+)/g)) {
        const c = (m[1] as string).replace(/[.]$/, '');
        if (c.startsWith('build/') || c.endsWith('-') || c === 'versions.lock}') continue;
        if (!existsSync(join(d, c))) manquants.push(`${c} (lu par ${f})`);
      }
    }
    expect(manquants).toEqual([]);
    for (const c of [
      'versions.lock',
      'IMAGES.txt',
      'installer',
      'LISEZMOI-INSTALLATION.md',
      'exemples/inventaire.exemple.yaml',
      'exemples/inventaire.exemple-multipostes.yaml',
      'exemples/variables-api.exemple.env',
      'infra/installation/reglages.json',
      'docs/exploitation/reglages.md',
      'docs/exploitation/livraison.md',
      'apps/api/migrations',
    ])
      expect(existsSync(join(d, c)), c).toBe(true);
    // références d'images : toujours par empreinte
    const images = readFileSync(join(d, 'IMAGES.txt'), 'utf8')
      .split('\n')
      .filter((l) => l !== '' && !l.startsWith('#'));
    expect(images.length).toBeGreaterThan(5);
    for (const l of images) expect(l, l).toMatch(/ \S+@sha256:[0-9a-f]{64}$/);
  });

  it("ENG-10 : l'archive d'administration porte le kit du poste d'amélioration (scripts exécutables, consignes, sans secret) et le dit dans son LISEZMOI", () => {
    const d = extraire(sortie1, ADMIN, join(racineTmp, 'c-admin'));
    for (const f of [
      'CLAUDE.md.exemple',
      'LISEZMOI.md',
      'commandes-portes.txt',
      'poste.env.exemple',
      'commun.sh',
      'recuperer-diagnostic.sh',
      'proposer-changement.sh',
    ])
      expect(existsSync(join(d, 'poste-amelioration', f)), f).toBe(true);
    for (const f of ['recuperer-diagnostic.sh', 'proposer-changement.sh'])
      expect(statSync(join(d, 'poste-amelioration', f)).mode & 0o111, f).not.toBe(0);
    expect(readFileSync(join(d, 'LISEZMOI-INSTALLATION.md'), 'utf8')).toContain('poste-amelioration/');
    expect(existsSync(join(d, 'docs/exploitation/maintenance-assistee-par-ia.md'))).toBe(true);
    // Les scripts du kit lisent leur environnement : aucun jeton ni adresse réels n'y sont écrits.
    for (const f of readdirSync(join(d, 'poste-amelioration')))
      expect(readFileSync(join(d, 'poste-amelioration', f), 'utf8'), f).not.toMatch(/pst_[0-9a-f]{16}/);
  });

  it("ENG-08 : l'archive client porte les exécutables, les paquets d'essai construits et le nécessaire pour fabriquer les siens", () => {
    const d = extraire(sortie1, CLIENT, join(racineTmp, 'c-client'));
    for (const c of [
      'installer-client',
      'LISEZMOI-CLIENT.md',
      'bin/souverain-agent-linux-amd64',
      'bin/souverain-agent-windows-amd64.exe',
      'bin/souverain-agent-darwin-arm64',
      'bin/souverain-signer-linux-amd64',
      'clients/agent/paquets/construire.sh',
      'docs/exploitation/client-repli.md',
      'docs/exploitation/acces-sans-installation.md',
      'paquets-essai/NON-CONSTRUIT.txt',
    ])
      expect(existsSync(join(d, c)), c).toBe(true);
    // Un paquet est ou construit, ou dit « non construit » : jamais ni l'un ni l'autre.
    const nonConstruits = readFileSync(join(d, 'paquets-essai/NON-CONSTRUIT.txt'), 'utf8');
    const outils: [string, string, string][] = [
      ['dpkg-deb', `paquets-essai/souverain-agent_${VERSION}_amd64.deb`, 'deb'],
      ['rpmbuild', `paquets-essai/x86_64/souverain-agent-${VERSION}-1.x86_64.rpm`, 'rpm'],
      ['wixl', `paquets-essai/souverain-agent-${VERSION}.msi`, 'msi'],
    ];
    for (const [outil, fichier, nom] of outils) {
      const present = sh('bash', ['-c', `command -v ${outil}`]).status === 0;
      expect(existsSync(join(d, fichier)), fichier).toBe(present);
      expect(nonConstruits.includes(`- ${nom} :`), `${nom} déclaré non construit à tort ou oublié`).toBe(!present);
    }
    expect(nonConstruits).toContain('- pkg macOS');
    // L'exécutable de l'archive annonce la version du dépôt
    const v = sh(join(d, 'bin/souverain-agent-linux-amd64'), ['version']);
    expect(v.stdout.trim()).toBe(VERSION);
  });
});

describe('CLI-08 CLI-03 : la livraison UTILISATEUR (installateurs légers) est séparée du kit du MOA', () => {
  const dossier = (sortie: string): string => join(sortie, 'utilisateur');

  it('CLI-08 : utilisateur/ porte un installateur par système, génériques, chacun très en deçà de 1 048 576 octets, avec ses sommes', () => {
    const d = dossier(sortie1);
    const attendus = [
      'installer-linux.sh',
      'installer-macos.sh',
      'installer-windows.ps1',
      'LISEZMOI-UTILISATEUR.md',
      'SHA256SUMS',
    ];
    expect(readdirSync(d).sort()).toEqual([...attendus].sort());
    let total = 0;
    for (const f of attendus) {
      const taille = statSync(join(d, f)).size;
      total += taille;
      expect(taille, f).toBeLessThan(32 * 1024);
    }
    expect(total).toBeLessThan(1_048_576); // les trois systèmes ensemble tiennent encore en moins d'un Mio
    expect(sh('sha256sum', ['-c', 'SHA256SUMS'], { cwd: d }).status).toBe(0);
    // Ni clé ni secret, aucune adresse externe renseignée : le modèle refuse net tant qu'il n'est pas publié.
    for (const f of attendus)
      expect(readFileSync(join(d, f), 'utf8'), f).not.toMatch(/BEGIN [A-Z ]*PRIVATE KEY|snk_[0-9a-f]{16}/);
    for (const f of ['installer-linux.sh', 'installer-macos.sh']) {
      const r = sh('sh', [join(d, f), '--oui']);
      expect(r.status, f).toBe(3);
      expect(r.stderr).toContain('installateur non publié');
    }
    expect(readFileSync(join(d, 'installer-windows.ps1'), 'utf8')).toContain("$UrlPaquet = '@URL@'");
  });

  it("ENG-08 : la livraison utilisateur est reproductible (mêmes octets, deux fois) et le kit du MOA porte l'outil de publication et son guide", () => {
    for (const f of readdirSync(dossier(sortie1))) {
      expect(sha(join(dossier(sortie2), f)), f).toBe(sha(join(dossier(sortie1), f)));
    }
    const d = extraire(sortie1, CLIENT, join(racineTmp, 'c-client-leger'));
    for (const c of [
      'clients/agent/installateur-leger/publier.sh',
      'clients/agent/installateur-leger/installer-linux.sh',
      'clients/agent/installateur-leger/installer-windows.ps1',
      'docs/exploitation/client-installateur-leger.md',
    ])
      expect(existsSync(join(d, c)), c).toBe(true);
  });
});

describe('ENG-08 ENG-10 : une archive altérée est REFUSÉE par la vérification', () => {
  it("ENG-08 : un octet changé dans un fichier de l'archive d'administration : `installer somme`, `simuler` et `poser` refusent (code 5)", () => {
    const d = extraire(sortie1, ADMIN, join(racineTmp, 'alt-admin'));
    expect(sh(join(d, 'installer'), ['somme']).status).toBe(0);
    appendFileSync(join(d, 'infra/installation/installer.sh'), 'x');
    for (const args of [
      ['somme'],
      ['simuler', 'exemples/inventaire.exemple.yaml', '--machine', 'poly-1'],
      ['poser', 'exemples/inventaire.exemple.yaml', '--machine', 'poly-1'],
    ]) {
      const r = sh(join(d, 'installer'), args, { cwd: d });
      expect(r.status, args.join(' ')).toBe(5);
      expect(r.stderr).toContain('infra/installation/installer.sh: FAILED');
    }
  });

  it('ENG-08 : un fichier supprimé, un fichier ajouté et un MANIFESTE modifié sont refusés', () => {
    const d = extraire(sortie1, ADMIN, join(racineTmp, 'alt2-admin'));
    const installer = join(d, 'installer');
    appendFileSync(join(d, 'infra/installation/inventaire.exemple.yaml'), '');
    writeFileSync(join(d, 'ajout.sh'), 'echo pirate\n');
    let r = sh(installer, ['somme']);
    expect(r.status).toBe(5);
    expect(r.stderr).toContain('ajout.sh');
    rmSync(join(d, 'ajout.sh'));
    rmSync(join(d, 'infra/installation/preflight.sh'));
    r = sh(installer, ['somme']);
    expect(r.status).toBe(5);
    expect(r.stderr).toMatch(/preflight\.sh/);
    const d2 = extraire(sortie1, CLIENT, join(racineTmp, 'alt2-client'));
    appendFileSync(join(d2, 'MANIFESTE'), '644 1 fichier-fantome\n');
    r = sh(join(d2, 'installer-client'), ['somme']);
    expect(r.status).toBe(5);
    appendFileSync(
      join(extraire(sortie1, CLIENT, join(racineTmp, 'alt3-client')), 'bin/souverain-signer-linux-amd64'),
      'x',
    );
    r = sh(join(racineTmp, 'alt3-client', CLIENT, 'installer-client'), ['somme']);
    expect(r.status).toBe(5);
    expect(r.stderr).toContain('souverain-signer-linux-amd64: FAILED');
  });

  it("ENG-08 : l'archive elle-même altérée d'un octet est refusée par SHA256SUMS du dossier de livraison", () => {
    const copie = join(racineTmp, 'copie-liv');
    mkdirSync(copie, { recursive: true });
    for (const f of ['SHA256SUMS', `${ADMIN}.tar.gz`, `${CLIENT}.tar.gz`])
      writeFileSync(join(copie, f), readFileSync(join(sortie1, f)));
    expect(sh('sha256sum', ['-c', 'SHA256SUMS'], { cwd: copie }).status).toBe(0);
    const b = readFileSync(join(copie, `${ADMIN}.tar.gz`));
    b[b.length >> 1] = (b[b.length >> 1] as number) ^ 1;
    writeFileSync(join(copie, `${ADMIN}.tar.gz`), b);
    const r = sh('sha256sum', ['-c', 'SHA256SUMS'], { cwd: copie });
    expect(r.status).not.toBe(0);
    expect(r.stdout).toContain(`${ADMIN}.tar.gz: FAILED`);
  });

  const cosign = join(R, '.outils/bin/cosign');
  it.skipIf(!existsSync(cosign))(
    'ENG-10 : la signature de SHA256SUMS par le MOA (commande du LISEZMOI, clé JETABLE) se vérifie, et une somme changée est refusée',
    () => {
      const d = join(racineTmp, 'cosign');
      mkdirSync(d, { recursive: true });
      writeFileSync(join(d, 'SHA256SUMS'), readFileSync(join(sortie1, 'SHA256SUMS')));
      const env = { ...process.env, COSIGN_PASSWORD: 'essai-jetable' };
      expect(sh(cosign, ['generate-key-pair'], { cwd: d, env }).status).toBe(0);
      const sign = sh(
        cosign,
        [
          'sign-blob',
          '--yes',
          '--tlog-upload=false',
          '--use-signing-config=false',
          '--new-bundle-format=false',
          '--key',
          'cosign.key',
          '--output-signature',
          'SHA256SUMS.sig',
          'SHA256SUMS',
        ],
        { cwd: d, env },
      );
      expect(sign.status, sign.stderr).toBe(0);
      const verif = [
        'verify-blob',
        '--key',
        'cosign.pub',
        '--signature',
        'SHA256SUMS.sig',
        '--insecure-ignore-tlog=true',
        '--new-bundle-format=false',
        'SHA256SUMS',
      ];
      expect(sh(cosign, verif, { cwd: d, env }).status).toBe(0);
      appendFileSync(join(d, 'SHA256SUMS'), '0');
      expect(sh(cosign, verif, { cwd: d, env }).status).not.toBe(0);
      // les commandes écrites dans les deux LISEZMOI sont celles qui viennent d'être essayées
      for (const a of [ADMIN, CLIENT]) {
        const t = readFileSync(
          join(racineTmp, `x-${a}`, a, a === ADMIN ? 'LISEZMOI-INSTALLATION.md' : 'LISEZMOI-CLIENT.md'),
          'utf8',
        );
        expect(t).toContain(
          'cosign sign-blob --yes --tlog-upload=false --use-signing-config=false --new-bundle-format=false',
        );
        expect(t).toContain('cosign verify-blob --key cosign.pub --signature SHA256SUMS.sig');
      }
    },
  );
});

// ---------------------------------------------------------------------------------------------------------------
// Essais en conteneur Debian vierge.
const IMAGE = 'mirror.gcr.io/library/python:3.13-slim';
const dockerOk =
  sh('docker', ['info']).status === 0 &&
  sh('docker', ['run', '--rm', IMAGE, 'true'], { timeout: 180_000 }).status === 0;
const yamlDir = sh('python3', ['-c', 'import yaml,os;print(os.path.dirname(yaml.__file__))']).stdout.trim();
const dispo = dockerOk && yamlDir !== '' && existsSync(yamlDir);
if (!dispo)
  // eslint-disable-next-line no-console -- ENG-07 : ce qui n'est pas exécuté est dit
  console.warn(
    "NON VÉRIFIÉ : Docker, l'image Debian (python:3.13-slim) ou PyYAML absent : essais en conteneur vierge ignorés.",
  );

const SCRIPT_ADMIN = String.raw`
set +e
cp -r /pyyaml /usr/local/lib/python3.13/site-packages/yaml; python3 -I -c "import yaml" || { echo PREREQUIS-ECHEC; exit 9; }
mkdir /w && cd /w && tar xzf /liv/ARCHIVE.tar.gz && cd ARCHIVE
./installer somme >/dev/null 2>&1; echo "SOMME=$?"
./installer valider exemples/inventaire.exemple.yaml >/dev/null 2>&1; echo "VALIDER=$?"
./installer preflight exemples/inventaire.exemple.yaml --machine poly-1 --laboratoire >/tmp/pre.log 2>&1; echo "PREFLIGHT=$?"; grep -h '^VERDICT' /tmp/pre.log | head -1 | sed 's/^/PREFLIGHT_VERDICT=/'
./installer simuler exemples/inventaire.exemple.yaml --machine poly-1 >/tmp/s1.txt 2>&1; echo "SIM1=$?"
./installer simuler exemples/inventaire.exemple.yaml --machine poly-1 >/tmp/s2.txt 2>&1; echo "SIM2=$?"
cmp -s /tmp/s1.txt /tmp/s2.txt && echo "SIM_IDENTIQUES=oui" || echo "SIM_IDENTIQUES=non"
echo "LIGNES=$(wc -l </tmp/s1.txt)"
echo "ETAT_CREE=$([ -e /var/lib/souverain-installation ] || [ -e /etc/souverain ] && echo oui || echo non)"
./installer simuler exemples/inventaire.exemple-multipostes.yaml --machine poly-1 >/tmp/m1.txt 2>&1; echo "MULTI=$?"
./installer verifier exemples/inventaire.exemple.yaml --machine poly-1 >/tmp/v.log 2>&1; echo "VERIF=$?"; grep -h '^VERDICT' /tmp/v.log | head -1 | sed 's/^/VERIF_VERDICT=/'
printf 'x' >> infra/installation/installer.sh
./installer somme >/tmp/alt.log 2>&1; echo "ALTERE=$?"
./installer simuler exemples/inventaire.exemple.yaml --machine poly-1 >/dev/null 2>&1; echo "SIM_ALTERE=$?"
`;
const SCRIPT_CLIENT = String.raw`
set +e
mkdir /w && cd /w && tar xzf /liv/ARCHIVE.tar.gz && cd ARCHIVE
./installer-client somme >/dev/null 2>&1; echo "SOMME=$?"
./installer-client installer >/tmp/i.log 2>&1; echo "INSTALLER=$?"
echo "STATUT=$(dpkg-query -W -f='${'$'}{Status} ${'$'}{Version}' souverain-agent)"
echo "VERSION=$(/usr/lib/souverain-agent/souverain-agent version)"
./installer-client verifier >/tmp/v.log 2>&1; echo "VERIFIER=$?"; grep -h 'activé' /tmp/v.log | sed 's/^/ETAT=/'
grep -h '"ok":true' /tmp/v.log | sed 's/^/AUTOTEST=/'
echo "SHA=$(cd /w/ARCHIVE && sha256sum -c SHA256SUMS --quiet >/dev/null 2>&1; echo $?)"
./installer-client desinstaller >/tmp/d.log 2>&1; echo "DESINSTALLER=$?"
echo "APRES=$(dpkg-query -W -f='${'$'}{Status}' souverain-agent 2>/dev/null || echo absent)"
printf 'x' >> bin/souverain-agent-linux-amd64
./installer-client somme >/dev/null 2>&1; echo "ALTERE=$?"
./installer-client installer >/dev/null 2>&1; echo "INSTALL_ALTERE=$?"
`;
function conteneur(script: string, archive: string): string {
  const f = join(racineTmp, `run-${archive}.sh`);
  writeFileSync(f, script.replaceAll('ARCHIVE', archive));
  const r = sh(
    'docker',
    [
      'run',
      '--rm',
      '-v',
      `${sortie1}:/liv:ro`,
      '-v',
      `${f}:/run.sh:ro`,
      '-v',
      `${yamlDir}:/pyyaml:ro`,
      IMAGE,
      'bash',
      '/run.sh',
    ],
    { timeout: 540_000 },
  );
  return r.stdout + r.stderr;
}

describe.skipIf(!dispo)('ENG-08 INV-03 : essais en conteneur Debian vierge (Docker réel)', () => {
  it("ENG-08 : l'archive d'administration, extraite dans un conteneur vierge : sommes, inventaire, preflight, `simuler` deux fois identique et sans effet, `verifier`; archive altérée refusée", () => {
    const s = conteneur(SCRIPT_ADMIN, ADMIN);
    expect(s).not.toContain('PREREQUIS-ECHEC');
    expect(s).toMatch(/^SOMME=0$/m);
    expect(s).toMatch(/^VALIDER=0$/m);
    // Debian n'est pas Ubuntu 26.04 : le contrôle préalable REFUSE (écrit, attendu) ; il s'exécute et dit pourquoi.
    expect(s).toMatch(/^PREFLIGHT=6$/m);
    expect(s).toMatch(/^PREFLIGHT_VERDICT=VERDICT : REFUSÉ/m);
    expect(s).toMatch(/^SIM1=0$/m);
    expect(s).toMatch(/^SIM2=0$/m);
    expect(s).toMatch(/^SIM_IDENTIQUES=oui$/m);
    expect(Number(/^LIGNES=(\d+)$/m.exec(s)?.[1])).toBeGreaterThan(40);
    expect(s).toMatch(/^ETAT_CREE=non$/m); // la simulation ne crée aucun état
    expect(s).toMatch(/^MULTI=0$/m);
    // les sondes tournent ; aucune n'est comptée réussie sans machine réelle
    expect(s).toMatch(/^VERIF=0$/m);
    expect(s).toMatch(/^VERIF_VERDICT=VERDICT : CONFORME \(0 réussie\(s\), \d+ ignorée\(s\)/m);
    expect(s).toMatch(/^ALTERE=5$/m);
    expect(s).toMatch(/^SIM_ALTERE=5$/m);
  }, 600_000);

  it("ENG-08 INV-03 : l'archive client, dans un conteneur vierge : sommes, installation RÉELLE du .deb sans activation, version, auto-test, retrait ; archive altérée refusée", () => {
    const deb = existsSync(join(racineTmp, 'c-client', CLIENT, `paquets-essai/souverain-agent_${VERSION}_amd64.deb`));
    if (!deb) {
      // eslint-disable-next-line no-console -- ENG-07
      console.warn('NON VÉRIFIÉ : paquet deb non construit (dpkg-deb absent) : installation en conteneur ignorée.');
      return;
    }
    const s = conteneur(SCRIPT_CLIENT, CLIENT);
    expect(s).toMatch(/^SOMME=0$/m);
    expect(s).toMatch(/^INSTALLER=0$/m);
    expect(s).toMatch(new RegExp(`^STATUT=install ok installed ${VERSION.replaceAll('.', '\\.')}$`, 'm'));
    expect(s).toMatch(new RegExp(`^VERSION=${VERSION.replaceAll('.', '\\.')}$`, 'm'));
    expect(s).toMatch(/^VERIFIER=0$/m);
    expect(s).toMatch(/^AUTOTEST=\{"ok":true/m);
    expect(s).toMatch(/^ETAT=version .* activé : false/m); // INV-03 : installer n'active rien
    expect(s).toMatch(/^SHA=0$/m);
    expect(s).toMatch(/^DESINSTALLER=0$/m);
    expect(s).toMatch(
      /^APRES=(?:deinstall ok config-files|absent|unknown ok not-installed|deinstall ok not-installed)?/m,
    );
    expect(s).toMatch(/^ALTERE=5$/m);
    expect(s).toMatch(/^INSTALL_ALTERE=5$/m);
  }, 600_000);
});

describe("ENG-07 : le guide dit ce qui est prouvé et ce qui ne l'est pas", () => {
  it('ENG-07 : docs/exploitation/livraison.md porte les commandes essayées et la liste NON VÉRIFIÉ', () => {
    const t = lire('docs/exploitation/livraison.md');
    for (const m of [
      './installer somme',
      './installer valider',
      './installer simuler',
      './installer poser',
      './installer verifier',
      './installer-client installer',
      'NON VÉRIFIÉ',
      'sha256sum -c SHA256SUMS',
      'cosign sign-blob',
    ])
      expect(t, m).toContain(m);
  });
});
