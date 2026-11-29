/** Aperçu local (infra/dev/apercu.sh) : confort du profil dev, refusé en prod (docs/securite/verrouillage.md). */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { demarrer, semerDemonstration } from '../../apps/api/src/principal.js';

const script = readFileSync(new URL('../../infra/dev/apercu.sh', import.meta.url), 'utf8');

describe('ENG-10 et verrouillage — aperçu local', () => {
  it('ENG-10 : les données de démonstration sont refusées hors du profil dev', async () => {
    await expect(semerDemonstration('prod', 'postgres://x@127.0.0.1:1/x')).rejects.toThrow(
      'refusées hors du profil dev',
    );
  });

  it('ENG-10 : sans profil déclaré, le plan de contrôle démarre en prod et exige toute sa configuration', async () => {
    await expect(demarrer({})).rejects.toThrow('SOUVERAIN_PG_MIGRATION');
    await expect(demarrer({ SOUVERAIN_PROFIL: 'essai' })).rejects.toThrow('dev ou prod');
  });

  it('ENG-10 : l’aperçu n’écoute que sur la boucle locale, en profil dev, avec des images figées par empreinte', () => {
    expect(script).toContain('export SOUVERAIN_PROFIL=dev');
    for (const p of script.matchAll(/-p "([^"]+)"/g)) expect(p[1]).toMatch(/^127\.0\.0\.1:/);
    expect(script).toContain('SOUVERAIN_ECOUTE=127.0.0.1:8080');
    expect(script).toMatch(/image\(\)[\s\S]*versions\.lock/);
    expect(script).not.toMatch(/:latest\b/);
  });
});
