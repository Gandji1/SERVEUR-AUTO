/**
 * T2-05 — câblage du planificateur des passerelles dans le plan de contrôle (SEC-10, PKI-07, DNS-18) : la configuration
 * d'environnement est exigée en production, ses valeurs sont contrôlées au démarrage, les répertoires ACME internes
 * (PASSERELLE_ACME_INTERNES) en font partie, et `demarrer()` exécute réellement un tour du planificateur sur le registre
 * (la « passerelle » du banc est une commande qui enregistre la configuration reçue sur son entrée standard).
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { transaction } from '../../apps/api/src/donnees/base.js';
import { enregistrerEvenement } from '../../apps/api/src/donnees/evenements.js';
import { passerellesDeLEnvironnement } from '../../apps/api/src/infra/passerelle-porte.js';
import { demarrer } from '../../apps/api/src/principal.js';
import { baseDeTest } from './base.js';

const CA = 'https://ca.region-b.bni:9000/acme/acme/directory';
let dossier = '';
let base: Awaited<ReturnType<typeof baseDeTest>>;

/** Écrit le fichier de configuration ; la « passerelle » enregistre ce qu'elle reçoit (entrée standard). */
const configuration = (o: { regions?: unknown } = {}): { SOUVERAIN_PASSERELLES_CONFIG: string; sortie: string } => {
  const sortie = join(dossier, `recu-${String(Math.random()).slice(2, 8)}.caddyfile`);
  const f = join(dossier, `passerelles-${String(Math.random()).slice(2, 8)}.json`);
  writeFileSync(
    f,
    JSON.stringify({
      regions: o.regions ?? [
        {
          region: 'region-b',
          cibles: [['sh', '-c', 'cat > "$0"', sortie]],
          acme: { repertoire: CA, racine: '/conf/racine.pem', eab: false },
        },
      ],
    }),
  );
  return { SOUVERAIN_PASSERELLES_CONFIG: f, sortie };
};

beforeAll(async () => {
  dossier = mkdtempSync(join(tmpdir(), 'passerelles-demarrage-'));
  base = await baseDeTest();
}, 120_000);
afterAll(async () => {
  await base.fermer();
  rmSync(dossier, { recursive: true, force: true });
});

describe('PKI-07 / SEC-10 — configuration des passerelles lue dans l’environnement', () => {
  it('PKI-07 : exigée en production (comme SOUVERAIN_DNS_CONFIG), facultative en dev où rien n’est piloté', () => {
    expect(() => passerellesDeLEnvironnement({}, 'prod')).toThrow(/SOUVERAIN_PASSERELLES_CONFIG requise/);
    expect(() => passerellesDeLEnvironnement({ SOUVERAIN_PASSERELLES_CONFIG: '' }, 'prod')).toThrow(/requise/);
    expect(passerellesDeLEnvironnement({}, 'dev')).toEqual([]);
  });

  it('PKI-07 : une valeur invalide est refusée au démarrage (régions vides, région mal formée, cibles vides ou mal formées, autorité ACME invalide)', () => {
    const lire = (regions: unknown) => () => passerellesDeLEnvironnement(configuration({ regions }), 'dev');
    const cibles = [['sh', '-c', 'cat']];
    const acme = { repertoire: CA, racine: '/conf/racine.pem', eab: false };
    expect(lire([])).toThrow(/regions/);
    expect(lire([{ region: 'R B', cibles, acme }])).toThrow(/région invalide/);
    expect(lire([{ region: 'region-b', cibles: [], acme }])).toThrow(/au moins une passerelle/);
    expect(lire([{ region: 'region-b', cibles: [[]], acme }])).toThrow(/cible de passerelle invalide/);
    expect(lire([{ region: 'region-b', cibles, acme: { ...acme, repertoire: 'http://ca/x' } }])).toThrow(
      /autorité ACME invalide/,
    );
    expect(lire([{ region: 'region-b', cibles }])).toThrow(/aucune autorité de certificats/);
  });

  it('DNS-18 : les répertoires ACME internes viennent de PASSERELLE_ACME_INTERNES ; une valeur invalide est refusée ; sans eux l’autorité est publique', () => {
    const c = configuration();
    const [r] = passerellesDeLEnvironnement({ ...c, PASSERELLE_ACME_INTERNES: CA }, 'dev');
    expect(r?.region).toBe('region-b');
    expect([...(r?.options.repertoiresAcmeInternes ?? [])]).toEqual([CA]);
    const [sans] = passerellesDeLEnvironnement(c, 'dev');
    expect(sans?.options.repertoiresAcmeInternes?.size).toBe(0);
    expect(() => passerellesDeLEnvironnement({ ...c, PASSERELLE_ACME_INTERNES: 'ca.interne:9000' }, 'dev')).toThrow(
      /PASSERELLE_ACME_INTERNES/,
    );
  });
});

describe('SEC-10 / PKI-07 / DNS-18 — demarrer() lance le planificateur sur le registre', () => {
  let amorce = false;
  const registre = async (): Promise<void> => {
    if (amorce) return;
    amorce = true;
    await transaction(base.proprietaire, async (c) => {
      const u = (
        await c.query<{ id: string }>(
          "INSERT INTO utilisateurs (sujet_oidc, realm) VALUES ('essai-demarrage', 'plateforme') RETURNING id",
        )
      ).rows[0]?.id as string;
      await enregistrerEvenement(c, {
        agregatType: 'utilisateur',
        agregatId: u,
        version: 1,
        type: 'utilisateur.cree',
        donnees: {},
        correlation: 'essai',
      });
      for (const nom of ['nete', 'orga', 'bni']) {
        const e = (
          await c.query<{ id: string }>('INSERT INTO extensions (nom, cree_par) VALUES ($1, $2) RETURNING id', [nom, u])
        ).rows[0]?.id as string;
        await enregistrerEvenement(c, {
          agregatType: 'extension',
          agregatId: e,
          version: 1,
          type: 'extension.creee',
          donnees: {},
          correlation: nom,
        });
      }
    });
    for (const [nom, amont] of [
      ['boutique.bni', '10.42.0.7:8080'],
      ['paiement.nete', '10.42.0.8:8080'],
      ['compte.orga', '10.42.0.9:8080'],
    ])
      await base.pool.query("INSERT INTO routes_passerelle (nom, region, amont) VALUES ($1, 'region-b', $2)", [
        nom,
        amont,
      ]);
  };

  const lancer = async (extra: Record<string, string>, sortie: string): Promise<string> => {
    await registre();
    const s = await demarrer(
      {
        SOUVERAIN_PROFIL: 'dev',
        SOUVERAIN_PG_MIGRATION: base.url,
        SOUVERAIN_PG_APP: base.urlApp,
        SOUVERAIN_ECOUTE: '127.0.0.1:0',
        ...extra,
      },
      { surveillanceMs: 60_000, alertesMs: 60_000, passerellesMs: 200 },
    );
    try {
      const fin = Date.now() + 30_000;
      while (!(existsSync(sortie) && readFileSync(sortie, 'utf8').includes('boutique.bni {')) && Date.now() < fin)
        await new Promise((ok) => setTimeout(ok, 100));
    } finally {
      await s.fermer();
    }
    return existsSync(sortie) ? readFileSync(sortie, 'utf8') : '';
  };

  it('SEC-10 : une configuration valide : un tour s’exécute et la configuration générée du registre arrive à la passerelle ; la CA déclarée interne sert aussi les noms d’extension alignée (.nete)', async () => {
    const c = configuration();
    const recu = await lancer(
      { SOUVERAIN_PASSERELLES_CONFIG: c.SOUVERAIN_PASSERELLES_CONFIG, PASSERELLE_ACME_INTERNES: CA },
      c.sortie,
    );
    expect(recu).toContain('boutique.bni {');
    expect(recu).toContain('paiement.nete {');
    expect(recu).toContain('compte.orga {');
    expect(recu).toContain(`dir ${CA}`);
  }, 90_000);

  it('DNS-18 : sans PASSERELLE_ACME_INTERNES, l’autorité est publique : le nom d’extension alignée est écarté, les autres servis', async () => {
    const c = configuration();
    const recu = await lancer({ SOUVERAIN_PASSERELLES_CONFIG: c.SOUVERAIN_PASSERELLES_CONFIG }, c.sortie);
    expect(recu).toContain('boutique.bni {');
    expect(recu).not.toContain('paiement.nete');
    expect(recu).not.toContain('compte.orga');
  }, 90_000);

  it('SEC-10 : sans configuration, en dev, aucune passerelle n’est pilotée (aucun tour)', async () => {
    const c = configuration();
    const recu = await lancer({}, c.sortie);
    expect(recu).toBe('');
  }, 90_000);
});
