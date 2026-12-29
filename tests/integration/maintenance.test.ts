/**
 * Back-office de maintenance et postes d'amélioration (EXP-05, EXP-06, ADM-01, ADM-06, ADM-12, ENG-10, API-04, CLU-05,
 * AUT-09, PKI-07) sur le VRAI serveur, la vraie base et le vrai Valkey : jetons d'identité signés par une clé RSA de l'essai
 * (Keycloak injoignable ici : connexion réelle non vérifiée). Éprouvé : droit par route et par rôle, confirmation explicite,
 * journal d'audit, idempotence, effets réels des fenêtres (passerelle, alertes), relance de tâche, reprise de file, réarmement
 * du disjoncteur, redémarrage (porte simulée : exécution réelle non vérifiée), paquet de diagnostic sans secret, jetons de
 * poste (portée, durée, révocation, jamais approbateur), proposition jamais appliquée seule.
 */
import { createHash, createSign, generateKeyPairSync, randomBytes } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { empreinteChangement } from '../../apps/api/src/domaine/changements.js';
import { creerTache, transitionner } from '../../apps/api/src/domaine/taches.js';
import { JournalRecent } from '../../apps/api/src/domaine/diagnostic-sources.js';
import { authentifierJetonPoste } from '../../apps/api/src/domaine/jetons-poste.js';
import { filtreAlertesMaintenance } from '../../apps/api/src/domaine/maintenance.js';
import { genererConfiguration, lireRegistrePasserelle } from '../../apps/api/src/domaine/passerelles.js';
import { transaction } from '../../apps/api/src/donnees/base.js';
import { definirReglagesMaintenance } from '../../apps/api/src/http/maintenance.js';
import { VerificateurOidc } from '../../apps/api/src/http/oidc.js';
import { banc, requete, type Banc } from './api-base.js';
import { provisionnerCompte } from './comptes-plateforme.js';

const ISS = 'https://id.essai/realms/plateforme';
const AUD = 'souverain-api';
const enc = (o: unknown): string => Buffer.from(JSON.stringify(o)).toString('base64url');
const cle = generateKeyPairSync('rsa', { modulusLength: 2048 });
const jwks = { keys: [{ ...cle.publicKey.export({ format: 'jwk' }), kid: 'k1', use: 'sig' }] };
function jwt(sujet: string): string {
  const t = Math.floor(Date.now() / 1000);
  const corps = `${enc({ alg: 'RS256', kid: 'k1', typ: 'JWT' })}.${enc({ iss: ISS, sub: sujet, aud: AUD, iat: t, exp: t + 240 })}`;
  return `${corps}.${createSign('SHA256').update(corps).sign(cle.privateKey).toString('base64url')}`;
}
/** Bloc PEM d'essai assemblé à l'exécution (aucune clé, même factice, n'est écrite en clair dans le dépôt). */
const PEM_ESSAI = [
  ['-----BEGIN', 'PRIVATE', 'KEY-----'].join(' '),
  'MIIEvQIBADANBgkqhkiG9w0BAQEFAASC',
  ['-----END', 'PRIVATE', 'KEY-----'].join(' '),
].join('\n');

let b: Banc;
const suffixe = randomBytes(3).toString('hex');
const S = {
  chef: `chef-${suffixe}`,
  op: `op-${suffixe}`,
  aud: `aud-${suffixe}`,
  sup: `sup-${suffixe}`,
  vide: `vide-${suffixe}`,
};
const HEURE = 3_600_000;
let regionLocale = '';
const journal = new JournalRecent();

beforeAll(async () => {
  const oidc = new VerificateurOidc([{ issuer: ISS, realm: 'plateforme', audience: AUD }], Date.now, () =>
    Promise.resolve(jwks),
  );
  b = await banc({ config: { oidc } });
  await provisionnerCompte(b.pool, S.chef, ['super_administrateur']);
  await provisionnerCompte(b.pool, S.op, ['operateur']);
  await provisionnerCompte(b.pool, S.aud, ['auditeur']);
  await provisionnerCompte(b.pool, S.sup, ['support']);
  await provisionnerCompte(b.pool, S.vide, []);
  regionLocale = (await b.pool.query<{ r: string }>('SELECT region_locale() AS r')).rows[0]?.r ?? '';
  definirReglagesMaintenance({ journalRecent: journal });
}, 120_000);
afterAll(async () => {
  definirReglagesMaintenance({});
  await b.fermer();
});
beforeEach(async () => {
  await b.viderDebit();
});

type Rep = Awaited<ReturnType<typeof requete>>;
const get = (sujet: string, url: string): Promise<Rep> => requete(b.serveur, 'GET', url, { jeton: jwt(sujet) });
const post = (sujet: string, url: string, corps: unknown = {}, cleIdem?: string | null): Promise<Rep> =>
  requete(b.serveur, 'POST', url, { jeton: jwt(sujet), corps, ...(cleIdem !== undefined ? { cle: cleIdem } : {}) });
const OK = { confirmer: true, motif: 'opération de maintenance planifiée' };

const dansAudit = async (action: string, ressourceLike = '%'): Promise<number> =>
  Number(
    (
      await b.proprietaire.query<{ n: string }>(
        'SELECT count(*) AS n FROM journal_audit WHERE action = $1 AND ressource LIKE $2',
        [action, ressourceLike],
      )
    ).rows[0]?.n,
  );

describe('ADM-01, ENG-10 — droits des routes de maintenance, confirmation explicite, idempotence', () => {
  const ID = '0190a0b0-0000-7000-8000-0000000000ff';
  const ROUTES: readonly (readonly ['GET' | 'POST', string, unknown, string[]])[] = [
    // [méthode, chemin, corps, rôles ADMIS] : super_administrateur est toujours admis.
    ['GET', '/api/v1/maintenance/tableau', undefined, ['operateur', 'auditeur']],
    ['GET', '/api/v1/maintenance/fenetres', undefined, ['operateur', 'auditeur']],
    ['POST', '/api/v1/maintenance/fenetres', { ...OK, titre: 'xxxxx' }, ['operateur']],
    ['POST', `/api/v1/maintenance/fenetres/${ID}/actions/annuler`, OK, ['operateur']],
    ['POST', `/api/v1/maintenance/taches/${ID}/actions/relancer`, OK, ['operateur']],
    ['POST', '/api/v1/maintenance/files/actions/reprendre', OK, ['operateur']],
    ['GET', '/api/v1/maintenance/services', undefined, ['operateur', 'auditeur']],
    ['POST', '/api/v1/maintenance/services/api/actions/redemarrer', OK, ['operateur']],
    ['POST', '/api/v1/remediations/disjoncteur/actions/rearmer', { ...OK, region: 'r' }, ['operateur']],
    ['GET', '/api/v1/maintenance/diagnostic', undefined, ['auditeur']],
    ['GET', '/api/v1/maintenance/propositions', undefined, ['operateur', 'auditeur']],
    ['GET', '/api/v1/maintenance/postes', undefined, []],
    ['POST', '/api/v1/maintenance/postes', { ...OK, nom: 'p', portees: ['poste:lire'] }, []],
    ['POST', `/api/v1/maintenance/postes/${ID}/actions/revoquer`, OK, []],
  ];
  const ROLES: Readonly<Record<string, string>> = { operateur: S.op, auditeur: S.aud, support: S.sup, vide: S.vide };

  it('ADM-01 : sans jeton, 401 ; un jeton d’API de locataire n’ouvre aucune route ; le droit de la table décide, rôle par rôle', async () => {
    const l = await b.locataire();
    for (const [m, url, corps, admis] of ROUTES) {
      const sans = await requete(b.serveur, m, url, { ...(corps !== undefined ? { corps } : {}) });
      expect(sans.statut, `${m} ${url} sans jeton`).toBe(401);
      const api = await requete(b.serveur, m, url, { jeton: l.jeton, ...(corps !== undefined ? { corps } : {}) });
      expect(api.statut, `${m} ${url} jeton d’API`).toBe(401);
      for (const [role, sujet] of Object.entries(ROLES)) {
        const r = await (m === 'GET' ? get(sujet, url) : post(sujet, url, corps));
        if (admis.includes(role)) {
          expect([403, 401], `${role} ${url}`).not.toContain(r.statut);
          // 503 : le redémarrage n'est pas configuré dans ce banc (refus net, rien de simulé) ; toute autre panne est un défaut.
          if (!url.endsWith('/redemarrer'))
            expect(r.statut, `${role} ${url} : jamais de panne derrière la garde`).toBeLessThan(500);
        } else expect(r.statut, `${role} ${m} ${url}`).toBe(403);
        await b.viderDebit();
      }
    }
  });

  it('API-04, ADM-06 : sans Idempotency-Key, 400 ; sans confirmation explicite, 422 et aucune écriture ; un rejeu rend la même réponse', async () => {
    const corps = {
      ...OK,
      titre: 'Fenêtre idempotente',
      debut: new Date(Date.now() - 60_000).toISOString(),
      fin: new Date(Date.now() + HEURE).toISOString(),
      suspendreAlertes: true,
    };
    expect((await post(S.chef, '/api/v1/maintenance/fenetres', corps, null)).statut).toBe(400);
    const sansConf = await post(S.chef, '/api/v1/maintenance/fenetres', { ...corps, confirmer: false });
    expect(sansConf.statut).toBe(422);
    expect(sansConf.corps['code']).toBe('MAINTENANCE_CONFIRMATION_REQUIRED');
    const k = crypto.randomUUID();
    const avant = await dansAudit('maintenance.fenetre_planifiee');
    const a = await post(S.chef, '/api/v1/maintenance/fenetres', corps, k);
    expect(a.statut, JSON.stringify(a.corps)).toBe(201);
    const rejeu = await post(S.chef, '/api/v1/maintenance/fenetres', corps, k);
    expect(rejeu.statut).toBe(201);
    expect(rejeu.corps['id']).toBe(a.corps['id']);
    expect(rejeu.entetes['idempotent-replayed']).toBe('true');
    expect(await dansAudit('maintenance.fenetre_planifiee')).toBe(avant + 1);
    expect(
      (await post(S.chef, `/api/v1/maintenance/fenetres/${String(a.corps['id'])}/actions/annuler`, OK)).statut,
    ).toBe(200);
  });
});

describe('EXP-05, PKI-07 — fenêtres de maintenance : effets réels', () => {
  const NOM_A = `site-a-${suffixe}.maint.essai`;
  const NOM_B = `site-b-${suffixe}.maint.essai`;
  beforeAll(async () => {
    for (const nom of [NOM_A, NOM_B])
      await b.proprietaire.query(
        "INSERT INTO routes_passerelle (nom, region, amont) VALUES ($1, region_locale(), '10.0.0.9:8080')",
        [nom],
      );
  });
  const registre = async (): Promise<Record<string, boolean>> => {
    const l = await lireRegistrePasserelle(b.pool, regionLocale);
    return Object.fromEntries(
      l.routes.filter((r) => [NOM_A, NOM_B].includes(r.nom)).map((r) => [r.nom, r.enMaintenance === true]),
    );
  };
  const fenetre = (o: Record<string, unknown>): Promise<Rep> =>
    post(S.op, '/api/v1/maintenance/fenetres', {
      ...OK,
      titre: 'Mise à jour du système',
      debut: new Date(Date.now() - 60_000).toISOString(),
      fin: new Date(Date.now() + HEURE).toISOString(),
      ...o,
    });
  const annuler = (f: Rep): Promise<Rep> =>
    post(S.op, `/api/v1/maintenance/fenetres/${String(f.corps['id'])}/actions/annuler`, OK);

  it('PKI-07 : page de maintenance par site — la route listée passe en maintenance, l’autre non ; la configuration générée porte la page et Retry-After ; l’annulation la retire', async () => {
    expect(await registre()).toEqual({ [NOM_A]: false, [NOM_B]: false });
    const f = await fenetre({ pageMaintenance: true, sites: [NOM_A] });
    expect(f.statut, JSON.stringify(f.corps)).toBe(201);
    expect(f.corps['etat']).toBe('EN_COURS');
    expect(await registre()).toEqual({ [NOM_A]: true, [NOM_B]: false });
    const l = await lireRegistrePasserelle(b.pool, regionLocale);
    const conf = genererConfiguration(
      l.routes.filter((r) => r.nom === NOM_A || r.nom === NOM_B),
      [],
      {
        maintenant: new Date(),
        socketAdmin: '/run/caddy/admin.sock',
        dossierJournal: '/var/log/caddy',
        dossierDonnees: '/var/lib/caddy',
        certificatsInternes: true,
        extensionsAlignees: new Set(),
      },
    );
    const bloc = (nom: string): string => conf.caddyfile.split('\n\n').find((x) => x.startsWith(`${nom} {`)) ?? '';
    expect(bloc(NOM_A)).toContain('Maintenance en cours');
    expect(bloc(NOM_A)).toContain('Retry-After "300"');
    expect(bloc(NOM_A)).toContain('respond');
    expect(bloc(NOM_A)).not.toContain('reverse_proxy');
    expect(bloc(NOM_B)).toContain('reverse_proxy');
    expect(bloc(NOM_B)).not.toContain('Maintenance en cours');
    const a = await annuler(f);
    expect(a.statut).toBe(200);
    expect(a.corps['etat']).toBe('ANNULEE');
    expect(await registre()).toEqual({ [NOM_A]: false, [NOM_B]: false });
    // Une fenêtre annulée ne s'annule pas deux fois.
    expect((await annuler(f)).statut).toBe(409);
  });

  it('PKI-07 : sans liste de sites, tous les sites sont en maintenance ; une fenêtre à venir n’a aucun effet', async () => {
    const future = await fenetre({
      pageMaintenance: true,
      debut: new Date(Date.now() + 2 * HEURE).toISOString(),
      fin: new Date(Date.now() + 3 * HEURE).toISOString(),
    });
    expect(future.corps['etat']).toBe('PLANIFIEE');
    expect(await registre()).toEqual({ [NOM_A]: false, [NOM_B]: false });
    const toute = await fenetre({ pageMaintenance: true });
    expect(await registre()).toEqual({ [NOM_A]: true, [NOM_B]: true });
    await annuler(future);
    await annuler(toute);
    expect(await registre()).toEqual({ [NOM_A]: false, [NOM_B]: false });
  });

  it('EXP-05 : une fenêtre sans effet, à l’envers, trop longue, passée, ou des sites sans page sont refusés (422)', async () => {
    for (const o of [
      { pageMaintenance: false, suspendreAlertes: false },
      {
        pageMaintenance: true,
        fin: new Date(Date.now() - 2 * HEURE).toISOString(),
        debut: new Date(Date.now() - 3 * HEURE).toISOString(),
      },
      { pageMaintenance: true, fin: new Date(Date.now() + 8 * 86_400_000).toISOString() },
      { pageMaintenance: true, sites: ['pas un nom'] },
      { suspendreAlertes: true, sites: [NOM_A] },
    ]) {
      const r = await fenetre(o);
      expect(r.statut, JSON.stringify(o)).toBe(422);
    }
  });

  it('EXP-05 : suspension des alertes — le niveau « alerte » est retenu pendant la fenêtre, le niveau « erreur » passe toujours, et tout repasse après l’annulation', async () => {
    const envoyes: string[] = [];
    const retenues: string[] = [];
    const champsVus: (Record<string, unknown> | undefined)[] = [];
    let t = 0;
    const filtre = filtreAlertesMaintenance(
      b.pool,
      (n: 'info' | 'alerte' | 'erreur', m: string, champs?: Record<string, unknown>) => {
        envoyes.push(`${n}:${m}`);
        champsVus.push(champs);
      },
      {
        ttlMs: 0,
        horloge: () => (t += 1000),
        retenue: (m) => {
          retenues.push(m);
        },
      },
    );
    const attendre = async (): Promise<void> => {
      await new Promise((ok) => setTimeout(ok, 150));
    };
    filtre('alerte', 'avant', {});
    await attendre();
    const f = await fenetre({ suspendreAlertes: true });
    expect(f.statut).toBe(201);
    filtre('alerte', 'pendant-1', {}); // déclenche la relecture
    await attendre();
    filtre('alerte', 'pendant-2', {});
    filtre('erreur', 'grave', {});
    filtre('info', 'info', {});
    await annuler(f);
    await attendre();
    filtre('alerte', 'apres-1', {});
    await attendre();
    filtre('alerte', 'apres-2', {});
    expect(champsVus.length).toBe(envoyes.length);
    expect(retenues).toContain('pendant-2');
    expect(envoyes).toContain('erreur:grave');
    expect(envoyes).toContain('alerte:avant');
    expect(envoyes).not.toContain('alerte:pendant-2');
    expect(envoyes).toContain('alerte:apres-2');
  });

  it('ADM-06 : la planification et l’annulation sont au journal d’audit, avec leur auteur', async () => {
    const f = await fenetre({ pageMaintenance: true, sites: [NOM_B] });
    const id = String(f.corps['id']);
    await annuler(f);
    const r = await b.proprietaire.query<{ action: string; auteur: string }>(
      'SELECT action, auteur FROM journal_audit WHERE ressource = $1 ORDER BY numero',
      [`fenetre-maintenance/${id}`],
    );
    expect(r.rows.map((l) => l.action)).toEqual(['maintenance.fenetre_planifiee', 'maintenance.fenetre_annulee']);
    expect(r.rows.every((l) => l.auteur.startsWith('oidc:'))).toBe(true);
  });

  it('ADM-12 : la base refuse de modifier ou de supprimer une fenêtre, et un secret dans un texte', async () => {
    const f = await fenetre({ pageMaintenance: true, sites: [NOM_B] });
    const id = String(f.corps['id']);
    await expect(
      b.pool.query('UPDATE fenetres_maintenance SET titre = $2 WHERE id = $1', [id, 'autre']),
    ).rejects.toThrow();
    await expect(b.proprietaire.query('DELETE FROM fenetres_maintenance WHERE id = $1', [id])).rejects.toThrow(
      /ne se supprime pas/,
    );
    await expect(
      b.proprietaire.query(
        `INSERT INTO fenetres_maintenance (titre, motif, debut, fin, page_maintenance, cree_par)
         VALUES ('titre', 'password=hunter2 Bearer abcdefghijklmnopqrstuvwxyz', now(), now() + interval '1 hour', true, 'x')`,
      ),
    ).rejects.toThrow(/fenetres_maintenance_sans_secret/);
    await annuler(f);
  });
});

describe('AUT-09, CLU-05 — opérations guidées : relance de tâche, reprise de file, disjoncteur, redémarrage', () => {
  const tacheEchouee = async (type: string): Promise<string> =>
    transaction(b.pool, async (c) => {
      const x = { auteur: 'essai:maintenance', correlation: 'essai' };
      const id = await creerTache(c, x, { organisationId: null, type });
      await transitionner(c, x, id, 'demarrer');
      await transitionner(c, x, id, 'echouer', 'ESSAI_ECHEC');
      await transitionner(c, x, id, 'echouer', 'ESSAI_ECHEC');
      return id;
    });
  const etatTache = async (id: string): Promise<string> =>
    (await b.proprietaire.query<{ etat: string }>('SELECT etat FROM taches WHERE id = $1', [id])).rows[0]?.etat ?? '';

  it('ADM-06 : relance une tâche ECHOUEE (retour en file, audit) ; refuse une tâche qui n’est pas en échec (409) et une inconnue (404)', async () => {
    const id = await tacheEchouee('essai.relance');
    expect(await etatTache(id)).toBe('ECHOUEE');
    const k = crypto.randomUUID();
    const r = await post(S.op, `/api/v1/maintenance/taches/${id}/actions/relancer`, OK, k);
    expect(r.statut, JSON.stringify(r.corps)).toBe(200);
    expect(r.corps['etat']).toBe('EN_FILE');
    expect(await etatTache(id)).toBe('EN_FILE');
    expect(
      (await post(S.op, `/api/v1/maintenance/taches/${id}/actions/relancer`, OK, k)).entetes['idempotent-replayed'],
    ).toBe('true');
    const encore = await post(S.op, `/api/v1/maintenance/taches/${id}/actions/relancer`, OK);
    expect(encore.statut).toBe(409);
    expect(encore.corps['code']).toBe('MAINTENANCE_TASK_NOT_FAILED');
    expect(
      (await post(S.op, '/api/v1/maintenance/taches/0190a0b0-0000-7000-8000-0000000000aa/actions/relancer', OK)).statut,
    ).toBe(404);
    expect(
      (await post(S.op, `/api/v1/maintenance/taches/${id}/actions/relancer`, { motif: 'sans confirmation' })).statut,
    ).toBe(400); // champ `confirmer` requis par le contrat
    expect(
      (await post(S.op, `/api/v1/maintenance/taches/${id}/actions/relancer`, { motif: 'refus', confirmer: false }))
        .statut,
    ).toBe(422);
    expect(await dansAudit('maintenance.tache_relancee', `tache/${id}`)).toBe(1);
  });

  it('AUT-09 : la reprise de file reprend au plus le nombre demandé, d’un seul type si précisé, et journalise', async () => {
    const type = `essai.file${randomBytes(3).toString('hex').replaceAll(/[0-9]/g, 'x')}`;
    const ids = [await tacheEchouee(type), await tacheEchouee(type), await tacheEchouee(type)];
    const r = await post(S.op, '/api/v1/maintenance/files/actions/reprendre', { ...OK, type, max: 2 });
    expect(r.statut, JSON.stringify(r.corps)).toBe(200);
    expect((r.corps['reprises'] as string[]).length).toBe(2);
    expect(r.corps['restantes']).toBe(1);
    const etats = await Promise.all(ids.map(etatTache));
    expect(etats.filter((e) => e === 'EN_FILE')).toHaveLength(2);
    expect(etats.filter((e) => e === 'ECHOUEE')).toHaveLength(1);
    expect(await dansAudit('maintenance.file_reprise', `taches/${type}`)).toBe(1);
    const sans = await post(S.op, '/api/v1/maintenance/files/actions/reprendre', {
      type,
      confirmer: false,
      motif: 'x y z',
    });
    expect(sans.statut).toBe(422);
    expect((await post(S.op, '/api/v1/maintenance/files/actions/reprendre', { ...OK, max: 51 })).statut).toBe(400);
  });

  it('AUT-09 : réarmement du disjoncteur — droit disjoncteur.lever, 409 s’il est fermé, journalisé', async () => {
    const region = `region-${suffixe}`;
    await b.proprietaire.query(
      "INSERT INTO remediation_disjoncteur (region, etat, ouvert_le, motif) VALUES ($1, 'OUVERT', now(), 'essai')",
      [region],
    );
    const url = '/api/v1/remediations/disjoncteur/actions/rearmer';
    expect((await post(S.aud, url, { ...OK, region })).statut).toBe(403);
    expect((await post(S.op, url, { motif: 'sans confirmation', confirmer: false, region })).statut).toBe(422);
    const r = await post(S.op, url, { ...OK, region });
    expect(r.statut, JSON.stringify(r.corps)).toBe(200);
    expect(r.corps['etat']).toBe('FERME');
    const ligne = await b.proprietaire.query<{ etat: string; rearme_par: string }>(
      'SELECT etat, rearme_par FROM remediation_disjoncteur WHERE region = $1',
      [region],
    );
    expect(ligne.rows[0]?.etat).toBe('FERME');
    expect(ligne.rows[0]?.rearme_par.startsWith('oidc:')).toBe(true);
    expect((await post(S.op, url, { ...OK, region })).statut).toBe(409);
    expect(await dansAudit('remediation.disjoncteur_rearme', `region/${region}`)).toBe(1);
  });

  it('CLU-05 : redémarrage — refusé sans porte configurée (503, rien de simulé), nom hors liste blanche (404), pause de 120 s (429), échec journalisé (502)', async () => {
    const appels: string[] = [];
    const url = (n: string): string => `/api/v1/maintenance/services/${n}/actions/redemarrer`;
    definirReglagesMaintenance({ journalRecent: journal });
    expect((await post(S.op, url('svc-a'), OK)).statut).toBe(503);
    expect((await get(S.op, '/api/v1/maintenance/services')).corps['configure']).toBe(false);
    definirReglagesMaintenance({
      journalRecent: journal,
      redemarrage: {
        services: [
          { nom: `svc-a-${suffixe}`, description: 'service a' },
          { nom: `svc-b-${suffixe}`, description: 'service b' },
        ],
        redemarrer: (n) => {
          appels.push(n);
          return n === `svc-b-${suffixe}` ? Promise.reject(new Error('échec simulé')) : Promise.resolve();
        },
      },
    });
    expect((await get(S.op, '/api/v1/maintenance/services')).corps['configure']).toBe(true);
    expect((await post(S.op, url('inconnu'), OK)).statut).toBe(404);
    expect((await post(S.op, url(`svc-a-${suffixe}`), { motif: 'sans confirmation', confirmer: false })).statut).toBe(
      422,
    );
    expect(appels).toEqual([]);
    const ok = await post(S.op, url(`svc-a-${suffixe}`), OK);
    expect(ok.statut, JSON.stringify(ok.corps)).toBe(200);
    expect(appels).toEqual([`svc-a-${suffixe}`]);
    const trop = await post(S.op, url(`svc-a-${suffixe}`), OK);
    expect(trop.statut).toBe(429);
    expect(trop.corps['code']).toBe('MAINTENANCE_RESTART_TOO_SOON');
    expect(appels).toHaveLength(1);
    const ko = await post(S.op, url(`svc-b-${suffixe}`), OK);
    expect(ko.statut).toBe(502);
    expect(await dansAudit('maintenance.service_redemarrage_demande', `service/svc-a-${suffixe}`)).toBe(1);
    expect(await dansAudit('maintenance.service_redemarre', `service/svc-a-${suffixe}`)).toBe(1);
    expect(await dansAudit('maintenance.service_redemarrage_echec', `service/svc-b-${suffixe}`)).toBe(1);
    definirReglagesMaintenance({ journalRecent: journal });
  });
});

describe('EXP-08, ADM-12 — tableau de maintenance et paquet de diagnostic', () => {
  it('EXP-08 : le tableau est lu dans les tables réelles (tâches en échec listées, fenêtre en cours, versions)', async () => {
    const id = await transaction(b.pool, async (c) => {
      const x = { auteur: 'essai:tableau', correlation: 'essai' };
      const t = await creerTache(c, x, { organisationId: null, type: 'essai.tableau' });
      await transitionner(c, x, t, 'demarrer');
      await transitionner(c, x, t, 'echouer', 'ESSAI_TABLEAU');
      await transitionner(c, x, t, 'echouer', 'ESSAI_TABLEAU');
      return t;
    });
    const f = await post(S.op, '/api/v1/maintenance/fenetres', {
      ...OK,
      titre: 'Visible au tableau',
      debut: new Date(Date.now() - 60_000).toISOString(),
      fin: new Date(Date.now() + HEURE).toISOString(),
      suspendreAlertes: true,
    });
    const r = await get(S.aud, '/api/v1/maintenance/tableau');
    expect(r.statut, JSON.stringify(r.corps)).toBe(200);
    for (const k of [
      'versions',
      'noeuds',
      'services',
      'applications',
      'taches',
      'constructions',
      'pontCourriel',
      'alertes',
      'sauvegardes',
      'certificats',
      'quotas',
      'fenetres',
    ])
      expect(r.corps, k).toHaveProperty(k);
    const taches = r.corps['taches'] as { parEtat: Record<string, number>; bloquees: { id: string; etat: string }[] };
    expect(taches.bloquees.find((x) => x.id === id)?.etat).toBe('ECHOUEE');
    expect(taches.parEtat['ECHOUEE']).toBeGreaterThanOrEqual(1);
    expect((r.corps['fenetres'] as { titre: string }[]).map((x) => x.titre)).toContain('Visible au tableau');
    expect((r.corps['versions'] as { api: string }).api).toMatch(/^\d+\.\d+\.\d+/);
    await post(S.op, `/api/v1/maintenance/fenetres/${String(f.corps['id'])}/actions/annuler`, OK);
  });

  it('ADM-12 : le paquet de diagnostic ne contient aucun secret ni adresse privée (par défaut), même injectés dans le journal local et dans une colonne non contrôlée ; son empreinte se recalcule', async () => {
    const SECRETS = [
      'hunter2-motdepasse',
      'Bearer abcdefghijklmnopqrstuvwxyz0123456789',
      `snk_${'a'.repeat(64)}${'0'.repeat(8)}`,
      `pst_${'b'.repeat(72)}`,
      `sec_${'c'.repeat(64)}`,
      'postgres://admin:s3cr3tpass@db.interne:5432/x',
      'eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJ4In0.signaturesignature',
      PEM_ESSAI,
    ] as const;
    journal.ajouter('alerte', `connexion échouée password=${SECRETS[0]} ${SECRETS[1]}`, {
      jeton: SECRETS[2],
      url: SECRETS[5],
      motDePasse: 'hunter2-champ',
      note: `copie ${SECRETS[3]} et ${SECRETS[4]} puis ${SECRETS[6]}`,
      cle_privee: SECRETS[7],
      adresse: '10.1.2.3',
    });
    journal.ajouter('erreur', 'échec vers 192.168.7.8 et fd00::1 mais public 8.8.8.8');
    // Colonne NON contrôlée par sans_secret : le sujet d'un certificat de l'inventaire (identifiants dans une URL).
    const empreinteCert = Array.from({ length: 32 }, () => randomBytes(1).toString('hex').toUpperCase()).join(':');
    await b.proprietaire.query(
      `INSERT INTO inventaire_certificats (empreinte, role, sujet, fin_validite, pem)
       VALUES ($1, 'site', 'https://user:p4ssw0rdxx@exemple.test/', now() + interval '10 days',
               E'-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----')`,
      [empreinteCert],
    );
    const r = await b.serveur.app
      .getHttpAdapter()
      .getInstance()
      .inject({
        method: 'GET',
        url: '/api/v1/maintenance/diagnostic',
        headers: { authorization: `Bearer ${jwt(S.aud)}` },
      });
    expect(r.statusCode, r.body.slice(0, 200)).toBe(200);
    const texte = r.body;
    for (const s of SECRETS) expect(texte, s.slice(0, 30)).not.toContain(s.slice(0, 20));
    for (const frag of [
      'hunter2',
      'p4ssw0rdxx',
      's3cr3tpass',
      'PRIVATE KEY',
      'MIIEvQIBADAN',
      'abcdefghijklmnopqrstuvwxyz0123456789',
    ])
      expect(texte, frag).not.toContain(frag);
    for (const ip of ['10.1.2.3', '192.168.7.8', 'fd00::1']) expect(texte, ip).not.toContain(ip);
    expect(texte).toContain('exemple.test'); // le sujet du certificat a bien été lu (hôte conservé, identifiants retirés)
    expect(texte).toContain('8.8.8.8'); // adresse publique conservée
    expect(texte).toContain('[masqué]');
    expect(texte).toContain('[adresse privée]');
    const paquet = JSON.parse(texte) as { format: string; masque: number; sources: Record<string, unknown> };
    expect(paquet.format).toBe('souverainnet-diagnostic/1');
    expect(paquet.masque).toBeGreaterThan(5);
    expect(Object.keys(paquet.sources)).toEqual(
      expect.arrayContaining([
        'tableau',
        'audit_recent',
        'changements',
        'journal_changements_recent',
        'taches_recentes',
        'journal_local',
      ]),
    );
    // Empreinte : SHA-256 du JSON canonique ; l'en-tête la porte et le journal d'audit en garde trace.
    const canon = (v: unknown): string =>
      v === null || typeof v !== 'object'
        ? JSON.stringify(v)
        : Array.isArray(v)
          ? `[${v.map(canon).join(',')}]`
          : `{${Object.keys(v)
              .sort()
              .map((k) => `${JSON.stringify(k)}:${canon((v as Record<string, unknown>)[k])}`)
              .join(',')}}`;
    const attendue = `sha256:${createHash('sha256').update(canon(paquet), 'utf8').digest('hex')}`;
    expect(r.headers['x-diagnostic-empreinte']).toBe(attendue);
    expect(await dansAudit('maintenance.diagnostic_exporte', `diagnostic/${attendue}`)).toBe(1);
    const conserve = await get(S.aud, '/api/v1/maintenance/diagnostic?adressesPrivees=conserver');
    expect(conserve.statut).toBe(200);
    expect((await get(S.aud, '/api/v1/maintenance/diagnostic?adressesPrivees=x')).statut).toBe(400);
  });
});

describe('ENG-10, ADM-01 — postes d’amélioration : jeton à portée réduite, jamais approbateur, proposition jamais appliquée seule', () => {
  const creer = (o: Record<string, unknown> = {}): Promise<Rep> =>
    post(S.chef, '/api/v1/maintenance/postes', {
      ...OK,
      nom: 'poste de Marie',
      portees: ['poste:lire', 'poste:proposer'],
      ...o,
    });
  const avec = (jeton: string, m: 'GET' | 'POST', url: string, corps?: unknown): Promise<Rep> =>
    requete(b.serveur, m, url, { jeton, ...(corps !== undefined ? { corps } : {}) });
  const PROPOSITION = (): Record<string, unknown> => ({
    titre: 'Correctif du délai de relance',
    description: 'Branche amelioration/delai-relance, commit 0123456 : passe le délai de 30 à 45 s.',
    cible: 'parametre',
    empreinte: empreinteChangement({ delai: 45, alea: randomBytes(4).toString('hex') }),
  });

  it('ADM-12 : création — valeur « pst_ » montrée une seule fois, jamais relue ni stockée en clair ; durée et portées bornées', async () => {
    const r = await creer();
    expect(r.statut, JSON.stringify(r.corps)).toBe(201);
    const jeton = String(r.corps['jeton']);
    expect(jeton).toMatch(/^pst_[0-9a-f]{72}$/);
    const liste = await get(S.chef, '/api/v1/maintenance/postes');
    expect(JSON.stringify(liste.corps)).not.toContain(jeton);
    const brut = await b.proprietaire.query('SELECT * FROM jetons_poste');
    expect(JSON.stringify(brut.rows)).not.toContain(jeton);
    for (const [table, col] of [
      ['journal_audit', 'apres'],
      ['idempotence', 'reponse'],
    ] as const) {
      const t = await b.proprietaire.query<{ v: string | null }>(`SELECT ${col}::text AS v FROM ${table}`);
      expect(
        t.rows.some((l) => (l.v ?? '').includes(jeton)),
        table,
      ).toBe(false);
    }
    expect(new Date(String(r.corps['expireLe'])).getTime() - Date.now()).toBeLessThanOrEqual(24 * HEURE + 5000);
    for (const mauvais of [
      { dureeHeures: 169 },
      { dureeHeures: 0 },
      { portees: ['poste:lire', 'changement.approuver'] },
      { portees: [] },
    ]) {
      const e = await creer(mauvais);
      expect(e.statut, JSON.stringify(mauvais)).toBe(400);
    }
    expect((await creer({ confirmer: false })).statut).toBe(422);
    // Seul un super-administrateur gère les postes.
    expect((await post(S.op, '/api/v1/maintenance/postes', { ...OK, nom: 'p', portees: ['poste:lire'] })).statut).toBe(
      403,
    );
    expect(await dansAudit('poste.jeton_cree')).toBeGreaterThanOrEqual(1);
  });

  it('ENG-10 : un jeton de poste ne passe aucune route de plateforme (401), n’approuve ni n’applique rien, ne crée pas de jeton', async () => {
    const jeton = String((await creer()).corps['jeton']);
    const id = '0190a0b0-0000-7000-8000-0000000000ff';
    for (const [m, url] of [
      ['GET', '/api/v1/maintenance/tableau'],
      ['GET', '/api/v1/maintenance/diagnostic'],
      ['GET', '/api/v1/changes'],
      ['POST', `/api/v1/changes/${id}/actions/approuver`],
      ['POST', `/api/v1/changes/${id}/enhanced-approval`],
      ['POST', `/api/v1/changes/${id}/actions/declencher`],
      ['POST', `/api/v1/changes/${id}/actions/terminer`],
      ['POST', '/api/v1/changes'],
      ['POST', '/api/v1/maintenance/postes'],
      ['POST', '/api/v1/maintenance/fenetres'],
      ['POST', '/api/v1/remediations/disjoncteur/actions/rearmer'],
      ['POST', '/api/v1/freezes'],
    ] as const) {
      const r = await avec(jeton, m, url, m === 'POST' ? OK : undefined);
      expect(r.statut, `${m} ${url}`).toBe(401);
    }
    // Un jeton de locataire ne vaut pas jeton de poste, et inversement.
    const l = await b.locataire();
    expect((await avec(l.jeton, 'GET', '/api/v1/poste/etat')).statut).toBe(401);
    expect((await avec(`pst_${'0'.repeat(72)}`, 'GET', '/api/v1/poste/etat')).statut).toBe(401);
    expect((await requete(b.serveur, 'GET', '/api/v1/poste/etat')).statut).toBe(401);
  });

  it('ENG-10 : lecture seule — état, diagnostic (sans adresse privée), changements ; la portée poste:lire est exigée', async () => {
    const lecteur = String((await creer({ portees: ['poste:lire'] })).corps['jeton']);
    const proposeur = String((await creer({ portees: ['poste:proposer'] })).corps['jeton']);
    expect((await avec(lecteur, 'GET', '/api/v1/poste/jeton')).corps['portees']).toEqual(['poste:lire']);
    expect((await avec(lecteur, 'GET', '/api/v1/poste/etat')).statut).toBe(200);
    expect((await avec(lecteur, 'GET', '/api/v1/poste/changements')).statut).toBe(200);
    journal.ajouter('erreur', 'vers 172.16.9.9 depuis le poste');
    const d = await b.serveur.app
      .getHttpAdapter()
      .getInstance()
      .inject({ method: 'GET', url: '/api/v1/poste/diagnostic', headers: { authorization: `Bearer ${lecteur}` } });
    expect(d.statusCode).toBe(200);
    expect(d.body).not.toContain('172.16.9.9');
    expect(JSON.parse(d.body)).toMatchObject({ adressesPriveesMasquees: true });
    expect(d.headers['x-diagnostic-empreinte']).toMatch(/^sha256:[0-9a-f]{64}$/);
    // Portée manquante : 403 ; le lecteur ne propose pas, le proposeur ne lit pas.
    expect((await avec(lecteur, 'POST', '/api/v1/poste/propositions', PROPOSITION())).statut).toBe(403);
    expect((await avec(proposeur, 'GET', '/api/v1/poste/etat')).statut).toBe(403);
  });

  it('ENG-10, EXP-06 : une proposition est un changement DEMANDEE d’origine « poste d’amélioration », journalisé ; elle ne s’applique jamais seule et personne ne peut la sauter', async () => {
    const jeton = String((await creer()).corps['jeton']);
    const corps = PROPOSITION();
    const k = crypto.randomUUID();
    const r = await requete(b.serveur, 'POST', '/api/v1/poste/propositions', { jeton, corps, cle: k });
    expect(r.statut, JSON.stringify(r.corps)).toBe(201);
    expect(r.corps).toMatchObject({ etat: 'DEMANDEE', origine: 'poste_amelioration' });
    const changementId = String(r.corps['changementId']);
    const rejeu = await requete(b.serveur, 'POST', '/api/v1/poste/propositions', { jeton, corps, cle: k });
    expect(rejeu.corps['changementId']).toBe(changementId);
    expect(rejeu.entetes['idempotent-replayed']).toBe('true');
    // État en base : DEMANDEE, demandeur « poste:<id> », ni urgent, ni évalué, aucune approbation, aucun déclenchement.
    const c = await b.proprietaire.query<{
      etat: string;
      demandeur: string;
      urgent: boolean;
      declenche_par: string | null;
    }>('SELECT etat, demandeur, urgent, declenche_par FROM changements WHERE id = $1', [changementId]);
    expect(c.rows[0]).toMatchObject({ etat: 'DEMANDEE', urgent: false, declenche_par: null });
    expect(c.rows[0]?.demandeur).toMatch(/^poste:[0-9a-f-]{36}$/);
    expect(
      Number(
        (
          await b.proprietaire.query<{ n: string }>(
            'SELECT count(*) AS n FROM approbations_changement WHERE changement_id = $1',
            [changementId],
          )
        ).rows[0]?.n,
      ),
    ).toBe(0);
    // Journal d'audit : l'origine est consignée ; la proposition est listée dans la console.
    const a = await b.proprietaire.query<{ action: string; auteur: string; apres: { origine?: string } }>(
      "SELECT action, auteur, apres FROM journal_audit WHERE ressource = $1 AND action = 'poste.proposition'",
      [`changement/${changementId}`],
    );
    expect(a.rows).toHaveLength(1);
    expect(a.rows[0]?.apres.origine).toBe('poste_amelioration');
    expect(a.rows[0]?.auteur).toMatch(/^poste:/);
    const liste = await get(S.op, '/api/v1/maintenance/propositions');
    expect(
      (liste.corps['elements'] as { changementId: string; origine: string }[]).find(
        (p) => p.changementId === changementId,
      )?.origine,
    ).toBe('poste_amelioration');
    // Le poste ne conclut rien ; un humain ne peut pas non plus sauter l'évaluation et la préproduction.
    for (const ev of ['approuver', 'declencher', 'terminer', 'revenir'])
      expect(
        (await avec(jeton, 'POST', `/api/v1/changes/${changementId}/actions/${ev}`, { motif: 'poste' })).statut,
      ).toBe(401);
    const humain = await post(S.op, `/api/v1/changes/${changementId}/actions/approuver`);
    expect([403, 409]).toContain(humain.statut);
    const dec = await post(S.chef, `/api/v1/changes/${changementId}/actions/declencher`);
    expect(dec.statut).toBe(409);
    const apres = await b.proprietaire.query<{ etat: string }>('SELECT etat FROM changements WHERE id = $1', [
      changementId,
    ]);
    expect(apres.rows[0]?.etat).toBe('DEMANDEE');
    // Défense en profondeur : la base refuse une approbation d'une identité qui n'est pas « oidc: ».
    await expect(
      b.proprietaire.query(
        "INSERT INTO approbations_changement (changement_id, approuve_par, role_approbateur) VALUES ($1, 'poste:x', 'super_administrateur')",
        [changementId],
      ),
    ).rejects.toThrow();
    await expect(
      b.pool.query("UPDATE changements SET etat = 'APPROUVEE' WHERE id = $1", [changementId]),
    ).rejects.toThrow();
  });

  it('ENG-10 : une proposition invalide (urgence, champ inconnu, empreinte) est refusée ; un secret dans la description est refusé', async () => {
    const jeton = String((await creer()).corps['jeton']);
    for (const mauvais of [
      { ...PROPOSITION(), urgent: true },
      { ...PROPOSITION(), demandeur: 'oidc:chef' },
      { ...PROPOSITION(), empreinte: 'sha256:court' },
      { ...PROPOSITION(), cible: 'production' },
    ]) {
      const r = await avec(jeton, 'POST', '/api/v1/poste/propositions', mauvais);
      expect(r.statut, JSON.stringify(mauvais)).toBe(400);
    }
    const secret = await avec(jeton, 'POST', '/api/v1/poste/propositions', {
      ...PROPOSITION(),
      description: 'voici le mot de passe : Bearer abcdefghijklmnopqrstuvwxyz0123456789',
    });
    expect(secret.statut).toBeGreaterThanOrEqual(400);
  });

  it('ADM-01 : un jeton révoqué ou expiré est refusé (401), la révocation est immédiate et journalisée, le dernier usage est tenu', async () => {
    const c = await creer();
    const jeton = String(c.corps['jeton']);
    const id = String(c.corps['id']);
    expect((await avec(jeton, 'GET', '/api/v1/poste/etat')).statut).toBe(200);
    const u = await b.proprietaire.query<{ dernier_usage: Date | null }>(
      'SELECT dernier_usage FROM jetons_poste WHERE id = $1',
      [id],
    );
    expect(u.rows[0]?.dernier_usage).not.toBeNull();
    const rev = await post(S.chef, `/api/v1/maintenance/postes/${id}/actions/revoquer`, OK);
    expect(rev.statut, JSON.stringify(rev.corps)).toBe(200);
    expect((await avec(jeton, 'GET', '/api/v1/poste/etat')).statut).toBe(401);
    expect((await avec(jeton, 'POST', '/api/v1/poste/propositions', PROPOSITION())).statut).toBe(401);
    expect(await dansAudit('poste.jeton_revoque', `jeton-poste/${id}`)).toBe(1);
    const e = await creer();
    await expect(
      authentifierJetonPoste(b.pool, String(e.corps['jeton']), new Date(Date.now() + 8 * 86_400_000)),
    ).rejects.toMatchObject({ code: 'TOKEN_INVALID' });
    // Chaque lecture d'un poste laisse une trace au journal scellé, sous l'auteur « poste:<id> ».
    expect(await dansAudit('poste.lecture_etat', `jeton-poste/${id}`)).toBeGreaterThanOrEqual(1);
  });
});
