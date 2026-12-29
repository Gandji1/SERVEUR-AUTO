/**
 * Mutations du repli et de l'installation administrée (clients/agent/outils/mutations-repli.sh) : dix-huit règles sont
 * cassées une à une dans une COPIE du code ; chacune doit faire échouer au moins un essai Go (ENG-07 : la preuve de
 * détection est exécutée, non déclarée). Le dépôt n'est jamais modifié : les fichiers visés sont relus avant et après.
 *
 * Règles couvertes : CLI-28 (étape 2 sautée, ordre changé, second domaine pris pour le principal, passerelle en défaut
 * prise pour un relais, ports autres que 443), CLI-21 (une seule adresse, ECH jamais essayé, un seul domaine, un seul
 * bureau d'enregistrement), CLI-03 (fichier hors ligne non signé, plus ancien, sous une extension de l'écosystème),
 * CLI-05 (nom non contrôlé), CLI-06 et INV-02 (nom hors extension), CLI-19 et CLI-26 (activation silencieuse sans
 * décision, décision non signée, sans consentement explicite).
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { MODULE, lancer } from './outils/agent.js';

const VISES = [
  'internal/repli/repli.go',
  'internal/repli/fichier.go',
  'internal/repli/dns.go',
  'internal/config/repli.go',
  'internal/administre/administre.go',
  'cmd/souverain-agent/activation.go',
  'cmd/souverain-agent/repli.go',
];

describe('CLI-28 CLI-21 CLI-03 CLI-19 CLI-26 : mutations du repli détectées', () => {
  it("chaque mutation fait échouer un essai, aucune ne survit, le code est restauré à l'identique", () => {
    const avant = VISES.map((f) => readFileSync(join(MODULE, f), 'utf8'));
    const r = lancer('bash', [join(MODULE, 'outils/mutations-repli.sh')], {
      env: { ...process.env, GOTOOLCHAIN: 'local' },
      timeout: 900_000,
    });
    const lignes = r.stdout.split('\n').filter((l) => /^M\d\d /.test(l));
    expect(lignes).toHaveLength(18);
    for (const l of lignes) expect(l, l).toMatch(/^M\d\d ROUGE /);
    expect(r.stdout).toContain('survivantes ou inapplicables : 0');
    expect(r.status).toBe(0);
    expect(VISES.map((f) => readFileSync(join(MODULE, f), 'utf8'))).toEqual(avant);
  }, 900_000);
});
