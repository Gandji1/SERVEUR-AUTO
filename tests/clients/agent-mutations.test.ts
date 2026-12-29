/**
 * Mutations du client de bureau (clients/agent/outils/mutations.sh) : quatorze règles sont cassées une à une dans le
 * code ; chacune doit faire échouer au moins un essai Go, puis le fichier est restauré (ENG-07 : la preuve de
 * détection est exécutée, non déclarée).
 *
 * Règles couvertes : CLI-06 et INV-02 (nom hors extension), CLI-14 (écoute hors bouclage), CLI-12 et SEC-11
 * (signature, retour en arrière), CLI-11 (révoquée, ancienne, rejouée, non signée), CLI-17 (origine étrangère),
 * CLI-16 (ordre du retrait, restauration), CLI-08 (une activité par heure), CLI-15 et INV-08 (repli local).
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { MODULE, lancer } from './outils/agent.js';

describe('CLI-06 CLI-11 CLI-12 CLI-14 CLI-15 CLI-16 CLI-17 INV-02 SEC-11 : mutations détectées', () => {
  it("chaque mutation fait échouer un essai, aucune ne survit, le code est restauré à l'identique", () => {
    const avant = [
      'internal/dnsd/serveur.go',
      'internal/magasin/magasin.go',
      'internal/maj/maj.go',
      'internal/systeme/moteur.go',
    ].map((f) => readFileSync(join(MODULE, f), 'utf8'));
    const r = lancer('bash', [join(MODULE, 'outils/mutations.sh')], {
      env: { ...process.env, GOTOOLCHAIN: 'local' },
      timeout: 900_000,
    });
    const lignes = r.stdout.split('\n').filter((l) => /^M\d\d /.test(l));
    expect(lignes).toHaveLength(14);
    for (const l of lignes) expect(l, l).toMatch(/^M\d\d ROUGE /);
    expect(r.stdout).toContain('survivantes ou inapplicables : 0');
    expect(r.status).toBe(0);
    const apres = [
      'internal/dnsd/serveur.go',
      'internal/magasin/magasin.go',
      'internal/maj/maj.go',
      'internal/systeme/moteur.go',
    ].map((f) => readFileSync(join(MODULE, f), 'utf8'));
    expect(apres).toEqual(avant);
  }, 900_000);
});
