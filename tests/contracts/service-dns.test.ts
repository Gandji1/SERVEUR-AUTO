/**
 * T2-02 — zones du service de résolution lues par l'API au démarrage (SOUVERAIN_DNS_CONFIG). Le modèle livré
 * (infra/dns/service-dns.exemple.json) une fois rempli est accepté ; non rempli, ou faux, il est refusé AU
 * DÉMARRAGE (jamais une réconciliation qui échoue ensuite à chaque tour). Obligatoire en production.
 */
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { zonesDnsDeLEnvironnement } from '../../apps/api/src/principal.js';

const MODELE = readFileSync(new URL('../../infra/dns/service-dns.exemple.json', import.meta.url), 'utf8');
const dossier = mkdtempSync(join(tmpdir(), 'service-dns-'));
let n = 0;
const env = (contenu: string): Record<string, string> => {
  const f = join(dossier, `${String((n += 1))}.json`);
  writeFileSync(f, contenu);
  return { SOUVERAIN_DNS_CONFIG: f };
};
const rempli = MODELE.replaceAll('@DOMAINE_AMORCAGE@', 'amorcage.example')
  .replaceAll('@ADRESSE_PUBLIQUE_GW_1@', '192.0.2.1')
  .replaceAll('@ADRESSE_PUBLIQUE_GW_2@', '192.0.2.2');

describe('T2-02 — zones du service de résolution (SOUVERAIN_DNS_CONFIG)', () => {
  it('DNS-12 : modèle rempli accepté ; absent : refusé en production, réconciliation inactive en dev', () => {
    const c = zonesDnsDeLEnvironnement(env(rempli), 'prod');
    expect(c?.zoneAmorcage).toBe('amorcage.example');
    expect(c?.parametres.regions.map((r) => r.nom)).toEqual(['mere']);
    expect(zonesDnsDeLEnvironnement({}, 'dev')).toBeUndefined();
    expect(() => zonesDnsDeLEnvironnement({}, 'prod')).toThrow(/SOUVERAIN_DNS_CONFIG requise/);
  });

  it('DNS-11 : modèle non rempli ou valeurs fausses refusés au démarrage', () => {
    expect(() => zonesDnsDeLEnvironnement(env(MODELE), 'dev')).toThrow(/SOUVERAIN_DNS_CONFIG invalide/);
    const c = JSON.parse(rempli) as {
      parametres: { regions: { adressesLocales: string[] }[]; serveursNoms: string[] };
    };
    const regions = c.parametres.regions.map((r) => ({ ...r, adressesLocales: ["10.70.0.31'}) os.exit() --"] }));
    expect(() =>
      zonesDnsDeLEnvironnement(env(JSON.stringify({ ...c, parametres: { ...c.parametres, regions } })), 'dev'),
    ).toThrow(/SOUVERAIN_DNS_CONFIG invalide/);
    expect(() =>
      zonesDnsDeLEnvironnement(
        env(JSON.stringify({ ...c, parametres: { ...c.parametres, serveursNoms: ['ns 1'] } })),
        'dev',
      ),
    ).toThrow(/SOUVERAIN_DNS_CONFIG invalide/);
  });
});
