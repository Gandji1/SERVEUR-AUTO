/**
 * T3-07 — politique de délestage (fonctions pures) : INF-10 (ordre inverse des dépendances, essentiels en dernier, seuils)
 * et AUT-06 (rien de non prioritaire ne reprend sous le seuil). L'ordre observé sur banc réel est dans
 * tests/integration/delestage.test.ts.
 */
import { describe, expect, it } from 'vitest';
import {
  aArreter,
  niveauCible,
  ordreReprise,
  peutRedemarrer,
  verifierConfiguration,
  verifierOrdre,
  type ConfigurationDelestage,
  type ServiceDelestage,
} from '../../apps/api/src/domaine/delestage.js';

const S = (
  service: string,
  rang: number,
  categorie: ServiceDelestage['categorie'],
  o: Partial<ServiceDelestage> = {},
): ServiceDelestage => ({
  service,
  rang,
  categorie,
  classe: categorie === 'application' ? 'bronze' : null,
  prioritaire: categorie !== 'charge_non_prioritaire',
  noeud: 'n1',
  dependDe: [],
  ...o,
});
const ordre = (): ServiceDelestage[] => [
  S('transcodage', 1, 'charge_non_prioritaire'),
  S('statique', 2, 'application', { classe: 'statique', prioritaire: false }),
  S('bronze', 3, 'application', { classe: 'bronze', prioritaire: false, dependDe: ['pg'] }),
  S('or', 4, 'application', { classe: 'or', dependDe: ['pg'] }),
  S('passerelle', 5, 'passerelle', { dependDe: ['pc'] }),
  S('pc', 6, 'plan_controle', { dependDe: ['socle'] }),
  S('pg', 7, 'donnees', { dependDe: ['socle'] }),
  S('socle', 8, 'amorcage'),
];
const C: ConfigurationDelestage = { seuilReduction: 40, seuilArret: 20, hysteresis: 5, delaiDemarrageMs: 1000 };

describe('délestage : ordre configuré', () => {
  it('INF-10 : un ordre cohérent est admis ; l’arrêt suit le rang, la reprise l’ordre inverse', () => {
    expect(verifierOrdre(ordre())).toEqual([]);
    const tous = new Set<string>();
    expect(aArreter(ordre(), tous, 2).map((s) => s.service)).toEqual([
      'transcodage', 'statique', 'bronze', 'or', 'passerelle', 'pc', 'pg', 'socle',
    ]); // prettier-ignore
    expect(aArreter(ordre(), tous, 1).map((s) => s.service)).toEqual(['transcodage']);
    expect(aArreter(ordre(), tous, 0)).toEqual([]);
    const arretes = new Set(ordre().map((s) => s.service));
    expect(ordreReprise(ordre(), arretes).map((s) => s.service)).toEqual([
      'socle', 'pg', 'pc', 'passerelle', 'or', 'bronze', 'statique', 'transcodage',
    ]); // prettier-ignore
  });

  it('INF-10 : essentiel arrêté avant les autres, dépendance arrêtée trop tôt, classes inversées : refusés', () => {
    const swap = (a: string, b: string): ServiceDelestage[] => {
      const o = ordre();
      const x = o.find((s) => s.service === a);
      const y = o.find((s) => s.service === b);
      if (x === undefined || y === undefined) throw new Error('service inconnu');
      [x.rang, y.rang] = [y.rang, x.rang];
      return o;
    };
    expect(verifierOrdre(swap('socle', 'transcodage')).some((m) => m.startsWith('ESSENTIEL_AVANT_LES_AUTRES'))).toBe(
      true,
    );
    expect(verifierOrdre(swap('socle', 'pg')).some((m) => m.startsWith('DEPENDANCE_ARRETEE_TROP_TOT'))).toBe(true);
    expect(verifierOrdre(swap('or', 'bronze')).some((m) => m.startsWith('CLASSE_INVERSEE'))).toBe(true);
    const o = ordre();
    o.push(S('x', 9, 'amorcage', { dependDe: ['inconnu'] }));
    expect(verifierOrdre(o)).toContain('DEPENDANCE_INCONNUE:x->inconnu');
    const p = ordre();
    const pg = p.find((s) => s.service === 'pg');
    if (pg !== undefined) pg.prioritaire = false;
    expect(verifierOrdre(p)).toContain('ESSENTIEL_NON_PRIORITAIRE:pg');
    expect(verifierOrdre(p)).toContain('PRIORITAIRE_DEPEND_NON_PRIORITAIRE:or->pg');
  });
});

describe('délestage : seuils et reprise', () => {
  it('INF-10 : niveau voulu avec hystérésis (réduction sous 40 %, arrêt sous 20 %, retour au-dessus du seuil + marge)', () => {
    expect(niveauCible(80, 0, C)).toBe(0);
    expect(niveauCible(39, 0, C)).toBe(1);
    expect(niveauCible(19, 0, C)).toBe(2);
    expect(niveauCible(22, 2, C)).toBe(2); // sous 20 + 5
    expect(niveauCible(25, 2, C)).toBe(1);
    expect(niveauCible(42, 1, C)).toBe(1); // sous 40 + 5
    expect(niveauCible(45, 1, C)).toBe(0);
  });

  it('AUT-06 : sous le seuil, aucune charge non prioritaire ne démarre ; un prioritaire reprend ; jamais avant sa dépendance', () => {
    const o = ordre();
    const get = (n: string): ServiceDelestage => {
      const s = o.find((x) => x.service === n);
      if (s === undefined) throw new Error(n);
      return s;
    };
    const arretes = new Set(['transcodage', 'bronze', 'or']);
    expect(peutRedemarrer(get('transcodage'), arretes, 1)).toBe(false);
    expect(peutRedemarrer(get('bronze'), arretes, 1)).toBe(false);
    expect(peutRedemarrer(get('transcodage'), arretes, 0)).toBe(true);
    expect(peutRedemarrer(get('or'), arretes, 1)).toBe(true);
    expect(peutRedemarrer(get('or'), arretes, 2)).toBe(false);
    expect(peutRedemarrer(get('or'), new Set(['or', 'pg']), 0)).toBe(false); // sa base est arrêtée
  });

  it('INF-10 : configuration incohérente refusée', () => {
    expect(verifierConfiguration(C)).toEqual([]);
    expect(verifierConfiguration({ ...C, seuilArret: 50 })).toContain('SEUILS_INCOHERENTS');
    expect(verifierConfiguration({ ...C, delaiDemarrageMs: 0 })).toContain('DELAI_DEMARRAGE_INVALIDE');
    expect(verifierConfiguration({ ...C, hysteresis: 70 })).toContain('REPRISE_INATTEIGNABLE');
  });
});
