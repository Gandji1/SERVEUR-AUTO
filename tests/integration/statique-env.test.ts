/**
 * T2-13 — câblage du service statique mutualisé dans le point d'entrée (APP-03, ADR-20, SEC-13) : la configuration
 * vient de l'ENVIRONNEMENT (aucune valeur réelle) ; complète, `demarrer()` renseigne Moteur.statique et Moteur.archives
 * (l'archive est relue dans la quarantaine S3) ; absente, un site statique est refusé en 501 ; à moitié posée, le
 * démarrage est refusé. L'exécution réelle de Garage par ce câblage est jugée par tests/grappe/sites-statiques.test.ts
 * (avec les mêmes briques) ; la commande de Garage par le RPC depuis le pod n'est pas vérifiée ici (« non vérifié »).
 */
import { createHash, generateKeyPairSync, randomBytes } from 'node:crypto';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parse } from 'yaml';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { construireArchive } from '../../apps/api/src/domaine/archive-zip.js';
import { creerJeton, PORTEES } from '../../apps/api/src/domaine/jetons-api.js';
import { creerOrganisation } from '../../apps/api/src/domaine/organisations.js';
import { transaction } from '../../apps/api/src/donnees/base.js';
import { enregistrerEvenement } from '../../apps/api/src/donnees/evenements.js';
import { statiqueDeLEnvironnement } from '../../apps/api/src/infra/statique-env.js';
import { demarrer } from '../../apps/api/src/principal.js';
import { baseDeTest } from './base.js';

const R = new URL('../../', import.meta.url).pathname;
const dossier = mkdtempSync(join(tmpdir(), 'statique-env-'));
const cle = { id: `GK${randomBytes(12).toString('hex')}`, secret: randomBytes(32).toString('hex') };
const fichierCle = join(dossier, 'cle.json');
writeFileSync(fichierCle, JSON.stringify(cle));
// « Garage » du banc : un script qui enregistre ses arguments, et échoue si on le lui demande.
const journalGarage = join(dossier, 'garage.log');
const garage = join(dossier, 'garage.sh');
writeFileSync(
  garage,
  `#!/bin/sh\necho "$@" >> '${journalGarage}'\ncase "$*" in *echec*) echo "boum" >&2; exit 3;; esac\necho "sortie de garage"\n`,
);
chmodSync(garage, 0o755);

const envStatique = (s3: string, extra: Record<string, string> = {}): Record<string, string> => ({
  SOUVERAIN_STATIQUE_S3: s3,
  SOUVERAIN_STATIQUE_REGION: 'souverain',
  SOUVERAIN_STATIQUE_QUARANTAINE: 'quarantaine-sites',
  SOUVERAIN_STATIQUE_CLE_QUARANTAINE: fichierCle,
  SOUVERAIN_STATIQUE_CLAMD: 'clamd.interne.invalid:3310',
  SOUVERAIN_STATIQUE_GARAGE_COMMANDE: JSON.stringify([garage, '-c', '/etc/garage.toml', '-h', 'id@garage:3901']),
  SOUVERAIN_STATIQUE_AMONT_WEB: '10.43.0.7:3902',
  SOUVERAIN_STATIQUE_DOMAINE_WEB: '.web.souverain.internal',
  ...extra,
});

let base: Awaited<ReturnType<typeof baseDeTest>>;
beforeAll(async () => {
  base = await baseDeTest();
}, 120_000);
afterAll(async () => {
  await base.fermer();
  rmSync(dossier, { recursive: true, force: true });
});

describe('APP-03, SEC-13 — configuration du service statique lue de l’environnement (fail-closed)', () => {
  it('APP-03 : aucune variable SOUVERAIN_STATIQUE_* → non configuré (501 côté moteur)', () => {
    expect(statiqueDeLEnvironnement({ SOUVERAIN_PROFIL: 'dev' })).toBeUndefined();
    expect(statiqueDeLEnvironnement({ SOUVERAIN_STATIQUE_S3: '' })).toBeUndefined();
  });

  it('SEC-13 : à moitié posée, le démarrage est refusé en nommant la variable (analyseur et clé compris)', () => {
    const complete = envStatique('http://garage.interne.invalid:3900');
    for (const nom of Object.keys(complete)) {
      const reste = Object.fromEntries(Object.entries(complete).filter(([k]) => k !== nom));
      expect(() => statiqueDeLEnvironnement(reste), nom).toThrow(nom);
    }
    const invalides: [string, string][] = [
      ['SOUVERAIN_STATIQUE_S3', 'ftp://x'],
      ['SOUVERAIN_STATIQUE_CLAMD', 'sans-port'],
      ['SOUVERAIN_STATIQUE_QUARANTAINE', 'Mauvais_Nom'],
      ['SOUVERAIN_STATIQUE_CLE_QUARANTAINE', join(dossier, 'absente.json')],
      ['SOUVERAIN_STATIQUE_GARAGE_COMMANDE', '["garage"]'],
      ['SOUVERAIN_STATIQUE_GARAGE_COMMANDE', 'pas du json'],
      ['SOUVERAIN_STATIQUE_AMONT_WEB', 'garage.interne:3902'],
      ['SOUVERAIN_STATIQUE_DOMAINE_WEB', 'web.souverain.internal'],
    ];
    for (const [nom, v] of invalides)
      expect(() => statiqueDeLEnvironnement({ ...complete, [nom]: v }), `${nom}=${v}`).toThrow(nom);
    const mauvaise = join(dossier, 'mauvaise.json');
    writeFileSync(mauvaise, JSON.stringify({ id: 'x', secret: 'y' }));
    expect(() => statiqueDeLEnvironnement({ ...complete, SOUVERAIN_STATIQUE_CLE_QUARANTAINE: mauvaise })).toThrow(
      'SOUVERAIN_STATIQUE_CLE_QUARANTAINE',
    );
  });

  it('APP-03 : configuration valide → porte statique (quarantaine, analyseur clamd, sites) et magasin d’archives', async () => {
    const c = statiqueDeLEnvironnement(envStatique('http://127.0.0.1:1'));
    expect(c?.statique.analyseur).toBeDefined();
    expect(c?.statique.quarantaine).toBeDefined();
    expect(c?.archives).toBeDefined();
    // Les opérations d'administration passent par la commande de Garage (sans shell), arguments ajoutés à la suite.
    writeFileSync(journalGarage, '');
    await c?.statique.sites.preparer('s-essai', 1_000_000).catch(() => undefined); // échoue ensuite (S3 absent) : seul l'appel compte
    expect(readFileSync(journalGarage, 'utf8')).toMatch(/^-c \/etc\/garage\.toml -h id@garage:3901 bucket list$/m);
    expect(await c?.statique.sites.amont('s-essai')).toEqual({
      amont: '10.43.0.7:3902',
      hote: expect.stringMatching(/\.web\.souverain\.internal$/) as unknown,
    });
  });
});

describe('APP-03, EXP-04 — le point d’entrée câble le service statique dans le moteur', () => {
  let s3: Server;
  let urlS3 = '';
  const requetes: string[] = [];
  const zip = construireArchive([{ chemin: 'index.html', octets: Buffer.from('<!doctype html><title>essai</title>') }]);
  const sha = createHash('sha256').update(zip).digest('hex');
  let compteServiceAccount = '';
  let envMoteur: Record<string, string> = {};
  let extension = '';
  let ident = '';
  let jeton = '';
  let organisationId = '';

  beforeAll(async () => {
    s3 = createServer((req, rep) => {
      requetes.push(`${req.method ?? ''} ${(req.url ?? '').split('?')[0] ?? ''}`);
      if ((req.url ?? '').split('?')[0] === `/quarantaine-sites/q/archives/${sha}`) {
        rep.writeHead(200, { 'content-length': String(zip.length), 'content-type': 'application/zip' });
        rep.end(req.method === 'HEAD' ? undefined : zip);
      } else {
        rep.writeHead(404);
        rep.end();
      }
    });
    await new Promise<void>((ok) => s3.listen(0, '127.0.0.1', ok));
    urlS3 = `http://127.0.0.1:${String((s3.address() as { port: number }).port)}`;

    compteServiceAccount = join(dossier, 'sa');
    const { mkdirSync } = await import('node:fs');
    mkdirSync(compteServiceAccount);
    writeFileSync(join(compteServiceAccount, 'ca.crt'), '');
    writeFileSync(join(compteServiceAccount, 'token'), 'jeton-de-banc');
    const pem = generateKeyPairSync('ec', { namedCurve: 'P-256' }).publicKey.export({ type: 'spki', format: 'pem' });
    const cles = join(dossier, 'cles-images.pem');
    writeFileSync(cles, pem);
    envMoteur = {
      SOUVERAIN_PROFIL: 'dev',
      SOUVERAIN_PG_MIGRATION: base.url,
      SOUVERAIN_PG_APP: base.urlApp,
      SOUVERAIN_ECOUTE: '127.0.0.1:0',
      SOUVERAIN_CONSOMMATION_INTERVALLE_S: '86400',
      KUBERNETES_SERVICE_HOST: '127.0.0.1',
      KUBERNETES_SERVICE_PORT: '1',
      SOUVERAIN_REGISTRE_INTERNE: 'registre.souverain.internal:5000',
      SOUVERAIN_REGISTRE_URL: 'http://127.0.0.1:1',
      SOUVERAIN_CLES_SIGNATURE_IMAGES: cles,
      SOUVERAIN_SYFT: '/usr/bin/false',
      SOUVERAIN_OSV_SCANNER: '/usr/bin/false',
      SOUVERAIN_OSV_BASE: dossier,
      SOUVERAIN_OSV_AGE_MAX_JOURS: '7',
      SOUVERAIN_MODELE_ESPACE: join(R, 'infra/platform/admission/espace-locataire.yaml'),
      SOUVERAIN_QUOTAS_DEFAUT: JSON.stringify({
        memoireOctets: 2 ** 40,
        processeurMillicoeurs: 10 ** 6,
        disqueOctets: 2 ** 50,
      }),
      SOUVERAIN_BANC_SANS_GVISOR: 'oui',
    };
    ident = `loc-${randomBytes(5).toString('hex')}`;
    extension = `stx${randomBytes(3).toString('hex')}`;
    const ctx = { auteur: 'essai:statique-env', correlation: randomBytes(8).toString('hex') };
    jeton = await transaction(base.pool, async (c) => {
      organisationId = await creerOrganisation(c, ctx, ident, ident);
      const u = await c.query<{ id: string }>(
        "INSERT INTO utilisateurs (sujet_oidc, realm) VALUES ($1, 'locataires') RETURNING id",
        [ident],
      );
      const utilisateurId = u.rows[0]?.id ?? '';
      await enregistrerEvenement(c, {
        agregatType: 'utilisateur',
        agregatId: utilisateurId,
        version: 1,
        type: 'utilisateur.cree',
        donnees: {},
        correlation: 'statique-env',
      });
      await c.query(
        "INSERT INTO appartenances (utilisateur_id, organisation_id, role) VALUES ($1, $2, 'proprietaire')",
        [utilisateurId, organisationId],
      );
      const e = await c.query<{ id: string }>('INSERT INTO extensions (nom, cree_par) VALUES ($1, $2) RETURNING id', [
        extension,
        utilisateurId,
      ]);
      await enregistrerEvenement(c, {
        agregatType: 'extension',
        agregatId: e.rows[0]?.id ?? '',
        version: 1,
        type: 'extension.creee',
        donnees: {},
        correlation: 'statique-env',
      });
      const r = await creerJeton(c, ctx, {
        organisationId,
        creePar: utilisateurId,
        nom: 'essai',
        portees: PORTEES,
        dureeJours: 1,
      });
      return r.jeton;
    });
  }, 120_000);
  afterAll(() => {
    s3.close();
  });

  const manifeste = (empreinte: string): unknown => {
    const nom = `stx${randomBytes(3).toString('hex')}`;
    const m = parse(readFileSync(join(R, 'modeles/sites/vitrine/souverain.yaml'), 'utf8')) as {
      metadata: { name: string };
      spec: Record<string, unknown>;
    };
    return {
      ...m,
      metadata: { ...m.metadata, name: nom, organization: ident },
      spec: { ...m.spec, domain: `${nom}.${extension}`, region: 'mere', source: { archive: { sha256: empreinte } } },
    };
  };
  const creer = async (
    adresse: string,
    empreinte: string,
  ): Promise<{ statut: number; corps: Record<string, unknown> }> => {
    const r = await fetch(`${adresse}/api/v1/applications`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${jeton}`,
        'content-type': 'application/json',
        'idempotency-key': crypto.randomUUID(),
      },
      body: JSON.stringify({ organisationId, manifeste: manifeste(empreinte) }),
    });
    return { statut: r.status, corps: (await r.json()) as Record<string, unknown> };
  };

  it('APP-03 : configuration complète → l’archive est relue dans la quarantaine S3 et la création d’un site statique est acceptée ; archive absente → ARCHIVE_INVALID', async () => {
    const s = await demarrer(
      { ...envMoteur, ...envStatique(urlS3) },
      { surveillanceMs: 60_000, alertesMs: 60_000 },
      compteServiceAccount,
    );
    try {
      requetes.length = 0;
      const ok = await creer(s.adresse, sha);
      expect(ok.statut, JSON.stringify(ok.corps)).toBe(202);
      // Le magasin d'archives (archives.lire) et la porte statique (quarantaine.taille) ont parlé à CE compartiment.
      expect(requetes).toContain(`HEAD /quarantaine-sites/q/archives/${sha}`);
      expect(requetes).toContain(`GET /quarantaine-sites/q/archives/${sha}`);
      const absente = await creer(s.adresse, 'd'.repeat(64));
      expect(absente.statut).toBe(422);
      expect(JSON.stringify(absente.corps)).toContain('ARCHIVE_INVALID');
    } finally {
      await s.fermer();
    }
  }, 120_000);

  it('APP-03 : service statique non configuré (moteur présent) → 501 explicite, rien n’est mis en file', async () => {
    const s = await demarrer(envMoteur, { surveillanceMs: 60_000, alertesMs: 60_000 }, compteServiceAccount);
    try {
      requetes.length = 0;
      const r = await creer(s.adresse, sha);
      expect(r.statut).toBe(501);
      expect(JSON.stringify(r.corps)).toContain('STATIC_SERVING_NOT_DELIVERED');
      expect(requetes).toEqual([]); // aucun accès au stockage
    } finally {
      await s.fermer();
    }
  }, 120_000);

  it('SEC-13 : configuration statique incomplète, ou sans moteur de déploiement → le démarrage est refusé', async () => {
    const sans = Object.fromEntries(
      Object.entries(envStatique(urlS3)).filter(([k]) => k !== 'SOUVERAIN_STATIQUE_CLAMD'),
    );
    await expect(demarrer({ ...envMoteur, ...sans }, undefined, compteServiceAccount)).rejects.toThrow(
      'SOUVERAIN_STATIQUE_CLAMD',
    );
    const sansMoteur = {
      SOUVERAIN_PROFIL: 'dev',
      SOUVERAIN_PG_MIGRATION: base.url,
      SOUVERAIN_PG_APP: base.urlApp,
      SOUVERAIN_ECOUTE: '127.0.0.1:0',
      ...envStatique(urlS3),
    };
    await expect(demarrer(sansMoteur)).rejects.toThrow('SOUVERAIN_REGISTRE_INTERNE');
  }, 120_000);
});
