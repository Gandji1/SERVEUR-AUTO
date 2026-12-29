/**
 * EXP-05, ADM-07 — écran Maintenance : chaque procédure renvoie à un document qui existe dans le dépôt, chaque libellé est au
 * catalogue français, et le contrat de la console (routes appelées) est celui de l'API (contrats/openapi.yaml).
 */
import { existsSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { PROCEDURES } from '../../apps/web/src/donnees/runbooks.js';
import { t, tSi } from '../../apps/web/src/messages.js';

const RACINE = new URL('../../', import.meta.url).pathname;

describe('EXP-05, ADM-07 — procédures par situation', () => {
  it('EXP-05 : chaque procédure renvoie à un document existant et liste au moins une vérification', () => {
    expect(PROCEDURES.length).toBeGreaterThanOrEqual(10);
    expect(new Set(PROCEDURES.map((p) => p.id)).size).toBe(PROCEDURES.length);
    for (const p of PROCEDURES) {
      expect(existsSync(`${RACINE}${p.document}`), p.document).toBe(true);
      expect(p.document.startsWith('docs/'), p.document).toBe(true);
      expect(p.verifications.length, p.id).toBeGreaterThan(0);
    }
  });

  it('ADM-07 : situations et vérifications sont au catalogue (jamais la clé brute), sans doublon de texte', () => {
    const textes = new Set<string>();
    for (const p of PROCEDURES)
      for (const c of [p.situation, ...p.verifications]) {
        const texte = t(c);
        expect(texte, c).not.toBe(c);
        expect(texte.length, c).toBeGreaterThan(8);
        textes.add(texte);
      }
    expect(textes.size).toBe(PROCEDURES.reduce((n, p) => n + 1 + p.verifications.length, 0));
  });

  it('ADM-07 : les états de fenêtre et la portée des jetons de poste ont un libellé', () => {
    for (const e of ['PLANIFIEE', 'EN_COURS', 'TERMINEE', 'ANNULEE'])
      expect(tSi(`maint.fenetre_etat.${e}`), e).toBeDefined();
    for (const p of ['lire', 'proposer']) expect(tSi(`maint.poste_portee.${p}`), p).toBeDefined();
    expect(tSi('maint.proposition_origine.poste_amelioration')).toBeDefined();
  });

  it('EXP-05 : toutes les routes appelées par l’écran existent au contrat', () => {
    const contrat = readFileSync(`${RACINE}contracts/openapi.yaml`, 'utf8');
    const ecrans = ['Maintenance.tsx', 'MaintenanceGestion.tsx']
      .map((f) => readFileSync(`${RACINE}apps/web/src/ecrans/${f}`, 'utf8'))
      .join('\n');
    const chemins = [...ecrans.matchAll(/['`](\/(?:maintenance|remediations)[^'`?]*)/g)].map((m) => m[1] ?? '');
    expect(chemins.length).toBeGreaterThanOrEqual(8);
    for (const c of chemins) {
      const modele = c.replaceAll(/\$\{[^}]+\}/g, '{x}');
      const prefixe = modele.split('{x}')[0] ?? modele;
      expect(contrat.includes(`  ${prefixe}`), modele).toBe(true);
    }
  });
});
