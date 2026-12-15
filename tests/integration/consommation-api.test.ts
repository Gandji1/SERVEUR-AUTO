/**
 * T2-15 — ADM-09 : la route d'export de la consommation (GET /api/v1/organizations/{id}/consumption), sur le serveur
 * réel, PostgreSQL et Valkey réels. Authentification (401), portée et droit (403), cloisonnement entre locataires
 * (404), formats (JSON, CSV, relevé), bornes de l'intervalle, plafond d'un export (413).
 */
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { transaction } from '../../apps/api/src/donnees/base.js';
import { enregistrerEvenement } from '../../apps/api/src/donnees/evenements.js';
import { banc, requete, type Banc, type Locataire } from './api-base.js';

let b: Banc;
let a: Locataire;
let z: Locataire;
beforeAll(async () => {
  b = await banc();
  a = await b.locataire();
  z = await b.locataire();
  await mesure(a, 'site-a', 'memoire', 1_000_000, '2027-05-01T00:00:00Z', '2027-05-01T00:00:15Z');
  await mesure(a, 'site-a', 'trafic', 4242, '2027-05-01T00:00:00Z', '2027-05-01T01:00:00Z');
  await mesure(z, 'site-z', 'memoire', 9_999_999, '2027-05-01T00:00:00Z', '2027-05-01T00:00:15Z');
}, 120_000);
afterAll(async () => b.fermer());

async function mesure(
  l: Locataire,
  application: string,
  grandeur: 'memoire' | 'trafic',
  valeur: number,
  debut: string,
  fin: string,
): Promise<void> {
  await b.pool.query(
    `INSERT INTO mesures_consommation (organisation_id, application, grandeur, unite, valeur, periode_debut, periode_fin, source)
     VALUES ($1, $2, $3, 'octet', $4, $5, $6, 'essai')`,
    [l.organisationId, application, grandeur, valeur, debut, fin],
  );
}

const chemin = (l: Locataire): string => `/api/v1/organizations/${l.organisationId}/consumption`;
const fenetre = '?depuis=2027-05-01T00:00:00Z&jusqua=2027-05-02T00:00:00Z';
/** Réponse brute (le CSV n'est pas du JSON). */
async function brut(url: string, jeton?: string): Promise<{ statut: number; corps: string; type: string }> {
  const r = await b.serveur.app
    .getHttpAdapter()
    .getInstance()
    .inject({
      method: 'GET',
      url,
      headers: jeton === undefined ? {} : { authorization: `Bearer ${jeton}` },
    });
  return { statut: r.statusCode, corps: r.body, type: String(r.headers['content-type'] ?? '') };
}

describe('ADM-09 — export de la consommation : authentification et droit', () => {
  it('ADM-09 : sans jeton ou avec un jeton invalide, 401', async () => {
    expect(await requete(b.serveur, 'GET', chemin(a) + fenetre)).toMatchObject({
      statut: 401,
      corps: { code: 'UNAUTHENTICATED' },
    });
    expect(await requete(b.serveur, 'GET', chemin(a) + fenetre, { jeton: `snk_${'0'.repeat(72)}` })).toMatchObject({
      statut: 401,
      corps: { code: 'TOKEN_INVALID' },
    });
  });

  it('ADM-09 : un jeton sans la portée consommation:lire est refusé (403), même propriétaire de l’organisation', async () => {
    const sans = await b.jetonDe(a, ['organisations:lire', 'taches:lire']);
    expect(await requete(b.serveur, 'GET', chemin(a) + fenetre, { jeton: sans })).toMatchObject({
      statut: 403,
      corps: { code: 'SCOPE_INSUFFICIENT' },
    });
  });

  it('ADM-09 : seul un rôle qui détient facturation.lire obtient la portée ; un développeur est refusé, un créateur retiré de l’organisation invalide ses jetons', async () => {
    const ident = `dev-${randomBytes(4).toString('hex')}`;
    const dev = await transaction(b.pool, async (c) => {
      const u = await c.query<{ id: string }>(
        "INSERT INTO utilisateurs (sujet_oidc, realm) VALUES ($1, 'locataires') RETURNING id",
        [ident],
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
      await c.query(
        "INSERT INTO appartenances (utilisateur_id, organisation_id, role) VALUES ($1, $2, 'developpeur')",
        [id, a.organisationId],
      );
      return id;
    });
    await expect(b.jetonDe({ ...a, utilisateurId: dev }, ['consommation:lire'])).rejects.toMatchObject({
      code: 'SCOPE_INSUFFICIENT',
      statut: 403,
    });
    // Un jeton créé par le propriétaire, dont le créateur est ensuite retiré : la portée est relue à l'usage.
    const l = await b.locataire(['consommation:lire']);
    expect((await requete(b.serveur, 'GET', chemin(l) + fenetre, { jeton: l.jeton })).statut).toBe(200);
    await transaction(b.pool, async (c) => {
      await c.query('UPDATE utilisateurs SET version = version + 1 WHERE id = $1', [l.utilisateurId]);
      await c.query(
        "INSERT INTO evenements_sortants (agregat_type, agregat_id, sequence, type, donnees, correlation) VALUES ('utilisateur', $1, 2, 'utilisateur.role_retire', '{}', 'x')",
        [l.utilisateurId],
      );
      await c.query('UPDATE appartenances SET supprime_le = now() WHERE utilisateur_id = $1', [l.utilisateurId]);
    });
    expect(await requete(b.serveur, 'GET', chemin(l) + fenetre, { jeton: l.jeton })).toMatchObject({
      statut: 401,
      corps: { code: 'TOKEN_INVALID' },
    });
  });
});

describe('ADM-09 — export de la consommation : cloisonnement entre locataires', () => {
  it('ADM-09 : le jeton d’un locataire ne lit jamais l’organisation d’un autre (404, aucune fuite d’existence)', async () => {
    const croise = await requete(b.serveur, 'GET', chemin(z) + fenetre, { jeton: a.jeton });
    expect(croise).toMatchObject({ statut: 404, corps: { code: 'NOT_FOUND' } });
    expect(JSON.stringify(croise.corps)).not.toContain('9999999');
    // Un identifiant inexistant ou mal formé répond de la même façon.
    const inconnu = await requete(
      b.serveur,
      'GET',
      `/api/v1/organizations/01900000-0000-7000-8000-000000000000/consumption${fenetre}`,
      { jeton: a.jeton },
    );
    expect(inconnu.statut).toBe(404);
    expect(
      (await requete(b.serveur, 'GET', `/api/v1/organizations/pas-un-uuid/consumption${fenetre}`, { jeton: a.jeton }))
        .statut,
    ).toBe(404);
  });

  it('ADM-09 : chaque locataire ne reçoit que ses propres mesures, dans tous les formats', async () => {
    for (const [l, autre, nom, valeur] of [
      [a, 'site-z', 'site-a', '1000000'],
      [z, 'site-a', 'site-z', '9999999'],
    ] as const) {
      const json = await brut(`${chemin(l)}${fenetre}`, l.jeton);
      expect(json.statut).toBe(200);
      expect(json.corps).toContain(nom);
      expect(json.corps).toContain(l.organisationId);
      expect(json.corps).not.toContain(autre);
      const csv = await brut(`${chemin(l)}${fenetre}&format=csv`, l.jeton);
      expect(csv.corps).toContain(nom);
      expect(csv.corps).not.toContain(autre);
      expect(csv.corps).toContain(valeur);
      const releve = await requete(b.serveur, 'GET', `${chemin(l)}${fenetre}&format=releve`, { jeton: l.jeton });
      expect(JSON.stringify(releve.corps)).not.toContain(autre);
    }
  });
});

describe('ADM-09 — export de la consommation : formats et bornes', () => {
  it('ADM-09 : JSON par défaut — mêmes champs que le CSV, plus le détail de la source', async () => {
    const r = await brut(`${chemin(a)}${fenetre}`, a.jeton);
    expect(r.type).toMatch(/^application\/json/);
    const j = JSON.parse(r.corps) as { organisation: string; mesures: { grandeur: string; valeur: number }[] };
    expect(j.organisation).toBe(a.organisationId);
    expect(j.mesures.map((m) => [m.grandeur, m.valeur]).sort()).toEqual([
      ['memoire', 1_000_000],
      ['trafic', 4242],
    ]);
  });

  it('ADM-09 : CSV (RFC 4180, CRLF) en pièce jointe', async () => {
    const r = await brut(`${chemin(a)}${fenetre}&format=csv`, a.jeton);
    expect(r.statut).toBe(200);
    expect(r.type).toMatch(/^text\/csv/);
    const lignes = r.corps.split('\r\n');
    expect(lignes[0]).toBe('periode_debut,periode_fin,application,grandeur,unite,valeur,source');
    expect(lignes).toContain('2027-05-01T00:00:00.000Z,2027-05-01T00:00:15.000Z,site-a,memoire,octet,1000000,essai');
    expect(lignes.at(-1)).toBe('');
    const entete = await b.serveur.app
      .getHttpAdapter()
      .getInstance()
      .inject({
        method: 'GET',
        url: `${chemin(a)}${fenetre}&format=csv`,
        headers: { authorization: `Bearer ${a.jeton}` },
      });
    expect(String(entete.headers['content-disposition'])).toContain('attachment');
  });

  it('FIN-02 et ADM-09 : le relevé agrège par application et grandeur', async () => {
    const r = await requete(b.serveur, 'GET', `${chemin(a)}${fenetre}&format=releve`, { jeton: a.jeton });
    expect(r.statut).toBe(200);
    expect(r.corps['organisation']).toBe(a.organisationId);
    expect(r.corps['lignes']).toEqual([
      expect.objectContaining({ application: 'site-a', grandeur: 'memoire', somme: 1_000_000, echantillons: 1 }),
      expect.objectContaining({ application: 'site-a', grandeur: 'trafic', somme: 4242, echantillons: 1 }),
    ]);
  });

  it('ADM-09 : la borne de début est exclue et celle de fin incluse (même règle que le relevé)', async () => {
    const lues = async (depuis: string, jusqua: string): Promise<number> =>
      (
        JSON.parse((await brut(`${chemin(a)}?depuis=${depuis}&jusqua=${jusqua}`, a.jeton)).corps) as {
          mesures: unknown[];
        }
      ).mesures.length;
    // La mesure mémoire s'achève à 00:00:15.
    expect(await lues('2027-05-01T00:00:00Z', '2027-05-01T00:00:15Z')).toBe(1);
    expect(await lues('2027-05-01T00:00:15Z', '2027-05-01T00:30:00Z')).toBe(0);
  });

  it('ADM-09 : fenêtre absente, mal formée, inversée, trop large, format ou paramètre inconnu — 400 sans rien lire', async () => {
    const mauvais = [
      '',
      '?depuis=2027-05-01T00:00:00Z',
      '?depuis=hier&jusqua=2027-05-02T00:00:00Z',
      '?depuis=2027-05-01&jusqua=2027-05-02',
      '?depuis=2027-05-02T00:00:00Z&jusqua=2027-05-01T00:00:00Z',
      '?depuis=2027-05-01T00:00:00Z&jusqua=2027-05-01T00:00:00Z',
      '?depuis=2026-01-01T00:00:00Z&jusqua=2027-05-01T00:00:00Z',
      `${fenetre}&format=xml`,
      `${fenetre}&organisation=autre`,
    ];
    for (const q of mauvais) {
      const r = await requete(b.serveur, 'GET', chemin(a) + q, { jeton: a.jeton });
      expect(r.statut, q).toBe(400);
    }
  });

  it('ADM-09 : un export de plus de 20 000 mesures est refusé (413) plutôt que tronqué en silence', async () => {
    const gros = await b.locataire();
    await b.pool.query(
      `INSERT INTO mesures_consommation (organisation_id, application, grandeur, unite, valeur, periode_debut, periode_fin, source)
       SELECT $1, 'gros', 'memoire', 'octet', i, '2027-06-01T00:00:00Z'::timestamptz,
              '2027-06-01T00:00:00Z'::timestamptz + (i || ' seconds')::interval, 'essai'
         FROM generate_series(1, 20001) AS i`,
      [gros.organisationId],
    );
    const url = `${chemin(gros)}?depuis=2027-06-01T00:00:00Z&jusqua=2027-06-02T00:00:00Z`;
    expect(await requete(b.serveur, 'GET', url, { jeton: gros.jeton })).toMatchObject({
      statut: 413,
      corps: { code: 'EXPORT_TOO_LARGE' },
    });
    // Une fenêtre plus étroite passe : exactement 20 000 lignes sont admises.
    const etroit = `${chemin(gros)}?depuis=2027-06-01T00:00:00Z&jusqua=2027-06-01T05:33:20Z`;
    const r = await brut(etroit, gros.jeton);
    expect(r.statut).toBe(200);
    expect((JSON.parse(r.corps) as { mesures: unknown[] }).mesures).toHaveLength(20_000);
  });
});
