/**
 * T2-05 — route HTTP d'approbation des dérogations (SEC-10) : droit `derogation.approuver`, identité de l'approbateur
 * tirée du principal authentifié (jamais du corps), refus 401/403, distinction demandeur/approbateur, plafond posé par le
 * MOA (échec fermé sans valeur). Jetons signés de bout en bout par une vraie clé (VerificateurOidc), sans Keycloak.
 */
import { createSign, generateKeyPairSync, randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { demanderDerogation } from '../../apps/api/src/domaine/derogations.js';
import { transaction } from '../../apps/api/src/donnees/base.js';
import { enregistrerEvenement } from '../../apps/api/src/donnees/evenements.js';
import { VerificateurOidc } from '../../apps/api/src/http/oidc.js';
import { banc, requete, type Banc } from './api-base.js';

const ISS = 'https://id.essai/realms/plateforme';
const enc = (o: unknown): string => Buffer.from(JSON.stringify(o)).toString('base64url');
const ec = generateKeyPairSync('ec', { namedCurve: 'P-256' });
const autre = generateKeyPairSync('ec', { namedCurve: 'P-256' });

function jeton(sujet: string, cle = ec.privateKey): string {
  const t = `${enc({ alg: 'ES256', kid: 'e1', typ: 'JWT' })}.${enc({
    iss: ISS,
    sub: sujet,
    aud: 'souverain-api',
    iat: Math.floor(Date.now() / 1000),
    exp: Math.floor(Date.now() / 1000) + 240,
  })}`;
  const s = createSign('SHA256').update(t).sign({ key: cle, dsaEncoding: 'ieee-p1363' });
  return `${t}.${s.toString('base64url')}`;
}

let b: Banc;
const sfx = randomBytes(3).toString('hex');
const sujets = {
  demandeur: `dem-${sfx}`,
  approbateur: `app-${sfx}`,
  ancien: `anc-${sfx}`,
  operateur: `ope-${sfx}`,
  inconnu: `inc-${sfx}`,
};
const ids: Record<string, string> = {};
let routeId = '';

async function compte(sujet: string, role: string): Promise<string> {
  return transaction(b.pool, async (c) => {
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
    return id;
  });
}

const demander = async (secondes = 3600): Promise<string> =>
  transaction(b.pool, (c) =>
    demanderDerogation(
      c,
      { auteur: `oidc:${sujets.demandeur}`, correlation: 'essai', utilisateurId: ids['demandeur'] ?? '' },
      { routeId, niveauBloquantMax: 1, dureeSecondes: secondes, motif: 'faux positif constaté sur le site' },
    ),
  );

const approuver = (demande: string, sujet: string | null, o: { corps?: unknown; cle?: string } = {}) =>
  requete(b.serveur, 'POST', `/api/v1/waf-derogations/${demande}/actions/approuver`, {
    ...(sujet !== null ? { jeton: jeton(sujet) } : {}),
    ...(o.corps !== undefined ? { corps: o.corps } : {}),
    ...(o.cle !== undefined ? { cle: o.cle } : {}),
  });

beforeAll(async () => {
  const oidc = new VerificateurOidc([{ issuer: ISS, realm: 'plateforme', audience: 'souverain-api' }], Date.now, () =>
    Promise.resolve({ keys: [{ ...ec.publicKey.export({ format: 'jwk' }), kid: 'e1', use: 'sig' }] }),
  );
  b = await banc({ config: { oidc } });
  // Le plus ancien super_administrateur n'est ni le demandeur ni l'approbateur : une identité « prise au hasard » le trahit.
  ids['ancien'] = await compte(sujets.ancien, 'super_administrateur');
  ids['demandeur'] = await compte(sujets.demandeur, 'super_administrateur');
  ids['approbateur'] = await compte(sujets.approbateur, 'super_administrateur');
  ids['operateur'] = await compte(sujets.operateur, 'operateur');
  routeId = (
    await b.proprietaire.query<{ id: string }>(
      "INSERT INTO routes_passerelle (nom, region, amont, en_ligne_le) VALUES ('derog.bni', 'region-b', '10.0.0.4:80', now() - interval '30 days') RETURNING id",
    )
  ).rows[0]?.id as string;
}, 120_000);
afterAll(async () => {
  await b.fermer();
});

describe('SEC-10 — approbation HTTP d’une dérogation', () => {
  it('SEC-10 : sans jeton 401 ; jeton signé par une autre clé 401 ; opérateur 403 ; compte inconnu 403 ; aucune dérogation créée', async () => {
    const d = await demander();
    await b.viderDebit();
    expect((await approuver(d, null)).statut).toBe(401);
    const faux = await requete(b.serveur, 'POST', `/api/v1/waf-derogations/${d}/actions/approuver`, {
      jeton: jeton(sujets.approbateur, autre.privateKey),
    });
    expect(faux.statut).toBe(401);
    const op = await approuver(d, sujets.operateur);
    expect([op.statut, op.corps['code']]).toEqual([403, 'FORBIDDEN']);
    const inc = await approuver(d, sujets.inconnu);
    expect([inc.statut, inc.corps['code']]).toEqual([403, 'ACCOUNT_NOT_PROVISIONED']);
    expect((await b.pool.query('SELECT 1 FROM derogations_waf')).rowCount).toBe(0);
  });

  it('SEC-10 : le demandeur ne s’approuve pas lui-même (403), même super_administrateur', async () => {
    const d = await demander();
    await b.viderDebit();
    const r = await approuver(d, sujets.demandeur);
    expect([r.statut, r.corps['code']]).toEqual([403, 'APPROVAL_REQUIRED']);
    expect((await b.pool.query('SELECT 1 FROM derogations_waf')).rowCount).toBe(0);
  });

  it('SEC-10 : sans plafond de durée posé par le MOA, aucune approbation (409, échec fermé) ; demande inconnue 404 ; id mal formé 404', async () => {
    const d = await demander();
    await b.viderDebit();
    const r = await approuver(d, sujets.approbateur);
    expect([r.statut, r.corps['code']]).toEqual([409, 'DEROGATION_REFUSED']);
    expect(String(r.corps['detail'] ?? r.corps['message'] ?? JSON.stringify(r.corps))).toContain('plafond');
    const inconnue = await approuver('0190a0b0-0000-7000-8000-0000000000ff', sujets.approbateur);
    expect([inconnue.statut, inconnue.corps['code']]).toEqual([404, 'DEROGATION_REQUEST_NOT_FOUND']);
    expect((await approuver('pas-un-id', sujets.approbateur)).statut).toBe(404);
  });

  it('SEC-10 : approbation par un AUTRE super_administrateur : l’identité est celle du jeton, le corps ne peut pas la désigner ; plafond respecté ; rejeu idempotent ; double approbation refusée', async () => {
    // Valeur d'essai seulement : le plafond de production est à poser par le MOA (aucune valeur par défaut).
    await b.proprietaire.query("INSERT INTO parametres_derogation (cle, valeur) VALUES ('duree_max_secondes', 7200)");
    const d = await demander();
    await b.viderDebit();
    // L'approbateur ne se désigne pas dans le corps : refus (aucun corps accepté).
    const triche = await approuver(d, sujets.approbateur, { corps: { approbateur: ids['ancien'] } });
    expect([triche.statut, triche.corps['code']]).toEqual([400, 'VALIDATION_FAILED']);
    expect((await b.pool.query('SELECT 1 FROM derogations_waf')).rowCount).toBe(0);

    const cle = crypto.randomUUID();
    const ok = await approuver(d, sujets.approbateur, { cle });
    expect(ok.statut).toBe(201);
    const a = (
      await b.pool.query<{ approbateur_id: string; approuvee_par: string; demandeur_id: string }>(
        'SELECT approbateur_id, approuvee_par, demandeur_id FROM approbations_derogation WHERE demande_id = $1',
        [d],
      )
    ).rows[0];
    expect(a).toEqual({
      approbateur_id: ids['approbateur'],
      approuvee_par: sujets.approbateur,
      demandeur_id: ids['demandeur'],
    });
    const w = await b.pool.query<{ id: string; niveau_bloquant_max: number; approuvee_par: string }>(
      'SELECT id, niveau_bloquant_max, approuvee_par FROM derogations_waf',
    );
    expect(w.rows).toHaveLength(1);
    expect(w.rows[0]).toMatchObject({ niveau_bloquant_max: 1, approuvee_par: sujets.approbateur });
    expect(ok.corps).toEqual({ demandeId: d, derogationId: w.rows[0]?.id });
    const audit = await b.pool.query("SELECT auteur FROM journal_audit WHERE action = 'derogation.approuvee'");
    expect(audit.rows.map((l: { auteur: string }) => l.auteur)).toEqual([`oidc:${sujets.approbateur}`]);

    // Rejeu de la même clé : même réponse, rien de plus.
    const rejeu = await approuver(d, sujets.approbateur, { cle });
    expect([rejeu.statut, rejeu.corps]).toEqual([201, ok.corps]);
    // Autre clé, même demande : refusée (une approbation, une dérogation).
    await b.viderDebit();
    const deux = await approuver(d, sujets.ancien);
    expect([deux.statut, deux.corps['code']]).toEqual([409, 'DEROGATION_REFUSED']);
    expect((await b.pool.query('SELECT 1 FROM derogations_waf')).rowCount).toBe(1);
  });

  it('SEC-10 : une durée au-delà du plafond posé est refusée (409)', async () => {
    const d = await demander(7201);
    await b.viderDebit();
    const r = await approuver(d, sujets.approbateur);
    expect([r.statut, r.corps['code']]).toEqual([409, 'DEROGATION_REFUSED']);
  });
});
