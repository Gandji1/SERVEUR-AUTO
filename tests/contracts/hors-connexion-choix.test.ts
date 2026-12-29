/**
 * APP-17, CLI-30, CLI-23 — le choix « hors connexion » : table de correspondance UNIQUE, validation, fusion dans le manifeste
 * (validée par le schéma existant), valeurs par défaut inchangées (100 Mo, 35 jours), injection de l'enregistrement.
 */
import { describe, expect, it } from 'vitest';
import {
  BALISE_AUTO,
  choixDeLOffline,
  DUREE_CONSERVATION_JOURS,
  fusionnerChoixDansManifeste,
  genererClientHorsConnexion,
  genererServiceWorker,
  injecterEnregistrement,
  MODE_PAR_DEFAUT,
  MODES_HORS_CONNEXION,
  NIVEAU_DU_MODE,
  offlineDuChoix,
  politiqueHorsConnexion,
  QUOTA_DEFAUT_MO,
  validerChoix,
  validerManifeste,
} from '@souverainnet/contracts';

describe('CLI-30 : la table de correspondance est unique et le défaut est désactivé', () => {
  it('CLI-30 : desactive=aucun, lecture=L, lecture_ecriture_differee=A, ilot_local=N', () => {
    expect(NIVEAU_DU_MODE).toEqual({
      desactive: 'aucun',
      lecture: 'L',
      lecture_ecriture_differee: 'A',
      ilot_local: 'N',
    });
    expect(MODES_HORS_CONNEXION).toHaveLength(4);
    expect(MODE_PAR_DEFAUT).toBe('desactive');
  });
  it('APP-17 : sans bloc offline le choix lu est « desactive » ; chaque mode survit à l’aller-retour', () => {
    expect(choixDeLOffline(undefined)).toEqual({ mode: 'desactive' });
    expect(choixDeLOffline({ level: 'aucun' })).toEqual({ mode: 'desactive' });
    expect(choixDeLOffline({ level: 'L', routes: ['/'] })).toEqual({ mode: 'lecture', routes: ['/'] });
    expect(choixDeLOffline({ level: 'A', routes: ['/'], quotaMb: 3, syncSdk: 'souverain-sync/v1' })).toEqual({
      mode: 'lecture_ecriture_differee',
      routes: ['/'],
      quotaMb: 3,
    });
  });
  it('CLI-22 CLI-23 : les valeurs par défaut de coordination.md ne bougent pas (100 Mo, 35 jours)', () => {
    expect(QUOTA_DEFAUT_MO).toBe(100);
    expect(DUREE_CONSERVATION_JOURS).toBe(35);
    const o = offlineDuChoix({ mode: 'lecture' }, undefined, true);
    expect(o.ok && o.valeur).toEqual({ level: 'L', routes: ['/*'] });
    expect(politiqueHorsConnexion(o.ok ? o.valeur : undefined).quotaOctets).toBe(100 * 1024 * 1024);
  });
});

describe('APP-17 : validation du choix', () => {
  it.each([
    [null],
    ['lecture'],
    [[]],
    [{}],
    [{ mode: 'toujours' }],
    [{ mode: 'lecture', routes: [] }],
    [{ mode: 'lecture', routes: ['sans-barre'] }],
    [{ mode: 'lecture', routes: ['/a/../b'] }],
    [{ mode: 'lecture', routes: ['/%2e%2e/x'] }],
    [{ mode: 'lecture', quotaMb: 0 }],
    [{ mode: 'lecture', quotaMb: 1025 }],
    [{ mode: 'lecture', quotaMb: 2.5 }],
    [{ mode: 'lecture', surprise: true }],
  ])('APP-17 : %j est refusé (400)', (brut) => {
    const r = validerChoix(brut);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.statut).toBe(400);
  });
  it('APP-17 : desactive avec routes ou quota est incohérent (422) ; ilot_local est refusé clairement (501)', () => {
    const a = offlineDuChoix({ mode: 'desactive', routes: ['/'] }, undefined, true);
    expect(a).toMatchObject({ ok: false, code: 'OFFLINE_CHOICE_INCOHERENT', statut: 422 });
    const b = offlineDuChoix({ mode: 'ilot_local' }, undefined, true);
    expect(b).toMatchObject({ ok: false, code: 'OFFLINE_ISLAND_NOT_DELIVERED', statut: 501 });
  });
  it('APP-17 : hors site statique, les routes sont obligatoires ; elles viennent du fichier si le choix n’en donne pas', () => {
    expect(offlineDuChoix({ mode: 'lecture' }, undefined, false)).toMatchObject({
      ok: false,
      code: 'OFFLINE_ROUTES_REQUIRED',
    });
    expect(offlineDuChoix({ mode: 'lecture' }, { level: 'A', routes: ['/x'], quotaMb: 9 }, false)).toEqual({
      ok: true,
      valeur: { level: 'L', routes: ['/x'], quotaMb: 9 },
    });
    expect(offlineDuChoix({ mode: 'lecture', routes: ['/y'] }, { level: 'A', routes: ['/x'] }, false)).toEqual({
      ok: true,
      valeur: { level: 'L', routes: ['/y'] },
    });
  });
});

const base = (spec: Record<string, unknown>): { spec: Record<string, unknown>; [k: string]: unknown } => ({
  apiVersion: 'souverain/v1',
  kind: 'Application',
  metadata: { name: 'demo', organization: 'org' },
  spec: {
    domain: 'demo.bni',
    template: 'web',
    class: 'statique',
    region: 'mere',
    source: { archive: { sha256: 'a'.repeat(64) } },
    ...spec,
  },
});

describe('APP-17 : la fusion donne un manifeste VALIDE par le schéma existant', () => {
  const ctx = {
    quotas: { memoireOctets: 2 ** 40, processeurMillicoeurs: 10 ** 6, disqueOctets: 2 ** 50 },
    registreInterne: 'r',
  };
  for (const mode of ['desactive', 'lecture', 'lecture_ecriture_differee'] as const) {
    it(`APP-17 : ${mode} sur un site statique produit un manifeste sans erreur d'offline`, () => {
      const r = fusionnerChoixDansManifeste(base({}), { mode });
      expect(r.ok).toBe(true);
      if (!r.ok) return;
      expect(validerManifeste(r.valeur, ctx).filter((e) => e.chemin.startsWith('/spec/offline'))).toEqual([]);
      expect((r.valeur.spec['offline'] as { level?: string } | undefined)?.level).toBe(
        mode === 'desactive' ? undefined : mode === 'lecture' ? 'L' : 'A',
      );
    });
  }
  it('APP-17 : le choix explicite prime sur le bloc offline du manifeste ; desactive le retire', () => {
    const m = base({ offline: { level: 'A', routes: ['/x'], syncSdk: 'souverain-sync/v1' } });
    const l = fusionnerChoixDansManifeste(m, { mode: 'lecture' });
    expect(l.ok && l.valeur.spec['offline']).toEqual({ level: 'L', routes: ['/x'] });
    const d = fusionnerChoixDansManifeste(m, { mode: 'desactive' });
    expect(d.ok && 'offline' in d.valeur.spec).toBe(false);
    // L'original n'est jamais modifié.
    expect(m.spec['offline']).toMatchObject({ level: 'A' });
  });
});

describe('CLI-23 : l’enregistrement automatique n’est ajouté que si l’option est active', () => {
  const page = '<!doctype html><html><head><title>t</title></head><body><p>x</p></body></html>';
  it('CLI-23 : option active → une balise avant </head> ; désactivée → page inchangée', () => {
    const avec = injecterEnregistrement(page, true);
    expect(avec).toContain(BALISE_AUTO);
    expect(avec.indexOf(BALISE_AUTO)).toBeLessThan(avec.indexOf('</head>'));
    expect(injecterEnregistrement(page, false)).toBe(page);
  });
  it('CLI-23 : idempotent ; retirable à l’identique ; pas de </head> : avant </body> ou en fin', () => {
    const avec = injecterEnregistrement(page, true);
    expect(injecterEnregistrement(avec, true)).toBe(avec);
    expect(injecterEnregistrement(avec, false)).toBe(page);
    expect(injecterEnregistrement('<body>a</body>', true)).toContain(`${BALISE_AUTO}\n</body>`);
    expect(injecterEnregistrement('bonjour', true)).toContain(BALISE_AUTO);
  });
  it('CLI-23 : un site qui charge déjà la bibliothèque lui-même n’est pas modifié', () => {
    const soi = '<head><script src="/_souverain/hors-connexion.js"></script></head>';
    expect(injecterEnregistrement(soi, true)).toBe(soi);
  });
  it('CLI-23 : la bibliothèque s’initialise seule sur une balise « auto », sans hôte externe, et laisse la main à un site qui a initialisé', () => {
    const js = genererClientHorsConnexion();
    expect(js).toContain('data-souverain-hc');
    expect(js).toContain('__souverainHcInit');
    expect(js).not.toMatch(/https?:\/\/(?!www\.w3\.org)/);
    expect(genererServiceWorker(politiqueHorsConnexion({ level: 'L', routes: ['/*'] }))).toContain('decouvrir');
  });
});
