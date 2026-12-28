/**
 * T3-10 (câblage h17) — AUT-08, AUT-09, AUT-12, OBS-02, ENG-07 : le point d'entrée et le serveur branchent la remédiation.
 *  - AUT-12 : chaque action automatique (remédiation, mise à l'échelle) est aussi inscrite au journal comme action
 *    AUTOMATIQUE (`journaliserActionAutomatique`) et apparaît dans la vue `supervision_actions` ;
 *  - routes GET /remediations et GET /remediations/metrics (401, 403 sans droit ; un compte de locataire ne voit rien) ;
 *  - `demarrer()` lance le suivi : une ressource en panne SANS exécutant (aucun exécutant réel n'est livré) est alertée à
 *    l'astreinte une seule fois et rien n'est exécuté ; une variable d'exécutants réels est refusée.
 * Banc : PostgreSQL et Valkey RÉELS ; les jetons d'identité sont signés par une clé ES256 d'essai (le vérificateur de
 * l'API est le code de production ; PAS de Keycloak ici, quay.io étant inaccessible) : non vérifié contre Keycloak.
 * NON VÉRIFIÉ : exécutants réels (kubectl, systemd, certificats), grappe, scrape Prometheus authentifié.
 */
import { createSign, generateKeyPairSync, randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  mettreAEchelle,
  rearmerDisjoncteur,
  remedier,
  signalerPanne,
  type Deps,
} from '../../apps/api/src/domaine/remediation.js';
import { tourSuiviRemediation } from '../../apps/api/src/domaine/remediation-fond.js';
import { transaction } from '../../apps/api/src/donnees/base.js';
import { enregistrerEvenement } from '../../apps/api/src/donnees/evenements.js';
import { VerificateurOidc } from '../../apps/api/src/http/oidc.js';
import { executantsDeLEnvironnement, remediationDeLEnvironnement } from '../../apps/api/src/infra/remediation-env.js';
import { demarrer } from '../../apps/api/src/principal.js';
import { banc, type Banc } from './api-base.js';

const ISS_P = 'http://127.0.0.1:1/realms/plateforme-essai';
const ISS_L = 'http://127.0.0.1:1/realms/locataires-essai';
const AUD = 'souverain-api';
const cle = generateKeyPairSync('ec', { namedCurve: 'P-256' });
const jwk = { ...cle.publicKey.export({ format: 'jwk' }), kid: 'k1', use: 'sig', alg: 'ES256' };
const enc = (o: unknown): string => Buffer.from(JSON.stringify(o)).toString('base64url');
function jeton(iss: string, sujet: string): string {
  const t = Math.floor(Date.now() / 1000);
  const corps = `${enc({ alg: 'ES256', kid: 'k1', typ: 'JWT' })}.${enc({ iss, sub: sujet, aud: AUD, iat: t, exp: t + 240 })}`;
  const sig = createSign('SHA256').update(corps).sign({ key: cle.privateKey, dsaEncoding: 'ieee-p1363' });
  return `${corps}.${sig.toString('base64url')}`;
}

const MIN = 60_000;
let maintenant = new Date('2026-12-28T10:00:00Z');
const alertes: string[] = [];
const deps: Deps = { horloge: () => maintenant, emettre: (_n, m) => alertes.push(m) };
const executant = { redemarrer_instance: () => Promise.resolve({ ok: true }) };
const echec = { redemarrer_instance: () => Promise.resolve({ ok: false, detail: 'panne injectée' }) };

let b: Banc;
let pool: pg.Pool;
const comptes: Record<string, string> = {};

async function compte(
  login: string,
  realm: 'plateforme' | 'locataires',
  role: string,
  organisationId?: string,
): Promise<void> {
  await transaction(pool, async (c) => {
    const ins = await c.query<{ id: string }>(
      'INSERT INTO utilisateurs (sujet_oidc, realm) VALUES ($1, $2) RETURNING id',
      [login, realm],
    );
    const id = ins.rows[0]?.id ?? '';
    await enregistrerEvenement(c, {
      agregatType: 'utilisateur',
      agregatId: id,
      version: 1,
      type: 'utilisateur.cree',
      donnees: {},
      correlation: 'essai',
    });
    await c.query('INSERT INTO appartenances (utilisateur_id, organisation_id, role) VALUES ($1, $2, $3)', [
      id,
      organisationId ?? null,
      role,
    ]);
  });
  comptes[login] = jeton(realm === 'plateforme' ? ISS_P : ISS_L, login);
}

const lire = async (
  chemin: string,
  j?: string,
): Promise<{ statut: number; corps: Record<string, unknown>; texte: string }> => {
  await b.viderDebit();
  const r = await b.serveur.app
    .getHttpAdapter()
    .getInstance()
    .inject({ method: 'GET', url: chemin, headers: j === undefined ? {} : { authorization: `Bearer ${j}` } });
  let corps: Record<string, unknown> = {};
  try {
    corps = r.json<Record<string, unknown>>();
  } catch {
    /* texte */
  }
  return { statut: r.statusCode, corps, texte: r.body };
};

beforeAll(async () => {
  const oidc = new VerificateurOidc(
    [
      { issuer: ISS_P, realm: 'plateforme', audience: AUD },
      { issuer: ISS_L, realm: 'locataires', audience: AUD },
    ],
    Date.now,
    () => Promise.resolve({ keys: [jwk] }),
  );
  b = await banc({ config: { oidc } });
  pool = b.pool;
  await compte('op-1', 'plateforme', 'operateur');
  await compte('aud-1', 'plateforme', 'auditeur');
  await compte('sup-1', 'plateforme', 'support');
  const loc = await b.locataire();
  await compte('prop-1', 'locataires', 'proprietaire', loc.organisationId);
  comptes['api'] = loc.jeton;
}, 120_000);
afterAll(async () => {
  await b.fermer();
}, 60_000);

describe('AUT-12 — chaque action automatique est inscrite au journal comme action AUTOMATIQUE (supervision_actions)', () => {
  it('AUT-12 OBS-12 : une action de remédiation réussie, ratée, puis une mise à l’échelle, apparaissent comme actions automatiques du système', async () => {
    await signalerPanne(pool, { ressource: 'pod/web-1', region: 'r-aut12', domaine: 'd1' }, deps);
    await signalerPanne(pool, { ressource: 'pod/web-2', region: 'r-aut12', domaine: 'd1' }, deps);
    const ok = await remedier(
      pool,
      { ressource: 'pod/web-1', action: 'redemarrer_instance', acteur: 'boucle' },
      executant,
      deps,
    );
    expect(ok.statut).toBe('reussie');
    const ko = await remedier(
      pool,
      { ressource: 'pod/web-2', action: 'redemarrer_instance', acteur: 'boucle', motif: 'alerte PodNonPret' },
      echec,
      deps,
    );
    expect(ko.statut).toBe('echec');
    await mettreAEchelle(
      pool,
      {
        region: 'r-aut12',
        acteur: 'boucle',
        candidats: [
          {
            id: '0190a0b0-0000-7000-8000-0000000000aa',
            classe: 'argent',
            instances: 1,
            cible: 2,
            minimum: 1,
            quota: 3,
            memoireOctets: 1,
            cpuMillicoeurs: 1,
          },
        ],
        restante: { memoireOctets: 1e9, cpuMillicoeurs: 1e6 },
      },
      () => Promise.resolve(),
      deps,
    );
    // Lecture par le propriétaire des tables : la vue est celle du tableau de bord (OBS-12).
    const v = await b.proprietaire.query<{
      auteur: string;
      action: string;
      ressource: string;
      categorie: string;
      motif: string;
      resultat: string;
    }>(
      "SELECT auteur, action, ressource, categorie, motif, resultat FROM supervision_actions WHERE auteur = 'systeme:remediation' ORDER BY numero",
    );
    expect(v.rows.map((l) => [l.action, l.ressource, l.resultat, l.categorie])).toEqual([
      ['automatique.redemarrer_instance', 'pod/web-1', 'reussie', 'automatique'],
      ['automatique.redemarrer_instance', 'pod/web-2', 'echec', 'automatique'],
      ['automatique.mettre_a_echelle', 'application/0190a0b0-0000-7000-8000-0000000000aa', 'reussie', 'automatique'],
    ]);
    expect(v.rows[0]?.motif).toMatch(/panne signalée/);
    expect(v.rows[1]?.motif).toBe('alerte PodNonPret');
  });

  it('AUT-12 : une action refusée (hors liste) n’est PAS comptée comme action automatique', async () => {
    const avant = await b.proprietaire.query(
      "SELECT count(*)::int AS n FROM supervision_actions WHERE action LIKE 'automatique.%'",
    );
    const r = await remedier(pool, { ressource: 'pod/web-1', action: 'supprimer_volume', acteur: 'boucle' }, {}, deps);
    expect(r).toMatchObject({ statut: 'refusee', code: 'ACTION_HORS_LISTE' });
    const apres = await b.proprietaire.query(
      "SELECT count(*)::int AS n FROM supervision_actions WHERE action LIKE 'automatique.%'",
    );
    expect(apres.rows[0]).toEqual(avant.rows[0]);
  });
});

describe('AUT-12, OBS-02 — GET /remediations et GET /remediations/metrics', () => {
  it('AUT-12 : 401 sans jeton ; 403 pour un support (sans noeud.lire), pour un propriétaire de locataire et pour un jeton d’API d’organisation', async () => {
    for (const chemin of ['/api/v1/remediations', '/api/v1/remediations/metrics']) {
      expect((await lire(chemin)).statut, chemin).toBe(401);
      expect((await lire(chemin, comptes['sup-1'])).statut, `${chemin} support`).toBe(403);
      const p = await lire(chemin, comptes['prop-1']);
      expect([p.statut, p.corps['elements']], `${chemin} propriétaire`).toEqual([403, undefined]);
      const a = await lire(chemin, comptes['api']);
      expect(a.statut, `${chemin} jeton d'API`).toBeGreaterThanOrEqual(401);
      expect(a.statut, `${chemin} jeton d'API`).toBeLessThanOrEqual(403);
      expect(a.corps['elements']).toBeUndefined();
    }
  });

  it('AUT-12 : un opérateur et un auditeur lisent la liste (plus récente d’abord), filtrée par région, bornée par limite ; entrées invalides refusées', async () => {
    for (const c of ['op-1', 'aud-1']) {
      const r = await lire('/api/v1/remediations', comptes[c]);
      expect(r.statut, c).toBe(200);
      const el = r.corps['elements'] as {
        famille: string;
        ressource: string;
        action: string;
        resultat: string;
        debut: string;
      }[];
      expect(r.corps['suivant']).toBeNull();
      expect(el.length).toBeGreaterThanOrEqual(3);
      expect(el.map((l) => l.debut)).toEqual([...el.map((l) => l.debut)].sort().reverse());
      expect(el.some((l) => l.famille === 'echelle')).toBe(true);
    }
    await signalerPanne(pool, { ressource: 'pod/autre', region: 'r-autre', domaine: 'd9' }, deps);
    await remedier(pool, { ressource: 'pod/autre', action: 'redemarrer_instance', acteur: 'boucle' }, executant, deps);
    const filtre = await lire('/api/v1/remediations?region=r-autre', comptes['op-1']);
    expect((filtre.corps['elements'] as { ressource: string }[]).map((l) => l.ressource)).toEqual(['pod/autre']);
    const une = await lire('/api/v1/remediations?limite=1', comptes['op-1']);
    expect((une.corps['elements'] as unknown[]).length).toBe(1);
    for (const mauvais of ['limite=0', 'limite=501', 'limite=abc', 'region=%27%3B--', 'region=']) {
      const r = await lire(`/api/v1/remediations?${mauvais}`, comptes['op-1']);
      expect([mauvais, r.statut, r.corps['code']]).toEqual([mauvais, 400, 'VALIDATION_FAILED']);
    }
  });

  it('OBS-02 AUT-09 : la métrique remediation_disjoncteur_ouvert vaut 1 pour une région au disjoncteur ouvert, 0 sinon, puis 0 au réarmement manuel', async () => {
    // Deux domaines touchés en 10 min dans la région : le disjoncteur s'ouvre (E-05).
    await signalerPanne(pool, { ressource: 'noeud/a', region: 'r-disj', domaine: 'da', domaineEnPanne: true }, deps);
    maintenant = new Date(maintenant.getTime() + MIN);
    const s = await signalerPanne(
      pool,
      { ressource: 'noeud/b', region: 'r-disj', domaine: 'db', domaineEnPanne: true },
      deps,
    );
    expect(s.disjoncteurOuvert).toBe(true);
    const m = await lire('/api/v1/remediations/metrics', comptes['aud-1']);
    expect(m.statut).toBe(200);
    expect(m.texte).toContain('# TYPE remediation_disjoncteur_ouvert gauge');
    expect(m.texte).toContain('remediation_disjoncteur_ouvert{ressource="r-disj"} 1');
    expect(m.texte).toContain('remediation_disjoncteur_ouvert{ressource="r-autre"} 0');
    await rearmerDisjoncteur(pool, 'r-disj', 'oidc:op-1', deps);
    expect((await lire('/api/v1/remediations/metrics', comptes['op-1'])).texte).toContain(
      'remediation_disjoncteur_ouvert{ressource="r-disj"} 0',
    );
  });
});

describe('AUT-08, ENG-07 — suivi : une panne sans exécutant est alertée, jamais exécutée ni simulée', () => {
  it('AUT-08 : tourSuiviRemediation alerte une panne EN_PANNE une seule fois (journal), n’exécute rien, et alerte de nouveau après une nouvelle panne', async () => {
    await signalerPanne(pool, { ressource: 'pod/suivi-1', region: 'r-suivi', domaine: 'ds' }, deps);
    const recues: string[] = [];
    const emettre = (_n: string, m: string): void => void recues.push(m);
    const avant = Number(
      (await pool.query<{ n: string }>("SELECT count(*) AS n FROM remediation_actions WHERE ressource = 'pod/suivi-1'"))
        .rows[0]?.n,
    );
    const t1 = await tourSuiviRemediation(pool, emettre);
    expect(t1?.alertees).toContain('pod/suivi-1');
    expect(recues.filter((m) => m.includes('pod/suivi-1')).length).toBe(1);
    const t2 = await tourSuiviRemediation(pool, emettre);
    expect(t2?.alertees).not.toContain('pod/suivi-1');
    expect(recues.filter((m) => m.includes('pod/suivi-1')).length).toBe(1);
    const apres = Number(
      (await pool.query<{ n: string }>("SELECT count(*) AS n FROM remediation_actions WHERE ressource = 'pod/suivi-1'"))
        .rows[0]?.n,
    );
    expect(apres).toBe(avant);
  });

  it('ENG-07 : SOUVERAIN_REMEDIATION_EXECUTANTS est refusée (aucun exécutant réel livré), nom hors liste compris ; l’intervalle est borné', () => {
    expect(executantsDeLEnvironnement({})).toEqual({});
    expect(() => executantsDeLEnvironnement({ SOUVERAIN_REMEDIATION_EXECUTANTS: 'redemarrer_instance' })).toThrow(
      'aucun exécutant réel',
    );
    expect(() => executantsDeLEnvironnement({ SOUVERAIN_REMEDIATION_EXECUTANTS: 'supprimer_volume' })).toThrow(
      'liste fermée',
    );
    expect(remediationDeLEnvironnement({}).intervalleMs).toBe(60_000);
    expect(remediationDeLEnvironnement({ SOUVERAIN_REMEDIATION_INTERVALLE_S: '5' }).intervalleMs).toBe(5000);
    for (const v of ['4', '3601', 'abc', '1.5'])
      expect(() => remediationDeLEnvironnement({ SOUVERAIN_REMEDIATION_INTERVALLE_S: v }), v).toThrow(
        'SOUVERAIN_REMEDIATION_INTERVALLE_S',
      );
  });
});

describe('AUT-08 — le point d’entrée lance le suivi de la remédiation (mutation : sans l’appel, ce test échoue)', () => {
  const envBase = (): Record<string, string> => ({
    SOUVERAIN_PROFIL: 'dev',
    SOUVERAIN_PG_MIGRATION: b.proprietaire.options.connectionString ?? '',
    SOUVERAIN_PG_APP: b.pool.options.connectionString ?? '',
    SOUVERAIN_ECOUTE: '127.0.0.1:0',
    SOUVERAIN_CONSOMMATION_INTERVALLE_S: '86400',
  });

  it('AUT-08 ENG-07 : demarrer() alerte l’astreinte d’une panne sans exécutant (une fois) et n’exécute aucune action', async () => {
    const recues: string[] = [];
    const astreinte = createServer((req, rep) => {
      const morceaux: Buffer[] = [];
      req.on('data', (c: Buffer) => morceaux.push(c));
      req.on('end', () => {
        recues.push(Buffer.concat(morceaux).toString('utf8'));
        rep.writeHead(200);
        rep.end();
      });
    });
    await new Promise<void>((ok) => astreinte.listen(0, '127.0.0.1', ok));
    const ressource = `pod/demarrage-${randomBytes(3).toString('hex')}`;
    await signalerPanne(pool, { ressource, region: 'r-demarrage', domaine: 'dd' }, deps);
    const s = await demarrer({
      ...envBase(),
      SOUVERAIN_REMEDIATION_INTERVALLE_S: '5',
      SOUVERAIN_ALERTES_URL: `http://127.0.0.1:${String((astreinte.address() as { port: number }).port)}/alertes`,
    });
    try {
      const fin = Date.now() + 30_000;
      while (Date.now() < fin && !recues.some((r) => r.includes(ressource)))
        await new Promise((ok) => setTimeout(ok, 500));
      expect(
        recues.some((r) => r.includes(ressource) && r.includes('sans exécutant')),
        recues.join('|'),
      ).toBe(true);
      const journal = await pool.query(
        "SELECT 1 FROM journal_audit WHERE action = 'remediation.sans_executant' AND ressource = $1",
        [ressource],
      );
      expect(journal.rowCount).toBe(1);
      const actions = await pool.query('SELECT 1 FROM remediation_actions WHERE ressource = $1', [ressource]);
      expect(actions.rowCount).toBe(0);
    } finally {
      await s.fermer();
      astreinte.close();
    }
  }, 90_000);

  it('ENG-07 : demarrer() refuse une variable d’exécutants réels (aucun livré) et un intervalle hors bornes, avant tout démarrage', async () => {
    await expect(demarrer({ ...envBase(), SOUVERAIN_REMEDIATION_EXECUTANTS: 'redemarrer_instance' })).rejects.toThrow(
      'aucun exécutant réel',
    );
    await expect(demarrer({ ...envBase(), SOUVERAIN_REMEDIATION_INTERVALLE_S: '1' })).rejects.toThrow(
      'SOUVERAIN_REMEDIATION_INTERVALLE_S',
    );
  });
});
