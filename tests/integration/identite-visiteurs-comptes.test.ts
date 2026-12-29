/**
 * T5-02, SVC-02, SVC-03, JUR-07 — adoption du compte souverain par une application (adresses de retour strictes, client
 * généré), suppression de compte et export (vérifiables), sur PostgreSQL réel. L'administration de Keycloak est simulée
 * en mémoire (visiteurs-banc.ts) : elle éprouve nos appels, pas Keycloak (non vérifié ici).
 */
import { createHash, randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  adopterIdentite,
  empreinteSujet,
  exporterCompte,
  lireAdoption,
  representationClient,
  reprendreSuppressions,
  retirerAdoption,
  supprimerCompte,
  synchroniserClients,
  trouverOuCreerCompte,
  validerRedirection,
} from '../../apps/api/src/domaine/identite-visiteurs.js';
import { ouvrirSessionVisiteur, validerSessionVisiteur } from '../../apps/api/src/domaine/oidc-visiteurs.js';
import { transaction } from '../../apps/api/src/donnees/base.js';
import { canonique } from '../../apps/api/src/donnees/json.js';
import { baseDeTest } from './base.js';
import { creerApplicationEssai } from './services-banc.js';
import { AdminLocal } from './visiteurs-banc.js';

const X = { auteur: 'jeton:locataire-essai', correlation: 'essai-identite' };
let base: Awaited<ReturnType<typeof baseDeTest>>;
const sfx = randomBytes(3).toString('hex');
let n = 0;
const sujet = (): string => `sujet-${sfx}-${String(++n)}`;
const cfg = {
  issuer: 'https://id.essai/realms/visiteurs',
  client: 'souverain-compte',
  redirection: 'https://c.essai/r',
  origine: 'https://c.essai',
};
const tx = <T>(f: Parameters<typeof transaction<T>>[1]): Promise<T> => transaction(base.pool, f);

beforeAll(async () => {
  base = await baseDeTest();
}, 120_000);
afterAll(async () => {
  await base.fermer();
});

describe('SVC-02 — adresses de retour : redirection non validée', () => {
  const BONNES = [
    'https://a.b/callback',
    'https://www.a.b/auth/retour',
    'https://a.b',
    'https://sous.domaine.a.b/x_y-z.v1',
  ];
  const MAUVAISES: [string, string][] = [
    ['http://a.b/cb', 'http'],
    ['https://evil.example/cb', 'autre domaine'],
    ['https://a.b.evil.example/cb', 'domaine en préfixe'],
    ['https://evila.b/cb', 'suffixe sans point'],
    ['https://a.b@evil.example/cb', 'identifiants (@)'],
    ['https://evil.example@a.b/cb', 'identifiants (@) inversés'],
    ['https://a.b:8443/cb', 'port'],
    ['https://*.a.b/cb', 'joker dans l’hôte'],
    ['https://a.b/*', 'joker dans le chemin'],
    ['https://a.b/cb?next=https://evil.example', 'paramètre'],
    ['https://a.b/cb#frag', 'fragment'],
    ['https://a.b/../x', 'point-segment'],
    ['https://a.b/./x', 'point-segment simple'],
    ['https://a.b//evil.example/x', 'double barre'],
    ['https://a.b/%2e%2e/x', 'encodage'],
    ['https://a.b/cb\\evil', 'antislash'],
    ['https://A.B/cb', 'majuscules'],
    ['https://a.b/cb ', 'espace'],
    ['https://a.b/cb\n', 'saut de ligne'],
    ['javascript:alert(1)', 'schéma javascript'],
    ['//evil.example/cb', 'schéma relatif'],
    ['/cb', 'chemin relatif'],
    ['https://127.0.0.1/cb', 'adresse IP'],
    ['https://a.b./cb', 'point final'],
    ['https://xn--a.b/cb', 'hors domaine'],
    [`https://a.b/${'x'.repeat(520)}`, 'trop long'],
    ['', 'vide'],
  ];
  it.each(BONNES)('SVC-02 : %s est admise', (u) => {
    expect(validerRedirection(u, 'a.b')).toBe(u);
  });
  it.each(MAUVAISES)('SVC-02 : %s est refusée (%s)', (u) => {
    expect(() => validerRedirection(u, 'a.b')).toThrow(/adresse de retour refusée/);
  });
  it('SVC-02 : une valeur qui n’est pas une chaîne est refusée', () => {
    for (const v of [undefined, null, 5, {}, ['https://a.b/cb']]) expect(() => validerRedirection(v, 'a.b')).toThrow();
  });

  it('SVC-02 : adoption refusée si UNE adresse est mauvaise ; la base le refuse aussi en SQL direct', async () => {
    const a = await creerApplicationEssai(base.proprietaire);
    await expect(
      tx((c) => adopterIdentite(c, X, a.organisationId, a.id, ['https://a.b/ok', 'https://evil.example/x'])),
    ).rejects.toMatchObject({
      code: 'REDIRECT_URI_REFUSED',
      statut: 422,
    });
    expect(await lireAdoption(base.pool, a.organisationId, a.id)).toBeNull();
    const sql = (uris: string[]) =>
      base.pool.query(
        'INSERT INTO adoptions_identite_visiteurs (application_id, client_id, redirect_uris, adopte_par) VALUES ($1, $2, $3, $4)',
        [a.id, `visiteur-${a.technique}`, uris, 'sql'],
      );
    await expect(sql(['https://evil.example/x'])).rejects.toThrow(/hors du domaine/);
    await expect(sql(['https://a.b/*'])).rejects.toThrow(/redirect_uris|adoptions_identite/);
    await expect(sql(['https://a.b:81/x'])).rejects.toThrow(/hors du domaine|redirect_uris|adoptions_identite/);
    await expect(sql(['https://a.b//evil.example/x'])).rejects.toThrow(/redirect_uris|adoptions_identite/);
    await expect(sql(['https://a.b/../x'])).rejects.toThrow(/redirect_uris|adoptions_identite/);
    await expect(sql(['https://a.b/x#f'])).rejects.toThrow(/redirect_uris|adoptions_identite/);
    await expect(sql([])).rejects.toThrow();
  });

  it('SVC-02 : adoption facultative, par application, retirable ; une autre organisation ne la voit ni ne la change', async () => {
    const a = await creerApplicationEssai(base.proprietaire);
    const autre = await creerApplicationEssai(base.proprietaire);
    expect(await lireAdoption(base.pool, a.organisationId, a.id)).toBeNull();
    const ad = await tx((c) => adopterIdentite(c, X, a.organisationId, a.id, ['https://a.b/cb', 'https://a.b/cb']));
    expect(ad).toMatchObject({ etat: 'ACTIVE', redirectUris: ['https://a.b/cb'], clientId: `visiteur-${a.technique}` });
    await expect(
      tx((c) => adopterIdentite(c, X, autre.organisationId, a.id, ['https://a.b/cb'])),
    ).rejects.toMatchObject({ statut: 404 });
    await expect(tx((c) => retirerAdoption(c, X, autre.organisationId, a.id))).rejects.toMatchObject({ statut: 404 });
    await expect(lireAdoption(base.pool, autre.organisationId, a.id)).rejects.toMatchObject({ statut: 404 });
    expect(await tx((c) => retirerAdoption(c, X, a.organisationId, a.id))).toMatchObject({ etat: 'RETIREE' });
    expect(await tx((c) => retirerAdoption(c, X, a.organisationId, a.id))).toBeNull();
    // Un client par application : deux applications n'ont jamais le même client_id.
    const b2 = await tx((c) => adopterIdentite(c, X, autre.organisationId, autre.id, ['https://a.b/cb']));
    expect(b2.clientId).not.toBe(ad.clientId);
  });

  it('SVC-02 : le client Keycloak généré est strict — public, PKCE S256, redirections exactes, ni flux implicite ni mot de passe direct ni secret', () => {
    const c = representationClient('visiteur-x-0a0a0a0a', ['https://a.b/z', 'https://a.b/a']);
    expect(c).toMatchObject({
      publicClient: true,
      standardFlowEnabled: true,
      implicitFlowEnabled: false,
      directAccessGrantsEnabled: false,
      serviceAccountsEnabled: false,
      bearerOnly: false,
      consentRequired: true,
      fullScopeAllowed: false,
      redirectUris: ['https://a.b/a', 'https://a.b/z'],
      webOrigins: [],
    });
    expect(c.attributes['pkce.code.challenge.method']).toBe('S256');
    expect(JSON.stringify(c)).not.toMatch(/secret|\*|password/i);
  });
});

describe('SVC-02 — synchronisation des clients Keycloak', () => {
  it('SVC-02 : crée, met à jour et retire les clients des adoptions, sans toucher aux clients qui ne sont pas à nous', async () => {
    const admin = new AdminLocal();
    const etranger = representationClient('autre-client-sans-prefixe', ['https://x.y/z']);
    admin.clients.set(etranger.clientId, etranger);
    const a = await creerApplicationEssai(base.proprietaire);
    await tx((c) => adopterIdentite(c, X, a.organisationId, a.id, ['https://a.b/cb']));
    const b1 = await synchroniserClients(base.pool, admin);
    expect(b1.crees).toContain(`visiteur-${a.technique}`);
    expect(admin.clients.get(`visiteur-${a.technique}`)?.redirectUris).toEqual(['https://a.b/cb']);
    expect((await synchroniserClients(base.pool, admin)).crees).toEqual([]);
    await tx((c) => adopterIdentite(c, X, a.organisationId, a.id, ['https://a.b/autre']));
    expect((await synchroniserClients(base.pool, admin)).misAJour).toContain(`visiteur-${a.technique}`);
    expect(admin.clients.get(`visiteur-${a.technique}`)?.redirectUris).toEqual(['https://a.b/autre']);
    await tx((c) => retirerAdoption(c, X, a.organisationId, a.id));
    expect((await synchroniserClients(base.pool, admin)).retires).toContain(`visiteur-${a.technique}`);
    expect(admin.clients.has(`visiteur-${a.technique}`)).toBe(false);
    expect(admin.clients.has('autre-client-sans-prefixe')).toBe(true);
  });
});

async function parcourir(s: string): Promise<{ compteId: string; temoin: string }> {
  const temoin = await ouvrirSessionVisiteur(base.pool, cfg, s);
  const v = await validerSessionVisiteur(base.pool, cfg, temoin, new Date());
  return { compteId: v.compteId, temoin };
}

/** Toute valeur textuelle de toute table de la base : la preuve qu'une donnée n'existe plus nulle part. */
async function occurrences(motif: string): Promise<string[]> {
  const t = await base.proprietaire.query<{ table_name: string }>(
    "SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE'",
  );
  const trouves: string[] = [];
  for (const { table_name } of t.rows) {
    const r = await base.proprietaire.query(`SELECT 1 FROM ${table_name} t WHERE t::text LIKE $1 LIMIT 1`, [
      `%${motif}%`,
    ]);
    if ((r.rowCount ?? 0) > 0) trouves.push(table_name);
  }
  return trouves;
}

describe('JUR-07 — export du compte souverain', () => {
  it('JUR-07 : l’export contient les données du compte, son journal et le profil Keycloak, et une empreinte recalculable', async () => {
    const admin = new AdminLocal();
    const s = sujet();
    admin.utilisateurs.set(s, {
      profil: { username: 'amina', email: 'amina@exemple.test' },
      consentements: [{ clientId: 'visiteur-x' }],
    });
    const { compteId } = await parcourir(s);
    const e = await exporterCompte(base.pool, compteId, admin);
    expect(e.donnees).toMatchObject({
      version: 1,
      compte: { id: compteId },
      identite: {
        fournisseur: 'keycloak',
        disponible: true,
        profil: { username: 'amina', email: 'amina@exemple.test' },
      },
    });
    const d = e.donnees as { sessions: unknown[]; journal: { action: string }[] };
    expect(d.sessions).toHaveLength(1);
    expect(d.journal.map((j) => j.action)).toEqual(['compte_souverain.connexion', 'compte_souverain.export']);
    expect(e.empreinte).toBe(createHash('sha256').update(canonique(e.donnees)).digest('hex'));
    // Altérer une valeur change l'empreinte.
    expect(
      createHash('sha256')
        .update(canonique({ ...e.donnees, compte: { id: 'autre' } }))
        .digest('hex'),
    ).not.toBe(e.empreinte);
  });

  it('JUR-07 : l’export d’un compte ne contient RIEN d’un autre compte', async () => {
    const admin = new AdminLocal();
    const [sa, sb] = [sujet(), sujet()];
    admin.utilisateurs.set(sa, { profil: { username: 'a' }, consentements: [] });
    admin.utilisateurs.set(sb, { profil: { username: 'b-secret-unique' }, consentements: [] });
    const a = await parcourir(sa);
    const b = await parcourir(sb);
    await parcourir(sb);
    const texte = JSON.stringify((await exporterCompte(base.pool, a.compteId, admin)).donnees);
    for (const interdit of [sb, b.compteId, 'b-secret-unique', empreinteSujet(sb)])
      expect(texte).not.toContain(interdit);
    expect((await exporterCompte(base.pool, b.compteId, admin)).donnees).toMatchObject({ sessions: [{}, {}] });
  });

  it('JUR-07 : fournisseur injoignable : l’export le dit (disponible: false) au lieu d’inventer ou d’échouer', async () => {
    const admin = new AdminLocal();
    const { compteId } = await parcourir(sujet());
    admin.panne = true;
    expect((await exporterCompte(base.pool, compteId, admin)).donnees).toMatchObject({
      identite: { fournisseur: 'keycloak', disponible: false },
    });
    expect((await exporterCompte(base.pool, compteId)).donnees).toMatchObject({ identite: { disponible: false } });
  });

  it('JUR-07 : un compte inconnu ou supprimé ne s’exporte pas (404)', async () => {
    await expect(exporterCompte(base.pool, '0190a0b0-0000-7000-8000-0000000000ff')).rejects.toMatchObject({
      statut: 404,
    });
    const { compteId } = await parcourir(sujet());
    await supprimerCompte(base.pool, compteId, new AdminLocal());
    await expect(exporterCompte(base.pool, compteId)).rejects.toMatchObject({ statut: 404 });
  });
});

describe('JUR-07 — suppression du compte souverain', () => {
  it('JUR-07 : plus de session, plus de sujet en clair nulle part, identité supprimée chez Keycloak ; seul le pseudonyme reste', async () => {
    const admin = new AdminLocal();
    const s = sujet();
    admin.utilisateurs.set(s, { profil: { username: 'x' }, consentements: [] });
    const { compteId, temoin } = await parcourir(s);
    expect(await occurrences(s)).toContain('comptes_souverains');
    const b = await supprimerCompte(base.pool, compteId, admin);
    expect(b).toEqual({ identite: 'SUPPRIMEE' });
    expect(admin.utilisateurs.has(s)).toBe(false);
    expect(admin.appels).toContain(`supprimerUtilisateur:${s}`);
    // Aucune table ne contient plus le sujet en clair (comptes, sessions, connexions, journal d'audit, événements…).
    expect(await occurrences(s)).toEqual([]);
    const sess = await base.proprietaire.query('SELECT 1 FROM sessions_visiteurs WHERE compte_id = $1', [compteId]);
    expect(sess.rowCount).toBe(0);
    await expect(validerSessionVisiteur(base.pool, cfg, temoin, new Date())).rejects.toMatchObject({
      code: 'SESSION_EXPIRED',
    });
    const l = await base.proprietaire.query<{
      etat: string;
      sujet_oidc: string | null;
      identite_supprimee_le: Date | null;
    }>('SELECT etat, sujet_oidc, identite_supprimee_le FROM comptes_souverains WHERE id = $1', [compteId]);
    expect(l.rows[0]).toMatchObject({ etat: 'SUPPRIME', sujet_oidc: null });
    expect(l.rows[0]?.identite_supprimee_le).toBeInstanceOf(Date);
    // Le jeton valide d'un compte supprimé ne rouvre RIEN : refusé même avec une signature correcte.
    await expect(ouvrirSessionVisiteur(base.pool, cfg, s)).rejects.toMatchObject({
      code: 'ACCOUNT_DELETED',
      statut: 403,
    });
    await expect(tx((c) => trouverOuCreerCompte(c, s))).rejects.toMatchObject({ code: 'ACCOUNT_DELETED' });
  });

  it('JUR-07 : Keycloak injoignable : suppression effective ici, EN_ATTENTE là-bas, reprise sans rien perdre ; idempotente', async () => {
    const admin = new AdminLocal();
    const s = sujet();
    admin.utilisateurs.set(s, { profil: {}, consentements: [] });
    const { compteId } = await parcourir(s);
    admin.panne = true;
    expect(await supprimerCompte(base.pool, compteId, admin)).toEqual({ identite: 'EN_ATTENTE' });
    expect(admin.utilisateurs.has(s)).toBe(true);
    // Déjà inutilisable côté plateforme.
    await expect(ouvrirSessionVisiteur(base.pool, cfg, s)).rejects.toMatchObject({ code: 'ACCOUNT_DELETED' });
    // Deuxième demande pendant la panne : même état, pas d'erreur.
    expect(await supprimerCompte(base.pool, compteId, admin)).toEqual({ identite: 'EN_ATTENTE' });
    expect(await reprendreSuppressions(base.pool, admin)).toBe(0);
    admin.panne = false;
    expect(await reprendreSuppressions(base.pool, admin)).toBeGreaterThanOrEqual(1);
    expect(admin.utilisateurs.has(s)).toBe(false);
    expect(await occurrences(s)).toEqual([]);
    expect(await supprimerCompte(base.pool, compteId, admin)).toEqual({ identite: 'SUPPRIMEE' });
    expect(await reprendreSuppressions(base.pool, admin)).toBe(0);
  });

  it('JUR-07 : sans port d’administration configuré, la suppression locale est faite et le reste est signalé EN_ATTENTE', async () => {
    const { compteId } = await parcourir(sujet());
    expect(await supprimerCompte(base.pool, compteId)).toEqual({ identite: 'EN_ATTENTE' });
  });

  it('JUR-07 : la suppression ne touche que CE compte ; un compte inconnu est refusé (404)', async () => {
    const admin = new AdminLocal();
    const [sa, sb] = [sujet(), sujet()];
    const a = await parcourir(sa);
    const b = await parcourir(sb);
    await supprimerCompte(base.pool, a.compteId, admin);
    await expect(validerSessionVisiteur(base.pool, cfg, b.temoin, new Date())).resolves.toMatchObject({
      compteId: b.compteId,
    });
    await expect(supprimerCompte(base.pool, '0190a0b0-0000-7000-8000-0000000000ff', admin)).rejects.toMatchObject({
      statut: 404,
    });
  });

  it('JUR-07 : en SQL direct, un compte supprimé ne revient pas, son identifiant ne change pas, et aucune ligne ne s’efface', async () => {
    const { compteId } = await parcourir(sujet());
    await supprimerCompte(base.pool, compteId, new AdminLocal());
    await expect(
      base.pool.query("UPDATE comptes_souverains SET etat = 'ACTIF', supprime_le = NULL WHERE id = $1", [compteId]),
    ).rejects.toThrow();
    await expect(
      base.proprietaire.query("UPDATE comptes_souverains SET etat = 'ACTIF', supprime_le = NULL WHERE id = $1", [
        compteId,
      ]),
    ).rejects.toThrow(/ne revient jamais|comptes_souverains/);
    await expect(base.proprietaire.query('DELETE FROM comptes_souverains WHERE id = $1', [compteId])).rejects.toThrow();
    await expect(
      base.proprietaire.query("UPDATE comptes_souverains SET sujet_empreinte = repeat('a', 64) WHERE id = $1", [
        compteId,
      ]),
    ).rejects.toThrow();
  });

  it('JUR-07 : la suppression est auditée sous le pseudonyme, sans le sujet', async () => {
    const s = sujet();
    const { compteId } = await parcourir(s);
    await supprimerCompte(base.pool, compteId, new AdminLocal());
    const r = await base.proprietaire.query<{ action: string }>(
      'SELECT action FROM journal_audit WHERE auteur = $1 ORDER BY date',
      [`visiteur:${compteId}`],
    );
    expect(r.rows.map((l) => l.action)).toEqual([
      'compte_souverain.connexion',
      'compte_souverain.supprime',
      'compte_souverain.identite_supprimee',
    ]);
  });
});
