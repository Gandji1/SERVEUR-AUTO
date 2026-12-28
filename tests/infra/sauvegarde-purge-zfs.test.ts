/**
 * T3-04 — BAK-05 : la LOGIQUE de purge de infra/backup/zfs-instantanes.sh s'exécute (pas seulement son texte), avec un
 * faux `zfs` placé en tête du PATH. Le faux reproduit ce que ZFS impose : `release` retire une étiquette de hold,
 * `destroy` est REFUSÉ tant qu'un hold subsiste sur l'instantané. Âges variés, rétention de 35 jours : seuls les
 * instantanés horaires plus vieux que la rétention sont libérés puis détruits ; les autres gardent leur hold.
 * NON VÉRIFIÉ : un ZFS réel (ENG-07) ; seule la logique du script est éprouvée ici.
 */
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const SCRIPT = join(new URL('../../', import.meta.url).pathname, 'infra/backup/zfs-instantanes.sh');
const JOUR = 86_400;
const FAUX_ZFS = `#!/usr/bin/env python3
import json, os, sys
etat = os.environ["FAUX_ZFS_ETAT"]
d = json.load(open(etat))
a = sys.argv[1:]
d["appels"].append(a)
code = 0
if a[:1] == ["list"]:
    ds = a[-1]
    for nom, s in d["snapshots"].items():
        if nom.startswith(ds + "@"):
            print(nom + "\\t" + str(s["creation"]))
elif a[:1] == ["release"]:
    s = d["snapshots"].get(a[2])
    if s is None or a[1] not in s["holds"]:
        sys.stderr.write("no such tag\\n"); code = 1
    else:
        s["holds"].remove(a[1])
elif a[:1] == ["destroy"]:
    s = d["snapshots"].get(a[1])
    if s is None or s["holds"]:
        sys.stderr.write("dataset is busy\\n"); code = 1
    else:
        del d["snapshots"][a[1]]
else:
    sys.stderr.write("commande inattendue\\n"); code = 2
json.dump(d, open(etat, "w"))
sys.exit(code)
`;

let dossier: string;
let etat: string;
const maintenant = Math.floor(Date.now() / 1000);
const snap = (ds: string, nom: string, ageSecondes: number, holds: string[] = ['souverain-35j']) =>
  [`${ds}@${nom}`, { creation: maintenant - ageSecondes, holds }] as const;

function purger(...args: string[]): { status: number | null; stdout: string; stderr: string } {
  const r = spawnSync('bash', [SCRIPT, 'purger', ...args], {
    encoding: 'utf8',
    env: { ...process.env, PATH: `${dossier}:${process.env['PATH'] ?? ''}`, FAUX_ZFS_ETAT: etat },
  });
  return { status: r.status, stdout: r.stdout, stderr: r.stderr };
}
const lire = (): { snapshots: Record<string, { holds: string[] }>; appels: string[][] } =>
  JSON.parse(readFileSync(etat, 'utf8')) as never;
const poser = (snapshots: ReadonlyArray<readonly [string, { creation: number; holds: string[] }]>): void => {
  writeFileSync(etat, JSON.stringify({ snapshots: Object.fromEntries(snapshots), appels: [] }));
};

beforeAll(() => {
  dossier = mkdtempSync(join(tmpdir(), 'h18-zfs-'));
  etat = join(dossier, 'etat.json');
  writeFileSync(join(dossier, 'zfs'), FAUX_ZFS);
  chmodSync(join(dossier, 'zfs'), 0o755);
});
afterAll(() => {
  rmSync(dossier, { recursive: true, force: true });
});

describe('BAK-05 — purge des instantanés ZFS : rétention de 35 jours, hold levé seulement à l’échéance', () => {
  it('BAK-05 : seuls les instantanés horaires plus vieux que 35 jours sont libérés puis détruits ; les plus récents gardent leur hold', () => {
    const ds = 'sauvegarde/restic';
    poser([
      snap(ds, 'h-20260101T000000Z', 90 * JOUR),
      snap(ds, 'h-20260301T000000Z', 35 * JOUR + 3600),
      snap(ds, 'h-20260302T000000Z', 35 * JOUR - 3600),
      snap(ds, 'h-20260401T000000Z', 34 * JOUR),
      snap(ds, 'h-20260501T000000Z', 3600),
      // Pas un instantané horaire du script : jamais touché, même très vieux.
      snap(ds, 'manuel-avant-migration', 200 * JOUR, []),
      // Autre jeu de données : hors de l'argument, jamais touché.
      snap('sauvegarde/garage', 'h-20250101T000000Z', 400 * JOUR),
    ]);
    const r = purger(ds);
    expect(r.status, r.stderr).toBe(0);
    const apres = lire();
    expect(Object.keys(apres.snapshots).sort()).toEqual(
      [
        `${ds}@h-20260302T000000Z`,
        `${ds}@h-20260401T000000Z`,
        `${ds}@h-20260501T000000Z`,
        `${ds}@manuel-avant-migration`,
        'sauvegarde/garage@h-20250101T000000Z',
      ].sort(),
    );
    // Les survivants horaires gardent leur hold : aucun `release` ne les a visés.
    for (const k of ['h-20260302T000000Z', 'h-20260401T000000Z', 'h-20260501T000000Z'])
      expect(apres.snapshots[`${ds}@${k}`]?.holds, k).toEqual(['souverain-35j']);
    const touches = apres.appels.filter((a) => a[0] === 'release' || a[0] === 'destroy').map((a) => a.join(' '));
    expect(touches).toEqual([
      `release souverain-35j ${ds}@h-20260101T000000Z`,
      `destroy ${ds}@h-20260101T000000Z`,
      `release souverain-35j ${ds}@h-20260301T000000Z`,
      `destroy ${ds}@h-20260301T000000Z`,
    ]);
  });

  it('BAK-05 : un instantané plus vieux que 35 jours qui porte un AUTRE hold est libéré du hold de 35 jours mais n’est pas détruit', () => {
    const ds = 'sauvegarde/restic';
    poser([
      snap(ds, 'h-20260101T000000Z', 60 * JOUR, ['souverain-35j', 'obligation-legale']),
      snap(ds, 'h-20260601T000000Z', JOUR),
    ]);
    purger(ds);
    const apres = lire();
    expect(apres.snapshots[`${ds}@h-20260101T000000Z`]?.holds).toEqual(['obligation-legale']);
    expect(apres.snapshots[`${ds}@h-20260601T000000Z`]?.holds).toEqual(['souverain-35j']);
  });

  it('BAK-05 : sans instantané assez vieux, rien n’est ni libéré ni détruit ; un second passage ne change rien (idempotence)', () => {
    const ds = 'sauvegarde/restic';
    poser([snap(ds, 'h-20260401T000000Z', 20 * JOUR), snap(ds, 'h-20260402T000000Z', 1 * JOUR)]);
    expect(purger(ds).status).toBe(0);
    expect(purger(ds).status).toBe(0);
    const apres = lire();
    expect(Object.keys(apres.snapshots)).toHaveLength(2);
    expect(apres.appels.filter((a) => a[0] === 'release' || a[0] === 'destroy')).toEqual([]);
  });

  it('BAK-05 : `--dry-run` n’appelle jamais zfs et un nom de jeu de données invalide est refusé avant tout appel', () => {
    poser([snap('sauvegarde/restic', 'h-20250101T000000Z', 400 * JOUR)]);
    const sec = spawnSync('bash', [SCRIPT, 'purger', '--dry-run', 'sauvegarde/restic'], {
      encoding: 'utf8',
      env: { ...process.env, PATH: `${dossier}:${process.env['PATH'] ?? ''}`, FAUX_ZFS_ETAT: etat },
    });
    expect(sec.status).toBe(0);
    expect(lire().appels).toEqual([]);
    const mauvais = purger('sauvegarde/restic;rm -rf /');
    expect(mauvais.status).toBe(2);
    expect(lire().appels).toEqual([]);
    expect(Object.keys(lire().snapshots)).toHaveLength(1);
  });
});
