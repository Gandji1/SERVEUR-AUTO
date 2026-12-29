/**
 * APP-06, BAK-02, INV-07 — paire (code, base) : sauvegarde avant migration, migration, sonde, retour arrière du code ET de la base,
 * cohérence code/base, reprise après interruption. PostgreSQL réel ; le « monde » (charge et base) est simulé et observable.
 */
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  activerPaire,
  deployerPaire,
  ouvrirPaire,
  paireActive,
  pairesDe,
  type EtapesPaire,
} from '../../apps/api/src/domaine/paire-code-base.js';
import { baseDeTest } from '../integration/base.js';

const H = (c: string): string => `sha256:${c.repeat(64)}`;
let b: Awaited<ReturnType<typeof baseDeTest>>;
beforeAll(async () => {
  b = await baseDeTest();
}, 120_000);
afterAll(async () => {
  await b.fermer();
});
const cible = (): { composant: string } => ({ composant: `essai-${randomBytes(4).toString('hex')}` });

/** Monde simulé : ce que fait chaque étape est journalisé, la base et le code ont un état observable. */
function monde(init: { code: string; schema: string }) {
  const m = {
    code: init.code,
    schema: init.schema,
    journal: [] as string[],
    saine: true,
    migrationOk: true,
    sauvegardeOk: true,
    observe: undefined as string | undefined,
    ecritures: 0,
  };
  const etapes = (v: { code: string; schema: string }): EtapesPaire => ({
    sauvegarder: () => {
      m.journal.push('sauvegarde');
      return m.sauvegardeOk
        ? Promise.resolve({ id: '0192f3a0-0000-7000-8000-000000000001' })
        : Promise.reject(new Error('disque plein'));
    },
    migrer: () => {
      m.journal.push('migration');
      if (!m.migrationOk) return Promise.reject(new Error('syntaxe'));
      m.schema = v.schema;
      return Promise.resolve();
    },
    demarrer: () => {
      m.journal.push('demarrage');
      m.code = v.code;
      return Promise.resolve();
    },
    sonde: () => Promise.resolve(m.saine),
    observer: () => Promise.resolve(m.observe ?? m.code),
    retablirCode: (p) => {
      m.journal.push('retablir-code');
      m.code = p.code;
      return Promise.resolve();
    },
    retablirBase: (p) => {
      m.journal.push('retablir-base');
      m.schema = p.schema;
      return Promise.resolve();
    },
  });
  return { m, etapes };
}

describe('paire code + base', () => {
  it('APP-06 : première paire — sauvegarde puis migration puis démarrage, puis ACTIVE', async () => {
    const c = cible();
    const w = monde({ code: H('0'), schema: 'aucune' });
    const r = await deployerPaire(
      b.pool,
      c,
      { code: H('1'), schema: '0001' },
      w.etapes({ code: H('1'), schema: '0001' }),
    );
    expect(r.paire.etat).toBe('ACTIVE');
    expect(w.m.journal).toEqual(['sauvegarde', 'migration', 'demarrage']);
    expect(await paireActive(b.pool, c)).toMatchObject({ code: H('1'), schema: '0001', numero: 1 });
  });

  it('APP-06 : la nouvelle paire remplace l’ancienne dans une seule transaction (une seule active)', async () => {
    const c = cible();
    const w = monde({ code: H('0'), schema: 'aucune' });
    await deployerPaire(b.pool, c, { code: H('1'), schema: '0001' }, w.etapes({ code: H('1'), schema: '0001' }));
    await deployerPaire(b.pool, c, { code: H('2'), schema: '0002' }, w.etapes({ code: H('2'), schema: '0002' }));
    const l = await pairesDe(b.pool, c);
    expect(l.map((p) => [p.numero, p.etat])).toEqual([
      [2, 'ACTIVE'],
      [1, 'REMPLACEE'],
    ]);
    expect(w.m).toMatchObject({ code: H('2'), schema: '0002' });
  });

  it('APP-06, INV-07 : rejouer la même paire n’exécute rien et ne crée pas de seconde ligne', async () => {
    const c = cible();
    const w = monde({ code: H('0'), schema: 'aucune' });
    const v = { code: H('3'), schema: '0001' };
    await deployerPaire(b.pool, c, v, w.etapes(v));
    w.m.journal.length = 0;
    const r = await deployerPaire(b.pool, c, v, w.etapes(v));
    expect(r.dejaActive).toBe(true);
    expect(w.m.journal).toEqual([]);
    expect(await pairesDe(b.pool, c)).toHaveLength(1);
  });

  it('APP-06 : sonde en échec — le CODE et la BASE reviennent à la paire précédente', async () => {
    const c = cible();
    const w = monde({ code: H('0'), schema: 'aucune' });
    await deployerPaire(b.pool, c, { code: H('1'), schema: '0001' }, w.etapes({ code: H('1'), schema: '0001' }));
    w.m.saine = false;
    w.m.journal.length = 0;
    await expect(
      deployerPaire(b.pool, c, { code: H('2'), schema: '0002' }, w.etapes({ code: H('2'), schema: '0002' })),
    ).rejects.toMatchObject({ code: 'HEALTH_FAILED' });
    expect(w.m).toMatchObject({ code: H('1'), schema: '0001' });
    expect(w.m.journal).toEqual(['sauvegarde', 'migration', 'demarrage', 'retablir-code', 'retablir-base']);
    const l = await pairesDe(b.pool, c);
    expect(l.map((p) => [p.numero, p.etat, p.echecCode])).toEqual([
      [2, 'ECHEC', 'HEALTH_FAILED'],
      [1, 'ACTIVE', null],
    ]);
  });

  it('APP-06 : sans changement de schéma, un retour arrière ne restaure pas la base (aucune écriture perdue, INV-04)', async () => {
    const c = cible();
    const w = monde({ code: H('0'), schema: 'aucune' });
    await deployerPaire(b.pool, c, { code: H('1'), schema: '0001' }, w.etapes({ code: H('1'), schema: '0001' }));
    w.m.saine = false;
    w.m.journal.length = 0;
    await expect(
      deployerPaire(b.pool, c, { code: H('2'), schema: '0001' }, w.etapes({ code: H('2'), schema: '0001' })),
    ).rejects.toMatchObject({ code: 'HEALTH_FAILED' });
    expect(w.m.journal).toEqual(['demarrage', 'retablir-code']);
  });

  it('BAK-02 : sauvegarde impossible — aucune migration, aucune action, la paire en service est intacte', async () => {
    const c = cible();
    const w = monde({ code: H('0'), schema: 'aucune' });
    await deployerPaire(b.pool, c, { code: H('1'), schema: '0001' }, w.etapes({ code: H('1'), schema: '0001' }));
    w.m.sauvegardeOk = false;
    w.m.journal.length = 0;
    await expect(
      deployerPaire(b.pool, c, { code: H('2'), schema: '0002' }, w.etapes({ code: H('2'), schema: '0002' })),
    ).rejects.toMatchObject({ code: 'BACKUP_FAILED' });
    expect(w.m.journal).toEqual(['sauvegarde']);
    expect(w.m).toMatchObject({ code: H('1'), schema: '0001' });
    expect((await paireActive(b.pool, c))?.numero).toBe(1);
  });

  it('BAK-02 : aucune étape de sauvegarde fournie — la migration est refusée', async () => {
    const c = cible();
    const w = monde({ code: H('0'), schema: 'aucune' });
    const complet = w.etapes({ code: H('1'), schema: '0001' });
    const sans: EtapesPaire = {
      migrer: complet.migrer,
      demarrer: complet.demarrer,
      sonde: complet.sonde,
      retablirCode: complet.retablirCode,
      retablirBase: complet.retablirBase,
    };
    await expect(deployerPaire(b.pool, c, { code: H('1'), schema: '0001' }, sans)).rejects.toMatchObject({
      code: 'BACKUP_FAILED',
    });
    expect(w.m.journal).toEqual([]);
  });

  it('APP-06 : migration en échec — la paire précédente reste en service, la base n’est pas restaurée (migration atomique)', async () => {
    const c = cible();
    const w = monde({ code: H('0'), schema: 'aucune' });
    await deployerPaire(b.pool, c, { code: H('1'), schema: '0001' }, w.etapes({ code: H('1'), schema: '0001' }));
    w.m.migrationOk = false;
    w.m.journal.length = 0;
    await expect(
      deployerPaire(b.pool, c, { code: H('2'), schema: '0002' }, w.etapes({ code: H('2'), schema: '0002' })),
    ).rejects.toMatchObject({ code: 'MIGRATION_FAILED' });
    expect(w.m.journal).toEqual(['sauvegarde', 'migration']);
    expect(w.m.code).toBe(H('1'));
    expect((await paireActive(b.pool, c))?.numero).toBe(1);
  });

  it('APP-06 : migration NON atomique en échec — la base est remise à la paire précédente', async () => {
    const c = cible();
    const w = monde({ code: H('0'), schema: 'aucune' });
    await deployerPaire(b.pool, c, { code: H('1'), schema: '0001' }, w.etapes({ code: H('1'), schema: '0001' }));
    w.m.migrationOk = false;
    w.m.journal.length = 0;
    await expect(
      deployerPaire(b.pool, c, { code: H('2'), schema: '0002' }, w.etapes({ code: H('2'), schema: '0002' }), {
        migrationAtomique: false,
      }),
    ).rejects.toMatchObject({ code: 'MIGRATION_FAILED' });
    expect(w.m.journal).toEqual(['sauvegarde', 'migration', 'retablir-base']);
  });

  it('APP-06 : paire désynchronisée — la version qui répond n’est pas celle de la paire : retour arrière', async () => {
    const c = cible();
    const w = monde({ code: H('0'), schema: 'aucune' });
    await deployerPaire(b.pool, c, { code: H('1'), schema: '0001' }, w.etapes({ code: H('1'), schema: '0001' }));
    w.m.observe = H('9');
    await expect(
      deployerPaire(b.pool, c, { code: H('2'), schema: '0002' }, w.etapes({ code: H('2'), schema: '0002' })),
    ).rejects.toMatchObject({ code: 'PAIR_DESYNC' });
    expect((await paireActive(b.pool, c))?.numero).toBe(1);
    expect(w.m.schema).toBe('0001');
  });

  it('INV-07 : reprise d’un retour arrière interrompu — il est terminé, pas recommencé de zéro', async () => {
    const c = cible();
    const w = monde({ code: H('0'), schema: 'aucune' });
    await deployerPaire(b.pool, c, { code: H('1'), schema: '0001' }, w.etapes({ code: H('1'), schema: '0001' }));
    const p = await ouvrirPaire(b.pool, c, { code: H('2'), schema: '0002' });
    await b.pool.query(`UPDATE paires_deploiement SET etat = 'RETOUR_EN_COURS' WHERE id = $1`, [p.id]);
    w.m.code = H('2');
    w.m.schema = '0002';
    w.m.journal.length = 0;
    await expect(
      deployerPaire(b.pool, c, { code: H('2'), schema: '0002' }, w.etapes({ code: H('2'), schema: '0002' })),
    ).rejects.toMatchObject({ code: 'HEALTH_FAILED' });
    expect(w.m.journal).toEqual(['retablir-code', 'retablir-base']);
    expect(w.m).toMatchObject({ code: H('1'), schema: '0001' });
  });

  it('APP-06 : la base ne peut pas être « orpheline » — deux paires actives sur une même cible sont impossibles', async () => {
    const c = cible();
    const a = await ouvrirPaire(b.pool, c, { code: H('1'), schema: '0001' });
    const z = await ouvrirPaire(b.pool, c, { code: H('1'), schema: '0002' });
    await activerPaire(b.pool, c, a.id);
    await activerPaire(b.pool, c, z.id);
    expect((await pairesDe(b.pool, c)).filter((p) => p.etat === 'ACTIVE')).toHaveLength(1);
    await expect(b.pool.query(`UPDATE paires_deploiement SET etat = 'ACTIVE' WHERE id = $1`, [a.id])).rejects.toThrow();
  });

  it('APP-06 : une cible est une application OU un composant, jamais les deux ni aucun', async () => {
    await expect(paireActive(b.pool, {})).rejects.toMatchObject({ code: 'PAIR_TARGET_INVALID' });
    await expect(
      paireActive(b.pool, { composant: 'api', applicationId: '0192f3a0-0000-7000-8000-000000000001' }),
    ).rejects.toMatchObject({
      code: 'PAIR_TARGET_INVALID',
    });
  });

  it('APP-06 : changement de base SEUL — même code, nouveau schéma : nouvelle paire, code intact', async () => {
    const c = cible();
    const w = monde({ code: H('0'), schema: 'aucune' });
    await deployerPaire(b.pool, c, { code: H('1'), schema: '0001' }, w.etapes({ code: H('1'), schema: '0001' }));
    const r = await deployerPaire(
      b.pool,
      c,
      { code: H('1'), schema: 'import:' + 'a'.repeat(16) },
      w.etapes({ code: H('1'), schema: 'import:' + 'a'.repeat(16) }),
    );
    expect(r.paire.numero).toBe(2);
    expect(r.paire.code).toBe(H('1'));
  });
});
