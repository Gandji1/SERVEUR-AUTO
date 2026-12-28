/**
 * T3-11 — TST-33 / OBS-08 / AUT-13 / ENG-13 : reconstruction d'une machine VIERGE (conteneur neuf, système de fichiers en lecture
 * seule) à partir d'un lot signé et d'une copie déconnectée de la sauvegarde, dans un conteneur SANS RÉSEAU (`--network none`).
 * restic RÉEL (celui du lot), cosign RÉEL, Docker réel. Clés d'essai générées ici (ENG-10).
 * NON VÉRIFIÉ (ENG-07, jamais simulé) : machines physiques vierges, PXE, installation du système, temps ≤ 24 h sur du matériel.
 * Le banc conteneur prouve la logique (signature avant écriture, aucun accès réseau, restauration contrôlée), pas le matériel.
 */
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createHash, randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  COSIGN,
  def,
  utilisateur,
  OUTIL,
  fabriquer,
  genererCles,
  lancer,
  muter,
  octetAltere,
  sourceLot,
  temp,
} from '../infra/outils/lot-essai.js';

const IMAGE_PYTHON = 'mirror.gcr.io/library/python:3.13-slim';
const IMAGE_RESTIC = 'mirror.gcr.io/restic/restic:latest';

let base: string;
let cles: { privee: string; publique: string };
let restic: string;
let depot: string;
let mdp: string;
let compteur = 0;
const chemins = new Map<string, string>(); // dépôt → chemin sauvegardé dans l'instantané

const sh = (cmd: string, args: string[], env: Record<string, string> = {}) =>
  spawnSync(cmd, args, { encoding: 'utf8', env: { PATH: '/usr/local/bin:/usr/bin:/bin', HOME: base, ...env } });

/** Lance reconstruire.py (éventuellement muté) dans un conteneur neuf. `reseau` : 'none' (banc) ou 'bridge' (preuve du garde). */
function reconstruire(o: {
  lot: string;
  outil?: string;
  reseau?: string;
  depotChemin?: string;
  extra?: string[];
  nom: string;
  chemin?: string;
}) {
  const travail = join(base, `banc-${o.nom}-${String(++compteur)}`);
  mkdirSync(travail, { recursive: true });
  chmodSync(travail, 0o777);
  const r = sh('docker', [
    'run',
    '--rm',
    '--name',
    `h20-${o.nom}-${String(compteur)}-${String(process.pid)}`,
    '--network',
    o.reseau ?? 'none',
    '--read-only',
    '--tmpfs',
    '/tmp',
    '--user',
    utilisateur(),
    '-v',
    `${o.outil ?? OUTIL}:/opt/reconstruction:ro`,
    '-v',
    `${o.lot}:/lot:ro`,
    '-v',
    `${COSIGN}:/usr/local/bin/cosign:ro`,
    '-v',
    `${cles.publique}:/cle.pub:ro`,
    '-v',
    `${o.depotChemin ?? depot}:/depot:ro`,
    '-v',
    `${mdp}:/mdp:ro`,
    '-v',
    `${travail}:/banc`,
    '-e',
    'SOUVERAIN_COSIGN=/usr/local/bin/cosign',
    '-e',
    'PYTHONDONTWRITEBYTECODE=1',
    IMAGE_PYTHON,
    'python3',
    '-I',
    '/opt/reconstruction/reconstruire.py',
    '--lot',
    '/lot',
    '--cle',
    '/cle.pub',
    '--racine',
    '/banc/racine',
    '--etat',
    '/banc/etat',
    '--depot',
    '/depot',
    '--mot-de-passe-fichier',
    '/mdp',
    '--cible',
    '/banc/donnees',
    '--chemin-sauvegarde',
    o.chemin ?? def(chemins.get(o.depotChemin ?? depot)),
    '--rapport',
    '/banc/rapport.json',
    ...(o.extra ?? []),
  ]);
  const rapportChemin = join(travail, 'rapport.json');
  const rapport = existsSync(rapportChemin)
    ? (JSON.parse(readFileSync(rapportChemin, 'utf8')) as Record<string, unknown>)
    : null;
  return { code: r.status ?? -1, rapport, travail, stderr: r.stderr };
}

function lotAvecRestic(nom: string, sequence = 1, mutateur?: (src: string) => void): string {
  const src = sourceLot(join(base, `src-${nom}`), `rec-${nom}`);
  mkdirSync(join(src, 'outils'), { recursive: true });
  copyFileSync(restic, join(src, 'outils/restic'));
  chmodSync(join(src, 'outils/restic'), 0o755);
  mutateur?.(src);
  const sortie = join(base, `lot-${nom}`);
  const r = fabriquer(OUTIL, src, sortie, cles.privee, { sequence, domaines: 'd1,d2' });
  expect(r.code, JSON.stringify(r.sortie)).toBe(0);
  return sortie;
}

/** Dépôt restic avec des données et leur liste de contrôle (sha256sum), via le restic extrait. */
function creerDepot(nom: string, corrompreListe = false): string {
  const donnees = join(base, `donnees-${nom}`);
  mkdirSync(join(donnees, 'pg'), { recursive: true });
  const lignes: string[] = [];
  for (const [rel, taille] of [
    ['pg/base.dump', 300_000],
    ['pg/wal.bin', 70_000],
    ['config.yaml', 800],
  ] as const) {
    const b = randomBytes(taille);
    writeFileSync(join(donnees, rel), b);
    lignes.push(`${createHash('sha256').update(b).digest('hex')}  ${rel}`);
  }
  if (corrompreListe) lignes[0] = '0'.repeat(64) + def(lignes[0]).slice(64);
  writeFileSync(join(donnees, 'SHA256SUMS'), lignes.join('\n') + '\n');
  const d = join(base, `depot-${nom}`);
  const env = { RESTIC_REPOSITORY: d, RESTIC_PASSWORD_FILE: mdp, RESTIC_CACHE_DIR: join(base, 'cache-restic') };
  expect(sh(restic, ['init', '--quiet'], env).status).toBe(0);
  expect(sh(restic, ['backup', '--quiet', donnees + '/.'], env).status, 'backup').toBe(0);
  chemins.set(d, donnees);
  return d;
}

beforeAll(() => {
  expect(sh('docker', ['info']).status, 'Docker requis (bash infra/dev/docker.sh)').toBe(0);
  base = temp('banc');
  chmodSync(base, 0o755);
  cles = genererCles(join(base, 'cles'));
  mdp = join(base, 'mdp');
  writeFileSync(mdp, "mot de passe de sauvegarde d'essai\n");
  // restic : extrait de l'image (c'est CE binaire que le lot embarque) ; aucun accès réseau requis ensuite.
  const nom = `h20-extraire-restic-${String(process.pid)}`;
  expect(sh('docker', ['create', '--name', nom, IMAGE_RESTIC]).status).toBe(0);
  restic = join(base, 'restic');
  const cp = sh('docker', ['cp', `${nom}:/usr/bin/restic`, restic]);
  sh('docker', ['rm', '-f', nom]);
  expect(cp.status).toBe(0);
  chmodSync(restic, 0o755);
  depot = creerDepot('ok');
}, 300_000);
afterAll(() => {
  rmSync(base, { recursive: true, force: true });
});

describe('TST-33 / OBS-08 / AUT-13 : reconstruction sur machine vierge, réseau coupé', () => {
  it('lot signé + sauvegarde : région restaurée, restic du lot, aucune interface réseau, durée mesurée et sous le budget de 24 h', () => {
    const lot = lotAvecRestic('ok');
    const r = reconstruire({ lot, nom: 'ok' });
    expect(r.stderr).toBe('');
    expect(r.code).toBe(0);
    expect(r.rapport).toMatchObject({
      statut: 'conforme',
      reseau_externe: false,
      interfaces: [],
      machine: 'vierge',
      fichiers_controles: 3,
    });
    const etapes = (def(r.rapport)['etapes'] as { etape: string; secondes: number }[]).map((e) => e.etape);
    expect(etapes).toEqual(['reseau', 'lot', 'sauvegarde', 'controle']);
    expect(def(r.rapport)['duree_secondes']).toBeLessThan(86_400);
    // Le contenu restauré est celui de la sauvegarde ; l'outil restic posé vient du lot (droit d'exécution conservé).
    expect(readdirSync(join(r.travail, 'donnees')).sort()).toEqual(['SHA256SUMS', 'config.yaml', 'pg']);
    expect(existsSync(join(r.travail, 'racine/d1/outils/restic'))).toBe(true);
    expect(existsSync(join(r.travail, 'racine/d2/versions.lock'))).toBe(true);
  }, 240_000);

  it("un lot altéré d'un octet est refusé AVANT toute écriture et avant toute lecture de la sauvegarde", () => {
    const lot = lotAvecRestic('alt');
    octetAltere(join(lot, 'contenu/images/app.tar'));
    const r = reconstruire({ lot, nom: 'alt' });
    expect(r.code).toBe(2);
    expect(r.rapport).toMatchObject({ statut: 'non_conforme', refus: 'EMPREINTE_INVALIDE' });
    expect((def(r.rapport)['etapes'] as { etape: string }[]).map((e) => e.etape)).toEqual(['reseau', 'lot']);
    expect(existsSync(join(r.travail, 'racine'))).toBe(false);
    expect(existsSync(join(r.travail, 'etat'))).toBe(false);
    expect(existsSync(join(r.travail, 'donnees'))).toBe(false);
  }, 120_000);

  it("une sauvegarde altérée (paquet de données) ou dont la liste de contrôle ment n'est jamais déclarée conforme", () => {
    const lot = lotAvecRestic('sauv');
    const ab = join(base, 'depot-corrompu');
    sh('cp', ['-r', depot, ab]);
    const paquets = sh('find', [join(ab, 'data'), '-type', 'f'])
      .stdout.trim()
      .split('\n');
    const paquet = def(paquets[0]);
    chmodSync(paquet, 0o644);
    octetAltere(paquet);
    chemins.set(ab, def(chemins.get(depot)));
    const a = reconstruire({ lot, nom: 'corrompu', depotChemin: ab });
    expect(a.code).toBe(2);
    expect(a.rapport).toMatchObject({ statut: 'non_conforme', refus: 'SAUVEGARDE_ILLISIBLE' });
    const menteur = creerDepot('menteur', true);
    const b = reconstruire({ lot, nom: 'menteur', depotChemin: menteur });
    expect(b.rapport).toMatchObject({ statut: 'non_conforme', refus: 'DONNEES_NON_CONFORMES' });
  }, 240_000);

  it('rejeu : relancer la reconstruction sur la même racine ne change rien ; un lot plus ancien est refusé', () => {
    const lot2 = lotAvecRestic('rej2', 2);
    const lot1 = lotAvecRestic('rej1', 1);
    const travail = join(base, 'banc-rejeu');
    mkdirSync(travail, { recursive: true });
    chmodSync(travail, 0o777);
    const cmd = (lot: string) => {
      const r = sh('docker', [
        'run',
        '--rm',
        '--network',
        'none',
        '--read-only',
        '--tmpfs',
        '/tmp',
        '--user',
        utilisateur(),
        '-v',
        `${OUTIL}:/opt/reconstruction:ro`,
        '-v',
        `${lot}:/lot:ro`,
        '-v',
        `${COSIGN}:/usr/local/bin/cosign:ro`,
        '-v',
        `${cles.publique}:/cle.pub:ro`,
        '-v',
        `${depot}:/depot:ro`,
        '-v',
        `${mdp}:/mdp:ro`,
        '-v',
        `${travail}:/banc`,
        '-e',
        'SOUVERAIN_COSIGN=/usr/local/bin/cosign',
        IMAGE_PYTHON,
        'python3',
        '-I',
        '/opt/reconstruction/reconstruire.py',
        '--lot',
        '/lot',
        '--cle',
        '/cle.pub',
        '--racine',
        '/banc/racine',
        '--etat',
        '/banc/etat',
        '--depot',
        '/depot',
        '--mot-de-passe-fichier',
        '/mdp',
        '--cible',
        '/banc/donnees',
        '--chemin-sauvegarde',
        def(chemins.get(depot)),
        '--rapport',
        '/banc/rapport.json',
      ]);
      return {
        code: r.status,
        rapport: JSON.parse(readFileSync(join(travail, 'rapport.json'), 'utf8')) as Record<string, unknown>,
      };
    };
    expect(cmd(lot2).code).toBe(0);
    const ref = readFileSync(join(travail, 'racine/d1/versions.lock'), 'utf8');
    const meme = cmd(lot2);
    expect(meme.code).toBe(0);
    expect(meme.rapport['domaines']).toEqual([
      { domaine: 'd1', statut: 'deja_applique' },
      { domaine: 'd2', statut: 'deja_applique' },
    ]);
    const ancien = cmd(lot1);
    expect([ancien.code, ancien.rapport['refus']]).toEqual([2, 'LOT_ANCIEN']);
    expect(readFileSync(join(travail, 'racine/d1/versions.lock'), 'utf8')).toBe(ref);
  }, 300_000);
});

describe("OBS-08 : le réseau externe n'est jamais sollicité — et c'est démontré, pas supposé", () => {
  it('avec un réseau (pont Docker) la reconstruction REFUSE : interface active et route par défaut', () => {
    const lot = lotAvecRestic('pont');
    const r = reconstruire({ lot, nom: 'pont', reseau: 'bridge' });
    expect(r.code).toBe(2);
    expect(r.rapport).toMatchObject({ statut: 'non_conforme', refus: 'RESEAU_PRESENT', reseau_externe: true });
    expect(existsSync(join(r.travail, 'racine'))).toBe(false);
    const interne = reconstruire({ lot, nom: 'pont-interne', reseau: 'bridge', extra: ['--autoriser-reseau-interne'] });
    expect(interne.rapport).toMatchObject({ refus: 'ROUTE_PAR_DEFAUT' });
  }, 240_000);

  it("mutation : sans le garde réseau, la reconstruction « réussit » avec un réseau — mais le rapport dit reseau_externe=true et le banc ne l'atteste pas", () => {
    const mut = muter('reconstruire.py', 'if not n.autoriser_reseau_interne and (actives or defaut):', 'if False:');
    const lot = lotAvecRestic('pont-mut');
    const r = reconstruire({ lot, nom: 'pont-mut', reseau: 'bridge', outil: mut });
    expect(r.rapport).toMatchObject({ statut: 'conforme', reseau_externe: true });
    const att = lancer(OUTIL, 'lot.py', [
      'attester-banc',
      '--lot',
      lot,
      '--cle',
      cles.publique,
      '--cle-privee',
      cles.privee,
      '--rapport',
      join(r.travail, 'rapport.json'),
    ]);
    expect(att.refus).toBe('BANC_NON_PASSE');
  }, 240_000);

  it('mutation : un programme qui tente une connexion externe échoue sous --network none (aucune réponse, plus de rapport conforme)', () => {
    const mut = muter(
      'reconstruire.py',
      "        etape(rapport, 'reseau', reseau)\n",
      "        etape(rapport, 'reseau', reseau)\n        import urllib.request\n        urllib.request.urlopen('http://192.0.2.1/', timeout=3)\n",
    );
    const r = reconstruire({ lot: lotAvecRestic('url-mut'), nom: 'url-mut', outil: mut });
    expect(r.code).not.toBe(0);
    expect(r.stderr).toMatch(/URLError|Network is unreachable|urlopen/);
    expect(r.rapport).toBeNull();
  }, 120_000);
});

describe('TST-33 : budget de 24 h appliqué au temps mesuré', () => {
  it('un budget dépassé rend la reconstruction non conforme ; sans la garde elle serait déclarée conforme', () => {
    const lot = lotAvecRestic('budget');
    const r = reconstruire({ lot, nom: 'budget', extra: ['--budget-secondes', '0'] });
    expect(r.rapport).toMatchObject({ statut: 'non_conforme', refus: 'BUDGET_DEPASSE' });
    const mut = muter('reconstruire.py', "if rapport['duree_secondes'] > n.budget_secondes:", 'if False:');
    const m = reconstruire({ lot, nom: 'budget-mut', extra: ['--budget-secondes', '0'], outil: mut });
    expect(m.rapport).toMatchObject({ statut: 'conforme' });
  }, 240_000);
});

describe("ENG-13 : la chaîne de construction ne publie un lot qu'après le banc vierge sans réseau", () => {
  const chaine = (nom: string, depotChemin: string) => {
    const src = sourceLot(join(base, `src-chaine-${nom}`), `chaine-${nom}`);
    mkdirSync(join(src, 'outils'), { recursive: true });
    copyFileSync(restic, join(src, 'outils/restic'));
    chmodSync(join(src, 'outils/restic'), 0o755);
    const sortie = join(base, `lot-chaine-${nom}`);
    const r = sh(
      'bash',
      [
        join(OUTIL, 'produire-lot.sh'),
        src,
        sortie,
        '2.1.0',
        '7',
        'd1,d2',
        cles.privee,
        cles.publique,
        depotChemin,
        mdp,
      ],
      { SOUVERAIN_COSIGN: COSIGN, COSIGN_PASSWORD: '', SOUVERAIN_CHEMIN_SAUVEGARDE: def(chemins.get(depotChemin)) },
    );
    return { r, sortie };
  };

  it('banc passé : lot fabriqué, signé, attesté et publiable ; banc raté (sauvegarde fausse) : aucune attestation, lot non publiable', () => {
    const ok = chaine('ok', depot);
    expect(ok.r.status, ok.r.stderr).toBe(0);
    expect(existsSync(join(ok.sortie, 'banc.json'))).toBe(true);
    const att = JSON.parse(readFileSync(join(ok.sortie, 'banc.json'), 'utf8')) as Record<string, unknown>;
    expect(att).toMatchObject({ sequence: 7, banc: 'conteneur-sans-reseau' });
    expect(
      lancer(OUTIL, 'lot.py', ['verifier', '--lot', ok.sortie, '--cle', cles.publique, '--exiger-banc']).code,
    ).toBe(0);
    const ko = chaine('ko', creerDepot('chaine-ko', true));
    expect(ko.r.status).not.toBe(0);
    expect(existsSync(join(ko.sortie, 'banc.json'))).toBe(false);
    expect(
      lancer(OUTIL, 'lot.py', ['verifier', '--lot', ko.sortie, '--cle', cles.publique, '--exiger-banc']).refus,
    ).toBe('BANC_NON_PASSE');
  }, 480_000);
});
