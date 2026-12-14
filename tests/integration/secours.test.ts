/**
 * SEC-07 et E-31 §5 — compte de secours scellé : partage de Shamir 3 sur 5, activation sans Keycloak (aucun
 * vérificateur OIDC configuré), session de super-administration de 1 h, chaque usage audité, alerte émise.
 */
import { randomBytes, randomUUID } from 'node:crypto';
import fc from 'fast-check';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ceremonie, partager, partDepuisTexte, partEnTexte, reconstituer } from '../../apps/api/src/domaine/secours.js';
import { lancer } from '../../apps/api/src/outils/ceremonie-secours.js';
import { transaction } from '../../apps/api/src/donnees/base.js';
import { enregistrerEvenement } from '../../apps/api/src/donnees/evenements.js';
import { VerificateurOidc } from '../../apps/api/src/http/oidc.js';
import { banc, requete, type Banc } from './api-base.js';
import { chaineEssai } from '../securite/pki-outils.js';
import { autoriserExtensions, listeExtensions, signataire } from './liste-signee.js';

const graine = Number(process.env['FC_SEED']);
let b: Banc;
// PKI-06 : l'extension créée avec le compte de secours doit être couverte par la chaîne publiée d'essai (éphémère).
const NOM_SECOURS = `secours${randomBytes(3).toString('hex')}`;
const CHAINE = chaineEssai([NOM_SECOURS]);
const parts: string[] = [];
const alertes: string[] = [];

beforeAll(async () => {
  // Keycloak « arrêté » : l'API n'a aucun vérificateur de jetons d'identité.
  b = await banc({
    config: {
      chainePubliee: CHAINE.chaine,
      journal: (niveau, message) => {
        if (niveau === 'alerte') alertes.push(message);
      },
    },
  });
  await ceremonie(b.proprietaire, ['Essai A', 'Essai B', 'Essai C', 'Essai D', 'Essai E'], (_d, part) => {
    parts.push(part);
    return Promise.resolve();
  });
}, 120_000);
afterAll(async () => {
  CHAINE.nettoyer();
  await b.fermer();
}, 60_000);

const activer = (p: string[]) =>
  requete(b.serveur, 'POST', '/api/v1/secours/activation', { corps: { parts: p }, cle: randomUUID() });

describe('SEC-07 — partage de Shamir (3 parts sur 5)', () => {
  it('SEC-07 : toute combinaison de 3, 4 ou 5 parts reconstitue le secret ; 2 parts ne le donnent pas', () => {
    fc.assert(
      fc.property(
        fc.uint8Array({ minLength: 1, maxLength: 64 }),
        fc.subarray([0, 1, 2, 3, 4], { minLength: 3 }),
        (octets, choix) => {
          const secret = Buffer.from(octets);
          const p = partager(secret);
          expect(reconstituer(choix.map((i) => p[i] as Buffer))).toEqual(secret);
          // Deux parts : une interpolation de degré 1 ne retombe sur le secret que par hasard (1/256 par octet).
          const deux = reconstituer([p[0] as Buffer, p[1] as Buffer]);
          if (secret.length >= 8) expect(deux.equals(secret)).toBe(false);
        },
      ),
      { seed: graine, numRuns: 200 },
    );
    expect(() => reconstituer([partager(Buffer.from('x'))[0] as Buffer])).toThrow('parts invalides');
    const p = partager(randomBytes(32));
    expect(() => reconstituer([p[0] as Buffer, p[0] as Buffer, p[1] as Buffer])).toThrow('parts invalides');
    expect(partDepuisTexte(partEnTexte(p[2] as Buffer))).toEqual(p[2]);
  });
});

describe('SEC-07 et E-31 — activation sans fournisseur d’identité', () => {
  it('SEC-07 : 3 parts ouvrent une session de 1 h qui administre ; l’alerte est émise ; chaque usage est audité', async () => {
    const r = await activer([parts[4] ?? '', parts[0] ?? '', parts[2] ?? '']);
    expect(r.statut).toBe(201);
    const jeton = String(r.corps['jeton']);
    expect(jeton).toMatch(/^sec_[0-9a-f]{64}$/);
    const duree = new Date(String(r.corps['expireLe'])).getTime() - Date.now();
    expect(duree).toBeGreaterThan(3_500_000);
    expect(duree).toBeLessThanOrEqual(3_600_000);
    expect(alertes.some((a) => a.includes('compte de secours ACTIVÉ'))).toBe(true);
    const nom = NOM_SECOURS;
    // DNS-01 (D34) : ce banc n'a aucune clé de confiance ; la liste ne peut y être chargée par l'API (503)…
    const s = signataire();
    const contenu = listeExtensions([nom]);
    const refus = await requete(b.serveur, 'POST', '/api/v1/extensions/configuration', {
      jeton,
      corps: { contenu: contenu.toString('base64'), signature: s.signer(contenu) },
    });
    expect({ statut: refus.statut, code: refus.corps['code'] }).toEqual({ statut: 503, code: 'CONFIG_KEYS_MISSING' });
    // … elle l'est ici par la voie du domaine, pour autoriser la création faite avec le compte de secours.
    await autoriserExtensions(b.pool, [nom], s);
    const c = await requete(b.serveur, 'POST', '/api/v1/extensions', { jeton, corps: { nom } });
    expect(c.statut).toBe(201);
    const u = await b.pool.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM journal_audit WHERE action = 'secours.utilisation' AND ressource = 'POST /api/v1/extensions'",
    );
    expect(u.rows[0]?.n).toBe(1);
    const a = await b.pool.query<{ auteur: string }>(
      "SELECT auteur FROM journal_audit WHERE action = 'extension.creer' AND apres->>'nom' = $1",
      [nom],
    );
    expect(a.rows[0]?.auteur).toMatch(/^oidc:secours-[0-9a-f-]{36}$/);
    expect(
      (await b.pool.query("SELECT 1 FROM evenements_sortants WHERE type = 'secours.active'")).rowCount,
    ).toBeGreaterThanOrEqual(1);
    // La double approbation reste exigée, même en secours.
    const o = await requete(b.serveur, 'POST', '/api/v1/organizations', {
      jeton,
      corps: { nom: 'Client secours', identifiant: `sec-${randomBytes(3).toString('hex')}` },
    });
    expect(
      (
        await requete(b.serveur, 'POST', `/api/v1/organizations/${String(o.corps['id'])}/actions/supprimer`, {
          jeton,
          corps: {},
        })
      ).corps['code'],
    ).toBe('APPROVAL_REQUIRED');
  });

  it('SEC-07 : 2 parts, une part altérée ou une part dupliquée — refus non motivé, audité, alerte', async () => {
    await b.viderDebit();
    const avant = alertes.length;
    // Caractère du MILIEU : ses 6 bits portent des données (le dernier caractère base64url de 32 octets n'en
    // porte que 4 ; y changer un bit de remplissage laisserait la part intacte).
    const p1 = parts[1] ?? '';
    // Préfixe « secours-<n>- » : le 2e tiret (base64url peut lui-même contenir « - »).
    const pos = p1.indexOf('-', 'secours-'.length) + 20;
    const alteree = p1.slice(0, pos) + (p1[pos] === 'A' ? 'Q' : 'A') + p1.slice(pos + 1);
    expect(partDepuisTexte(alteree).equals(partDepuisTexte(p1))).toBe(false);
    for (const p of [
      [parts[0] ?? '', parts[1] ?? ''],
      [parts[0] ?? '', alteree, parts[3] ?? ''],
      ['secours-1-x', parts[1] ?? '', parts[2] ?? ''],
    ]) {
      const r = await activer(p);
      expect([400, 403]).toContain(r.statut);
      if (r.statut === 403)
        expect(r.corps).toMatchObject({ code: 'RECOVERY_REFUSED', detail: 'activation de secours refusée' });
    }
    expect(alertes.length).toBeGreaterThan(avant);
    const refus = await b.pool.query("SELECT 1 FROM journal_audit WHERE action = 'secours.activation_refusee'");
    expect(refus.rowCount).toBeGreaterThanOrEqual(2);
  });

  it('SEC-07 : l’activation est limitée à 5 essais puis 1 par minute et par adresse', async () => {
    await b.viderDebit();
    const r: number[] = [];
    for (let i = 0; i < 7; i++) r.push((await activer([parts[0] ?? '', parts[1] ?? ''])).statut);
    expect(r.filter((s) => s === 429).length).toBeGreaterThanOrEqual(2);
  });

  it('SEC-07 : une session expirée ou inconnue est refusée ; la session ne vaut que sur les routes de la plateforme', async () => {
    await b.viderDebit();
    const r = await activer([parts[1] ?? '', parts[2] ?? '', parts[3] ?? '']);
    const jeton = String(r.corps['jeton']);
    expect((await requete(b.serveur, 'GET', '/api/v1/extensions', { jeton })).statut).toBe(200);
    // Routes de locataires : un jeton de secours n'est pas un jeton d'API.
    expect((await requete(b.serveur, 'GET', '/api/v1/webhooks', { jeton })).statut).toBe(401);
    const { transaction } = await import('../../apps/api/src/donnees/base.js');
    await transaction(b.proprietaire, async (c) => {
      await c.query(
        "UPDATE sessions_secours SET expire_le = cree_le + interval '1 millisecond', version = version + 1",
      );
      await c.query(
        "INSERT INTO evenements_sortants (agregat_type, agregat_id, sequence, type, donnees, correlation) SELECT 'secours', id, version, 'secours.expire', '{}', 'x' FROM sessions_secours",
      );
    });
    expect((await requete(b.serveur, 'GET', '/api/v1/extensions', { jeton })).statut).toBe(401);
    expect((await requete(b.serveur, 'GET', '/api/v1/extensions', { jeton: `sec_${'0'.repeat(64)}` })).statut).toBe(
      401,
    );
  });
});

// Dernier bloc du fichier : la cérémonie rescelle le compte (les parts du début cessent de valoir).
describe('SEC-07 — cérémonie de scellement (docs/securite/secours.md)', () => {
  it('SEC-07 : 5 détenteurs distincts exigés ; aucune écriture si la liste est invalide', async () => {
    const avant = await b.proprietaire.query<{ scelle_le: Date }>('SELECT scelle_le FROM compte_secours');
    for (const d of [
      ['A1', 'B2', 'C3', 'D4'],
      ['A1', 'B2', 'C3', 'D4', 'A1'],
      ['A1', 'B2', 'C3', 'D4', ''],
      ['A1', 'B2', 'C3', 'D4', 'E5', 'F6'],
    ])
      await expect(ceremonie(b.proprietaire, d, () => Promise.resolve())).rejects.toThrow('5 détenteurs distincts');
    const apres = await b.proprietaire.query<{ scelle_le: Date }>('SELECT scelle_le FROM compte_secours');
    expect(apres.rows).toEqual(avant.rows);
  });

  it('SEC-07 : chaque détenteur reçoit sa part ; les anciennes parts et sessions cessent de valoir ; audité', async () => {
    await b.viderDebit();
    const ancienne = await activer([parts[0] ?? '', parts[1] ?? '', parts[2] ?? '']);
    expect(ancienne.statut).toBe(201);
    const jetonAncien = String(ancienne.corps['jeton']);
    const remises: { detenteur: string; part: string; rang: number }[] = [];
    const detenteurs = ['Détentrice A', 'Détenteur B', 'Détenteur C', 'Détentrice D', 'Détenteur E'];
    await ceremonie(b.proprietaire, detenteurs, (detenteur, part, rang) => {
      remises.push({ detenteur, part, rang });
      return Promise.resolve();
    });
    expect(remises.map((r) => [r.detenteur, r.rang])).toEqual(detenteurs.map((d, i) => [d, i + 1]));
    expect(new Set(remises.map((r) => r.part)).size).toBe(5);
    // Session ouverte avant la cérémonie : révoquée.
    expect((await requete(b.serveur, 'GET', '/api/v1/extensions', { jeton: jetonAncien })).statut).toBe(401);
    // Anciennes parts : refusées ; nouvelles : acceptées.
    await b.viderDebit();
    expect((await activer([parts[0] ?? '', parts[1] ?? '', parts[2] ?? ''])).statut).toBe(403);
    await b.viderDebit();
    const nouvelle = await activer(remises.slice(2).map((r) => r.part));
    expect(nouvelle.statut).toBe(201);
    const audit = await b.proprietaire.query<{ apres: Record<string, unknown> }>(
      "SELECT apres FROM journal_audit WHERE action = 'secours.scelle' ORDER BY date DESC LIMIT 1",
    );
    expect(audit.rows[0]?.apres).toMatchObject({ detenteurs, seuil: 3 });
    // Toutes les sessions de secours ouvertes (celle d'avant la cérémonie comprise) ont été révoquées.
    expect(Number(audit.rows[0]?.apres['sessionsRevoquees'])).toBeGreaterThanOrEqual(1);
    const ouvertes = await b.proprietaire.query(
      "SELECT 1 FROM sessions_secours WHERE revoque_le IS NULL AND cree_le < (SELECT max(date) FROM journal_audit WHERE action = 'secours.scelle')",
    );
    expect(ouvertes.rowCount).toBe(0);
    expect(JSON.stringify(audit.rows[0]?.apres)).not.toContain(remises[0]?.part.slice(10, 30) ?? 'x');
  });

  it('SEC-07 : la commande refuse une sortie redirigée (les parts ne vont jamais dans un fichier ou un journal)', async () => {
    await expect(lancer({ SOUVERAIN_PG_MIGRATION: 'postgres://x@127.0.0.1:1/x' }, [], false)).rejects.toThrow(
      'terminal interactif',
    );
    await expect(lancer({}, [], true)).rejects.toThrow('SOUVERAIN_PG_MIGRATION');
  });
});

describe('SEC-07 — moindre privilège : la base seule ouvre une session de secours, sur preuve du secret', () => {
  it('SEC-07 : le rôle applicatif ne peut pas insérer une session de secours (aucune part, aucun audit)', async () => {
    await expect(
      b.pool.query(
        "INSERT INTO sessions_secours (empreinte, expire_le) VALUES (decode(repeat('ab', 32), 'hex'), now() + interval '1 hour')",
      ),
    ).rejects.toThrow(/permission denied/);
  });

  it('SEC-07 (S2) : une révocation de session de secours est définitive, même pour le rôle applicatif', async () => {
    const r = await b.proprietaire.query<{ id: string; version: string }>(
      'SELECT id, version FROM sessions_secours WHERE revoque_le IS NOT NULL LIMIT 1',
    );
    const cible = r.rows[0];
    expect(cible).toBeDefined();
    // Attaque complète par le rôle applicatif, conforme à toutes les autres règles (version + 1, événement) :
    // seule la règle de révocation définitive peut la refuser.
    await expect(
      transaction(b.pool, async (c) => {
        const version = Number(cible?.version ?? 0) + 1;
        await c.query('UPDATE sessions_secours SET revoque_le = NULL, version = $2 WHERE id = $1', [
          cible?.id,
          version,
        ]);
        await enregistrerEvenement(c, {
          agregatType: 'secours',
          agregatId: cible?.id ?? '',
          version,
          type: 'secours.reactive',
          donnees: {},
          correlation: 'essai',
        });
      }),
    ).rejects.toThrow(/révoqué le reste/);
  });

  it('SEC-07 : la fonction d’activation refuse une preuve qui ne vient pas du secret reconstitué', async () => {
    const compter = async (): Promise<string | undefined> =>
      (await b.proprietaire.query<{ n: string }>('SELECT count(*) AS n FROM sessions_secours')).rows[0]?.n;
    const avant = await compter();
    await expect(
      b.pool.query('SELECT * FROM activer_secours($1, $2, 3600, NULL, ARRAY[1,2,3]::smallint[])', [
        randomBytes(32),
        randomBytes(32),
      ]),
    ).rejects.toThrow('activation de secours refusée');
    expect(await compter()).toBe(avant);
  });

  it('SEC-07 : l’activation est auditée avec les parts présentées (attribution aux détenteurs)', async () => {
    // Parts fraîches : le bloc précédent a rescellé le compte.
    const fraiches: string[] = [];
    await ceremonie(b.proprietaire, ['F A', 'F B', 'F C', 'F D', 'F E'], (_d, part) => {
      fraiches.push(part);
      return Promise.resolve();
    });
    await b.viderDebit();
    const choisies = [fraiches[4] ?? '', fraiches[1] ?? '', fraiches[2] ?? ''];
    const r = await activer(choisies);
    expect(r.statut).toBe(201);
    const a = await b.proprietaire.query<{ apres: { parts: number[] }; ressource: string }>(
      "SELECT apres, ressource FROM journal_audit WHERE action = 'secours.active' ORDER BY date DESC LIMIT 1",
    );
    expect(a.rows[0]?.apres.parts).toEqual([5, 2, 3]);
    expect(a.rows[0]?.ressource).toMatch(/^secours\/[0-9a-f-]{36}$/);
  });

  it('E-31 §5 : Keycloak configuré mais ARRÊTÉ — l’activation de secours fonctionne et administre', async () => {
    const arrete = await banc({
      config: {
        oidc: new VerificateurOidc([
          { issuer: 'http://127.0.0.1:9/realms/plateforme', realm: 'plateforme', audience: 'souverain-api' },
        ]),
      },
    });
    try {
      await ceremonie(arrete.proprietaire, ['K A', 'K B', 'K C', 'K D', 'K E'], (_d, part) => {
        nouvelles.push(part);
        return Promise.resolve();
      });
      const r = await requete(arrete.serveur, 'POST', '/api/v1/secours/activation', {
        corps: { parts: nouvelles.slice(0, 3) },
        cle: randomUUID(),
      });
      expect(r.statut).toBe(201);
      const l = await requete(arrete.serveur, 'GET', '/api/v1/extensions', { jeton: String(r.corps['jeton']) });
      expect(l.statut).toBe(200);
    } finally {
      await arrete.fermer();
    }
  }, 120_000);
});
const nouvelles: string[] = [];
