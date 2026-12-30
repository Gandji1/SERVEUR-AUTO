/**
 * P0-1 (docs/suivi/priorites-p0.md) — réglages de la plateforme modifiables à chaud : exigences vérifiées ADM-06 (audit de
 * chaque changement, historique en ajout seul), ADM-12 (aucun secret en base), ADM-13 (donnée et événement dans la même
 * transaction, version +1), ADM-01 (droit `plateforme.configurer`), API-04 (Idempotency-Key), API-05 (débit lu à chaud),
 * ADM-09 (période de collecte lue à chaud). PostgreSQL et Valkey réels ; jetons signés de bout en bout (VerificateurOidc),
 * sans Keycloak. Le serveur de l'essai N'EST JAMAIS redémarré : tout changement s'applique sur le même processus.
 */
import { createSign, generateKeyPairSync, randomBytes, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { demarrerConsommationReglable } from '../../apps/api/src/domaine/consommation-fond.js';
import {
  DEFINITIONS,
  definitionDe,
  serviceReglages,
  validerValeur,
} from '../../apps/api/src/domaine/reglages-plateforme.js';
import { transaction } from '../../apps/api/src/donnees/base.js';
import { enregistrerEvenement } from '../../apps/api/src/donnees/evenements.js';
import { POLITIQUES } from '../../apps/api/src/http/debit.js';
import { VerificateurOidc } from '../../apps/api/src/http/oidc.js';
import { banc, requete, type Banc } from './api-base.js';

const ISS = 'https://id.essai/realms/plateforme';
const enc = (o: unknown): string => Buffer.from(JSON.stringify(o)).toString('base64url');
const ec = generateKeyPairSync('ec', { namedCurve: 'P-256' });

function jeton(sujet: string): string {
  const t = `${enc({ alg: 'ES256', kid: 'e1', typ: 'JWT' })}.${enc({
    iss: ISS,
    sub: sujet,
    aud: 'souverain-api',
    iat: Math.floor(Date.now() / 1000),
    exp: Math.floor(Date.now() / 1000) + 240,
  })}`;
  const s = createSign('SHA256').update(t).sign({ key: ec.privateKey, dsaEncoding: 'ieee-p1363' });
  return `${t}.${s.toString('base64url')}`;
}

let b: Banc;
const sfx = randomBytes(3).toString('hex');
const sujets = { admin: `adm-${sfx}`, operateur: `ope-${sfx}`, auditeur: `aud-${sfx}` };

async function compte(sujet: string, role: string): Promise<void> {
  await transaction(b.pool, async (c) => {
    const u = await c.query<{ id: string }>(
      "INSERT INTO utilisateurs (sujet_oidc, realm) VALUES ($1, 'plateforme') RETURNING id",
      [sujet],
    );
    const id = u.rows[0]?.id ?? '';
    await enregistrerEvenement(c, {
      agregatType: 'utilisateur',
      agregatId: id,
      version: 1,
      type: 'utilisateur.cree',
      donnees: {},
      correlation: 'essai',
    });
    await c.query('INSERT INTO appartenances (utilisateur_id, role) VALUES ($1, $2)', [id, role]);
  });
}

const admin = (): string => jeton(sujets.admin);
const lire = async (cle: string): Promise<Record<string, unknown>> => {
  await b.viderDebit();
  return (await requete(b.serveur, 'GET', `/api/v1/settings/${cle}`, { jeton: admin() })).corps;
};
const poser = (cle: string, valeur: unknown, version: number, o: { motif?: string; cle?: string } = {}) =>
  requete(b.serveur, 'PUT', `/api/v1/settings/${cle}`, {
    jeton: admin(),
    corps: { valeur, version, motif: o.motif ?? 'essai du super-administrateur' },
    ...(o.cle !== undefined ? { cle: o.cle } : {}),
  });

beforeAll(async () => {
  const oidc = new VerificateurOidc([{ issuer: ISS, realm: 'plateforme', audience: 'souverain-api' }], Date.now, () =>
    Promise.resolve({ keys: [{ ...ec.publicKey.export({ format: 'jwk' }), kid: 'e1', use: 'sig' }] }),
  );
  b = await banc({ config: { oidc } });
  await compte(sujets.admin, 'super_administrateur');
  await compte(sujets.operateur, 'operateur');
  await compte(sujets.auditeur, 'auditeur');
}, 120_000);
afterAll(async () => {
  await b.fermer();
});

describe('P0-1 — liste fermée et schéma des réglages (domaine)', () => {
  it('P0-1 : la liste compte de 5 à 10 réglages, tous bornés, sans nom de secret, défauts conformes au code', () => {
    expect(DEFINITIONS.length).toBeGreaterThanOrEqual(5);
    expect(DEFINITIONS.length).toBeLessThanOrEqual(10);
    for (const d of DEFINITIONS) {
      expect(d.cle, d.cle).not.toMatch(/secret|jeton|token|mot_?de_?passe|password|cle_?(privee|api)|credential/i);
      expect(() => validerValeur(d, d.defaut), `${d.cle} : le défaut doit être valide`).not.toThrow();
      if (d.type === 'entier')
        expect(
          [d.min, d.max].every((x) => typeof x === 'number'),
          d.cle,
        ).toBe(true);
    }
    // Les défauts de débit sont ceux du code : un réglage jamais modifié ne change rien au comportement.
    expect(definitionDe('debit.lecture.rafale').defaut).toBe(POLITIQUES.lecture.capacite);
    expect(definitionDe('debit.lecture.par_seconde').defaut).toBe(POLITIQUES.lecture.parSeconde);
    expect(definitionDe('debit.ecriture.rafale').defaut).toBe(POLITIQUES.ecriture.capacite);
    expect(definitionDe('debit.ecriture.par_seconde').defaut).toBe(POLITIQUES.ecriture.parSeconde);
  });
});

describe('P0-1, ADM-01 — droit plateforme.configurer', () => {
  it('P0-1, ADM-01 : sans jeton 401 ; opérateur et auditeur 403 en lecture comme en écriture ; aucune ligne écrite', async () => {
    await b.viderDebit();
    expect((await requete(b.serveur, 'GET', '/api/v1/settings')).statut).toBe(401);
    for (const sujet of [sujets.operateur, sujets.auditeur]) {
      await b.viderDebit();
      const l = await requete(b.serveur, 'GET', '/api/v1/settings', { jeton: jeton(sujet) });
      expect([l.statut, l.corps['code']]).toEqual([403, 'FORBIDDEN']);
      const e = await requete(b.serveur, 'PUT', '/api/v1/settings/debit.lecture.rafale', {
        jeton: jeton(sujet),
        corps: { valeur: 50, version: 0, motif: 'tentative interdite' },
      });
      expect([e.statut, e.corps['code']]).toEqual([403, 'FORBIDDEN']);
      const r = await requete(b.serveur, 'POST', '/api/v1/settings/debit.lecture.rafale/actions/restaurer', {
        jeton: jeton(sujet),
        corps: { version: 1, versionAttendue: 1, motif: 'tentative interdite' },
      });
      expect([r.statut, r.corps['code']]).toEqual([403, 'FORBIDDEN']);
    }
    const n = await b.proprietaire.query('SELECT 1 FROM reglages_plateforme');
    expect(n.rowCount).toBe(0);
  });

  it('P0-1 : le super-administrateur lit la liste fermée, valeurs par défaut, version 0', async () => {
    await b.viderDebit();
    const r = await requete(b.serveur, 'GET', '/api/v1/settings', { jeton: admin() });
    expect(r.statut).toBe(200);
    const el = r.corps['elements'] as { cle: string; version: number; valeur: unknown; defaut: unknown }[];
    expect(el.map((e) => e.cle).sort()).toEqual(DEFINITIONS.map((d) => d.cle).sort());
    for (const e of el) expect([e.version, e.valeur]).toEqual([0, e.defaut]);
  });
});

describe('P0-1 — liste fermée, bornes, secret (refus)', () => {
  it('P0-1 : un réglage non listé est refusé 422 SETTING_NOT_EDITABLE, en écriture comme en lecture, sans rien écrire', async () => {
    for (const cle of ['pont.dmarc_politique', 'sauvegardes.cle_privee', 'debit.anonyme.rafale', 'x.y']) {
      await b.viderDebit();
      const e = await poser(cle, 5, 0);
      expect([e.statut, e.corps['code']], cle).toEqual([422, 'SETTING_NOT_EDITABLE']);
      expect((await requete(b.serveur, 'GET', `/api/v1/settings/${cle}`, { jeton: admin() })).statut, cle).toBe(422);
    }
    expect((await b.proprietaire.query('SELECT 1 FROM reglages_plateforme')).rowCount).toBe(0);
  });

  it('P0-1 : valeur hors bornes, mauvais type, corps mal formé refusés ; rien n’est écrit', async () => {
    await b.viderDebit();
    for (const v of [19, 1001, 0, -5, 50.5, '50', null, true]) {
      const r = await poser('debit.lecture.rafale', v, 0);
      // Un type étranger au contrat est refusé par la validation du contrat (400), le reste par le schéma du réglage (422).
      expect([400, 422], `valeur ${JSON.stringify(v)}`).toContain(r.statut);
      if (r.statut === 422) expect(r.corps['code']).toBe('SETTING_VALUE_INVALID');
    }
    const borne = await poser('debit.lecture.rafale', 1001, 0);
    expect([borne.statut, borne.corps['code']]).toEqual([422, 'SETTING_VALUE_INVALID']);
    const bas = await poser('debit.lecture.rafale', 19, 0);
    expect([bas.statut, bas.corps['code']]).toEqual([422, 'SETTING_VALUE_INVALID']);
    const extra = await requete(b.serveur, 'PUT', '/api/v1/settings/debit.lecture.rafale', {
      jeton: admin(),
      corps: { valeur: 50, version: 0, motif: 'champ en trop', auteur: 'moi' },
    });
    expect([extra.statut, extra.corps['code']]).toEqual([400, 'VALIDATION_FAILED']);
    const court = await poser('debit.lecture.rafale', 50, 0, { motif: 'a' });
    expect([court.statut, court.corps['code']]).toEqual([400, 'VALIDATION_FAILED']);
    expect((await b.proprietaire.query('SELECT 1 FROM reglages_plateforme')).rowCount).toBe(0);
  });
});

describe('P0-1 — changement à chaud, version, historique, audit, événement', () => {
  it('P0-1, ADM-06, ADM-13 : un changement écrit ligne v1, événement, historique et audit ; la lecture le voit', async () => {
    await b.viderDebit();
    const r = await poser('debit.ecriture.rafale', 40, 0, { motif: 'charge de la saison des récoltes' });
    expect([r.statut, r.corps['version'], r.corps['valeur']]).toEqual([200, 1, 40]);
    expect(r.corps['modifiePar']).toBe(`oidc:${sujets.admin}`);
    expect((await lire('debit.ecriture.rafale'))['valeur']).toBe(40);
    const h = await b.proprietaire.query<{
      ancienne_valeur: unknown;
      nouvelle_valeur: unknown;
      auteur: string;
      motif: string;
    }>(
      "SELECT ancienne_valeur, nouvelle_valeur, auteur, motif FROM reglages_plateforme_historique WHERE cle = 'debit.ecriture.rafale'",
    );
    expect(h.rows).toEqual([
      {
        ancienne_valeur: null,
        nouvelle_valeur: 40,
        auteur: `oidc:${sujets.admin}`,
        motif: 'charge de la saison des récoltes',
      },
    ]);
    const ev = await b.proprietaire.query<{ sequence: string; type: string }>(
      `SELECT e.sequence, e.type FROM evenements_sortants e JOIN reglages_plateforme r ON r.id = e.agregat_id
        WHERE e.agregat_type = 'reglage' AND r.cle = 'debit.ecriture.rafale'`,
    );
    expect(ev.rows).toEqual([{ sequence: '1', type: 'reglage.modifie' }]);
    const au = await b.proprietaire.query<{
      action: string;
      avant: { valeur: number };
      apres: { valeur: number; motif: string };
    }>("SELECT action, avant, apres FROM journal_audit WHERE ressource = 'reglage/debit.ecriture.rafale'");
    expect(au.rows).toHaveLength(1);
    expect(au.rows[0]).toMatchObject({
      action: 'reglage.modifie',
      avant: { valeur: 20, version: 0 },
      apres: { valeur: 40, version: 1, motif: 'charge de la saison des récoltes' },
    });
  });

  it('P0-1 : la version suit +1 à chaque changement ; l’ancienne valeur entre dans l’historique', async () => {
    const r2 = await poser('debit.ecriture.rafale', 60, 1, { motif: 'deuxième réglage' });
    expect([r2.statut, r2.corps['version']]).toEqual([200, 2]);
    const r3 = await poser('debit.ecriture.rafale', 25, 2, { motif: 'troisième réglage' });
    expect([r3.statut, r3.corps['version']]).toEqual([200, 3]);
    const h = await requete(b.serveur, 'GET', '/api/v1/settings/debit.ecriture.rafale/historique', { jeton: admin() });
    const el = h.corps['elements'] as { version: number; ancienneValeur: unknown; nouvelleValeur: unknown }[];
    expect(el.map((e) => [e.version, e.ancienneValeur, e.nouvelleValeur])).toEqual([
      [3, 60, 25],
      [2, 40, 60],
      [1, null, 40],
    ]);
    const p = await requete(b.serveur, 'GET', '/api/v1/settings/debit.ecriture.rafale/historique?limite=2', {
      jeton: admin(),
    });
    expect((p.corps['elements'] as unknown[]).length).toBe(2);
    expect(p.corps['suivant']).toBe('2');
    const p2 = await requete(b.serveur, 'GET', '/api/v1/settings/debit.ecriture.rafale/historique?avant=2', {
      jeton: admin(),
    });
    expect((p2.corps['elements'] as { version: number }[]).map((e) => e.version)).toEqual([1]);
    expect(
      (
        await requete(b.serveur, 'GET', '/api/v1/settings/debit.ecriture.rafale/historique?limite=0', {
          jeton: admin(),
        })
      ).statut,
    ).toBe(400);
  });

  it('P0-1 : verrouillage optimiste — version périmée 409 CONFLICT_RETRY, valeur inchangée ; deux écritures simultanées : une seule passe', async () => {
    const perime = await poser('debit.ecriture.rafale', 30, 1);
    expect([perime.statut, perime.corps['code']]).toEqual([409, 'CONFLICT_RETRY']);
    const zero = await poser('debit.ecriture.rafale', 30, 0);
    expect([zero.statut, zero.corps['code']]).toEqual([409, 'CONFLICT_RETRY']);
    expect((await lire('debit.ecriture.rafale'))['version']).toBe(3);
    await b.viderDebit();
    const [x, y] = await Promise.all([poser('debit.ecriture.rafale', 31, 3), poser('debit.ecriture.rafale', 32, 3)]);
    expect([x.statut, y.statut].sort()).toEqual([200, 409]);
    const apres = await lire('debit.ecriture.rafale');
    expect(apres['version']).toBe(4);
    expect([31, 32]).toContain(apres['valeur']);
  });

  it('P0-1, API-04 : même Idempotency-Key et même corps — réponse rejouée, un seul changement ; même clé, autre corps refusée', async () => {
    await b.viderDebit();
    const cle = randomUUID();
    const avant = (await lire('debit.lecture.par_seconde'))['version'];
    expect(avant).toBe(0);
    const a = await poser('debit.lecture.par_seconde', 30, 0, { cle });
    const rejeu = await poser('debit.lecture.par_seconde', 30, 0, { cle });
    expect([a.statut, rejeu.statut]).toEqual([200, 200]);
    expect(rejeu.entetes['idempotent-replayed']).toBe('true');
    expect(rejeu.corps).toEqual(a.corps);
    const n = await b.proprietaire.query(
      "SELECT 1 FROM reglages_plateforme_historique WHERE cle = 'debit.lecture.par_seconde'",
    );
    expect(n.rowCount).toBe(1);
    const autre = await poser('debit.lecture.par_seconde', 31, 0, { cle });
    expect([autre.statut, autre.corps['code']]).toEqual([422, 'IDEMPOTENCY_KEY_REUSED']);
    expect((await lire('debit.lecture.par_seconde'))['valeur']).toBe(30);
    // Sans clé : refusé.
    const sans = await requete(b.serveur, 'PUT', '/api/v1/settings/debit.lecture.par_seconde', {
      jeton: admin(),
      corps: { valeur: 40, version: 1, motif: 'sans clé' },
      cle: null,
    });
    expect([sans.statut, sans.corps['code']]).toEqual([400, 'IDEMPOTENCY_KEY_REQUIRED']);
  });
});

describe('P0-1 — retour à une version antérieure', () => {
  it('P0-1 : la restauration crée une NOUVELLE version portant la valeur ancienne, l’historique le dit, rien n’est effacé', async () => {
    await b.viderDebit();
    const cle = 'debit.lecture.rafale';
    expect((await poser(cle, 150, 0, { motif: 'première valeur' })).statut).toBe(200);
    expect((await poser(cle, 300, 1, { motif: 'seconde valeur' })).statut).toBe(200);
    const r = await requete(b.serveur, 'POST', `/api/v1/settings/${cle}/actions/restaurer`, {
      jeton: admin(),
      corps: { version: 1, versionAttendue: 2, motif: 'retour à la première valeur' },
    });
    expect([r.statut, r.corps['version'], r.corps['valeur']]).toEqual([200, 3, 150]);
    const h = await b.proprietaire.query<{ version: number; restaure_depuis: number | null; nouvelle_valeur: number }>(
      'SELECT version, restaure_depuis, nouvelle_valeur FROM reglages_plateforme_historique WHERE cle = $1 ORDER BY version',
      [cle],
    );
    expect(h.rows).toEqual([
      { version: 1, restaure_depuis: null, nouvelle_valeur: 150 },
      { version: 2, restaure_depuis: null, nouvelle_valeur: 300 },
      { version: 3, restaure_depuis: 1, nouvelle_valeur: 150 },
    ]);
    const ev = await b.proprietaire.query<{ type: string }>(
      `SELECT e.type FROM evenements_sortants e JOIN reglages_plateforme r ON r.id = e.agregat_id
        WHERE e.agregat_type = 'reglage' AND r.cle = $1 ORDER BY e.sequence`,
      [cle],
    );
    expect(ev.rows.map((e) => e.type)).toEqual(['reglage.modifie', 'reglage.modifie', 'reglage.restaure']);
    const au = await b.proprietaire.query<{ action: string }>(
      'SELECT action FROM journal_audit WHERE ressource = $1 ORDER BY date',
      [`reglage/${cle}`],
    );
    expect(au.rows.map((a) => a.action)).toEqual(['reglage.modifie', 'reglage.modifie', 'reglage.restaure']);
  });

  it('P0-1 : version inconnue 404 ; version courante périmée 409 ; clé hors liste 422', async () => {
    await b.viderDebit();
    const cle = 'debit.lecture.rafale';
    const inconnue = await requete(b.serveur, 'POST', `/api/v1/settings/${cle}/actions/restaurer`, {
      jeton: admin(),
      corps: { version: 99, versionAttendue: 3, motif: 'version inconnue' },
    });
    expect([inconnue.statut, inconnue.corps['code']]).toEqual([404, 'SETTING_VERSION_NOT_FOUND']);
    const perimee = await requete(b.serveur, 'POST', `/api/v1/settings/${cle}/actions/restaurer`, {
      jeton: admin(),
      corps: { version: 1, versionAttendue: 2, motif: 'version périmée' },
    });
    expect([perimee.statut, perimee.corps['code']]).toEqual([409, 'CONFLICT_RETRY']);
    const hors = await requete(b.serveur, 'POST', '/api/v1/settings/pont.dmarc_politique/actions/restaurer', {
      jeton: admin(),
      corps: { version: 1, versionAttendue: 1, motif: 'hors liste' },
    });
    expect([hors.statut, hors.corps['code']]).toEqual([422, 'SETTING_NOT_EDITABLE']);
    expect((await lire(cle))['version']).toBe(3);
  });
});

describe('P0-1, ADM-06, ADM-12, ADM-13 — la base elle-même', () => {
  it('ADM-06 : l’historique est en ajout seul — UPDATE, DELETE, TRUNCATE refusés, au rôle applicatif comme au propriétaire', async () => {
    for (const pool of [b.pool, b.proprietaire]) {
      await expect(pool.query("UPDATE reglages_plateforme_historique SET motif = 'réécrit'")).rejects.toThrow();
      await expect(pool.query('DELETE FROM reglages_plateforme_historique')).rejects.toThrow();
    }
    await expect(
      b.proprietaire.query('UPDATE reglages_plateforme_historique SET motif = $1', ['réécrit']),
    ).rejects.toThrow(/ajout seul/);
    await expect(b.proprietaire.query('DELETE FROM reglages_plateforme_historique')).rejects.toThrow(/ajout seul/);
    await expect(b.proprietaire.query('TRUNCATE reglages_plateforme_historique')).rejects.toThrow(/ajout seul/);
    await expect(b.proprietaire.query('DELETE FROM reglages_plateforme')).rejects.toThrow(/suppression logique/);
    await expect(b.proprietaire.query('TRUNCATE reglages_plateforme CASCADE')).rejects.toThrow();
  });

  it('ADM-13 : modifier un réglage sans événement, ou sans version +1, est refusé', async () => {
    await expect(
      b.proprietaire.query(
        "UPDATE reglages_plateforme SET valeur = '55'::jsonb, version = version + 1 WHERE cle = 'debit.ecriture.rafale'",
      ),
    ).rejects.toThrow(/ADM-13/);
    await expect(
      b.proprietaire.query("UPDATE reglages_plateforme SET valeur = '55'::jsonb WHERE cle = 'debit.ecriture.rafale'"),
    ).rejects.toThrow(/ADM-13/);
    expect((await lire('debit.ecriture.rafale'))['version']).toBe(4);
  });

  it('ADM-12 : un secret reconnaissable est refusé par sans_secret dans la valeur, le motif, l’auteur et la clé', async () => {
    const pat = `ghp_${randomBytes(18).toString('hex')}`;
    const id = (
      await b.proprietaire.query<{ id: string }>(
        "SELECT id FROM reglages_plateforme WHERE cle = 'debit.ecriture.rafale'",
      )
    ).rows[0]?.id as string;
    await expect(
      b.proprietaire.query(
        `INSERT INTO reglages_plateforme_historique (reglage_id, cle, version, nouvelle_valeur, auteur, motif)
         VALUES ($1, 'debit.ecriture.rafale', 99, '1', 'oidc:x', $2)`,
        [id, `jeton ${pat}`],
      ),
    ).rejects.toThrow(/sans_secret/);
    await expect(
      b.proprietaire.query(
        `INSERT INTO reglages_plateforme_historique (reglage_id, cle, version, nouvelle_valeur, auteur, motif)
         VALUES ($1, 'debit.ecriture.rafale', 99, $2::jsonb, 'oidc:x', 'motif valable')`,
        [id, JSON.stringify({ password: 'hunter2-hunter2-hunter2' })],
      ),
    ).rejects.toThrow(/sans_secret/);
    await expect(
      b.proprietaire.query(
        `INSERT INTO reglages_plateforme (cle, valeur, modifie_par) VALUES ('debit.x.y', $1::jsonb, 'oidc:x')`,
        [JSON.stringify({ api_key: 'abcdefabcdefabcdefabcdef' })],
      ),
    ).rejects.toThrow(/sans_secret/);
    await expect(
      b.proprietaire.query(`INSERT INTO reglages_plateforme (cle, valeur, modifie_par) VALUES ('debit.x.y', '1', $1)`, [
        pat,
      ]),
    ).rejects.toThrow(/sans_secret/);
    // Et par l'API : un motif qui porte un secret est refusé, rien n'est écrit.
    await b.viderDebit();
    const r = await poser('debit.ecriture.par_seconde', 9, 0, { motif: `voici ${pat}` });
    expect(r.statut).toBeGreaterThanOrEqual(400);
    expect((await lire('debit.ecriture.par_seconde'))['version']).toBe(0);
  });

  it('ADM-11 : identifiants UUID v7, horodatages en UTC', async () => {
    const r = await b.proprietaire.query<{ id: string; v: number; fuseau: string }>(
      `SELECT id::text AS id, uuid_extract_version(id) AS v, current_setting('TimeZone') AS fuseau FROM reglages_plateforme LIMIT 1`,
    );
    expect(r.rows[0]?.v).toBe(7);
    expect(r.rows[0]?.fuseau).toBe('UTC');
    const t = await lire('debit.lecture.rafale');
    expect(String(t['modifieLe'])).toMatch(/Z$/);
  });
});

describe('P0-1 — effet à chaud, sans redémarrer le serveur de l’essai', () => {
  it('P0-1, API-05 : la rafale des lectures change à chaud — l’en-tête de limitation et le refus 429 suivent le réglage', async () => {
    await b.viderDebit();
    const avant = await requete(b.serveur, 'GET', '/api/v1/settings/debit.lecture.rafale', { jeton: admin() });
    // Jamais modifié avant cet essai ? Non : la restauration l'a mis à 150 ; l'en-tête le dit.
    expect(String(avant.entetes['ratelimit-policy'])).toContain('q=150');
    const lecture = (await lire('debit.lecture.rafale'))['version'] as number;
    expect((await poser('debit.lecture.rafale', 20, lecture)).statut).toBe(200);
    expect((await poser('debit.lecture.par_seconde', 1, 1)).statut).toBe(200);
    await b.viderDebit();
    const apres = await requete(b.serveur, 'GET', '/api/v1/settings', { jeton: admin() });
    expect(String(apres.entetes['ratelimit-policy'])).toContain('"lecture";q=20;w=20');
    const statuts: number[] = [];
    for (let i = 0; i < 30; i++)
      statuts.push((await requete(b.serveur, 'GET', '/api/v1/settings', { jeton: admin() })).statut);
    expect(statuts.filter((s) => s === 429).length).toBeGreaterThanOrEqual(5);
    expect(statuts.slice(0, 10).every((s) => s === 200)).toBe(true);
    // Retour à des valeurs larges, toujours sans redémarrage : le service reprend.
    await b.viderDebit();
    const v = (await lire('debit.lecture.rafale'))['version'] as number;
    await b.viderDebit();
    expect((await poser('debit.lecture.rafale', 100, v)).statut).toBe(200);
    expect((await poser('debit.lecture.par_seconde', 20, 2)).statut).toBe(200);
    await b.viderDebit();
    const fin = await requete(b.serveur, 'GET', '/api/v1/settings', { jeton: admin() });
    expect(fin.statut).toBe(200);
    expect(String(fin.entetes['ratelimit-policy'])).toContain('q=100');
  }, 60_000);

  it('P0-1, ADM-09 : la période de la collecte de consommation est relue à chaque pas — le défaut d’environnement est surchargé sans redémarrage', async () => {
    const reglages = serviceReglages(b.pool);
    reglages.definirDefauts({ 'consommation.intervalle_s': 300 });
    reglages.invalider();
    expect(await reglages.lireEntier('consommation.intervalle_s')).toBe(300);
    // Un tour de collecte lit l'horloge de sa configuration (fenêtre de stockage) : c'est le témoin d'un tour.
    let tours = 0;
    const arreter = demarrerConsommationReglable(
      {
        pool: b.pool,
        intervalleMs: 300_000,
        horloge: () => {
          tours++;
          return new Date();
        },
      },
      () => undefined,
      async () => (await reglages.lireEntier('consommation.intervalle_s')) * 1000,
    );
    try {
      await new Promise((r) => setTimeout(r, 2500));
      expect(tours).toBe(0); // 300 s : aucun tour
      const r = await poser('consommation.intervalle_s', 5, 0, { motif: 'collecte plus fréquente' });
      expect([r.statut, r.corps['valeur']]).toEqual([200, 5]);
      expect(await reglages.lireEntier('consommation.intervalle_s')).toBe(5);
      const debut = Date.now();
      while (tours < 1 && Date.now() - debut < 15_000) await new Promise((ok) => setTimeout(ok, 100));
      expect(tours).toBeGreaterThanOrEqual(1); // le serveur et la minuterie n'ont pas été redémarrés
    } finally {
      await arreter();
    }
  }, 60_000);
});
