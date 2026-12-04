/**
 * T2-02 — configuration du service de résolution lue par l'API au démarrage (SOUVERAIN_DNS_CONFIG). Le
 * modèle livré (infra/dns/service-dns.exemple.json) une fois rempli est accepté ; non rempli, ou faux, il est
 * refusé AU DÉMARRAGE (jamais un service qui échoue ensuite à chaque tour).
 */
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { serviceDnsDeLEnvironnement } from '../../apps/api/src/principal.js';

const MODELE = readFileSync(new URL('../../infra/dns/service-dns.exemple.json', import.meta.url), 'utf8');
const dossier = mkdtempSync(join(tmpdir(), 'service-dns-'));
const cle = join(dossier, 'cle');
writeFileSync(cle, 'cle-essai\n');
const env = (contenu: string): Record<string, string> => {
  const f = join(dossier, `${String(Math.random()).slice(2)}.json`);
  writeFileSync(f, contenu);
  return { SOUVERAIN_DNS_CONFIG: f, SOUVERAIN_DNS_CLE_FICHIER: cle };
};
const rempli = MODELE.replaceAll('@DOMAINE_AMORCAGE@', 'amorcage.example')
  .replaceAll('@ADRESSE_PUBLIQUE_GW_1@', '192.0.2.1')
  .replaceAll('@ADRESSE_PUBLIQUE_GW_2@', '192.0.2.2');

describe('T2-02 — configuration du service DNS', () => {
  it('DNS-12 : modèle rempli accepté (deux secondaires) ; absent, le service ne démarre pas', () => {
    const s = serviceDnsDeLEnvironnement(env(rempli));
    expect(s?.porte.secondaires).toEqual(['http://10.70.0.22:8081', 'http://10.70.0.23:8081']);
    expect(s?.cfg.zoneAmorcage).toBe('amorcage.example');
    expect(serviceDnsDeLEnvironnement({})).toBeUndefined();
  });

  it('DNS-11, DNS-12 : modèle non rempli ou valeurs fausses refusés au démarrage', () => {
    expect(() => serviceDnsDeLEnvironnement(env(MODELE))).toThrow(/SOUVERAIN_DNS_CONFIG invalide/);
    const c = JSON.parse(rempli) as { secondaires: string[]; primaire: { adresse: string } };
    expect(() => serviceDnsDeLEnvironnement(env(JSON.stringify({ ...c, secondaires: [c.secondaires[0]] })))).toThrow(
      /deux secondaires/,
    );
    expect(() =>
      serviceDnsDeLEnvironnement(env(JSON.stringify({ ...c, primaire: { ...c.primaire, adresse: 'primaire' } }))),
    ).toThrow(/adresse du primaire/);
    // Clé absente : refus.
    expect(() =>
      serviceDnsDeLEnvironnement({ SOUVERAIN_DNS_CONFIG: env(rempli)['SOUVERAIN_DNS_CONFIG'] ?? '' }),
    ).toThrow(/SOUVERAIN_DNS_CLE_FICHIER/);
  });
});
