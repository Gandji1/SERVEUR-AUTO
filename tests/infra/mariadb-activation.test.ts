/**
 * DAT-06 — MariaDB « activée seulement si un modèle le demande » : décision pure sur les manifestes, et lecture
 * des tailles de supervision (DAT-04). Le comportement sur une vraie grappe Galera est dans tests/grappe/mariadb.test.ts.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { basesAuDessusDeLimite, mariadbDemandee } from '../../apps/api/src/domaine/bases-mariadb.js';

const m = (engine?: string) => ({ spec: { services: engine === undefined ? {} : { database: { engine } } } });

describe('DAT-06 — activation de MariaDB par les modèles', () => {
  it('DAT-06 : aucune grappe MariaDB sans manifeste qui la demande', () => {
    expect(mariadbDemandee([])).toBe(false);
    expect(mariadbDemandee([m(), m('postgresql'), m('sqlite')])).toBe(false);
  });
  it('DAT-06 : un seul manifeste demandant mariadb l’active', () => {
    expect(mariadbDemandee([m('postgresql'), m('mariadb')])).toBe(true);
  });
  it('DAT-06 et DAT-04 : les bases au-dessus de leur taille déclarée sont signalées, pas celles au-dessous ni à la limite', () => {
    const mo = 1024 * 1024;
    const sortie = `a\t1\t${String(2 * mo)}\nb\t1\t${String(mo)}\nc\t5\t${String(mo)}\n`;
    expect(basesAuDessusDeLimite(sortie)).toEqual([{ base: 'a', octets: 2 * mo, limiteOctets: mo }]);
    expect(basesAuDessusDeLimite('')).toEqual([]);
  });
});

describe('DAT-06 — branchement : l’installation de l’opérateur MariaDB ne s’exécute que si un manifeste la demande', () => {
  const R = new URL('../../', import.meta.url).pathname;
  const dossier = mkdtempSync(join(tmpdir(), 'mariadb-activation-'));
  afterAll(() => {
    rmSync(dossier, { recursive: true, force: true });
  });
  const manifeste = (nom: string, engine?: string): string => {
    const f = join(dossier, `${nom}.yaml`);
    writeFileSync(
      f,
      `apiVersion: souverain/v1\nkind: Application\nmetadata: { name: ${nom} }\nspec:\n  services:${
        engine === undefined ? ' {}' : `\n    database: { engine: ${engine}, quota: 1Gi }`
      }\n`,
    );
    return f;
  };
  // Un « docker » factice consigne chaque appel : l'installation réelle passe par lui (kubectl, import d'images).
  const bin = join(dossier, 'bin');
  const journal = join(dossier, 'docker.log');
  mkdirSync(bin);
  // Il répond une adresse aux lectures de points de terminaison (sinon le script attend le webhook 2 minutes).
  writeFileSync(
    join(bin, 'docker'),
    `#!/bin/sh\necho "$@" >> '${journal}'\ncase "$*" in *endpoints*) echo 10.0.0.1;; esac\nexit 0\n`,
    { mode: 0o755 },
  );
  const simuler = (...manifestes: string[]): { code: number; sortie: string; appels: string } => {
    rmSync(journal, { force: true });
    const r = spawnSync(join(R, 'infra/platform/mariadb/simulation.sh'), ['installer-si-demande', ...manifestes], {
      encoding: 'utf8',
      env: { ...process.env, PATH: `${bin}:${process.env['PATH'] ?? ''}` },
    });
    return {
      code: r.status ?? -1,
      sortie: `${r.stdout}${r.stderr}`,
      appels: existsSync(journal) ? readFileSync(journal, 'utf8') : '',
    };
  };

  it('DAT-06 : la décision du script est celle de mariadbDemandee — exit 10 sans demande, 0 avec, 2 si le manifeste est illisible', () => {
    const decider = (...f: string[]) =>
      spawnSync('node', [join(R, 'infra/platform/mariadb/decider.mjs'), ...f], { encoding: 'utf8' });
    expect(decider(manifeste('a'), manifeste('b', 'postgresql')).status).toBe(10);
    expect(decider(manifeste('c', 'sqlite'), manifeste('d', 'mariadb')).status).toBe(0);
    const casse = join(dossier, 'casse.yaml');
    writeFileSync(casse, 'spec: [');
    expect(decider(casse).status).toBe(2);
    expect(decider(join(dossier, 'absent.yaml')).status).toBe(2);
    expect(decider().status).toBe(2);
  });

  it('DAT-06 : sans manifeste qui la demande, simulation.sh installer-si-demande ne touche pas la grappe (aucun appel docker)', () => {
    const r = simuler(manifeste('e'), manifeste('f', 'postgresql'));
    expect(r.code, r.sortie).toBe(0);
    expect(r.sortie).toContain('MariaDB non demandée : opérateur non installé');
    expect(r.appels).toBe('');
  });

  it('DAT-06 : un manifeste demandant mariadb déclenche l’installation de l’opérateur (appels kubectl)', () => {
    const r = simuler(manifeste('g'), manifeste('h', 'mariadb'));
    expect(r.sortie).toContain('MariaDB demandée');
    expect(r.sortie).not.toContain('non installé');
    expect(r.appels).toMatch(/kubectl/);
  });

  it('DAT-06 : un manifeste illisible n’installe rien et échoue bruyamment', () => {
    const casse = join(dossier, 'casse2.yaml');
    writeFileSync(casse, 'spec: [');
    const r = simuler(casse);
    expect(r.code).toBe(2);
    expect(r.appels).toBe('');
  });
});
