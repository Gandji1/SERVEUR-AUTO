/**
 * P0-1, ADM-07, ADM-01 — écran « Réglages » : validation de saisie (type, bornes, énumération), libellés français résolus,
 * lecture seule hors du droit `plateforme.configurer`, appel PUT du client (Idempotency-Key, corps) et correspondance
 * des bornes de l'écran avec la liste fermée de l'API.
 */
import { readFileSync } from 'node:fs';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DEFINITIONS } from '../../apps/api/src/domaine/reglages-plateforme.js';
import { ClientApi } from '../../apps/web/src/donnees/api.js';
import { permis, ROLES_PLATEFORME } from '../../apps/web/src/donnees/droits.js';
import { DROIT_REGLAGES, motifValide, Reglages, validerSaisie } from '../../apps/web/src/ecrans/Reglages.js';
import { frReglages } from '../../apps/web/src/console/messages-reglages.js';
import { t } from '../../apps/web/src/messages.js';

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('P0-1, ADM-07 — validation de saisie de l’écran Réglages', () => {
  const entier = { type: 'entier', min: 20, max: 1000 } as const;
  it('P0-1 : entier dans les bornes accepté ; hors bornes, décimal, texte, vide refusés en français', () => {
    expect(validerSaisie(entier, '20')).toEqual({ valeur: 20 });
    expect(validerSaisie(entier, ' 1000 ')).toEqual({ valeur: 1000 });
    for (const brut of ['19', '1001', '-5', '50.5', 'abc', '', '1e3']) {
      const r = validerSaisie(entier, brut);
      expect(r, brut).toHaveProperty('erreur');
      expect((r as { erreur: string }).erreur, brut).not.toMatch(/^(reglages|erreur)\./);
    }
    expect(validerSaisie(entier, '19')).toEqual({ erreur: t('reglages.erreur.bornes', { min: '20', max: '1000' }) });
  });
  it('P0-1 : énumération — seule une valeur proposée passe', () => {
    const e = { type: 'enumeration', valeurs: ['none', 'reject'] } as const;
    expect(validerSaisie(e, 'none')).toEqual({ valeur: 'none' });
    expect(validerSaisie(e, 'autre')).toEqual({ erreur: t('reglages.erreur.enumeration') });
  });
  it('P0-1 : le motif exige 3 à 500 caractères utiles', () => {
    expect([motifValide(''), motifValide('  a '), motifValide('abc'), motifValide('x'.repeat(501))]).toEqual([
      false,
      false,
      true,
      false,
    ]);
  });
  it('P0-1 : les bornes de l’écran sont celles de la liste fermée de l’API (une seule source) — chaque défaut est accepté', () => {
    for (const d of DEFINITIONS) {
      expect(validerSaisie(d, String(d.defaut)), d.cle).toEqual({ valeur: d.defaut });
      if (d.max !== undefined) expect(validerSaisie(d, String(d.max + 1)), d.cle).toHaveProperty('erreur');
    }
  });
});

describe('ADM-07 — libellés français de l’écran Réglages', () => {
  it('ADM-07 : toute clé de catalogue citée par l’écran existe ; aucune n’est affichée telle quelle', () => {
    const source = readFileSync(new URL('../../apps/web/src/ecrans/Reglages.tsx', import.meta.url), 'utf8');
    const cites = new Set(
      [...source.matchAll(/(?:t\(|cle=|titre: |nom=|vide=)'((?:reglages|nav|erreur)\.[a-z_.A-Z]+)'/g)].map(
        (m) => m[1] ?? '',
      ),
    );
    expect(cites.size).toBeGreaterThan(15);
    for (const k of cites) expect(Object.keys(frReglages).concat(['nav.reglages']), k).toContain(k);
    for (const [k, v] of Object.entries(frReglages)) expect(t(k as never), k).toBe(v);
  });
});

describe('ADM-01, ADM-07 — rendu selon le droit', () => {
  const api = new ClientApi();
  const rendre = (peut: (a: string) => boolean): string =>
    renderToStaticMarkup(createElement(Reglages, { api, surJournal: () => undefined, peut }));
  it('ADM-01 : seul le super-administrateur a le droit plateforme.configurer ; les autres rôles voient la note de lecture seule', () => {
    const avec = ROLES_PLATEFORME.filter((r) => permis(r, DROIT_REGLAGES));
    expect(avec).toEqual(['super_administrateur']);
    for (const r of ROLES_PLATEFORME) {
      const html = rendre((a) => permis(r, a));
      expect(html).toContain(`<h1>${t('nav.reglages')}</h1>`);
      expect(html.includes(t('reglages.role_sans_droit')), r).toBe(r !== 'super_administrateur');
    }
  });
});

describe('P0-1, API-04 — appel PUT du client', () => {
  it('P0-1 : PUT avec Idempotency-Key UUID, corps JSON, session du panneau ; l’erreur 409 est dite en français', async () => {
    const appels: { url: string; init: RequestInit }[] = [];
    vi.stubGlobal('fetch', (url: string, init: RequestInit) => {
      appels.push({ url, init });
      return Promise.resolve(
        appels.length === 1
          ? new Response(JSON.stringify({ cle: 'debit.lecture.rafale', valeur: 50, version: 1 }), { status: 200 })
          : new Response(JSON.stringify({ code: 'CONFLICT_RETRY', title: 'x' }), { status: 409 }),
      );
    });
    const api = new ClientApi();
    const r = await api.remplacer<{ version: number }>('/settings/debit.lecture.rafale', {
      valeur: 50,
      version: 0,
      motif: 'essai',
    });
    expect(r.version).toBe(1);
    expect(appels[0]?.url).toBe('/api/v1/settings/debit.lecture.rafale');
    expect(appels[0]?.init.method).toBe('PUT');
    const h = appels[0]?.init.headers as Record<string, string>;
    expect(h['idempotency-key']).toMatch(/^[0-9a-f-]{36}$/);
    expect(h['content-type']).toBe('application/json');
    expect(JSON.parse(appels[0]?.init.body as string)).toEqual({ valeur: 50, version: 0, motif: 'essai' });
    await expect(
      api.remplacer('/settings/debit.lecture.rafale', { valeur: 60, version: 0, motif: 'essai' }),
    ).rejects.toThrow(t('erreur.CONFLICT_RETRY'));
  });
});
