/**
 * Chaîne de repli sous blocage, dans des conteneurs Linux réels (Docker) : le résolveur local REFUSE les noms de
 * l'écosystème, des passerelles refusent des noms (filtrage par nom de serveur), des ports sont coupés (conteneurs
 * arrêtés), et le vrai exécutable `souverain-agent repli` doit atteindre le site par la chaîne de CLI-28, dans l'ordre.
 *
 * Identifiants cités : CLI-28 (ordre exact observé côté serveurs, horodaté : relais de la passerelle, DNS chiffré 443,
 * second domaine, distribution hors ligne), CLI-21 (plusieurs adresses de passerelle : une adresse coupée, la suivante
 * sert ; aucune promesse de contournement : tout bloqué = échec dit), CLI-03 (fichier d'amorçage signé remis hors ligne,
 * importé après vérification), INV-02 et CLI-06 (aucune requête de nom d'extension vers le résolveur local bloquant ;
 * un nom hors extension ne part nulle part), CLI-19 (aucune installation sans consentement : activation silencieuse ou
 * sans réponse refusée, état de l'appareil identique), INV-03.
 *
 * NON VÉRIFIÉ : blocage réel d'un fournisseur d'accès ou d'un État, ECH face à un serveur qui le supporte, navigateurs.
 * Le blocage est SIMULÉ (liste de noms refusés au niveau TLS, REFUSED du résolveur, conteneurs arrêtés) ; ce n'est
 * pas une mesure de terrain. Réseau et conteneurs préfixés « h35-repli ».
 */
import { spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MODULE, RACINE, construire, dossierEssai, lancer } from './outils/agent.js';

const IMAGE = 'mirror.gcr.io/library/python:3.13-slim';
const RESEAU = 'h35-repli-net';
const IP = { p1: '172.31.35.2', p2: '172.31.35.3', amont: '172.31.35.4', lan: '172.31.35.5', poste: '172.31.35.10' };
const C = {
  p1: 'h35-repli-p1',
  p2: 'h35-repli-p2',
  amont: 'h35-repli-amont',
  lan: 'h35-repli-lan',
  poste: 'h35-repli-poste',
};
const DOM = {
  A: { amorcage: 'amorcage-a.net', contenus: 'contenus-a.net', bureau: 'Bureau A' },
  B: { amorcage: 'amorcage-b.org', contenus: 'contenus-b.org', bureau: 'Bureau B' },
  C: { amorcage: 'amorcage-c.info', contenus: 'contenus-c.info', bureau: 'Bureau C' },
};
const EXTENSIONS = ['bni', 'afriq', 'zeta', 'souverain'];

const docker = (args: string[], input?: string): ReturnType<typeof lancer> =>
  lancer('docker', args, { input, timeout: 300_000 });
const poste = (cmd: string): ReturnType<typeof lancer> => docker(['exec', C.poste, 'sh', '-c', cmd]);

let ech = '';
let dockerPret = false;
let signer = '';

const lire = (f: string): string => (existsSync(join(ech, f)) ? readFileSync(join(ech, f), 'utf8') : '');
const vider = (): void => {
  writeFileSync(join(ech, 'evenements.log'), '');
  writeFileSync(join(ech, 'bloques.txt'), '');
};
const bloquer = (...noms: string[]): void => {
  writeFileSync(join(ech, 'bloques.txt'), `${noms.join('\n')}\n`);
};
const evenements = (): { t: number; source: string; detail: string }[] =>
  lire('evenements.log')
    .split('\n')
    .filter((l) => l !== '')
    .map((l) => {
      const [t, source, ...reste] = l.split(' ');
      return { t: Number(t), source: source ?? '', detail: reste.join(' ') };
    })
    .sort((a, b) => a.t - b.t);

const repli = (nom: string): { code: number | null; sortie: Record<string, unknown> } => {
  const r = poste(
    `SSL_CERT_FILE=/echange/bundle.pem /outils/souverain-agent repli -json -conf /echange/conf -donnees /tmp/donnees ${nom}`,
  );
  const ligne = r.stdout.split('\n').find((l) => l.startsWith('{')) ?? '{}';
  return { code: r.status, sortie: JSON.parse(ligne) as Record<string, unknown> };
};
const etapes = (s: Record<string, unknown>): string[] => {
  const es = (s['essais'] as { etape: string }[] | undefined) ?? [];
  return es.map((e) => e.etape).filter((e, i, t) => i === 0 || e !== t[i - 1]);
};

const SNAPSHOT_PY = `
import os, sys, hashlib, stat
EXC = ('/proc','/sys','/dev','/run','/tmp','/echange','/outils','/var/lib/dpkg','/var/log','/var/cache','/var/lib/apt','/root','/var/tmp')
out = []
for d, dirs, files in os.walk('/', followlinks=False):
    if d.startswith(EXC):
        dirs[:] = []
        continue
    dirs[:] = [x for x in dirs if not os.path.join(d, x).startswith(EXC)]
    for n in dirs + files:
        p = os.path.join(d, n)
        try:
            st = os.lstat(p)
        except OSError:
            continue
        if stat.S_ISLNK(st.st_mode):
            out.append(f"l {p} -> {os.readlink(p)}")
        elif stat.S_ISDIR(st.st_mode):
            out.append(f"d {p} {st.st_mode:o} {st.st_uid}:{st.st_gid}")
        elif stat.S_ISREG(st.st_mode):
            h = hashlib.sha256(open(p,'rb').read()).hexdigest()[:16]
            out.append(f"f {p} {st.st_mode:o} {st.st_uid}:{st.st_gid} {st.st_size} {h}")
open(sys.argv[1], 'w').write('\\n'.join(sorted(out)) + '\\n')
`;

beforeAll(() => {
  const d = spawnSync('bash', [join(RACINE, 'infra/dev/docker.sh')], { encoding: 'utf8' });
  if (d.status !== 0) throw new Error(`Docker indisponible : ${d.stderr}`);
  dockerPret = true;
  ech = dossierEssai('agent-repli-echange');
  chmodSync(ech, 0o777);
  const outils = dossierEssai('agent-repli-outils');
  chmodSync(outils, 0o755);
  construire('essai-banc', join(outils, 'essai-banc'));
  construire('souverain-signer', join(outils, 'souverain-signer'));
  construire('souverain-agent', join(outils, 'souverain-agent'), { version: '1.0.0' });
  signer = join(outils, 'souverain-signer');
  writeFileSync(join(ech, 'etat.py'), SNAPSHOT_PY);
  const p = lancer(join(outils, 'essai-banc'), [
    'preparer',
    '-sortie',
    ech,
    '-amont',
    IP.amont,
    '-extensions',
    EXTENSIONS.join(','),
  ]);
  if (p.status !== 0) throw new Error(p.stderr);
  const noms = Object.values(DOM).flatMap((x) => [`acces.${x.amorcage}`, `sonde.c.${x.contenus}`]);
  const cp = lancer(join(outils, 'essai-banc'), ['certifier-passerelle', '-sortie', ech, '-noms', noms.join(',')]);
  if (cp.status !== 0) throw new Error(cp.stderr);
  writeFileSync(
    join(ech, 'bundle.pem'),
    readFileSync(join(ech, 'ca-serveur.pem'), 'utf8') + readFileSync(join(ech, 'ca-passerelle.pem'), 'utf8'),
  );
  // Configuration signée avec la section repli (clé d'ESSAI fabriquée à l'instant, jamais une clé réelle).
  const pub = readFileSync(join(ech, 'cle.pub.pem'), 'utf8');
  const conf = {
    version: 1,
    serie: 1,
    emis: '2026-12-29T00:00:00Z',
    extensions: EXTENSIONS,
    resolveurs: [{ id: 'doh', url: `https://${IP.amont}/dns-query`, portee: 'mondial' }],
    racines: [],
    cles_configuration: [pub],
    cles_mise_a_jour: [pub],
    revocations: { versions: [], intermediaires: [], cles_noeuds: [] },
    sonde: { origines: [] },
    repli: { passerelles: [`${IP.p1}:443`, `${IP.p2}:443`], domaines: [DOM.A, DOM.B] },
  };
  mkdirSync(join(ech, 'conf'));
  writeFileSync(join(ech, 'conf/configuration-initiale.json'), JSON.stringify(conf));
  let r = lancer(signer, [
    'valider-configuration',
    '-fichier',
    join(ech, 'conf/configuration-initiale.json'),
    '-exiger-repli',
  ]);
  if (r.status !== 0) throw new Error(r.stderr);
  r = lancer(signer, [
    'signer',
    '-fichier',
    join(ech, 'conf/configuration-initiale.json'),
    '-cle',
    join(ech, 'cle.pem'),
  ]);
  if (r.status !== 0) throw new Error(r.stderr);
  copyFileSync(join(ech, 'cle.pub.pem'), join(ech, 'conf/cles-configuration.pem'));
  writeFileSync(
    join(ech, 'conf/amorcage.json'),
    JSON.stringify({ url_configuration: `https://${IP.amont}/configuration.json`, mise_a_jour_automatique: false }),
  );
  chmodSync(join(ech, 'conf'), 0o755);
  vider();
  for (const c of Object.values(C)) docker(['rm', '-f', c]);
  docker(['network', 'rm', RESEAU]);
  const n = docker(['network', 'create', '--subnet', '172.31.35.0/24', RESEAU]);
  if (n.status !== 0) throw new Error(n.stderr);
  const base = ['run', '-d', '--network', RESEAU, '-v', `${outils}:/outils:ro`, '-v', `${ech}:/echange`];
  for (const [nom, ip, cmd] of [
    [C.p1, IP.p1, ['/outils/essai-banc', 'passerelle', '-dossier', '/echange', '-etiquette', 'p1']],
    [C.p2, IP.p2, ['/outils/essai-banc', 'passerelle', '-dossier', '/echange', '-etiquette', 'p2']],
    [C.amont, IP.amont, ['/outils/essai-banc', 'amont', '-dossier', '/echange']],
    [
      C.lan,
      IP.lan,
      [
        '/outils/essai-banc',
        'lan',
        '-dossier',
        '/echange',
        '-refuser-extensions',
        EXTENSIONS.join(','),
        '-journal',
        'noms-bloqueur.log',
      ],
    ],
  ] as const) {
    const x = docker([...base, '--name', nom, '--ip', ip, IMAGE, ...cmd]);
    if (x.status !== 0) throw new Error(x.stderr);
  }
  const a = docker([...base, '--name', C.poste, '--ip', IP.poste, IMAGE, 'sleep', 'infinity']);
  if (a.status !== 0) throw new Error(a.stderr);
  // Le résolveur habituel de l'appareil est le résolveur local qui REFUSE les noms hors racine ICANN.
  poste(`printf 'nameserver ${IP.lan}\\n' > /etc/resolv.conf`);
}, 600_000);

afterAll(() => {
  if (!dockerPret) return;
  for (const c of Object.values(C)) docker(['rm', '-f', c]);
  docker(['network', 'rm', RESEAU]);
});

describe('CLI-28 CLI-21 : blocage simulé, chaîne de repli observée côté serveurs', () => {
  it('CLI-28 : le résolveur local de l’appareil REFUSE bien les noms de l’écosystème (le blocage est réel dans le banc)', () => {
    const r = poste(`/outils/essai-banc requete -serveur ${IP.lan}:53 -noms boutique.bni,exemple.com`);
    expect(r.stdout).toMatch(/boutique\.bni 5 0/); // rcode 5 : REFUSED
    expect(r.stdout).toMatch(/exemple\.com 0 1/);
    writeFileSync(join(ech, 'noms-bloqueur.log'), ''); // la suite compte ce que la CHAÎNE demande au résolveur local
  });

  it('CLI-28 (1) : sans blocage de passerelle, le relais de la passerelle du domaine principal sert, rien d’autre n’est essayé', () => {
    vider();
    const { code, sortie } = repli('boutique.bni');
    expect(code).toBe(0);
    expect(sortie).toMatchObject({
      atteint: true,
      etape: 'relais_passerelle',
      url: 'https://acces.amorcage-a.net/ouvrir/boutique.bni',
    });
    const e = evenements();
    expect(e.some((x) => x.source === 'doh')).toBe(false); // le DNS chiffré n'est pas essayé quand le relais répond
    expect(e.some((x) => x.detail.includes('amorcage-b.org'))).toBe(false);
    expect(e.filter((x) => x.source === 'passerelle').every((x) => x.detail.endsWith('accepte'))).toBe(true);
  });

  it('INV-02 CLI-06 : aucun nom de l’écosystème n’a été demandé au résolveur local bloquant par la chaîne', () => {
    expect(lire('noms-bloqueur.log')).not.toMatch(/bni|acces\.|amorcage|sonde/);
  });

  it('CLI-28 (1)→(2) : domaine principal bloqué par nom : relais refusé aux DEUX adresses, puis DNS chiffré sur 443', () => {
    vider();
    bloquer(`acces.${DOM.A.amorcage}`, `sonde.c.${DOM.A.contenus}`);
    const { code, sortie } = repli('boutique.bni');
    expect(code).toBe(0);
    expect(sortie).toMatchObject({ atteint: true, etape: 'dns_chiffre_443' });
    expect(sortie['adresses']).toEqual(['192.0.2.1']);
    expect(etapes(sortie)).toEqual(['relais_passerelle', 'dns_chiffre_443']);
    const e = evenements();
    const refus = e.filter(
      (x) => x.source === 'passerelle' && x.detail.includes(`acces.${DOM.A.amorcage}`) && x.detail.endsWith('refuse'),
    );
    expect(new Set(refus.map((x) => x.detail.split(' ')[0])), 'chaque adresse de passerelle est essayée').toEqual(
      new Set(['p1', 'p2']),
    );
    const doh = e.find((x) => x.source === 'doh');
    expect(doh?.detail).toBe('boutique.bni');
    expect(Math.min(...refus.map((x) => x.t))).toBeLessThan(doh?.t ?? 0); // ordre : les refus précèdent la requête chiffrée
    expect(e.some((x) => x.detail.includes('amorcage-b.org'))).toBe(false); // le second domaine n'est pas encore employé
  });

  it('CLI-28 (2)→(3) : port 443 du DNS chiffré coupé en plus : le second domaine d’amorçage sert', () => {
    vider();
    bloquer(`acces.${DOM.A.amorcage}`, `sonde.c.${DOM.A.contenus}`);
    expect(docker(['stop', C.amont]).status).toBe(0); // port 443 des résolveurs inatteignable
    try {
      const { code, sortie } = repli('boutique.bni');
      expect(code).toBe(0);
      expect(sortie).toMatchObject({
        atteint: true,
        etape: 'second_domaine',
        url: 'https://acces.amorcage-b.org/ouvrir/boutique.bni',
      });
      expect(etapes(sortie)).toEqual(['relais_passerelle', 'dns_chiffre_443', 'second_domaine']);
      const e = evenements().filter((x) => x.source === 'passerelle');
      const dernierA = Math.max(...e.filter((x) => x.detail.includes('amorcage-a.net')).map((x) => x.t));
      const premierB = Math.min(...e.filter((x) => x.detail.includes('amorcage-b.org')).map((x) => x.t));
      expect(dernierA).toBeLessThan(premierB);
    } finally {
      docker(['start', C.amont]);
    }
  });

  it('CLI-21 : une adresse de passerelle coupée (port fermé) : la seconde adresse sert, la première est essayée d’abord', () => {
    vider();
    expect(docker(['stop', C.p1]).status).toBe(0);
    try {
      const { code, sortie } = repli('boutique.bni');
      expect(code).toBe(0);
      expect(sortie).toMatchObject({ atteint: true, etape: 'relais_passerelle' });
      const es = sortie['essais'] as { cible: string; succes: boolean }[];
      expect(es[0]?.cible).toContain(IP.p1);
      expect(es[0]?.succes).toBe(false);
      expect(es.at(-1)?.cible).toContain(IP.p2);
      expect(es.at(-1)?.succes).toBe(true);
      expect(
        evenements()
          .filter((x) => x.source === 'passerelle')
          .every((x) => x.detail.startsWith('p2 ')),
      ).toBe(true);
    } finally {
      docker(['start', C.p1]);
    }
  });

  it('CLI-21 CLI-28 : tout bloqué sans fichier hors ligne : échec DIT, aucune promesse de contournement, quatre étapes essayées dans l’ordre', () => {
    vider();
    bloquer(...Object.values(DOM).flatMap((x) => [`acces.${x.amorcage}`, `sonde.c.${x.contenus}`]));
    docker(['stop', C.amont]);
    try {
      const { code, sortie } = repli('boutique.bni');
      expect(code).toBe(1);
      expect(sortie['atteint']).toBe(false);
      expect(String(sortie['erreur'])).toMatch(/distribution hors ligne requise/);
      expect(etapes(sortie)).toEqual([
        'relais_passerelle',
        'dns_chiffre_443',
        'second_domaine',
        'distribution_hors_ligne',
      ]);
    } finally {
      docker(['start', C.amont]);
    }
  });

  it('CLI-03 CLI-28 (4) : fichier d’amorçage SIGNÉ remis hors ligne nommant un troisième domaine : importé après vérification, la chaîne l’atteint en dernier', () => {
    vider();
    // Le domaine d'amorçage C partage le domaine de contenus de secours B (seuls deux rôles de contenus sont publiés).
    bloquer(`acces.${DOM.A.amorcage}`, `sonde.c.${DOM.A.contenus}`, `acces.${DOM.B.amorcage}`);
    docker(['stop', C.amont]);
    try {
      // Fichier de distribution : celui que le serveur publie (/amorcage.json), signé par la clé de confiance de l'appareil.
      const dossier = join(ech, 'remise');
      mkdirSync(dossier, { recursive: true });
      const doc = {
        version: 1,
        serie: 3,
        domaines: [
          { role: 'amorcage', domaine: DOM.A.amorcage, bureau: DOM.A.bureau, etat: 'actif' },
          { role: 'amorcage', domaine: DOM.B.amorcage, bureau: DOM.B.bureau, etat: 'actif' },
          { role: 'amorcage', domaine: DOM.C.amorcage, bureau: DOM.C.bureau, etat: 'actif' },
          { role: 'contenus', domaine: DOM.A.contenus, bureau: DOM.A.bureau, etat: 'actif' },
          { role: 'contenus_secours', domaine: DOM.B.contenus, bureau: DOM.B.bureau, etat: 'actif' },
        ],
      };
      writeFileSync(join(dossier, 'amorcage.json'), JSON.stringify(doc));
      expect(
        lancer(signer, ['signer', '-fichier', join(dossier, 'amorcage.json'), '-cle', join(ech, 'cle.pem')]).status,
      ).toBe(0);
      chmodSync(dossier, 0o755);
      const imp = poste(
        '/outils/souverain-agent importer -dossier /echange/remise -conf /echange/conf -donnees /tmp/donnees',
      );
      expect(imp.status, imp.stderr).toBe(0);
      const { code, sortie } = repli('boutique.bni');
      expect(code, JSON.stringify(sortie)).toBe(0);
      expect(sortie['etape']).toBe('distribution_hors_ligne');
      expect(String(sortie['url'])).toMatch(/^https:\/\/acces\.amorcage-c\.info\/ouvrir\/boutique\.bni$/);
      expect(etapes(sortie)).toEqual([
        'relais_passerelle',
        'dns_chiffre_443',
        'second_domaine',
        'distribution_hors_ligne',
      ]);
      const e = evenements().filter((x) => x.source === 'passerelle');
      const dernierB = Math.max(...e.filter((x) => x.detail.includes('amorcage-b.org')).map((x) => x.t));
      const premierC = Math.min(...e.filter((x) => x.detail.includes('amorcage-c.info')).map((x) => x.t));
      expect(dernierB).toBeLessThan(premierC);
    } finally {
      docker(['start', C.amont]);
    }
  });

  it('CLI-03 : un fichier d’amorçage remis hors ligne et signé par une AUTRE clé est refusé, rien n’est copié', () => {
    const dossier = join(ech, 'remise-fausse');
    mkdirSync(dossier, { recursive: true });
    writeFileSync(
      join(dossier, 'amorcage.json'),
      JSON.stringify({
        version: 1,
        serie: 9,
        domaines: [{ role: 'amorcage', domaine: 'pirate.example.net', bureau: 'X', etat: 'actif' }],
      }),
    );
    const autre = join(ech, 'autre');
    expect(lancer(signer, ['cle-essai', '-essai', '-sortie', autre]).status).toBe(0);
    expect(lancer(signer, ['signer', '-fichier', join(dossier, 'amorcage.json'), '-cle', `${autre}.pem`]).status).toBe(
      0,
    );
    chmodSync(dossier, 0o755);
    const imp = poste(
      '/outils/souverain-agent importer -dossier /echange/remise-fausse -conf /echange/conf -donnees /tmp/donnees2',
    );
    expect(imp.status).not.toBe(0);
    expect(poste('ls /tmp/donnees2/hors-ligne 2>&1').stdout).toMatch(/No such file/);
  });

  it('CLI-06 : un nom hors des extensions de la configuration ne déclenche AUCUNE connexion', () => {
    vider();
    const r = poste(
      'SSL_CERT_FILE=/echange/bundle.pem /outils/souverain-agent repli -json -conf /echange/conf -donnees /tmp/donnees www.exemple.com',
    );
    expect(r.status).not.toBe(0);
    expect(evenements()).toEqual([]);
  });
});

describe('CLI-19 INV-03 : aucune installation sans consentement visible, dans un conteneur Linux réel', () => {
  const etat = (nom: string): string => {
    const r = poste(`python3 /echange/etat.py /echange/etat-${nom}.txt`);
    expect(r.status, r.stderr).toBe(0);
    return lire(`etat-${nom}.txt`);
  };

  it('CLI-19 : « activer -silencieux » sans décision signée de l’organisation est refusé ; l’état de l’appareil est identique', () => {
    const avant = etat('avant');
    expect(avant.split('\n').length).toBeGreaterThan(1000);
    const r = poste('/outils/souverain-agent activer -silencieux -conf /echange/conf -donnees /tmp/donnees');
    expect(r.status).not.toBe(0);
    expect(r.stderr).toMatch(/CLI-19/);
    const r2 = poste('/outils/souverain-agent activer -silencieux -oui -conf /echange/conf -donnees /tmp/donnees');
    expect(r2.status).not.toBe(0);
    expect(etat('apres-silencieux')).toBe(avant);
  });

  it('CLI-19 : sans réponse visible (entrée fermée) ou par « non », l’activation ne se fait pas ; état identique', () => {
    const avant = etat('avant2');
    for (const entree of ['', 'echo n |', 'echo peut-etre |']) {
      const r = poste(
        `${entree} /outils/souverain-agent activer -conf /echange/conf -donnees /tmp/donnees ${entree === '' ? '</dev/null' : ''}`,
      );
      expect(r.status, entree).not.toBe(0);
      expect(r.stderr).toMatch(/activation refusée/);
    }
    expect(etat('apres-refus')).toBe(avant);
    expect(poste('/outils/souverain-agent statut -json -conf /echange/conf -donnees /tmp/donnees').stdout).toMatch(
      /"active":false/,
    );
  });

  it('CLI-19 CLI-26 : une décision d’organisation fabriquée (signée par une autre clé) n’ouvre pas l’activation silencieuse ; état identique', () => {
    const avant = etat('avant3');
    const doc = '{"version":1,"organisation":"Pirate","emis":"2026-12-29T00:00:00Z","consentement_organisation":true}';
    writeFileSync(join(ech, 'conf/administre.json'), doc);
    expect(
      lancer(signer, ['signer', '-fichier', join(ech, 'conf/administre.json'), '-cle', `${join(ech, 'autre')}.pem`])
        .status,
    ).toBe(0);
    const r = poste('/outils/souverain-agent activer -silencieux -conf /echange/conf -donnees /tmp/donnees');
    expect(r.status).not.toBe(0);
    expect(r.stderr).toMatch(/CLI-19/);
    expect(etat('apres-fausse')).toBe(avant);
    expect(poste('/outils/souverain-agent statut -json -conf /echange/conf -donnees /tmp/donnees').stdout).toMatch(
      /invalide/,
    );
  });
});

describe('ENG-07 : le banc est bien celui du dépôt', () => {
  it('le module du client et le script de construction existent', () => {
    expect(existsSync(join(MODULE, 'paquets/construire.sh'))).toBe(true);
  });
});
