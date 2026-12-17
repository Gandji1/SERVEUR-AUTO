/**
 * API-04, ADM-08, E-31, ADM-05 — point d'entrée du plan de contrôle : l'exécutant des tâches 202 tourne et
 * applique les actions demandées ; la configuration d'identité vient de l'environnement.
 */
import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type pg from 'pg';
import { Redis } from 'iovalkey';
import { afterAll, beforeAll, describe, expect, inject, it, vi } from 'vitest';
import { politiqueSortie } from '../../apps/api/src/http/sortie.js';
import { canalDe, PLATEFORME } from '../../apps/api/src/http/temps-reel.js';
import { creerOrganisation, type Contexte } from '../../apps/api/src/domaine/organisations.js';
import { creerTache, lireTache } from '../../apps/api/src/domaine/taches.js';
import { transaction } from '../../apps/api/src/donnees/base.js';
import {
  AUDIENCE_API,
  chainePublieeDeLEnvironnement,
  CLIENT_PANNEAU,
  clesConfigurationDeLEnvironnement,
  configurationCollecte,
  configurationIdentite,
  consommationDeLEnvironnement,
  demarrerExecutant,
  demarrerPublieur,
  demarrerSurveillanceSeries,
  dnsDeLEnvironnement,
  EXECUTANTS,
} from '../../apps/api/src/principal.js';
import { ouvrirAtelier } from '../securite/pki-outils.js';
import { baseDeTest } from './base.js';
import type { PorteDns } from '../../apps/api/src/domaine/reconciliation-dns.js';

let pool: pg.Pool;
let fermer: () => Promise<void>;
beforeAll(async () => {
  ({ pool, fermer } = await baseDeTest());
}, 120_000);
afterAll(async () => fermer(), 60_000);

const ctx = (): Contexte => ({ auteur: 'essai:principal', correlation: randomBytes(16).toString('hex') });

async function attendre(condition: () => Promise<boolean>, ms = 10_000): Promise<void> {
  const fin = Date.now() + ms;
  while (Date.now() < fin) {
    if (await condition()) return;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error('délai dépassé');
}

describe('API-04 et ADM-08 — exécutant des tâches du point d’entrée', () => {
  it('ADM-08 : une suspension demandée (202) est exécutée par l’exécutant démarré avec le serveur', async () => {
    const org = await transaction(pool, (c) => creerOrganisation(c, ctx(), 'principal-org', 'principal-org'));
    const id = await transaction(pool, (c) =>
      creerTache(c, ctx(), { organisationId: null, type: 'organisation.suspendre', ressourceId: org }),
    );
    const alertes: unknown[] = [];
    const arreter = demarrerExecutant(pool, EXECUTANTS, (e) => alertes.push(e), 50);
    try {
      await attendre(async () => (await lireTache(pool, id, null)).etat === 'REUSSIE');
      const o = await pool.query<{ etat: string }>('SELECT etat FROM organisations WHERE id = $1', [org]);
      expect(o.rows[0]?.etat).toBe('SUSPENDUE');
      expect(alertes).toEqual([]);
    } finally {
      await arreter();
    }
  });

  it('API-04 : l’exécutant arrêté ne prend plus de tâche', async () => {
    const arreter = demarrerExecutant(pool, EXECUTANTS, () => undefined, 50);
    await arreter();
    const org = await transaction(pool, (c) => creerOrganisation(c, ctx(), 'principal-arret', 'principal-arret'));
    const id = await transaction(pool, (c) =>
      creerTache(c, ctx(), { organisationId: null, type: 'organisation.suspendre', ressourceId: org }),
    );
    await new Promise((r) => setTimeout(r, 300));
    expect((await lireTache(pool, id, null)).etat).toBe('EN_FILE');
    // Nettoyage : un autre exécutant la reprend (aucune tâche laissée en file pour les autres essais).
    const autre = demarrerExecutant(pool, EXECUTANTS, () => undefined, 50);
    await attendre(async () => (await lireTache(pool, id, null)).etat === 'REUSSIE');
    await autre();
  });
});

describe('E-31 et ADM-05 — configuration d’identité depuis l’environnement', () => {
  it('E-31 : sans émetteur, ni vérification ni connexion (le profil prod refuse alors de démarrer)', () => {
    expect(configurationIdentite({})).toEqual({});
  });

  it('E-31 et ADM-05 : émetteur, client unique du panneau, acr exigés ; connexion déduite de l’origine', () => {
    const c = configurationIdentite({
      SOUVERAIN_OIDC_EMETTEUR: 'https://id.exemple.invalid/realms/plateforme',
      SOUVERAIN_OIDC_ACR: 'webauthn,2',
      SOUVERAIN_PANNEAU_ORIGINE: 'https://admin.exemple.invalid',
      SOUVERAIN_OIDC_JETON: 'https://keycloak.interne.invalid/realms/plateforme/protocol/openid-connect/token',
    });
    expect(c.oidc?.emetteurs).toEqual([
      {
        issuer: 'https://id.exemple.invalid/realms/plateforme',
        realm: 'plateforme',
        audience: AUDIENCE_API,
        clients: [CLIENT_PANNEAU],
        acr: ['webauthn', '2'],
      },
    ]);
    expect(c.connexion).toEqual({
      issuer: 'https://id.exemple.invalid/realms/plateforme',
      client: 'souverain-panneau',
      redirection: 'https://admin.exemple.invalid/api/v1/connexion/retour',
      origine: 'https://admin.exemple.invalid',
      jetonUrl: 'https://keycloak.interne.invalid/realms/plateforme/protocol/openid-connect/token',
    });
  });

  it('ADM-05 : une origine avec chemin est refusée', () => {
    expect(() =>
      configurationIdentite({
        SOUVERAIN_OIDC_EMETTEUR: 'https://id.exemple.invalid/realms/plateforme',
        SOUVERAIN_PANNEAU_ORIGINE: 'https://admin.exemple.invalid/panneau',
      }),
    ).toThrow('SOUVERAIN_PANNEAU_ORIGINE');
  });
});

describe('API-06 et ADM-10 — publieur du point d’entrée', () => {
  it('API-06 : les événements sont publiés (une fois) et diffusés sur le canal de la plateforme', async () => {
    const espace = `essai-${randomBytes(4).toString('hex')}`;
    const valkey = new Redis(inject('valkeyUrl'), { maxRetriesPerRequest: 1 });
    const abonne = new Redis(inject('valkeyUrl'));
    const recus: string[] = [];
    abonne.on('message', (_c: string, m: string) => recus.push(m));
    await abonne.subscribe(canalDe(PLATEFORME, espace));
    const arreter = demarrerPublieur(
      pool,
      valkey,
      espace,
      { cleMaitresse: randomBytes(32), journal: pool, politique: politiqueSortie([]) },
      () => undefined,
      50,
    );
    try {
      const org = await transaction(pool, (c) => creerOrganisation(c, ctx(), 'principal-pub', 'principal-pub'));
      await attendre(async () =>
        recus.some((m) => (JSON.parse(m) as { organisationId: string }).organisationId === org),
      );
      // La diffusion a lieu pendant la publication, avant la validation qui marque publie_le : on attend les deux.
      await attendre(async () => {
        const r = await pool.query<{ n: string }>(
          'SELECT count(*) AS n FROM evenements_sortants WHERE organisation_id = $1 AND publie_le IS NULL',
          [org],
        );
        return r.rows[0]?.n === '0';
      });
    } finally {
      await arreter();
      abonne.disconnect();
      valkey.disconnect();
    }
  });
});

describe('ADM-06 — configuration du journal des connexions', () => {
  it('ADM-06 : en production, pas de démarrage sans secret du collecteur ; base déduite de l’émetteur', () => {
    expect(() => configurationCollecte({}, 'prod')).toThrow('SOUVERAIN_IDP_COLLECTEUR_SECRET');
    expect(configurationCollecte({}, 'dev')).toBeUndefined();
    expect(
      configurationCollecte(
        {
          SOUVERAIN_OIDC_EMETTEUR: 'https://id.exemple.invalid/realms/plateforme',
          SOUVERAIN_IDP_COLLECTEUR_SECRET: 's',
        },
        'prod',
      ),
    ).toEqual({
      base: 'https://id.exemple.invalid',
      realm: 'plateforme',
      client: 'souverain-collecteur-audit',
      secret: 's',
    });
  });
});

describe('DNS-01 (D34) — clés de confiance de la liste signée lues au démarrage', () => {
  it('DNS-01 : plusieurs clés Ed25519 lues d’un fichier PEM ; absentes en prod, le démarrage est refusé', () => {
    expect(clesConfigurationDeLEnvironnement({}, 'dev')).toBeUndefined();
    expect(() => clesConfigurationDeLEnvironnement({}, 'prod')).toThrow('SOUVERAIN_CLES_CONFIGURATION');
    const dossier = mkdtempSync(join(tmpdir(), 'cles-config-'));
    const pem = (type: 'ed25519' | 'rsa'): string =>
      (type === 'rsa'
        ? generateKeyPairSync('rsa', { modulusLength: 2048 }).publicKey
        : generateKeyPairSync('ed25519').publicKey
      ).export({ type: 'spki', format: 'pem' });
    const fichier = (nom: string, contenu: string): string => {
      const f = join(dossier, nom);
      writeFileSync(f, contenu);
      return f;
    };
    const deux = fichier('deux.pem', `${pem('ed25519')}\n${pem('ed25519')}`);
    expect(clesConfigurationDeLEnvironnement({ SOUVERAIN_CLES_CONFIGURATION: deux }, 'prod')).toHaveLength(2);
    expect(() =>
      clesConfigurationDeLEnvironnement({ SOUVERAIN_CLES_CONFIGURATION: fichier('vide.pem', 'rien') }, 'prod'),
    ).toThrow('aucune clé publique');
    expect(() =>
      clesConfigurationDeLEnvironnement({ SOUVERAIN_CLES_CONFIGURATION: fichier('rsa.pem', pem('rsa')) }, 'prod'),
    ).toThrow('Ed25519');
  });
});

describe('DNS-15 — surveillance des numéros de série branchée sur le point d’entrée', () => {
  it('DNS-15 : accès PowerDNS lu depuis l’environnement ; incomplet, le démarrage est refusé', async () => {
    expect(dnsDeLEnvironnement({}, 'dev')).toBeUndefined();
    expect(() => dnsDeLEnvironnement({}, 'prod')).toThrow('SOUVERAIN_DNS_PRIMAIRE_API');
    const complet = {
      SOUVERAIN_DNS_PRIMAIRE_API: 'http://127.0.0.1:9',
      SOUVERAIN_DNS_PRIMAIRE_ADRESSE: '10.0.0.1',
      SOUVERAIN_DNS_SECONDAIRES_API: 'http://127.0.0.1:9, http://127.0.0.2:9',
      SOUVERAIN_DNS_CLE_API: 'cle',
      SOUVERAIN_DNS_CLE_TSIG: 'transfert.',
    };
    for (const manque of Object.keys(complet).slice(1))
      expect(() => dnsDeLEnvironnement({ ...complet, [manque]: '' }, 'prod')).toThrow(manque);
    expect(() => dnsDeLEnvironnement({ ...complet, SOUVERAIN_DNS_SECONDAIRES_API: ' , ' }, 'prod')).toThrow(
      'au moins un secondaire',
    );
    const porte = dnsDeLEnvironnement(complet, 'prod');
    expect(porte?.secondaires).toEqual(['http://127.0.0.1:9', 'http://127.0.0.2:9']);
    // Serveurs injoignables : chaque série vaut null (comptée comme divergente), sans exception.
    expect(await porte?.series('x.')).toEqual(
      new Map([
        ['primaire', null],
        ['http://127.0.0.1:9', null],
        ['http://127.0.0.2:9', null],
      ]),
    );
  });
});

describe('DNS-15 — minuterie de surveillance du point d’entrée', () => {
  it('DNS-15 : divergence de plus de 5 min alertée par la minuterie ; panne du relevé alertée aussi', async () => {
    // Porte simulée : la zone « a. » diverge (secondaire s2 en retard), « b. » est à jour.
    let primaireJoignable = true;
    const porte = {
      secondaires: ['s1', 's2'],
      zonesPrimaire: () =>
        primaireJoignable ? Promise.resolve(['a.', 'b.']) : Promise.reject(new TypeError('fetch failed')),
      series: (zone: string) =>
        Promise.resolve(
          new Map<string, number | null>([
            ['primaire', 7],
            ['s1', 7],
            ['s2', zone === 'a.' ? 6 : 7],
          ]),
        ),
    } as unknown as PorteDns;
    // Horloge : chaque relevé avance de 2 minutes (5 min dépassées au 4e relevé).
    let t = Date.parse('2026-12-06T12:00:00Z');
    const horloge = (): Date => new Date((t += 120_000));
    const alertes: { message: string; champs: Record<string, unknown> }[] = [];
    const arreter = demarrerSurveillanceSeries(
      porte,
      (message, champs) => alertes.push({ message, champs }),
      10,
      horloge,
    );
    try {
      await vi.waitFor(() => {
        expect(alertes.length).toBeGreaterThan(0);
      });
      expect(alertes[0]).toEqual({
        message: 'numéros de série divergents depuis plus de 5 min (DNS-15)',
        champs: { zone: 'a.', enRetard: ['s2'] },
      });
      expect(alertes.every((a) => a.champs['zone'] !== 'b.')).toBe(true);
      primaireJoignable = false;
      await vi.waitFor(() => {
        expect(alertes.some((a) => a.message === 'surveillance des numéros de série en échec (DNS-15)')).toBe(true);
      });
    } finally {
      arreter();
    }
    const n = alertes.length;
    await new Promise((r) => setTimeout(r, 60));
    expect(alertes.length, 'arrêtée : plus aucun relevé').toBe(n);
  });
});

describe('ADM-09 — collecte de la consommation branchée sur le point d’entrée', () => {
  const dossier = (): string => mkdtempSync(join(tmpdir(), 'c6-conso-'));
  const compteDeService = (): string => {
    const d = dossier();
    writeFileSync(join(d, 'ca.crt'), 'ca-essai');
    writeFileSync(join(d, 'token'), 'jeton-essai\n');
    return d;
  };

  it('ADM-09 : en production, sans journal des passerelles ou sans API de la grappe, le démarrage est refusé (échec fermé)', () => {
    const journal = dossier();
    expect(() => consommationDeLEnvironnement({ KUBERNETES_SERVICE_HOST: '10.0.0.1' }, 'prod', pool)).toThrow(
      'SOUVERAIN_CONSOMMATION_JOURNAL',
    );
    expect(() => consommationDeLEnvironnement({ SOUVERAIN_CONSOMMATION_JOURNAL: journal }, 'prod', pool)).toThrow(
      'KUBERNETES_SERVICE_HOST',
    );
    expect(() =>
      consommationDeLEnvironnement(
        { SOUVERAIN_CONSOMMATION_JOURNAL: '', KUBERNETES_SERVICE_HOST: '10.0.0.1' },
        'prod',
        pool,
      ),
    ).toThrow('SOUVERAIN_CONSOMMATION_JOURNAL');
  });

  it('ADM-09 : le dossier du journal doit exister, et l’intervalle être un entier de 5 s à 24 h', () => {
    const absent = join(tmpdir(), 'c6-conso-absent');
    expect(() => consommationDeLEnvironnement({ SOUVERAIN_CONSOMMATION_JOURNAL: absent }, 'dev', pool)).toThrow(
      'introuvable',
    );
    for (const v of ['4', '86401', '12.5', 'abc', '-1'])
      expect(() =>
        consommationDeLEnvironnement(
          { SOUVERAIN_CONSOMMATION_JOURNAL: dossier(), SOUVERAIN_CONSOMMATION_INTERVALLE_S: v },
          'dev',
          pool,
        ),
      ).toThrow('SOUVERAIN_CONSOMMATION_INTERVALLE_S');
  });

  it('ADM-09 : hors production, rien de configuré ne veut dire aucune collecte (et aucune valeur inventée)', () => {
    expect(consommationDeLEnvironnement({}, 'dev', pool)).toBeUndefined();
  });

  it('ADM-09 : journal seul → trafic seulement ; avec la grappe → mémoire et processeur aussi ; 300 s par défaut', () => {
    const journal = dossier();
    const c = consommationDeLEnvironnement({ SOUVERAIN_CONSOMMATION_JOURNAL: journal }, 'dev', pool);
    expect(c).toMatchObject({ dossierJournal: journal, intervalleMs: 300_000 });
    expect(c?.metriques).toBeUndefined();
    const g = consommationDeLEnvironnement(
      { KUBERNETES_SERVICE_HOST: '10.0.0.1', SOUVERAIN_CONSOMMATION_INTERVALLE_S: '60' },
      'dev',
      pool,
      compteDeService(),
    );
    expect(g?.intervalleMs).toBe(60_000);
    expect(g?.dossierJournal).toBeUndefined();
    expect(g?.metriques).toBeDefined();
    const prod = consommationDeLEnvironnement(
      { SOUVERAIN_CONSOMMATION_JOURNAL: journal, KUBERNETES_SERVICE_HOST: 'fd00::1' },
      'prod',
      pool,
      compteDeService(),
    );
    expect(prod?.dossierJournal).toBe(journal);
    expect(prod?.metriques).toBeDefined();
  });
});

describe('PKI-06 — chaîne publiée lue depuis l’environnement', () => {
  it('PKI-06 : PEM ou chemin de fichier ; absente, rien n’est configuré ; clé privée ou valeur sans certificat refusées', () => {
    const atelier = ouvrirAtelier();
    try {
      atelier.lancer('racine', ['racine']);
      const pem = readFileSync(atelier.pem('racine'), 'utf8');
      expect(chainePublieeDeLEnvironnement({})).toBeUndefined();
      expect(chainePublieeDeLEnvironnement({ SOUVERAIN_CHAINE_PUBLIEE: '  ' })).toBeUndefined();
      expect(chainePublieeDeLEnvironnement({ SOUVERAIN_CHAINE_PUBLIEE: pem })).toEqual([pem]);
      expect(chainePublieeDeLEnvironnement({ SOUVERAIN_CHAINE_PUBLIEE: atelier.pem('racine') })).toEqual([pem]);
      const cle = join(atelier.dossier, 'racine', 'cle.pem');
      expect(() => chainePublieeDeLEnvironnement({ SOUVERAIN_CHAINE_PUBLIEE: cle })).toThrow('clé privée');
      expect(() =>
        chainePublieeDeLEnvironnement({ SOUVERAIN_CHAINE_PUBLIEE: `${pem}\n${readFileSync(cle, 'utf8')}` }),
      ).toThrow('clé privée');
      writeFileSync(join(atelier.dossier, 'vide.pem'), 'rien');
      expect(() =>
        chainePublieeDeLEnvironnement({ SOUVERAIN_CHAINE_PUBLIEE: join(atelier.dossier, 'vide.pem') }),
      ).toThrow('aucun certificat');
    } finally {
      atelier.nettoyer();
    }
  });
});
