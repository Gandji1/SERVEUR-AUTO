import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  Consommateur,
  signerCrochet,
  validerEvenement,
  verifierCrochet,
  type Evenement,
} from '../../contracts/src/evenements.js';
import { chargerManifeste, octets } from '../../contracts/src/manifeste.js';

const graine = Number(process.env['FC_SEED']);
const evenement = (sequence = 1, id = '0190a0b0-0000-7000-8000-000000000001'): Evenement => ({
  id,
  type: 'nom.reserve',
  version: 1,
  agregat: { type: 'nom', id: '0190a0b0-0000-7000-8000-0000000000aa' },
  sequence,
  survenuLe: '2026-11-28T10:00:00Z',
  correlation: 'a'.repeat(32),
  donnees: { etiquette: 'boutique' },
});

describe('ENG-02 — contrat des événements', () => {
  it('ENG-02 : une enveloppe conforme est acceptée ; champ inconnu ou identifiant non v7 refusés', () => {
    expect(validerEvenement(evenement())).toEqual([]);
    expect(validerEvenement({ ...evenement(), extra: 1 })).not.toEqual([]);
    expect(validerEvenement({ ...evenement(), id: '6b1f0c1e-7d0a-4c57-9d0e-3f6d2c8a1b42' })).not.toEqual([]);
    expect(validerEvenement({ ...evenement(), type: 'NomReserve' })).not.toEqual([]);
  });

  it('ADM-12 : aucune donnée nommée comme un secret, même imbriquée', () => {
    expect(validerEvenement({ ...evenement(), donnees: { compte: { motDePasse: 'x' } } })).toEqual([
      '/donnees/compte/motDePasse secret interdit dans un événement (ADM-12)',
    ]);
    expect(validerEvenement({ ...evenement(), donnees: { jeton: 'x' } })).toHaveLength(1);
    expect(
      validerEvenement({
        ...evenement(),
        donnees: { jeton: '[masqué]', jeton_id: '0190a0b0-0000-7000-8000-000000000001' },
      }),
    ).toEqual([]);
    expect(validerEvenement({ ...evenement(), donnees: { liste: [{ note: `sk-${'a'.repeat(24)}` }] } })).toEqual([
      '/donnees/liste/0/note valeur secrète interdite dans un événement (ADM-12)',
    ]);
    expect(validerEvenement({ ...evenement(), donnees: { 'p\u0430ssword': 'x' } })).toHaveLength(1);
  });

  it('INV-07 : rejouer ou désordonner une livraison au moins une fois ne produit aucun effet double', () => {
    fc.assert(
      fc.property(fc.array(fc.integer({ min: 1, max: 6 }), { minLength: 1, maxLength: 40 }), (livraisons) => {
        const c = new Consommateur();
        const effets: number[] = [];
        for (const n of livraisons)
          c.appliquer(evenement(n, `0190a0b0-0000-7000-8000-${String(n).padStart(12, '0')}`), (e) =>
            effets.push(e.sequence),
          );
        expect(new Set(effets).size).toBe(effets.length);
        expect([...effets].sort((a, b) => a - b)).toEqual(effets);
      }),
      { seed: graine, numRuns: 1000 },
    );
    const c = new Consommateur();
    expect(c.appliquer(evenement(1), () => undefined)).toBe('applique');
    expect(c.appliquer(evenement(1), () => undefined)).toBe('doublon');
    expect(c.appliquer(evenement(1, '0190a0b0-0000-7000-8000-000000000009'), () => undefined)).toBe('perime');
  });
});

describe('API-06 — crochets sortants signés (Standard Webhooks)', () => {
  const maintenant = Date.UTC(2026, 10, 28, 10);
  const secret = Buffer.alloc(32, 7);
  const id = '0190a0b0-0000-7000-8000-000000000001';
  it('API-06 : une signature correcte et récente est acceptée', () => {
    const e = signerCrochet([secret], id, '{"a":1}', maintenant);
    expect(e['webhook-id']).toBe(id);
    expect(e['webhook-signature']).toMatch(/^v1,[A-Za-z0-9+/]{43}=$/);
    expect(verifierCrochet(secret, '{"a":1}', e, maintenant + 1000)).toBe(true);
  });
  it('API-06 : corps altéré, mauvais secret, autre identifiant, signature trop ancienne ou en-tête malformé refusés', () => {
    const e = signerCrochet([secret], id, '{"a":1}', maintenant);
    expect(verifierCrochet(secret, '{"a":2}', e, maintenant)).toBe(false);
    expect(verifierCrochet(Buffer.alloc(32, 8), '{"a":1}', e, maintenant)).toBe(false);
    expect(verifierCrochet(secret, '{"a":1}', { ...e, 'webhook-id': `${id.slice(0, -1)}2` }, maintenant)).toBe(false);
    expect(verifierCrochet(secret, '{"a":1}', e, maintenant + 301_000)).toBe(false);
    expect(verifierCrochet(secret, '{"a":1}', { ...e, 'webhook-signature': 'v1=abc' }, maintenant)).toBe(false);
    expect(verifierCrochet(secret, '{"a":1}', { ...e, 'webhook-timestamp': '1e9' }, maintenant)).toBe(false);
  });
  it('API-06 : interopérabilité — vecteur de référence de la spécification Standard Webhooks, calculé hors du code', () => {
    // Secret, identifiant, horodatage et corps de la documentation publique ; signature recalculée par une
    // implémentation indépendante (Python hmac/sha256) : 'v1,g0hM9SsE+OTPJTGt/tmIKtSyZlE3uFJELVlNIOLJ1OE='.
    const secret = Buffer.from('MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw', 'base64');
    const e = signerCrochet([secret], 'msg_p5jXN8AQM9LWM0D4loKWxJek', '{"test": 2432232314}', 1614265330 * 1000);
    expect(e).toEqual({
      'webhook-id': 'msg_p5jXN8AQM9LWM0D4loKWxJek',
      'webhook-timestamp': '1614265330',
      'webhook-signature': 'v1,g0hM9SsE+OTPJTGt/tmIKtSyZlE3uFJELVlNIOLJ1OE=',
    });
  });
  it('API-06 : pendant une rotation, l’ancien et le nouveau secret sont tous deux acceptés', () => {
    const nouveau = Buffer.alloc(32, 9);
    const e = signerCrochet([secret, nouveau], id, '{}', maintenant);
    expect(verifierCrochet(secret, '{}', e, maintenant)).toBe(true);
    expect(verifierCrochet(nouveau, '{}', e, maintenant)).toBe(true);
    expect(() => signerCrochet([], id, '{}', maintenant)).toThrow();
    expect(() => signerCrochet([Buffer.alloc(8)], id, '{}', maintenant)).toThrow();
  });
});

describe('APP-04 — lecture stricte de souverain.yaml', () => {
  const contexte = {
    quotas: { memoireOctets: octets('2Gi'), processeurMillicoeurs: 2000, disqueOctets: octets('50Gi') },
    registreInterne: 'registre.internal',
  };
  const valide = `apiVersion: souverain/v1
kind: Application
metadata:
  name: boutiquekarim
  organization: boutique-karim
spec:
  domain: boutiquekarim.bni
  template: web-avec-base
  class: argent
  region: mere
  source:
    image: registre.internal/boutique-karim/web@sha256:${'a'.repeat(64)}
  port: 8080
  resources:
    limits: { cpu: "1", memory: 1Gi }
  services:
    database: { engine: postgresql, quota: 5Gi }
    sessions: base
  health: { readiness: /health/ready, liveness: /health/live }
  offline: { level: L, routes: ["/", "/produit/*"] }
  backup: { schedule: daily, retentionDays: 30 }
`;
  it('APP-04 : un fichier souverain.yaml conforme est lu et validé', () => {
    const r = chargerManifeste(valide, contexte);
    expect(r.erreurs).toEqual([]);
    expect(r.manifeste?.spec.domain).toBe('boutiquekarim.bni');
  });
  it('APP-04 : clé en double, alias, étiquette, documents multiples et fichier géant refusés', () => {
    expect(
      chargerManifeste(valide.replace('  port: 8080\n', '  port: 8080\n  port: 9090\n'), contexte).erreurs[0]?.code,
    ).toBe('YAML_DUPLICATE_KEY');
    expect(
      chargerManifeste(valide.replace('  backup:', '  x: &a [1]\n  y: *a\n  backup:'), contexte).erreurs[0]?.code,
    ).toBe('YAML_ALIAS');
    expect(chargerManifeste(valide.replace('port: 8080', 'port: !!str 8080'), contexte).erreurs).not.toEqual([]);
    expect(chargerManifeste(`${valide}---\n${valide}`, contexte).erreurs[0]?.code).toBe('YAML_MULTIPLE');
    expect(chargerManifeste('a: b\n'.repeat(70_000), contexte).erreurs[0]?.code).toBe('YAML_TROP_GRAND');
    expect(chargerManifeste('spec: [\n', contexte).erreurs.length).toBeGreaterThan(0);
  });
  it('APP-04 : l’exemple de l’annexe A du TDR est refusé, ses écarts étant corrigés par l’erratum E-22', () => {
    const annexeA = valide.replace(/ {2}source:\n {4}image: (.+)\n/, '  image: $1\n');
    expect(chargerManifeste(annexeA, contexte).erreurs.map((e) => e.code)).toContain('SCHEMA_ADDITIONALPROPERTIES');
  });
});
