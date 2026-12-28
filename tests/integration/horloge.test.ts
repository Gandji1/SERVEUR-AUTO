/**
 * AUT-15, AUT-17 (T3-12, erratum E-29) : garde d'horloge d'un nœud sur PostgreSQL réel. Les horloges (murale, monotone) sont
 * injectées : aucune attente réelle, aucune source de temps réelle (chrony, GNSS : non vérifié, banc d'essais longs).
 * Ces tests prouvent le COMPORTEMENT LOGICIEL quand l'horloge est incertaine ; ils ne prouvent pas les 72 h réelles de TST-38.
 */
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ACTIONS_REMEDIATION } from '@souverainnet/contracts';
import {
  DELAI_SOURCE_MS,
  FENETRE_DERIVE_MS,
  GardeHorloge,
  certainementExpiree,
  certificatsARenouveler,
  exigerHorlogeFiable,
  horlogePrudente,
  peutEtreExpiree,
} from '../../apps/api/src/domaine/horloge-fiable.js';
import { chargerPlancher, persisterPlancher, tourHorloge } from '../../apps/api/src/domaine/horloge-fond.js';
import {
  BAIL_MS,
  remedier,
  signalerPanne,
  type Deps,
  type Executants,
} from '../../apps/api/src/domaine/remediation.js';
import { baseDeTest } from './base.js';

const H = 3_600_000;
const MIN = 60_000;
let pool: pg.Pool;
let proprietaire: pg.Pool;
let fermer: () => Promise<void>;

let wall = Date.parse('2026-12-28T10:00:00Z');
let mono = 5_000_000;
/** Le temps passe : les deux horloges avancent. */
const passe = (ms: number): void => {
  wall += ms;
  mono += ms;
};
/** Saut de l'horloge MURALE seule (pas de temps écoulé) : chrony, RTC remise à zéro, `date -s`. */
const saute = (ms: number): void => {
  wall += ms;
};
const garde = (o: { plancher?: Date | null; delaiSourceMs?: number } = {}): GardeHorloge =>
  new GardeHorloge({ murale: () => new Date(wall), monotone: () => mono, delaiSourceMs: 1000 * H, ...o });
const codes = (g: GardeHorloge): string[] => g.evenementsEnAttente().map((e) => e.code);

beforeAll(async () => {
  ({ pool, proprietaire, fermer } = await baseDeTest());
}, 120_000);
afterAll(async () => {
  await fermer();
}, 60_000);

describe('AUT-15 : détection (écart, saut, perte de source)', () => {
  it('AUT-15 : un écart de 100 ms à 1 s alerte UNE fois, sans rendre l’horloge incertaine', () => {
    const g = garde();
    saute(300);
    expect(g.evaluer().fiable).toBe(true);
    g.evaluer();
    expect(codes(g)).toEqual(['ecart_alerte']);
    expect(g.evenementsEnAttente()[0]?.niveau).toBe('alerte');
  });

  it('AUT-15 : un saut en AVANT de plus de 1 s rend l’horloge incertaine et la référence ne suit pas', () => {
    const g = garde();
    const avant = g.evaluer().reference.getTime();
    passe(10 * MIN);
    saute(7 * H);
    const i = g.evaluer();
    expect(i.etat).toBe('INCERTAINE');
    expect(i.fiable).toBe(false);
    expect(i.reference.getTime()).toBe(avant + 10 * MIN); // repli sur la monotone : le saut n'est pas suivi
    expect(codes(g)).toEqual(['saut_avant']);
    expect(g.evenementsEnAttente()[0]?.niveau).toBe('critique');
  });

  it('AUT-15 : un saut en ARRIÈRE de plus de 1 s : incertaine, ni la référence ni la borne basse ne reculent', () => {
    const g = garde();
    passe(30 * MIN);
    const a = g.evaluer();
    saute(-2 * H);
    const b = g.evaluer();
    expect(b.etat).toBe('INCERTAINE');
    expect(codes(g)).toEqual(['saut_arriere']);
    expect(b.reference.getTime()).toBeGreaterThanOrEqual(a.reference.getTime());
    expect(b.tot.getTime()).toBeGreaterThanOrEqual(a.tot.getTime());
    passe(MIN);
    expect(g.evaluer().reference.getTime()).toBe(a.reference.getTime() + MIN);
  });

  it('AUT-15 : échec fermé : une horloge incertaine refuse l’usage critique (HORLOGE_INCERTAINE), une horloge saine l’accepte', () => {
    const g = garde();
    expect(() => exigerHorlogeFiable(g, 'validation de certificat')).not.toThrow();
    saute(5000);
    expect(() => exigerHorlogeFiable(g, 'validation de certificat')).toThrowError(
      expect.objectContaining({ code: 'HORLOGE_INCERTAINE', statut: 503 }) as Error,
    );
  });

  it('AUT-15 : source coupée : alerte une fois, dérive bornée (≤ 1 s) pendant 72 h, puis incertaine (échec fermé, escalade)', () => {
    const g = garde();
    g.observerSource(0);
    g.observerSource(null);
    g.observerSource(null);
    expect(codes(g)).toEqual(['source_perdue']);
    expect(g.evenementsEnAttente()[0]?.niveau).toBe('alerte');
    passe(FENETRE_DERIVE_MS - MIN);
    const i = g.evaluer();
    expect(i.etat).toBe('SOURCE_PERDUE');
    expect(i.fiable).toBe(true);
    expect(i.incertitudeMs).toBeLessThanOrEqual(1000);
    expect(i.tard.getTime() - i.tot.getTime()).toBeLessThanOrEqual(2000);
    passe(2 * MIN);
    const j = g.evaluer();
    expect(j.etat).toBe('INCERTAINE');
    expect(codes(g)).toEqual(['source_perdue', 'derive_depassee']);
    expect(g.evenementsEnAttente()[1]?.niveau).toBe('critique');
  });

  it('AUT-15 : une source muette depuis plus de DELAI_SOURCE_MS est tenue pour perdue', () => {
    const g = garde({ delaiSourceMs: DELAI_SOURCE_MS });
    g.observerSource(0);
    passe(DELAI_SOURCE_MS - 1000);
    g.evaluer();
    expect(codes(g)).toEqual([]);
    passe(2000);
    expect(g.evaluer().etat).toBe('SOURCE_PERDUE');
    expect(codes(g)).toEqual(['source_perdue']);
  });

  it('AUT-15 : saut de la source de plus de 1 s : source REJETÉE (leurrage), alerte de sécurité, aucun recalage', () => {
    const g = garde();
    const avant = g.evaluer().reference.getTime();
    g.observerSource(5000);
    g.observerSource(5000);
    expect(codes(g)).toEqual(['source_rejetee', 'source_perdue']);
    expect(g.evenementsEnAttente()[0]?.niveau).toBe('critique');
    expect(g.evaluer().reference.getTime()).toBe(avant);
    expect(g.evaluer().etat).toBe('SOURCE_PERDUE');
  });

  it('AUT-15 : la source retrouvée recale sans jamais faire reculer la référence', () => {
    const g = garde();
    g.observerSource(null);
    passe(2 * H);
    const avant = g.evaluer().reference.getTime();
    g.observerSource(50); // local en avance de 50 ms sur la source : vrai < estimation → la référence reste
    const i = g.evaluer();
    expect(i.etat).toBe('FIABLE');
    expect(i.reference.getTime()).toBeGreaterThanOrEqual(avant);
    expect(codes(g)).toEqual(['source_perdue', 'source_retrouvee']);
  });

  it('AUT-15 : saut de l’horloge murale puis source qui confirme la monotone : horloge rétablie', () => {
    const g = garde();
    passe(10 * MIN);
    saute(10 * MIN); // la murale saute de +10 min
    expect(g.evaluer().etat).toBe('INCERTAINE');
    const ref = g.evaluer().reference.getTime();
    g.observerSource(10 * MIN); // la source dit : locale en avance de 10 min → elle confirme la monotone
    expect(g.evaluer().etat).toBe('FIABLE');
    expect(g.evaluer().reference.getTime()).toBe(ref);
    expect(codes(g)).toEqual(['saut_avant', 'ecart_murale', 'horloge_retablie']);
  });

  it('AUT-15 : redémarrage avec une horloge sous le plancher persisté : saut arrière, incertaine, borne basse ≥ plancher', () => {
    const plancher = new Date(wall + 6 * H);
    const g = garde({ plancher });
    const i = g.evaluer();
    expect(i.etat).toBe('INCERTAINE');
    expect(codes(g)).toEqual(['retour_arriere_redemarrage']);
    expect(i.reference.getTime()).toBeGreaterThanOrEqual(plancher.getTime());
    expect(i.tot.getTime()).toBeGreaterThanOrEqual(plancher.getTime());
    // La source (récepteur GNSS revenu) ramène l'heure vraie, plus haute que le plancher : horloge rétablie.
    g.observerSource(-(8 * H)); // locale 8 h EN RETARD sur la source : vrai = wall + 8 h
    expect(g.evaluer().etat).toBe('FIABLE');
    expect(g.evaluer().reference.getTime()).toBe(wall + 8 * H);
    expect(codes(g)).toEqual(['retour_arriere_redemarrage', 'ecart_murale', 'horloge_retablie']); // la murale reste à corriger
  });

  it('AUT-15 : un redémarrage au-dessus du plancher reste fiable', () => {
    const g = garde({ plancher: new Date(wall - H) });
    expect(g.evaluer().fiable).toBe(true);
    expect(codes(g)).toEqual([]);
  });
});

describe('AUT-15 : échéances jugées avec prudence, certificats renouvelés avant l’écart critique', () => {
  it('AUT-15 : « certainement expiré » (tot) et « peut-être expiré » (tard) encadrent l’échéance quand l’horloge est incertaine', () => {
    const g = garde();
    saute(3 * H);
    const i = g.evaluer();
    const fin = new Date(i.reference.getTime() + 500); // échéance dans 500 ms de temps monotone
    expect(i.incertitudeMs).toBeGreaterThanOrEqual(3 * H); // l'écart observé reste dans l'incertitude
    expect(certainementExpiree(i, fin)).toBe(false);
    expect(peutEtreExpiree(i, fin)).toBe(true); // refus d'un jeton / certificat : échec fermé
    const passee = new Date(i.tot.getTime() - 1);
    expect(certainementExpiree(i, passee)).toBe(true);
  });

  it('AUT-15 : source saine : seuls les certificats peut-être expirés sont à renouveler', () => {
    const g = garde();
    g.observerSource(0);
    const maintenant = g.evaluer().reference.getTime();
    const r = certificatsARenouveler(g, [
      { empreinte: 'expire', finValidite: new Date(maintenant - 1) },
      { empreinte: 'court', finValidite: new Date(maintenant + 2 * H) },
    ]);
    expect(r.map((c) => c.empreinte)).toEqual(['expire']);
  });

  it('AUT-15 : source perdue : tout certificat qui échoit avant la fin de fiabilité (+ marge) est à renouveler MAINTENANT', () => {
    const g = garde();
    g.observerSource(0);
    const t0 = g.evaluer().reference.getTime();
    g.observerSource(null);
    passe(10 * H);
    const r = certificatsARenouveler(
      g,
      [
        { empreinte: 'avant-ecart', finValidite: new Date(t0 + 40 * H) },
        { empreinte: 'limite', finValidite: new Date(t0 + 72 * H + 23 * H) },
        { empreinte: 'long', finValidite: new Date(t0 + 72 * H + 30 * H) },
      ],
      24 * H,
    );
    expect(r.map((c) => c.empreinte)).toEqual(['avant-ecart', 'limite']);
  });
});

describe('AUT-15 : journal, alerte et plancher (PostgreSQL réel)', () => {
  it('AUT-15 AUT-12 : chaque événement est écrit UNE fois au journal (systeme:horloge), l’alerte est émise, le plancher persiste', async () => {
    const g = garde();
    const alertes: { niveau: string; message: string }[] = [];
    const emettre = (niveau: string, message: string): number => alertes.push({ niveau, message });
    const sansSource = (): Promise<number | null> => Promise.resolve(null);
    await tourHorloge(pool, g, 'noeud-a', sansSource, emettre);
    passe(MIN);
    await tourHorloge(pool, g, 'noeud-a', sansSource, emettre);
    const j = await proprietaire.query<{
      auteur: string;
      action: string;
      ressource: string;
      apres: { niveau: string };
    }>("SELECT auteur, action, ressource, apres FROM journal_audit WHERE ressource = 'noeud/noeud-a' ORDER BY numero");
    expect(j.rows.map((r) => [r.auteur, r.action, r.apres.niveau])).toEqual([
      ['systeme:horloge', 'automatique.source_perdue', 'alerte'],
    ]);
    expect(alertes).toHaveLength(1);
    expect(alertes[0]?.niveau).toBe('alerte');
    const p = await chargerPlancher(pool, 'noeud-a');
    expect(p?.getTime()).toBeGreaterThan(0);
  });

  it('AUT-15 : un saut critique est journalisé et alerté au niveau critique ; la lecture de la source qui échoue vaut « coupée »', async () => {
    const g = garde();
    const alertes: string[] = [];
    await tourHorloge(
      pool,
      g,
      'noeud-b',
      () => Promise.reject(new Error('chrony injoignable')),
      (n) => alertes.push(n),
    );
    saute(-3 * H);
    await tourHorloge(
      pool,
      g,
      'noeud-b',
      () => Promise.resolve(null),
      (n) => alertes.push(n),
    );
    const j = await proprietaire.query<{ action: string }>(
      "SELECT action FROM journal_audit WHERE ressource = 'noeud/noeud-b' ORDER BY numero",
    );
    expect(j.rows.map((r) => r.action)).toEqual(['automatique.source_perdue', 'automatique.saut_arriere']);
    expect(alertes).toEqual(['alerte', 'critique']);
  });

  it('AUT-15 : le plancher ne baisse jamais (GREATEST et trigger) et fait détecter le retour arrière après redémarrage', async () => {
    await persisterPlancher(pool, 'noeud-c', new Date(wall + 4 * H));
    await persisterPlancher(pool, 'noeud-c', new Date(wall));
    expect((await chargerPlancher(pool, 'noeud-c'))?.getTime()).toBe(wall + 4 * H);
    await expect(
      proprietaire.query("UPDATE horloge_reperes SET plancher = plancher - interval '1 hour' WHERE noeud = 'noeud-c'"),
    ).rejects.toThrow(/plancher d'horloge/);
    const apresRedemarrage = new GardeHorloge({
      murale: () => new Date(wall),
      monotone: () => mono,
      plancher: await chargerPlancher(pool, 'noeud-c'),
    });
    expect(apresRedemarrage.evaluer().etat).toBe('INCERTAINE');
    const alertes: string[] = [];
    await tourHorloge(
      pool,
      apresRedemarrage,
      'noeud-c',
      () => Promise.resolve(null),
      (n) => alertes.push(n),
    );
    const j = await proprietaire.query<{ action: string }>(
      "SELECT action FROM journal_audit WHERE ressource = 'noeud/noeud-c' ORDER BY numero",
    );
    expect(j.rows[0]?.action).toBe('automatique.retour_arriere_redemarrage');
    expect(alertes[0]).toBe('critique');
  });
});

describe('AUT-15 AUT-09 : sauts d’horloge sans perte d’écriture ni double exécution (remédiation)', () => {
  const executants = (appels: string[], pendant?: () => Promise<void>): Executants =>
    Object.fromEntries(
      Object.keys(ACTIONS_REMEDIATION).map((a) => [
        a,
        async (c: { ressource: string }) => {
          appels.push(`${a}:${c.ressource}`);
          if (pendant) await pendant();
          return { ok: true };
        },
      ]),
    );
  const depsMurale: Deps = { horloge: () => new Date(wall), emettre: () => undefined };
  const lancerAvecSaut = async (d: Deps, ressource: string, sautMs: number): Promise<string[]> => {
    await signalerPanne(pool, { ressource, region: `region-${ressource}`, domaine: 'd1' }, d);
    const appels: string[] = [];
    let liberer: () => void = () => undefined;
    const bloque = new Promise<void>((ok) => (liberer = ok));
    const premier = remedier(
      pool,
      { ressource, action: 'redemarrer_instance', acteur: 'A' },
      executants(appels, () => bloque),
      d,
    );
    for (let i = 0; i < 100 && appels.length === 0; i++) await new Promise((ok) => setTimeout(ok, 20));
    passe(30_000); // 30 s s'écoulent réellement…
    saute(sautMs); // … puis l'horloge murale saute
    await remedier(pool, { ressource, action: 'redemarrer_instance', acteur: 'B' }, executants(appels), d);
    liberer();
    await premier;
    return appels;
  };

  it('AUT-09 AUT-15 (témoin) : SANS la garde, un saut en avant de 10 min pendant l’action fait reprendre le bail : double exécution', async () => {
    const appels = await lancerAvecSaut(depsMurale, 'saut-temoin', 10 * MIN);
    expect(appels).toHaveLength(2);
  });

  it('AUT-09 AUT-15 : AVEC la garde, le même saut en avant ne fait pas reprendre le bail : une seule exécution', async () => {
    const g = garde();
    g.observerSource(0);
    const d: Deps = { horloge: horlogePrudente(g), emettre: () => undefined };
    const appels = await lancerAvecSaut(d, 'saut-garde', 10 * MIN);
    expect(appels).toEqual(['redemarrer_instance:saut-garde']);
    expect(g.evaluer().etat).toBe('INCERTAINE');
    const r = await proprietaire.query<{ resultat: string }>(
      "SELECT resultat FROM remediation_actions WHERE ressource = 'saut-garde' ORDER BY debut",
    );
    expect(r.rows.map((x) => x.resultat)).toEqual(['reussie']);
  });

  it('AUT-15 : un saut en arrière de 2 h ne perd aucune écriture et les horodatages d’actions ne reculent pas', async () => {
    const g = garde();
    g.observerSource(0);
    const d: Deps = { horloge: horlogePrudente(g), emettre: () => undefined };
    const avantAudit = Number((await proprietaire.query('SELECT count(*)::int AS n FROM journal_audit')).rows[0].n);
    for (const [i, saut] of [0, -2 * H, 0].entries()) {
      saute(saut);
      passe(MIN);
      const r = `arriere-${String(i)}`;
      await signalerPanne(pool, { ressource: r, region: `region-${r}`, domaine: 'd1' }, d);
      const x = await remedier(pool, { ressource: r, action: 'redemarrer_instance', acteur: 'A' }, executants([]), d);
      expect(x.statut).toBe('reussie');
    }
    const a = await proprietaire.query<{ debut: Date }>(
      "SELECT debut FROM remediation_actions WHERE ressource LIKE 'arriere-%' ORDER BY id",
    );
    const t = a.rows.map((x) => x.debut.getTime());
    expect(t).toHaveLength(3);
    expect(t[1]).toBeGreaterThanOrEqual(t[0] as number);
    expect(t[2]).toBeGreaterThanOrEqual(t[1] as number);
    // 3 pannes × (demarree + terminee + automatique.*) : rien de perdu.
    const apres = Number((await proprietaire.query('SELECT count(*)::int AS n FROM journal_audit')).rows[0].n);
    expect(apres - avantAudit).toBe(9);
  });

  it('AUT-09 AUT-15 : la reprise d’un bail reste possible une fois la source retrouvée et le bail réellement écoulé', async () => {
    const g = garde();
    g.observerSource(0);
    const d: Deps = { horloge: horlogePrudente(g), emettre: () => undefined };
    await signalerPanne(pool, { ressource: 'reprise-ok', region: 'region-reprise-ok', domaine: 'd1' }, d);
    const appels: string[] = [];
    let liberer: () => void = () => undefined;
    const bloque = new Promise<void>((ok) => (liberer = ok));
    const premier = remedier(
      pool,
      { ressource: 'reprise-ok', action: 'redemarrer_instance', acteur: 'A' },
      executants(appels, () => bloque),
      d,
    );
    for (let i = 0; i < 100 && appels.length === 0; i++) await new Promise((ok) => setTimeout(ok, 20));
    passe(BAIL_MS + 1000); // l'acteur A a disparu : le temps passe réellement
    g.observerSource(0);
    const reprise = await remedier(
      pool,
      { ressource: 'reprise-ok', action: 'redemarrer_instance', acteur: 'B' },
      executants(appels),
      d,
    );
    expect(reprise).toMatchObject({ statut: 'reussie', tentative: 2 });
    liberer();
    expect(await premier).toMatchObject({ statut: 'abandonnee' });
  });
});
