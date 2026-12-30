/**
 * Accès durable de l'administrateur au panneau (docs/exploitation/acces-administrateur.md) : générateur de la configuration de la
 * passerelle. INF-05 et SEC-01 (le panneau n'est jamais public : réseau d'administration déclaré seulement), PKI-07 (la
 * configuration vient du registre), PKI-01 (autorité INTERNE exigée). Fonctions pures ; le comportement de Caddy réel est jugé par
 * acces-admin-banc.test.ts.
 */
import { describe, expect, it } from 'vitest';
import { accesAdminDeLEnvironnement } from '../../apps/api/src/infra/passerelle-porte.js';
import {
  controlerAccesAdmin,
  genererConfiguration,
  type OptionsPasserelle,
  type RoutePasserelle,
} from '../../apps/api/src/domaine/passerelles.js';

const T0 = new Date('2026-12-01T00:00:00Z');
const PANNEAU: RoutePasserelle = {
  nom: 'admin.exemple.invalid',
  amont: '10.43.0.12:8080',
  enLigneLe: T0,
  niveauCrs: 2,
  websocket: true,
  corpsMaxOctets: 1_048_576,
  debitParMinute: 600,
  actif: true,
};
const SITE: RoutePasserelle = {
  ...PANNEAU,
  nom: 'boutique.exemple.invalid',
  amont: '10.42.0.7:8080',
  websocket: false,
};
const base = (o: Partial<OptionsPasserelle> = {}): OptionsPasserelle => ({
  maintenant: new Date('2026-12-30T00:00:00Z'),
  socketAdmin: '/run/passerelle/admin.sock',
  dossierJournal: '/var/log/passerelle',
  dossierDonnees: '/data',
  certificatsInternes: true,
  ...o,
});
const ADMIN = { hote: 'admin.exemple.invalid', reseau: '10.60.0.0/24' };

describe('INF-05, SEC-01 : le réseau d’administration est un réseau privé déclaré, jamais public', () => {
  it.each(['10.60.0.0/24', '192.168.10.0/24', '172.16.0.0/12', '100.64.0.0/10', '10.0.0.0/8', 'fd00:1234::/32'])(
    'INF-05 : %s est admis',
    (reseau) => {
      expect(controlerAccesAdmin({ hote: 'admin.exemple.invalid', reseau })).toEqual([]);
    },
  );
  it.each([
    ['0.0.0.0/0', 'tout le monde'],
    ['::/0', 'tout le monde'],
    ['203.0.113.0/24', 'public'],
    ['8.8.8.0/24', 'public'],
    ['10.0.0.0/7', 'trop large'],
    ['172.0.0.0/8', 'public'],
    ['192.168.0.0/15', 'trop large'],
    ['2001:db8::/32', 'public'],
    ['10.60.0.5/24', 'bits hors préfixe'],
    ['10.60.0.0/33', 'invalide'],
    ['10.60.0.0', 'invalide'],
    ['nimporte', 'invalide'],
  ])('SEC-01 : %s est refusé (%s)', (reseau) => {
    expect(controlerAccesAdmin({ hote: 'admin.exemple.invalid', reseau }).length).toBeGreaterThan(0);
  });
  it('SEC-01 : un hôte invalide ou générique est refusé', () => {
    for (const hote of ['*.exemple.invalid', 'admin', 'Admin.Exemple', 'a b.exemple.invalid'])
      expect(controlerAccesAdmin({ hote, reseau: '10.60.0.0/24' }).length, hote).toBeGreaterThan(0);
  });
});

describe('INF-05 : la configuration générée', () => {
  it('INF-05 : sans option, rien ne change (aucune liste blanche, aucune ligne d’accès administrateur)', () => {
    const c = genererConfiguration([PANNEAU, SITE], [], base());
    expect(c.caddyfile).not.toContain('hors_reseau_admin');
    expect(c.caddyfile).not.toContain('remote_ip');
    expect(c.anomalies).toEqual([]);
  });
  it('INF-05 : avec l’option, SEUL l’hôte d’administration porte la liste blanche, avant tout relais', () => {
    const c = genererConfiguration([PANNEAU, SITE], [], base({ accesAdmin: ADMIN })).caddyfile;
    const bloc = (nom: string): string => {
      const debut = c.indexOf(`\n${nom} {`);
      return c.slice(debut, c.indexOf('\n}\n', debut));
    };
    const admin = bloc('admin.exemple.invalid');
    expect(admin).toContain('@hors_reseau_admin not remote_ip 10.60.0.0/24');
    expect(admin).toContain('respond @hors_reseau_admin "Accès réservé au réseau d\'administration" 403');
    expect(admin.indexOf('respond @hors_reseau_admin')).toBeLessThan(admin.indexOf('reverse_proxy'));
    expect(admin.indexOf('respond @hors_reseau_admin')).toBeLessThan(admin.indexOf('coraza_waf'));
    expect(bloc('boutique.exemple.invalid')).not.toContain('remote_ip');
    expect(c.split('remote_ip').length - 1).toBe(1);
  });
  it('INF-05 : aucun en-tête de l’appelant ne sert à juger la source (remote_ip, pas X-Forwarded-For)', () => {
    const c = genererConfiguration([PANNEAU], [], base({ accesAdmin: ADMIN })).caddyfile;
    expect(c.toLowerCase()).not.toContain('x-forwarded-for');
    expect(c).not.toContain('trusted_proxies');
    expect(c).not.toContain('client_ip');
  });
  it('INF-05 : option déclarée mais route absente du registre : rien n’est exposé, et c’est dit', () => {
    const c = genererConfiguration([SITE], [], base({ accesAdmin: ADMIN }));
    expect(c.caddyfile).not.toContain('admin.exemple.invalid');
    expect(c.anomalies.join('\n')).toContain('absente du registre');
  });
  it('INF-05 : réseau public ou 0.0.0.0/0 : la génération est REFUSÉE (échec fermé)', () => {
    for (const reseau of ['0.0.0.0/0', '203.0.113.0/24'])
      expect(() => genererConfiguration([PANNEAU], [], base({ accesAdmin: { ...ADMIN, reseau } }))).toThrow(/refusé/);
  });
  it('PKI-01 : autorité de certificats publique refusée pour l’administration', () => {
    expect(() =>
      genererConfiguration(
        [PANNEAU],
        [],
        base({
          certificatsInternes: false,
          acme: { repertoire: 'https://acme.public.example/directory', racine: '/data/racine.pem', eab: false },
          extensionsAlignees: new Set(),
          accesAdmin: ADMIN,
        }),
      ),
    ).toThrow(/publique/);
  });
  it('PKI-07 : idempotence — deux générations de la même entrée donnent le même fichier', () => {
    const a = genererConfiguration([PANNEAU, SITE], [], base({ accesAdmin: ADMIN })).caddyfile;
    const b = genererConfiguration([SITE, PANNEAU], [], base({ accesAdmin: ADMIN })).caddyfile;
    expect(a).toBe(b);
  });
});

describe('INF-05 : variables de l’installateur', () => {
  it('INF-05 : aucune variable = aucune exposition', () => {
    expect(accesAdminDeLEnvironnement({})).toBeUndefined();
  });
  it('INF-05 : les deux ensemble, valides, sont lues', () => {
    expect(
      accesAdminDeLEnvironnement({
        PASSERELLE_ACCES_ADMIN_HOTE: ADMIN.hote,
        PASSERELLE_ACCES_ADMIN_RESEAU: ADMIN.reseau,
      }),
    ).toEqual(ADMIN);
  });
  it('INF-05 : une seule des deux, ou un réseau public, refuse le démarrage', () => {
    expect(() => accesAdminDeLEnvironnement({ PASSERELLE_ACCES_ADMIN_HOTE: ADMIN.hote })).toThrow(/ensemble/);
    expect(() => accesAdminDeLEnvironnement({ PASSERELLE_ACCES_ADMIN_RESEAU: ADMIN.reseau })).toThrow(/ensemble/);
    expect(() =>
      accesAdminDeLEnvironnement({
        PASSERELLE_ACCES_ADMIN_HOTE: ADMIN.hote,
        PASSERELLE_ACCES_ADMIN_RESEAU: '0.0.0.0/0',
      }),
    ).toThrow(/refusé/);
  });
});
