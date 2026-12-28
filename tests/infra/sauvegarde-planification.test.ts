/**
 * T3-04 — BAK-05 : les instantanés ZFS horaires, leur purge à 35 jours et la purge du dépôt restic (86 jours depuis
 * l'arrivée) sont PLANIFIÉS (minuteries systemd livrées avec les scripts). Les unités sont vérifiées par systemd-analyze ;
 * les arguments des services sont rejoués contre les scripts livrés (zfs-instantanes.sh --dry-run, purge_restic.py --help).
 * NON VÉRIFIÉ : l'exécution par un systemd réel sur le site de sauvegarde, ZFS réel (ENG-07), site physique.
 */
import { spawnSync } from 'node:child_process';
import { readFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const BAK = join(new URL('../../', import.meta.url).pathname, 'infra/backup');
const unite = (nom: string): string => readFileSync(join(BAK, nom), 'utf8');
const valeurs = (u: string, cle: string): string[] =>
  u
    .split('\n')
    .filter((l) => !l.startsWith('#'))
    .map((l) => /^([A-Za-z]+)=(.*)$/.exec(l))
    .filter((m): m is RegExpExecArray => m !== null && m[1] === cle)
    .map((m) => m[2] ?? '');
const instants = (calendrier: string, n: number): Date[] => {
  const r = spawnSync('systemd-analyze', ['calendar', `--iterations=${String(n)}`, calendrier], { encoding: 'utf8' });
  expect(r.status, r.stderr).toBe(0);
  return [
    ...r.stdout.matchAll(/(?:Next elapse|Iteration #\d+): \w{3} (\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2}) UTC/g),
  ].map((m) => new Date(`${m[1] ?? ''}T${m[2] ?? ''}Z`));
};

const UNITES = [
  { nom: 'zfs-instantanes-creer', compte: 'sauv-instantanes', pas: 3_600_000, mode: 'creer' },
  { nom: 'zfs-instantanes-purger', compte: 'sauv-purge', pas: 86_400_000, mode: 'purger' },
  { nom: 'purge-restic', compte: 'sauv-purge', pas: 86_400_000, mode: undefined },
] as const;

describe('BAK-05 — planification des instantanés ZFS et des purges du site de sauvegarde', () => {
  for (const u of UNITES) {
    const timer = unite(`${u.nom}.timer`);
    const service = unite(`${u.nom}.service`);

    it(`BAK-05 : ${u.nom} — la minuterie est ${u.pas === 3_600_000 ? 'horaire' : 'quotidienne'}, rattrapée si manquée, et vise son service`, () => {
      expect(valeurs(timer, 'Persistent')).toEqual(['true']);
      expect(valeurs(timer, 'Unit')).toEqual([`${u.nom}.service`]);
      expect(valeurs(timer, 'WantedBy')).toEqual(['timers.target']);
      const cal = valeurs(timer, 'OnCalendar');
      expect(cal).toHaveLength(1);
      const t = instants(cal[0] ?? '', 6);
      expect(t).toHaveLength(6);
      for (let i = 1; i < t.length; i++)
        expect((t[i]?.getTime() ?? 0) - (t[i - 1]?.getTime() ?? 0), `échéance ${String(i)}`).toBe(u.pas);
    });

    it(`BAK-05 : ${u.nom} — le service est un one-shot sous le compte délégué, sans élévation, sans valeur par défaut`, () => {
      expect(valeurs(service, 'Type')).toEqual(['oneshot']);
      expect(valeurs(service, 'User')).toEqual([u.compte]);
      expect(valeurs(service, 'NoNewPrivileges')).toEqual(['yes']);
      // Fichier obligatoire (pas de préfixe « - ») : absent, le service échoue au lieu de viser un jeu de données par défaut.
      expect(valeurs(service, 'EnvironmentFile')).toEqual(['/etc/souverain/sauvegarde-site.env']);
      expect(valeurs(service, 'ExecStart')).toHaveLength(1);
    });
  }

  it('BAK-05 : les comptes des services sont ceux que zfs-delegation.sh autorise (créer : snapshot/hold ; purger : release/destroy)', () => {
    const deleg = readFileSync(join(BAK, 'zfs-delegation.sh'), 'utf8');
    expect(deleg).toMatch(/allow -u sauv-instantanes snapshot,hold/);
    expect(deleg).toMatch(/allow -u sauv-purge release,destroy/);
  });

  it('BAK-05 : les services appellent zfs-instantanes.sh avec le mode et les jeux de données du fichier d’environnement ; le script accepte ces arguments', () => {
    const script = join(BAK, 'zfs-instantanes.sh');
    expect(statSync(script).mode & 0o111).not.toBe(0);
    for (const u of UNITES.filter((x) => x.mode !== undefined)) {
      const exec = valeurs(unite(`${u.nom}.service`), 'ExecStart')[0] ?? '';
      expect(exec).toBe(`/usr/local/lib/souverain/backup/zfs-instantanes.sh ${u.mode ?? ''} $SOUVERAIN_ZFS_DATASETS`);
      const r = spawnSync(script, [u.mode ?? '', '--dry-run', 'pool/a', 'pool/b'], { encoding: 'utf8' });
      expect(r.status, r.stderr).toBe(0);
      expect(r.stdout).toContain(u.mode === 'creer' ? 'zfs hold souverain-35j pool/a@h-' : 'pool/b');
    }
    // Sans jeu de données (variable vide), le script refuse : le service échoue, il n'invente rien.
    expect(spawnSync(script, ['creer'], { encoding: 'utf8' }).status).toBe(2);
  });

  it('BAK-05 : purge-restic.service appelle purge_restic.py avec ses options réelles et la rétention de 86 jours depuis l’arrivée', () => {
    const exec = valeurs(unite('purge-restic.service'), 'ExecStart')[0] ?? '';
    expect(exec).toBe(
      '/usr/bin/python3 -I /usr/local/lib/souverain/backup/purge_restic.py --depot ${SOUVERAIN_RESTIC_DEPOT} --retention-jours 86',
    );
    const script = join(BAK, 'purge_restic.py');
    expect(statSync(script).mode & 0o111).not.toBe(0);
    const aide = spawnSync('python3', ['-I', script, '--help'], { encoding: 'utf8', cwd: tmpdir() });
    expect(aide.status, aide.stderr).toBe(0);
    for (const option of ['--depot', '--retention-jours']) expect(aide.stdout).toContain(option);
    // Sans --depot ni --retention-jours, la purge refuse (jamais de dépôt ni de durée par défaut).
    expect(spawnSync('python3', ['-I', script], { encoding: 'utf8', cwd: tmpdir() }).status).toBe(2);
  });

  it('BAK-05 : systemd-analyze accepte les six unités (seuls les scripts, absents de cette machine, sont signalés)', () => {
    const fichiers = UNITES.flatMap((u) => [join(BAK, `${u.nom}.service`), join(BAK, `${u.nom}.timer`)]);
    const r = spawnSync('systemd-analyze', ['verify', ...fichiers], { encoding: 'utf8', cwd: tmpdir() });
    const autres = `${r.stdout}${r.stderr}`
      .split('\n')
      .filter((l) => l.trim() !== '' && !/is not executable: No such file or directory/.test(l));
    expect(autres).toEqual([]);
  });
});
