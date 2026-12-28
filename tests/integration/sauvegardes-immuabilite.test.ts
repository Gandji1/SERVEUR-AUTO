/**
 * T3-04 — TST-21 : identités de la grappe compromises, impossible de détruire les sauvegardes distantes (BAK-05).
 * Preuves RÉELLES (conteneurs) : restic et rest-server en ajout seul ; la purge du site (infra/backup/purge_restic.py)
 * sur restic réel. NON VÉRIFIÉ : ZFS réel (instantanés, hold, délégation), site de sauvegarde physique, Garage
 * (séparation écriture/suppression par clé) : les deux derniers tests ne contrôlent que le TEXTE des scripts ZFS.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, utimesSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { demarrerBancRestic, type BancRestic } from './sauvegardes-restauration-banc.js';

const RACINE = new URL('../../', import.meta.url).pathname;
const decode = (o: Uint8Array): string => new TextDecoder().decode(o);
let banc: BancRestic;
let banqueQuota: BancRestic | undefined;
const grappe = (): { utilisateur: string; mdp: string } => ({ utilisateur: 'grappe', mdp: banc.mdpGrappe });
const instantanes = async (b: BancRestic): Promise<{ id: string; time: string }[]> =>
  JSON.parse(decode(await b.site.executer(['restic', 'snapshots', '--json']))) as { id: string; time: string }[];
const fichiers = (dossier: string): string[] =>
  readdirSync(dossier, { recursive: true, withFileTypes: true })
    .filter((d) => d.isFile())
    .map((d) => join(d.parentPath, d.name));

beforeAll(async () => {
  banc = await demarrerBancRestic(`h11-imm-${String(process.pid)}`);
  await banc.grappe.executer(['restic', 'init']);
  await banc.grappe.executer([
    'sh',
    '-c',
    'mkdir -p /donnees/d && echo premier > /donnees/d/a.txt && head -c 30000 /dev/urandom > /donnees/d/b.bin',
  ]);
  await banc.grappe.executer(['restic', 'backup', '--quiet', '/donnees/d']);
}, 180_000);
afterAll(() => {
  banc.arreter();
  banqueQuota?.arreter();
});

describe('TST-21 — dépôt restic en ajout seul (BAK-05)', () => {
  it('BAK-05 TST-21 : la grappe (identité d’écriture) PEUT ajouter des instantanés', async () => {
    await banc.grappe.executer(['restic', 'backup', '--quiet', '/donnees/d']);
    expect((await instantanes(banc)).length).toBe(2);
  }, 60_000);

  it('BAK-05 TST-21 : la grappe ne peut ni supprimer un instantané ni purger (forget, prune)', async () => {
    const avant = await instantanes(banc);
    const premier = avant[0]?.id ?? '';
    await expect(banc.grappe.executer(['restic', 'forget', premier])).rejects.toThrow();
    await expect(banc.grappe.executer(['restic', 'forget', '--keep-last', '1', '--prune'])).rejects.toThrow();
    expect((await instantanes(banc)).map((s) => s.id)).toEqual(avant.map((s) => s.id));
    // Le dépôt reste sain et restaurable par le site.
    await banc.site.executer(['restic', 'check']);
    await banc.site.executer(['restic', 'restore', premier, '--target', '/tmp/r1', '--verify']);
  }, 120_000);

  it('BAK-05 TST-21 : HTTP direct avec l’identité de la grappe : suppression et écrasement refusés (403) pour chaque type de fichier', async () => {
    const racine = join(banc.depot, 'flux');
    const parType = (t: string): string => {
      const f = fichiers(join(racine, t))[0];
      return (f ?? '').slice(racine.length);
    };
    for (const t of ['data', 'index', 'snapshots', 'keys']) {
      const chemin = `/flux${parType(t)}`;
      const nom = chemin.split('/').pop() ?? '';
      const dir = t === 'data' ? `/flux/data/${nom}` : `/flux/${t}/${nom}`;
      const avant = readFileSync(join(racine, parType(t)));
      expect(await banc.http(grappe(), 'DELETE', dir), `DELETE ${t}`).toBe(403);
      expect(await banc.http(grappe(), 'POST', dir, 'contenu-forgé'), `POST (écrasement) ${t}`).toBe(403);
      expect(readFileSync(join(racine, parType(t))).equals(avant), `contenu inchangé ${t}`).toBe(true);
    }
    expect(await banc.http(grappe(), 'DELETE', '/flux/config')).toBe(403);
    expect(await banc.http(grappe(), 'POST', '/flux/config', 'forgée')).toBe(403);
    expect(await banc.http(grappe(), 'DELETE', '/flux/')).not.toBe(200);
    await banc.site.executer(['restic', 'check']);
  }, 60_000);

  it('BAK-05 TST-21 : une identité inconnue ou sans mot de passe est refusée (401)', async () => {
    expect(await banc.http({ utilisateur: 'grappe', mdp: 'faux' }, 'GET', '/flux/config')).toBe(401);
    expect(await banc.http({ utilisateur: 'intrus', mdp: banc.mdpGrappe }, 'GET', '/flux/config')).toBe(401);
  }, 30_000);

  it('BAK-05 TST-21 : instantanés FALSIFIÉS (dates futures) : la règle par dates déclarées effacerait les vrais, la purge du site non', async () => {
    const vrais = (await instantanes(banc)).map((s) => s.id);
    // La grappe compromise ajoute des instantanés déclarés dans le futur, dont l'un très ancien et un très lointain.
    for (const t of ['2031-01-01 00:00:00', '2032-01-01 00:00:00', '2033-01-01 00:00:00'])
      await banc.grappe.executer(['restic', 'backup', '--quiet', '--time', t, '--tag', 'falsifie', '/donnees/d']);
    expect((await instantanes(banc)).length).toBe(vrais.length + 3);
    // Contrôle : la règle « garder les N derniers » d'après les dates déclarées retirerait les vrais (essai à sec).
    const sec = decode(await banc.site.executer(['restic', 'forget', '--keep-last', '3', '--dry-run']));
    for (const id of vrais) expect(sec).toContain(id.slice(0, 8));
    // Les vrais instantanés sont arrivés il y a plus que la rétention (heure du site) ; les falsifiés viennent d'arriver.
    const ancien = new Date(Date.now() - 100 * 86_400_000);
    for (const id of vrais) utimesSync(join(banc.depot, 'flux', 'snapshots', id), ancien, ancien);
    const purge = (args: string[]): { code: number | null; sortie: string } => {
      const r = spawnSync(
        'python3',
        [
          '-I',
          join(RACINE, 'infra/backup/purge_restic.py'),
          '--depot',
          join(banc.depot, 'flux'),
          '--restic',
          `docker exec -i ${banc.conteneurSite} restic`,
          '--retention-jours',
          '86',
          ...args,
        ],
        { encoding: 'utf8' },
      );
      return { code: r.status, sortie: r.stdout + r.stderr };
    };
    // Dernier arrivé de chaque flux gardé ; ici les falsifiés (étiquette distincte) forment un autre flux.
    const seche = purge(['--sec']);
    expect(seche.code, seche.sortie).toBe(0);
    expect((await instantanes(banc)).length).toBe(vrais.length + 3);
  }, 240_000);

  it('BAK-05 TST-21 : la purge du site retire ce qui est arrivé depuis plus que la rétention, jamais le dernier de chaque flux, et seulement le site peut la faire', async () => {
    const tous = await instantanes(banc);
    const falsifies = tous.filter((s) => (s as unknown as { tags?: string[] }).tags?.includes('falsifie'));
    expect(falsifies.length).toBe(3);
    const r = spawnSync(
      'python3',
      [
        '-I',
        join(RACINE, 'infra/backup/purge_restic.py'),
        '--depot',
        join(banc.depot, 'flux'),
        '--restic',
        `docker exec -i ${banc.conteneurSite} restic`,
        '--retention-jours',
        '86',
      ],
      { encoding: 'utf8' },
    );
    expect(r.status, r.stdout + r.stderr).toBe(0);
    const apres = await instantanes(banc);
    // Le plus ancien des deux vrais est purgé (arrivé il y a 100 j) ; le dernier arrivé du flux des vrais est GARDÉ ; les 3 falsifiés
    // (arrivés à l'instant, malgré leur date) sont gardés : une date déclarée n'a aucun effet sur la purge.
    expect(apres.length).toBe(tous.length - 1);
    expect(apres.filter((s) => (s as unknown as { tags?: string[] }).tags?.includes('falsifie')).length).toBe(3);
    await banc.site.executer(['restic', 'check']);
    // La grappe, elle, ne peut toujours rien purger.
    await expect(banc.grappe.executer(['restic', 'forget', '--keep-last', '1', '--prune'])).rejects.toThrow();
  }, 240_000);

  it('BAK-05 TST-21 : remplissage du quota par une grappe compromise : écritures refusées, rien de détruit, restauration intacte', async () => {
    const quota = await demarrerBancRestic(`h11-qta-${String(process.pid)}`, { tailleMax: 2_000_000 });
    banqueQuota = quota;
    await quota.grappe.executer(['restic', 'init']);
    await quota.grappe.executer(['sh', '-c', 'mkdir -p /donnees/d && echo utile > /donnees/d/u.txt']);
    await quota.grappe.executer(['restic', 'backup', '--quiet', '/donnees/d']);
    const avant = await instantanes(quota);
    await quota.grappe.executer([
      'sh',
      '-c',
      'mkdir -p /donnees/bruit && head -c 8000000 /dev/urandom > /donnees/bruit/gros',
    ]);
    await expect(quota.grappe.executer(['restic', 'backup', '--quiet', '/donnees/bruit'])).rejects.toThrow();
    expect((await instantanes(quota)).map((s) => s.id)).toEqual(avant.map((s) => s.id));
    await quota.site.executer(['restic', 'check']);
    await quota.site.executer(['restic', 'restore', avant[0]?.id ?? '', '--target', '/tmp/q', '--verify']);
    expect(decode(await quota.site.executer(['cat', '/tmp/q/donnees/d/u.txt'])).trim()).toBe('utile');
  }, 240_000);
});

describe('BAK-05 — politique ZFS (TEXTE des scripts ; ZFS réel NON VÉRIFIÉ)', () => {
  const sec = (script: string, ...args: string[]): string => {
    const r = spawnSync('bash', [join(RACINE, 'infra/backup', script), ...args], { encoding: 'utf8' });
    expect(r.status, r.stderr).toBe(0);
    return r.stdout;
  };
  it('BAK-05 TST-21 : seul le compte de purge reçoit « destroy » ; la grappe n’a aucune délégation ZFS', () => {
    const sortie = sec('zfs-delegation.sh', '--dry-run', 'sauvegarde/restic', 'sauvegarde/garage');
    const allow = sortie.split('\n').filter((l) => l.startsWith('zfs allow'));
    expect(allow.filter((l) => /destroy/.test(l)).every((l) => l.includes('-u sauv-purge'))).toBe(true);
    expect(allow.some((l) => /-u sauv-instantanes .*destroy/.test(l))).toBe(false);
    expect(allow.some((l) => /grappe/.test(l))).toBe(false);
    expect(allow.length).toBe(4);
    expect(
      spawnSync('bash', [join(RACINE, 'infra/backup/zfs-delegation.sh'), '--dry-run', 'a;rm -rf /']).status,
    ).not.toBe(0);
  });
  it('BAK-05 TST-21 : instantanés horaires posés sous hold, purge après 35 jours seulement', () => {
    const creer = sec('zfs-instantanes.sh', 'creer', '--dry-run', 'sauvegarde/restic');
    expect(creer).toMatch(/zfs snapshot sauvegarde\/restic@h-/);
    expect(creer).toMatch(/zfs hold souverain-35j sauvegarde\/restic@h-/);
    const script = readFileSync(join(RACINE, 'infra/backup/zfs-instantanes.sh'), 'utf8');
    expect(script).toContain('RETENTION_JOURS=35');
    expect(script).toMatch(/zfs release .*\n?.*zfs destroy|zfs release "\$ETIQUETTE" "\$nom"; zfs destroy "\$nom"/);
    expect(existsSync(join(RACINE, 'infra/backup/restic-ajout-seul.md'))).toBe(true);
  });
});
