/**
 * AUT-08, AUT-09, AUT-10, AUT-11, AUT-12, ENG-14 (erratum E-05, modèle M5) : moteur de remédiation sur PostgreSQL
 * réel. L'horloge est injectée ; les exécutants sont des doublures de l'infrastructure (aucune grappe ici : la
 * preuve sur grappe réelle est « non vérifiée », voir docs/suivi/coordination.md).
 */
import { readFileSync } from 'node:fs';
import type pg from 'pg';
import { parse } from 'yaml';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ACTIONS_REMEDIATION, PAUSE_MS, TENTATIVES_MAX, type ActionRemediation } from '@souverainnet/contracts';
import { verifierChaine, sceller } from '../../apps/api/src/donnees/audit.js';
import {
  BAIL_MS,
  listerActions,
  mettreAEchelle,
  metriquesDisjoncteur,
  ouvrirTicketPreventif,
  rearmerDisjoncteur,
  rearmerRessource,
  remedier,
  signalerPanne,
  signalerRetourEnergie,
  type Deps,
  type Executants,
  type Niveau,
} from '../../apps/api/src/domaine/remediation.js';
import { baseDeTest } from './base.js';

let pool: pg.Pool;
let proprietaire: pg.Pool;
let fermer: () => Promise<void>;
let maintenant = new Date('2026-12-28T10:00:00Z');
const alertes: { niveau: Niveau; message: string; champs: Record<string, unknown> }[] = [];
const deps: Deps = {
  horloge: () => maintenant,
  emettre: (niveau, message, champs) => alertes.push({ niveau, message, champs }),
};
const avance = (ms: number): void => {
  maintenant = new Date(maintenant.getTime() + ms);
};
const MIN = 60_000;
const appels: string[] = [];
const toujoursOk: Executants = Object.fromEntries(
  Object.keys(ACTIONS_REMEDIATION).map((a) => [
    a,
    async (c: { ressource: string }) => {
      appels.push(`${a}:${c.ressource}`);
      return { ok: true };
    },
  ]),
);
const toujoursKo: Executants = Object.fromEntries(
  Object.keys(ACTIONS_REMEDIATION).map((a) => [
    a,
    async (c: { ressource: string }) => {
      appels.push(`${a}:${c.ressource}`);
      return { ok: false, detail: 'panne injectée' };
    },
  ]),
);
const panne = (ressource: string, region: string, domaine: string, domaineEnPanne = false) =>
  signalerPanne(pool, { ressource, region, domaine, domaineEnPanne }, deps);

beforeAll(async () => {
  ({ pool, proprietaire, fermer } = await baseDeTest());
}, 120_000);
afterAll(async () => {
  await fermer();
}, 60_000);

describe('ENG-14 : un test d’injection de panne par action de la liste fermée', () => {
  it.each(Object.keys(ACTIONS_REMEDIATION) as ActionRemediation[])(
    'ENG-14 AUT-08 : %s s’exécute, échoue, est bornée',
    async (a) => {
      const r = `inj-${a}`;
      await panne(r, `region-inj-${a}`, 'd1');
      appels.length = 0;
      const ok = await remedier(pool, { ressource: r, action: a, acteur: 'boucle' }, toujoursKo, deps);
      expect(ok).toMatchObject({ statut: 'echec', tentative: 1, etat: 'EN_PANNE' });
      expect(appels).toEqual([`${a}:${r}`]);
      const ok2 = await remedier(pool, { ressource: r, action: a, acteur: 'boucle' }, toujoursOk, deps);
      expect(ok2).toMatchObject({ statut: 'reussie', tentative: 2, etat: 'SAINE' });
    },
  );
});

describe('AUT-08 : aucune action hors liste (E-05)', () => {
  it('AUT-08 : une action hors liste est refusée, l’exécutant n’est jamais appelé, le refus est journalisé', async () => {
    await panne('hl-1', 'region-hl', 'd1');
    appels.length = 0;
    for (const action of ['supprimer_volume', 'supprimer_donnees', 'rm -rf /', '__proto__', 'constructor']) {
      const r = await remedier(pool, { ressource: 'hl-1', action, acteur: 'boucle' }, toujoursOk, deps);
      expect(r).toEqual({ statut: 'refusee', code: 'ACTION_HORS_LISTE' });
    }
    expect(appels).toEqual([]);
    const n = await proprietaire.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM remediation_refus WHERE code = 'ACTION_HORS_LISTE'",
    );
    expect(n.rows[0]?.n).toBeGreaterThanOrEqual(5);
    const j = await proprietaire.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM journal_audit WHERE action = 'remediation.refusee' AND ressource = 'hl-1'",
    );
    expect(j.rows[0]?.n).toBe(5);
    // La ressource n'a pas bougé.
    const e = await proprietaire.query("SELECT etat, tentatives FROM remediation_ressources WHERE ressource = 'hl-1'");
    expect(e.rows[0]).toEqual({ etat: 'EN_PANNE', tentatives: 0 });
  });
  it('AUT-08 : la base refuse aussi une action hors liste dans le journal (défense en profondeur)', async () => {
    await expect(
      proprietaire.query(
        `INSERT INTO remediation_actions (famille, ressource, region, domaine, action, tentative, acteur, resultat, debut, bail_jusqua)
         VALUES ('remediation', 'x', 'r', 'd', 'supprimer_volume', 1, 'a', 'en_cours', now(), now())`,
      ),
    ).rejects.toMatchObject({ code: '23514' });
  });
  it('AUT-08 : une ressource saine ou inconnue ne reçoit aucune action', async () => {
    await panne('sain-1', 'region-sain', 'd1');
    await remedier(pool, { ressource: 'sain-1', action: 'redemarrer_instance', acteur: 'b' }, toujoursOk, deps);
    expect(
      await remedier(pool, { ressource: 'sain-1', action: 'redemarrer_instance', acteur: 'b' }, toujoursOk, deps),
    ).toEqual({
      statut: 'refusee',
      code: 'RESSOURCE_SAINE',
    });
    expect(
      await remedier(pool, { ressource: 'inconnue', action: 'redemarrer_instance', acteur: 'b' }, toujoursOk, deps),
    ).toEqual({
      statut: 'refusee',
      code: 'RESSOURCE_INCONNUE',
    });
  });
});

describe('AUT-09 : tentatives bornées, aucune suppression, un seul acteur', () => {
  it('AUT-09 : 3 tentatives puis escalade ; la 4e est refusée ; alerte ; sortie de la boucle ; pause de 10 min', async () => {
    await panne('t-1', 'region-t', 'd1');
    alertes.length = 0;
    appels.length = 0;
    for (const n of [1, 2]) {
      expect(
        await remedier(pool, { ressource: 't-1', action: 'redemarrer_instance', acteur: 'b' }, toujoursKo, deps),
      ).toMatchObject({
        statut: 'echec',
        tentative: n,
        etat: 'EN_PANNE',
      });
    }
    expect(
      await remedier(pool, { ressource: 't-1', action: 'redemarrer_instance', acteur: 'b' }, toujoursKo, deps),
    ).toMatchObject({
      statut: 'echec',
      tentative: 3,
      etat: 'ESCALADEE',
    });
    expect(alertes.filter((a) => a.message.includes('escalade'))).toHaveLength(1);
    const n1 = appels.length;
    expect(
      await remedier(pool, { ressource: 't-1', action: 'redemarrer_instance', acteur: 'b' }, toujoursOk, deps),
    ).toEqual({
      statut: 'refusee',
      code: 'RESSOURCE_ESCALADEE',
    });
    expect(appels.length).toBe(n1);
    const t = await proprietaire.query("SELECT tentatives, etat FROM remediation_ressources WHERE ressource = 't-1'");
    expect(t.rows[0]).toEqual({ tentatives: TENTATIVES_MAX, etat: 'ESCALADEE' });
    // La base elle-même refuse une 4e tentative.
    await expect(
      proprietaire.query("UPDATE remediation_ressources SET tentatives = 4 WHERE ressource = 't-1'"),
    ).rejects.toMatchObject({ code: '23514' });
    // Retour dans la boucle : opérateur seulement, pause de 10 min écoulée.
    await expect(rearmerRessource(pool, 't-1', 'operateur-1', deps)).rejects.toMatchObject({ code: 'PAUSE_EN_COURS' });
    avance(PAUSE_MS + 1);
    await rearmerRessource(pool, 't-1', 'operateur-1', deps);
    expect(
      await remedier(pool, { ressource: 't-1', action: 'redemarrer_instance', acteur: 'b' }, toujoursOk, deps),
    ).toMatchObject({
      statut: 'reussie',
      tentative: 1,
    });
  });

  it('AUT-09 M5 : un 2e acteur simultané est refusé (un seul acteur par ressource)', async () => {
    await panne('u-1', 'region-u', 'd1');
    let liberer: () => void = () => undefined;
    const bloque = new Promise<void>((ok) => (liberer = ok));
    const lent: Executants = {
      redemarrer_instance: async () => {
        appels.push('lent');
        await bloque;
        return { ok: true };
      },
    };
    appels.length = 0;
    const premier = remedier(pool, { ressource: 'u-1', action: 'redemarrer_instance', acteur: 'acteur-A' }, lent, deps);
    // Attend que le premier tienne la ressource, puis tente un second acteur, sur la même ressource.
    for (let i = 0; i < 50 && appels.length === 0; i++) await new Promise((ok) => setTimeout(ok, 20));
    const second = await remedier(
      pool,
      { ressource: 'u-1', action: 'relancer_tache', acteur: 'acteur-B' },
      toujoursOk,
      deps,
    );
    expect(second).toEqual({ statut: 'refusee', code: 'RESSOURCE_OCCUPEE' });
    liberer();
    expect(await premier).toMatchObject({ statut: 'reussie' });
    expect(appels).toEqual(['lent']);
  });

  it('AUT-09 M5 : deux acteurs strictement simultanés : un seul s’exécute', async () => {
    await panne('u-2', 'region-u', 'd1');
    appels.length = 0;
    const [a, b] = await Promise.all([
      remedier(pool, { ressource: 'u-2', action: 'redemarrer_instance', acteur: 'A' }, toujoursOk, deps),
      remedier(pool, { ressource: 'u-2', action: 'redemarrer_instance', acteur: 'B' }, toujoursOk, deps),
    ]);
    const statuts = [a.statut, b.statut].sort();
    expect(statuts).toHaveLength(2);
    expect(appels).toHaveLength(1);
    expect(statuts.filter((s) => s === 'refusee')).toHaveLength(1);
  });

  it('AUT-09 : la base interdit deux actions en cours sur une ressource (index unique)', async () => {
    await proprietaire.query(
      `INSERT INTO remediation_actions (famille, ressource, region, domaine, action, tentative, acteur, resultat, debut, bail_jusqua)
       VALUES ('remediation', 'idx-1', 'r', 'd', 'redemarrer_instance', 1, 'a', 'en_cours', now(), now())`,
    );
    await expect(
      proprietaire.query(
        `INSERT INTO remediation_actions (famille, ressource, region, domaine, action, tentative, acteur, resultat, debut, bail_jusqua)
         VALUES ('remediation', 'idx-1', 'r', 'd', 'relancer_tache', 1, 'b', 'en_cours', now(), now())`,
      ),
    ).rejects.toMatchObject({ code: '23505' });
  });

  it('AUT-09 : un acteur disparu perd son bail ; un autre reprend ; le retour tardif du premier est « abandonnée »', async () => {
    await panne('b-1', 'region-b', 'd1');
    let liberer: () => void = () => undefined;
    const bloque = new Promise<void>((ok) => (liberer = ok));
    appels.length = 0;
    const premier = remedier(
      pool,
      { ressource: 'b-1', action: 'redemarrer_instance', acteur: 'A' },
      {
        redemarrer_instance: async () => {
          appels.push('A');
          await bloque;
          return { ok: true };
        },
      },
      deps,
    );
    for (let i = 0; i < 50 && appels.length === 0; i++) await new Promise((ok) => setTimeout(ok, 20));
    avance(BAIL_MS + 1);
    const reprise = await remedier(
      pool,
      { ressource: 'b-1', action: 'redemarrer_instance', acteur: 'B' },
      toujoursOk,
      deps,
    );
    expect(reprise).toMatchObject({ statut: 'reussie', tentative: 2 });
    liberer();
    expect(await premier).toMatchObject({ statut: 'abandonnee' });
    const e = await proprietaire.query("SELECT etat, tentatives FROM remediation_ressources WHERE ressource = 'b-1'");
    expect(e.rows[0]).toEqual({ etat: 'SAINE', tentatives: 0 });
  });

  it('AUT-09 : aucune suppression de données ni de volume : les tables de remédiation refusent tout DELETE', async () => {
    for (const t of [
      'remediation_ressources',
      'remediation_actions',
      'remediation_pannes',
      'remediation_refus',
      'remediation_disjoncteur',
      'tickets_maintenance',
    ])
      await expect(proprietaire.query(`DELETE FROM ${t}`)).rejects.toMatchObject({ code: '42501' });
    await expect(pool.query('DELETE FROM remediation_actions')).rejects.toMatchObject({ code: '42501' });
  });
});

describe('AUT-09 / E-05 : disjoncteur par domaine de panne', () => {
  it('AUT-09 E-05 : un nœud (un domaine) tombe avec 15 ressources : pas de gel, la réparation continue', async () => {
    alertes.length = 0;
    for (let i = 0; i < 15; i++) {
      const s = await panne(`n1-${String(i)}`, 'region-1n', 'noeud-1', true);
      expect(s.disjoncteurOuvert).toBe(false);
    }
    for (let i = 0; i < 15; i++)
      expect(
        await remedier(
          pool,
          { ressource: `n1-${String(i)}`, action: 'replacer_sur_autre_noeud', acteur: 'b' },
          toujoursOk,
          deps,
        ),
      ).toMatchObject({
        statut: 'reussie',
      });
    expect(alertes.filter((a) => a.niveau === 'critique')).toEqual([]);
  });

  it('AUT-09 E-05 TST-34 : deux domaines touchés en 10 min : gel, alerte critique, actions refusées, cordon jamais gelé', async () => {
    alertes.length = 0;
    await panne('n2-a', 'region-2n', 'noeud-1', true);
    await panne('n2-c', 'region-2n', 'noeud-1', true);
    const s = await panne('n2-b', 'region-2n', 'noeud-2', true);
    expect(s.disjoncteurOuvert).toBe(true);
    const crit = alertes.filter((a) => a.niveau === 'critique');
    expect(crit).toHaveLength(1);
    expect(crit[0]?.message).toContain('Disjoncteur de remédiation ouvert');
    // Une seule alerte même si la panne se poursuit.
    await panne('n2-d', 'region-2n', 'noeud-2', true);
    expect(alertes.filter((a) => a.niveau === 'critique')).toHaveLength(1);
    appels.length = 0;
    expect(
      await remedier(pool, { ressource: 'n2-a', action: 'redemarrer_instance', acteur: 'b' }, toujoursOk, deps),
    ).toEqual({
      statut: 'refusee',
      code: 'DISJONCTEUR_OUVERT',
    });
    expect(appels).toEqual([]);
    // E-05 pt 5 : le cordon d'un nœud n'est jamais gelé.
    expect(
      await remedier(pool, { ressource: 'n2-a', action: 'cordonner_noeud', acteur: 'b' }, toujoursOk, deps),
    ).toMatchObject({ statut: 'reussie' });
    // Exposition pour la règle d'alerte existante.
    const m = await metriquesDisjoncteur(pool);
    expect(m).toContain('remediation_disjoncteur_ouvert{ressource="region-2n"} 1');
    const regles = parse(
      readFileSync(new URL('../../infra/supervision/prometheus/regles/alertes.yml', import.meta.url), 'utf8'),
    ) as {
      groups: { rules: { alert: string; expr: string; labels: { severity: string } }[] }[];
    };
    const regle = regles.groups.flatMap((g) => g.rules).find((r) => r.alert === 'RemediationDisjoncteurDeclenche');
    expect(regle?.expr).toBe('remediation_disjoncteur_ouvert == 1');
    expect(regle?.labels.severity).toBe('critique');
    // Réarmement manuel, journalisé ; un second réarmement est refusé.
    await rearmerDisjoncteur(pool, 'region-2n', 'operateur-1', deps);
    await expect(rearmerDisjoncteur(pool, 'region-2n', 'operateur-1', deps)).rejects.toMatchObject({
      code: 'DISJONCTEUR_FERME',
    });
    const j = await proprietaire.query(
      "SELECT auteur FROM journal_audit WHERE action = 'remediation.disjoncteur_rearme' AND ressource = 'region/region-2n'",
    );
    expect(j.rows).toEqual([{ auteur: 'operateur-1' }]);
    expect(await metriquesDisjoncteur(pool)).toContain('remediation_disjoncteur_ouvert{ressource="region-2n"} 0');
    // Après réarmement, les anciennes pannes ne rouvrent pas le disjoncteur et la réparation reprend.
    expect(
      await remedier(pool, { ressource: 'n2-b', action: 'redemarrer_instance', acteur: 'b' }, toujoursOk, deps),
    ).toMatchObject({ statut: 'reussie' });
  });

  it('AUT-09 E-05 : le disjoncteur ne se referme jamais seul (le temps ne suffit pas)', async () => {
    await panne('s-a', 'region-seul', 'noeud-1', true);
    await panne('s-b', 'region-seul', 'noeud-2', true);
    avance(3 * 60 * MIN);
    expect(
      await remedier(pool, { ressource: 's-a', action: 'redemarrer_instance', acteur: 'b' }, toujoursOk, deps),
    ).toEqual({
      statut: 'refusee',
      code: 'DISJONCTEUR_OUVERT',
    });
  });

  it('AUT-09 E-05 pt 4 : démarrage à froid (60 min) : relances seulement, pas de gel même avec deux domaines', async () => {
    alertes.length = 0;
    const jusqua = await signalerRetourEnergie(pool, 'region-froid', 'supervision', deps);
    expect(jusqua.getTime() - maintenant.getTime()).toBe(60 * MIN);
    const a = await panne('f-a', 'region-froid', 'noeud-1', true);
    const b = await panne('f-b', 'region-froid', 'noeud-2', true);
    expect(a.disjoncteurOuvert || b.disjoncteurOuvert).toBe(false);
    expect(alertes.filter((x) => x.niveau === 'critique')).toEqual([]);
    expect(
      await remedier(pool, { ressource: 'f-a', action: 'replacer_sur_autre_noeud', acteur: 'b' }, toujoursOk, deps),
    ).toEqual({
      statut: 'refusee',
      code: 'DEMARRAGE_A_FROID',
    });
    expect(
      await remedier(pool, { ressource: 'f-a', action: 'redemarrer_instance', acteur: 'b' }, toujoursOk, deps),
    ).toMatchObject({ statut: 'reussie' });
    avance(61 * MIN);
    expect(
      await remedier(pool, { ressource: 'f-b', action: 'replacer_sur_autre_noeud', acteur: 'b' }, toujoursOk, deps),
    ).toMatchObject({ statut: 'reussie' });
  });

  it('AUT-09 E-05 TST-34 : sonde fautive en tempête (plus de 10 actions en 10 min hors des domaines en panne) : gel', async () => {
    alertes.length = 0;
    for (let i = 0; i < 12; i++) await panne(`sf-${String(i)}`, 'region-sonde', 'noeud-sain');
    const issues: string[] = [];
    for (let i = 0; i < 12; i++) {
      const r = await remedier(
        pool,
        { ressource: `sf-${String(i)}`, action: 'redemarrer_instance', acteur: 'b' },
        toujoursOk,
        deps,
      );
      issues.push(r.statut === 'refusee' ? r.code : r.statut);
    }
    expect(issues.slice(0, 10).every((x) => x === 'reussie')).toBe(true);
    expect(issues[10]).toBe('DISJONCTEUR_OUVERT');
    expect(issues[11]).toBe('DISJONCTEUR_OUVERT');
    expect(alertes.filter((a) => a.niveau === 'critique')).toHaveLength(1);
    const m = await proprietaire.query<{ etat: string; motif: string }>(
      "SELECT etat, motif FROM remediation_disjoncteur WHERE region = 'region-sonde'",
    );
    expect(m.rows[0]?.etat).toBe('OUVERT');
    expect(m.rows[0]?.motif).toContain('hors des domaines en panne');
  });

  it('AUT-09 E-05 : un rythme de 10 actions ou moins ne gèle pas', async () => {
    for (let i = 0; i < 10; i++) await panne(`ok10-${String(i)}`, 'region-dix', 'noeud-sain');
    for (let i = 0; i < 10; i++)
      expect(
        await remedier(
          pool,
          { ressource: `ok10-${String(i)}`, action: 'redemarrer_instance', acteur: 'b' },
          toujoursOk,
          deps,
        ),
      ).toMatchObject({ statut: 'reussie' });
  });
});

describe('AUT-10 : mise à l’échelle automatique bornée et gelée par le disjoncteur', () => {
  const candidat = {
    id: 'app-1',
    classe: 'argent' as const,
    instances: 1,
    cible: 4,
    minimum: 1,
    quota: 3,
    memoireOctets: 100,
    cpuMillicoeurs: 100,
  };
  const large = { memoireOctets: 10_000, cpuMillicoeurs: 10_000 };
  it('AUT-10 AUT-12 : applique dans le quota, journalise, un seul acteur par application', async () => {
    const posees: [string, number][] = [];
    const r = await mettreAEchelle(
      pool,
      { region: 'region-ech', acteur: 'echelle', candidats: [candidat], restante: large },
      async (id, n) => {
        posees.push([id, n]);
      },
      deps,
    );
    expect(r[0]).toMatchObject({ de: 1, vers: 3, applique: true });
    expect(posees).toEqual([['app-1', 3]]);
    const l = await listerActions(pool, { region: 'region-ech' });
    expect(l[0]).toMatchObject({
      famille: 'echelle',
      ressource: 'application/app-1',
      resultat: 'reussie',
      acteur: 'echelle',
    });
  });
  it('AUT-10 : un second acteur sur la même application est refusé', async () => {
    let liberer: () => void = () => undefined;
    const bloque = new Promise<void>((ok) => (liberer = ok));
    const etat = { pris: false };
    const premier = mettreAEchelle(
      pool,
      { region: 'region-ech2', acteur: 'A', candidats: [{ ...candidat, id: 'app-2' }], restante: large },
      async () => {
        etat.pris = true;
        await bloque;
      },
      deps,
    );
    for (let i = 0; i < 50 && !etat.pris; i++) await new Promise((ok) => setTimeout(ok, 20));
    const second = await mettreAEchelle(
      pool,
      { region: 'region-ech2', acteur: 'B', candidats: [{ ...candidat, id: 'app-2' }], restante: large },
      async () => undefined,
      deps,
    );
    expect(second[0]).toMatchObject({ applique: false, refus: 'RESSOURCE_OCCUPEE' });
    liberer();
    expect((await premier)[0]).toMatchObject({ applique: true });
  });
  it('AUT-09 AUT-10 : disjoncteur ouvert : aucune mise à l’échelle', async () => {
    await panne('e-a', 'region-ech3', 'noeud-1', true);
    await panne('e-b', 'region-ech3', 'noeud-2', true);
    const posees: number[] = [];
    const r = await mettreAEchelle(
      pool,
      { region: 'region-ech3', acteur: 'echelle', candidats: [{ ...candidat, id: 'app-3' }], restante: large },
      async (_id, n) => {
        posees.push(n);
      },
      deps,
    );
    expect(r[0]).toMatchObject({ applique: false, refus: 'DISJONCTEUR_OUVERT' });
    expect(posees).toEqual([]);
  });
});

describe('ADM-12 : le détail d’un exécutant ne porte jamais de secret', () => {
  it('ADM-12 AUT-12 : un détail qui ressemble à une clé privée est masqué, l’action est tout de même terminée', async () => {
    await panne('sec-1', 'region-sec', 'd1');
    const fautif: Executants = {
      redemarrer_instance: async () => ({ ok: false, detail: '-----BEGIN ' + 'PRIVATE KEY-----' + ' abc' }),
    };
    const r = await remedier(pool, { ressource: 'sec-1', action: 'redemarrer_instance', acteur: 'b' }, fautif, deps);
    expect(r).toMatchObject({ statut: 'echec' });
    const m = await proprietaire.query<{ motif: string }>(
      "SELECT motif FROM remediation_actions WHERE ressource = 'sec-1'",
    );
    expect(m.rows[0]?.motif).toBe('[masqué]');
  });
});

describe('AUT-11 : ticket de maintenance préventive', () => {
  const t = {
    composant: 'disque-sdb',
    cause: 'usure : 92 % des cycles d’écriture',
    dateLimite: new Date('2027-01-15T00:00:00Z'),
    pieceRechange: 'disque NVMe 1 To (réserve du site)',
    procedure: 'docs/exploitation/guides/disque-defaillant.md',
    auteur: 'maintenance',
  };
  it('AUT-11 : le remplacement préventif ouvre UN ticket avec date limite, pièce de rechange et procédure ; rejouable', async () => {
    expect(await ouvrirTicketPreventif(pool, t, deps)).toEqual({ cree: true });
    expect(await ouvrirTicketPreventif(pool, t, deps)).toEqual({ cree: false });
    const r = await proprietaire.query<{ piece_rechange: string; date_limite: Date }>(
      'SELECT composant, piece_rechange, procedure, date_limite FROM tickets_maintenance',
    );
    expect(r.rows).toHaveLength(1);
    expect(r.rows[0]?.piece_rechange).toBe(t.pieceRechange);
    expect(r.rows[0]?.date_limite.toISOString()).toBe('2027-01-15T00:00:00.000Z');
  });
  it('AUT-11 : un ticket sans pièce de rechange, sans procédure ou sans date valide est refusé', async () => {
    await expect(ouvrirTicketPreventif(pool, { ...t, pieceRechange: '' }, deps)).rejects.toMatchObject({
      code: 'TICKET_INCOMPLET',
    });
    await expect(ouvrirTicketPreventif(pool, { ...t, procedure: 'oral' }, deps)).rejects.toMatchObject({
      code: 'TICKET_INCOMPLET',
    });
    await expect(ouvrirTicketPreventif(pool, { ...t, dateLimite: new Date('x') }, deps)).rejects.toMatchObject({
      code: 'TICKET_INCOMPLET',
    });
  });
});

describe('AUT-12 : chaque action automatique est journalisée et visible', () => {
  it('AUT-12 : démarrage, fin, refus, escalade et réarmement sont dans le journal d’audit scellé ; le panneau les liste', async () => {
    await panne('j-1', 'region-j', 'd1');
    const r = await remedier(
      pool,
      { ressource: 'j-1', action: 'relancer_tache', acteur: 'boucle-1' },
      toujoursOk,
      deps,
    );
    expect(r).toMatchObject({ statut: 'reussie' });
    const a = await proprietaire.query<{ action: string; auteur: string; apres: unknown }>(
      "SELECT action, auteur, apres FROM journal_audit WHERE ressource = 'j-1' ORDER BY numero",
    );
    expect(a.rows.map((x) => x.action)).toEqual([
      'remediation.demarree',
      'remediation.terminee',
      'automatique.relancer_tache',
    ]);
    expect(a.rows.filter((x) => x.action.startsWith('remediation.')).every((x) => x.auteur === 'boucle-1')).toBe(true);
    expect(a.rows[2]?.auteur).toBe('systeme:remediation');
    expect(a.rows[1]?.apres).toMatchObject({ action: 'relancer_tache', resultat: 'reussie', tentative: 1 });
    const l = await listerActions(pool, { region: 'region-j' });
    expect(l).toHaveLength(1);
    expect(l[0]).toMatchObject({ ressource: 'j-1', action: 'relancer_tache', resultat: 'reussie', tentative: 1 });
    await sceller(pool);
    expect(await verifierChaine(pool)).toBeNull();
  });
});
