/**
 * T2-15 — ADM-08 : la passerelle sert une page d'information à la place des sites d'un locataire suspendu.
 * Fonctions pures du générateur (le service réel par Caddy est jugé par tests/grappe/locataire-suspension.test.ts).
 */
import { describe, expect, it } from 'vitest';
import {
  genererConfiguration,
  PAGE_SUSPENSION,
  STATUT_SUSPENSION,
  tourPasserelles,
  type EtatPlanificateur,
  type PortePasserelle,
  type RoutePasserelle,
} from '../../apps/api/src/domaine/passerelles.js';

const T0 = new Date('2026-12-01T00:00:00Z');
const route = (o: Partial<RoutePasserelle> = {}): RoutePasserelle => ({
  nom: 'boutique.bni',
  amont: '10.42.0.7:8080',
  enLigneLe: T0,
  niveauCrs: 2,
  websocket: false,
  corpsMaxOctets: 1_048_576,
  debitParMinute: 120,
  actif: true,
  ...o,
});
const options = (maintenant: Date = T0) => ({
  maintenant,
  extensionsAlignees: new Set<string>(),
  socketAdmin: '/run/passerelle/admin.sock',
  dossierJournal: '/var/log/passerelle',
  dossierDonnees: '/data',
  acme: {
    repertoire: 'https://ca.region-b.bni:9000/acme/acme/directory',
    racine: '/etc/passerelle/racine.pem',
    eab: false,
  },
});
/** Bloc d'un site dans le fichier généré. */
const blocDe = (caddyfile: string, nom: string): string =>
  caddyfile.split('\n\n').find((b) => b.startsWith(`${nom} {`)) ?? '';

describe('ADM-08 — page d’information d’un locataire suspendu', () => {
  it('ADM-08 : un site suspendu est servi par la page fixe (503), sans amont ni pare-feu, avec TLS et journal', () => {
    const c = genererConfiguration([route({ suspendu: true })], [], options());
    const b = blocDe(c.caddyfile, 'boutique.bni');
    expect(b).toContain(`respond "${PAGE_SUSPENSION}" ${String(STATUT_SUSPENSION)}`);
    expect(STATUT_SUSPENSION).toBe(503);
    expect(b).not.toContain('reverse_proxy');
    expect(b).not.toContain('10.42.0.7');
    expect(b).not.toContain('coraza');
    expect(b).toContain('protocols tls1.2 tls1.3');
    expect(b).toContain('output file /var/log/passerelle/acces.log');
    expect(b).toContain('Strict-Transport-Security');
    expect(c.anomalies).toEqual([]);
  });

  it('ADM-08 : la page est fixe — elle ne contient ni guillemet ni accolade (le Caddyfile les interpréterait)', () => {
    expect(PAGE_SUSPENSION).not.toMatch(/["{}\\]/);
    expect(PAGE_SUSPENSION).toContain('suspendu');
  });

  it('ADM-08 : un site suspendu dont la route est désactivée reste servi par la page ; un site non suspendu désactivé ne l’est pas', () => {
    const c = genererConfiguration(
      [route({ suspendu: true, actif: false }), route({ nom: 'autre.bni', actif: false })],
      [],
      options(),
    );
    expect(blocDe(c.caddyfile, 'boutique.bni')).toContain('respond');
    expect(c.caddyfile).not.toContain('autre.bni');
  });

  it('ADM-08 : les sites des autres locataires sont inchangés (reverse_proxy, pare-feu)', () => {
    const c = genererConfiguration(
      [route({ suspendu: true }), route({ nom: 'voisin.bni', amont: '10.42.0.9:8080' })],
      [],
      options(),
    );
    const v = blocDe(c.caddyfile, 'voisin.bni');
    expect(v).toContain('reverse_proxy 10.42.0.9:8080');
    expect(v).toContain('coraza_waf');
    expect(c.niveaux.has('voisin.bni')).toBe(true);
    expect(c.niveaux.has('boutique.bni')).toBe(false);
  });

  it('ADM-08 : l’amont d’un site suspendu n’est jamais lu ; un nom invalide est écarté et signalé', () => {
    const c = genererConfiguration(
      [route({ suspendu: true, amont: 'pas une adresse' }), route({ nom: 'X Y', suspendu: true })],
      [],
      options(),
    );
    expect(blocDe(c.caddyfile, 'boutique.bni')).toContain('respond');
    expect(c.caddyfile).not.toContain('X Y');
    expect(c.anomalies.some((a) => a.includes('nom invalide'))).toBe(true);
  });

  it('ADM-08 : la réactivation rétablit la route d’origine, octet pour octet', () => {
    const avant = genererConfiguration([route()], [], options()).caddyfile;
    const suspendue = genererConfiguration([route({ suspendu: true })], [], options()).caddyfile;
    const apres = genererConfiguration([route({ suspendu: false })], [], options()).caddyfile;
    expect(suspendue).not.toBe(avant);
    expect(apres).toBe(avant);
  });

  it('ADM-08 : le planificateur applique la page dès que le registre change, sans attendre J+14', async () => {
    let suspendu = false;
    const appliquees: string[] = [];
    const porte: PortePasserelle = {
      lire: () =>
        Promise.resolve({ routes: [route({ suspendu })], derogations: [], extensionsAlignees: new Set<string>() }),
      appliquer: (c) => {
        appliquees.push(c);
        return Promise.resolve(0);
      },
    };
    const tour = (e: EtatPlanificateur): Promise<EtatPlanificateur> =>
      tourPasserelles(
        e,
        porte,
        () => {
          const { maintenant: _m, ...reste } = options(); // eslint-disable-line @typescript-eslint/no-unused-vars
          return reste;
        },
        () => new Date(T0.getTime() + 20 * 86_400_000),
        () => undefined,
      );
    let etat: EtatPlanificateur = { prochaineGeneration: null, appliquee: false };
    etat = await tour(etat);
    etat = await tour(etat);
    expect(appliquees).toHaveLength(1); // rien n'a changé : pas de rechargement inutile
    suspendu = true;
    etat = await tour(etat);
    expect(appliquees).toHaveLength(2);
    expect(appliquees[1]).toContain(PAGE_SUSPENSION);
    etat = await tour(etat);
    expect(appliquees).toHaveLength(2);
    suspendu = false;
    await tour(etat);
    expect(appliquees).toHaveLength(3);
    expect(appliquees[2]).toContain('reverse_proxy 10.42.0.7:8080');
  });
});
