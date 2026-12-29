/**
 * T5-02, SVC-02, SVC-03 — le client OpenID Connect du compte souverain refuse les attaques courantes : redirection non
 * validée, rejeu de code, confusion de jetons, CSRF et fixation de connexion, PKCE manquant, mélange d'émetteurs
 * (mix-up), jetons forgés. PostgreSQL réel + fournisseur OIDC de test local (op-local.ts, Keycloak injoignable ici).
 * Ces essais éprouvent notre client ; le comportement de Keycloak lui-même reste « non vérifié ».
 */
import { createHmac, randomBytes } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  ClesEmetteur,
  debuterConnexionVisiteur,
  ErreurConnexionVisiteur,
  exigerAuthentificationRecente,
  ouvrirSessionVisiteur,
  terminerConnexionVisiteur,
  validerSessionVisiteur,
  type ConfigVisiteurs,
  type DependancesRetour,
  type RetourAutorisation,
} from '../../apps/api/src/domaine/oidc-visiteurs.js';
import { baseDeTest } from './base.js';
import { cle, enc, FournisseurLocal, signer } from './op-local.js';

let base: Awaited<ReturnType<typeof baseDeTest>>;
const op = new FournisseurLocal();
let cfg: ConfigVisiteurs;
let deps: DependancesRetour;
const sfx = randomBytes(3).toString('hex');
let n = 0;
const sujet = (): string => `visiteur-${sfx}-${String(++n)}`;

beforeAll(async () => {
  base = await baseDeTest();
  await op.demarrer();
  cfg = {
    issuer: op.issuer,
    client: 'souverain-compte',
    redirection: 'https://compte.essai/api/v1/compte-souverain/retour',
    origine: 'https://compte.essai',
    jetonUrl: op.jetonUrl,
    clesUrl: op.clesUrl,
  };
  op.clients.set(cfg.client, { redirectUris: [cfg.redirection] });
  deps = { cles: new ClesEmetteur(op.clesUrl) };
}, 120_000);
afterAll(async () => {
  await op.arreter();
  await base.fermer();
});
beforeEach(() => {
  op.forger = undefined;
  op.echanges.length = 0;
});

const retourDe = (p: URLSearchParams): RetourAutorisation => ({
  code: p.get('code') ?? undefined,
  etat: p.get('state') ?? undefined,
  iss: p.get('iss') ?? undefined,
  erreur: p.get('error') ?? undefined,
});

/** Une connexion jusqu'au retour de Keycloak : renvoie ce que le navigateur de la victime présenterait. */
async function demarrer(s = sujet()) {
  const d = await debuterConnexionVisiteur(base.pool, cfg);
  const a = op.autoriser(d.adresse, s);
  if ('refus' in a) throw new Error(a.refus);
  return { ...d, retour: retourDe(a.retour), sujet: s, adresse: d.adresse };
}
const motif = async (p: Promise<unknown>): Promise<string> => {
  try {
    await p;
  } catch (e) {
    expect(e).toBeInstanceOf(ErreurConnexionVisiteur);
    // Message générique côté client : le motif précis ne sort pas (pas d'oracle).
    expect((e as ErreurConnexionVisiteur).message).toBe('connexion refusée : recommencez');
    expect((e as ErreurConnexionVisiteur).statut).toBe(401);
    return (e as ErreurConnexionVisiteur).motif;
  }
  throw new Error('refus attendu');
};
const finir = (r: RetourAutorisation, temoin: string | undefined, d: DependancesRetour = deps) =>
  terminerConnexionVisiteur(base.pool, cfg, r, temoin, d);

describe('SVC-02 — connexion nominale', () => {
  it('SVC-02 : code + PKCE S256 + nonce ; le sujet vérifié ouvre une session, le compte naît à la première connexion', async () => {
    const c = await demarrer();
    const q = new URL(c.adresse).searchParams;
    expect(q.get('code_challenge_method')).toBe('S256');
    expect(q.get('redirect_uri')).toBe(cfg.redirection);
    expect(q.get('response_type')).toBe('code');
    expect(q.get('scope')).toBe('openid');
    expect(q.get('nonce')).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(q.get('state')).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const r = await finir(c.retour, c.temoin);
    expect(r.sujet).toBe(c.sujet);
    const temoin = await ouvrirSessionVisiteur(base.pool, cfg, r.sujet);
    const s = await validerSessionVisiteur(base.pool, cfg, temoin, new Date());
    expect(s.compteId).toMatch(/^[0-9a-f-]{36}$/);
    // Seconde connexion : même compte.
    const c2 = await demarrer(c.sujet);
    const t2 = await ouvrirSessionVisiteur(base.pool, cfg, (await finir(c2.retour, c2.temoin)).sujet);
    expect((await validerSessionVisiteur(base.pool, cfg, t2, new Date())).compteId).toBe(s.compteId);
  });

  it('SVC-02 : ni courriel, ni nom, ni adresse, ni agent ne sont gardés par la plateforme', async () => {
    const colonnes = await base.proprietaire.query<{ table_name: string; column_name: string }>(
      `SELECT table_name, column_name FROM information_schema.columns
        WHERE table_name IN ('comptes_souverains', 'sessions_visiteurs', 'connexions_visiteurs_en_cours')`,
    );
    const noms = colonnes.rows.map((c) => c.column_name);
    for (const interdit of ['email', 'courriel', 'nom', 'prenom', 'adresse', 'agent', 'ip', 'telephone'])
      expect(noms, interdit).not.toContain(interdit);
  });
});

describe('SVC-02 — redirection non validée', () => {
  it('SVC-02 : l’adresse de retour est celle de la configuration, jamais celle de la requête de retour', async () => {
    const c = await demarrer();
    const r = { ...c.retour, redirect_uri: 'https://attaquant.exemple/vol' } as RetourAutorisation & {
      redirect_uri: string;
    };
    await finir(r, c.temoin);
    expect(op.echanges.at(-1)?.get('redirect_uri')).toBe(cfg.redirection);
    expect(op.echanges.at(-1)?.get('client_id')).toBe(cfg.client);
  });

  it('SVC-02 : le fournisseur refuse toute adresse de retour non enregistrée (correspondance exacte)', () => {
    const base0 = new URL('https://id.essai/auth');
    for (const u of [
      'https://attaquant.exemple/vol',
      `${cfg.redirection}/..`,
      `${cfg.redirection}?x=1`,
      `${cfg.redirection}/`,
      'https://compte.essai.attaquant.exemple/api/v1/compte-souverain/retour',
      cfg.redirection.toUpperCase(),
    ]) {
      const q = new URLSearchParams({
        client_id: cfg.client,
        response_type: 'code',
        redirect_uri: u,
        state: 'x',
        code_challenge: 'a'.repeat(43),
        code_challenge_method: 'S256',
      });
      base0.search = q.toString();
      expect(op.autoriser(base0.toString(), 's'), u).toEqual({ refus: 'redirect_uri non enregistrée' });
    }
  });
});

describe('SVC-02 — rejeu de code et d’état', () => {
  it('SVC-02 : un retour rejoué est refusé avant tout échange (état à usage unique)', async () => {
    const c = await demarrer();
    await finir(c.retour, c.temoin);
    expect(op.echanges).toHaveLength(1);
    expect(await motif(finir(c.retour, c.temoin))).toMatch(/état inconnu/);
    expect(op.echanges).toHaveLength(1);
  });

  it('SVC-02 : un code déjà échangé est refusé par le fournisseur (invalid_grant) et ne donne aucune session', async () => {
    const c = await demarrer();
    await finir(c.retour, c.temoin);
    // Le même code présenté avec un NOUVEL état et le bon témoin : le client tente l'échange, le fournisseur refuse.
    const d2 = await debuterConnexionVisiteur(base.pool, cfg);
    const rejoue = { ...c.retour, etat: new URL(d2.adresse).searchParams.get('state') ?? '' };
    expect(await motif(finir(rejoue, d2.temoin))).toBe('échange du code refusé');
  });

  it('SVC-02 : une connexion expirée (5 min) est refusée, et l’état est consommé', async () => {
    const c = await demarrer();
    await base.proprietaire.query(
      "UPDATE connexions_visiteurs_en_cours SET cree_le = now() - interval '10 minutes', expire_le = now() - interval '6 minutes'",
    );
    expect(await motif(finir(c.retour, c.temoin))).toBe('connexion expirée');
    expect(op.echanges).toHaveLength(0);
  });
});

describe('SVC-02 — CSRF de connexion et fixation', () => {
  it('SVC-02 : un retour présenté avec le témoin d’un AUTRE navigateur est refusé, sans consommer l’état', async () => {
    const attaquant = await demarrer('attaquant-' + sfx);
    const victime = await debuterConnexionVisiteur(base.pool, cfg);
    // L'attaquant fait ouvrir à la victime SON adresse de retour : la victime a le témoin de SA connexion, pas celui-là.
    expect(await motif(finir(attaquant.retour, victime.temoin))).toMatch(/autre navigateur/);
    expect(await motif(finir(attaquant.retour, undefined))).toMatch(/absent/);
    expect(op.echanges).toHaveLength(0);
    // L'état de l'attaquant n'a pas été brûlé : son propre navigateur peut toujours conclure.
    expect((await finir(attaquant.retour, attaquant.temoin)).sujet).toBe(attaquant.sujet);
  });

  it('SVC-02 : un état inventé, trop court ou d’un autre format est refusé', async () => {
    const c = await demarrer();
    for (const etat of ['x', 'a'.repeat(43), 'é'.repeat(43), undefined])
      await expect(finir({ ...c.retour, etat }, c.temoin)).rejects.toBeInstanceOf(ErreurConnexionVisiteur);
    expect(op.echanges).toHaveLength(0);
  });

  it('SVC-02 : deux connexions en parallèle ne se mélangent pas (état, témoin, nonce propres à chacune)', async () => {
    const a = await demarrer('a-' + sfx);
    const b = await demarrer('b-' + sfx);
    expect((await finir(b.retour, b.temoin)).sujet).toBe(b.sujet);
    expect(await motif(finir(a.retour, b.temoin))).toMatch(/autre navigateur/);
    expect((await finir(a.retour, a.temoin)).sujet).toBe(a.sujet);
  });
});

describe('SVC-02 — PKCE', () => {
  it('SVC-02 : le fournisseur refuse une autorisation sans PKCE S256 ; le client envoie toujours le défi et le vérificateur', async () => {
    const c = await demarrer();
    const sans = new URL(c.adresse);
    sans.searchParams.delete('code_challenge');
    sans.searchParams.delete('code_challenge_method');
    expect(op.autoriser(sans.toString(), 's')).toEqual({ refus: 'PKCE S256 requis' });
    const plain = new URL(c.adresse);
    plain.searchParams.set('code_challenge_method', 'plain');
    expect(op.autoriser(plain.toString(), 's')).toEqual({ refus: 'PKCE S256 requis' });
    await finir(c.retour, c.temoin);
    expect(op.echanges.at(-1)?.get('code_verifier')).toMatch(/^[A-Za-z0-9_-]{43}$/);
  });

  it('SVC-02 : un code volé ne s’échange pas sans le vérificateur du navigateur d’origine', async () => {
    const c = await demarrer();
    const vole = new URLSearchParams({
      grant_type: 'authorization_code',
      code: c.retour.code ?? '',
      redirect_uri: cfg.redirection,
      client_id: cfg.client,
    });
    const r = await fetch(op.jetonUrl, { method: 'POST', body: vole });
    expect(r.status).toBe(400);
    // Le code ayant été présenté une fois (même en échec), il est brûlé : aucun jeton ne peut plus en sortir.
    expect(await motif(finir(c.retour, c.temoin))).toBe('échange du code refusé');
  });
});

describe('SVC-02 — mélange d’émetteurs (mix-up)', () => {
  it.each([
    ['un autre émetteur', 'https://id.attaquant.exemple/realms/visiteurs'],
    ['un autre realm du même émetteur', 'https://id.essai/realms/plateforme'],
    ['l’émetteur avec une barre finale', 'https://id.essai/realms/visiteurs/'],
    ['aucun paramètre iss', undefined],
    ['un iss vide', ''],
  ])('SVC-02 : un retour portant %s est refusé avant tout échange', async (_n, iss) => {
    const c = await demarrer();
    expect(await motif(finir({ ...c.retour, iss }, c.temoin))).toBe('émetteur de la réponse');
    expect(op.echanges).toHaveLength(0);
  });

  it('SVC-02 : le retour d’erreur du fournisseur (access_denied) ne crée aucune session', async () => {
    const c = await demarrer();
    expect(await motif(finir({ ...c.retour, code: undefined, erreur: 'access_denied' }, c.temoin))).toBe(
      'refus du fournisseur',
    );
    expect(op.echanges).toHaveLength(0);
  });

  it('SVC-02 : le point d’échange vient de la configuration, jamais du retour', async () => {
    const c = await demarrer();
    const ruse = { ...c.retour, token_endpoint: 'https://attaquant.exemple/token' } as RetourAutorisation;
    await finir(ruse, c.temoin);
    expect(op.echanges).toHaveLength(1);
  });
});

describe('SVC-02 — confusion et forgerie de jetons', () => {
  const refuse = async (
    forger: Parameters<typeof signer>[1] | ((c: Record<string, unknown>) => Record<string, unknown>),
    attendu: RegExp | string,
    entete: Record<string, unknown> = {},
    cleSignature = op.paire.privateKey,
  ) => {
    const c = await demarrer();
    op.forger = (r, code) => ({
      ...r,
      id_token: signer(
        cleSignature,
        typeof forger === 'function' ? forger(op.charge(code)) : { ...op.charge(code), ...forger },
        entete,
      ),
    });
    const m = await motif(finir(c.retour, c.temoin));
    expect(m).toMatch(attendu);
  };

  it('SVC-02 : jeton d’identité signé par une autre clé : refusé', async () => {
    await refuse({}, /signature|clé inconnue/, {}, cle().privateKey);
  });
  it('SVC-02 : jeton destiné à une autre application (aud) : refusé', async () => {
    await refuse({ aud: 'visiteur-autre-app-0a0a0a0a', azp: 'visiteur-autre-app-0a0a0a0a' }, 'destinataire');
  });
  it('SVC-02 : plusieurs destinataires avec un client autorisé (azp) étranger : refusé', async () => {
    await refuse({ aud: [cfg.client, 'autre'], azp: 'autre' }, 'client autorisé');
    await refuse({ aud: [cfg.client, 'autre'], azp: undefined }, 'client autorisé');
  });
  it('SVC-02 : jeton d’un autre realm de même signature (plateforme) rejoué ici : refusé', async () => {
    await refuse({ iss: 'https://id.essai/realms/plateforme' }, 'émetteur du jeton');
    await refuse({ iss: 'https://id.essai/realms/locataires' }, 'émetteur du jeton');
  });
  it('SVC-02 : nonce d’une autre connexion (jeton d’identité rejoué) ou absent : refusé', async () => {
    await refuse({ nonce: 'a'.repeat(43) }, 'nonce');
    await refuse((c) => ({ ...c, nonce: undefined }), 'nonce');
  });
  it('SVC-02 : jeton d’accès présenté comme jeton d’identité (confusion de types) : refusé', async () => {
    await refuse({ typ: 'Bearer' }, 'type de jeton');
    await refuse({ typ: 'Refresh' }, 'type de jeton');
    const c = await demarrer();
    op.forger = (r) => ({ ...r, id_token: r['access_token'] });
    expect(await motif(finir(c.retour, c.temoin))).toMatch(/jeton d’accès présenté|destinataire/);
  });
  it('SVC-02 : « alg: none », HMAC avec la clé publique et algorithmes inconnus : refusés', async () => {
    const c0 = await demarrer();
    const charge = op.charge(op.codes.get(c0.retour.code ?? '') as never);
    const none = `${enc({ alg: 'none', typ: 'JWT' })}.${enc(charge)}.`;
    const pub = JSON.stringify(op.paire.publicKey.export({ format: 'jwk' }));
    const t = `${enc({ alg: 'HS256', kid: 'op1' })}.${enc(charge)}`;
    const hs = `${t}.${createHmac('sha256', pub).update(t).digest('base64url')}`;
    for (const forge of [none, hs, `${enc({ alg: 'ES512', kid: 'op1' })}.${enc(charge)}.AAAA`]) {
      const c = await demarrer();
      op.forger = (r) => ({ ...r, id_token: forge });
      expect(['algorithme interdit', 'encodage', 'forme']).toContain(await motif(finir(c.retour, c.temoin)));
    }
  });
  it('SVC-02 : jeton expiré, émis dans le futur, ou de durée de vie excessive : refusé', async () => {
    const m = Math.floor(Date.now() / 1000);
    await refuse({ iat: m - 700, exp: m - 400 }, 'expiré');
    await refuse({ iat: m + 600, exp: m + 700 }, 'émis dans le futur');
    await refuse({ iat: m, exp: m + 3600 }, 'durée de vie');
    await refuse({ exp: undefined }, /exp absent/);
  });
  it('SVC-02 : en-tête « crit » ou « typ » inattendu : refusé', async () => {
    await refuse({}, 'extension critique', { crit: ['exp'] });
    await refuse({}, 'type d’en-tête', { typ: 'at+jwt' });
  });
  it('SVC-02 : at_hash qui ne correspond pas au jeton d’accès reçu : refusé', async () => {
    await refuse({ at_hash: 'AAAAAAAAAAAAAAAAAAAAAA' }, 'at_hash');
  });
  it('SVC-02 : type de jeton reçu autre que Bearer, ou jeton d’identité absent : refusé', async () => {
    for (const f of [
      (r: Record<string, unknown>) => ({ ...r, token_type: 'mac' }),
      (r: Record<string, unknown>) => ({ ...r, id_token: undefined }),
    ]) {
      const c = await demarrer();
      op.forger = f;
      await motif(finir(c.retour, c.temoin));
    }
  });
  it('SVC-02 : sujet hors forme (injection) : refusé', async () => {
    await refuse({ sub: 'a b' }, 'sujet');
    await refuse({ sub: "x'; DROP TABLE comptes_souverains; --" }, 'sujet');
  });
  it('SVC-02 : clés de l’émetteur injoignables : échec fermé (aucun jeton accepté)', async () => {
    const c = await demarrer();
    const sans: DependancesRetour = { cles: new ClesEmetteur('http://127.0.0.1:1/certs') };
    expect(await motif(finir(c.retour, c.temoin, sans))).toBe('clé inconnue');
  });
});

describe('SVC-02 — sessions de la console', () => {
  it('SVC-02 : session expirée par inactivité, révoquée, ou de compte supprimé : refusée ; action sensible : authentification récente', async () => {
    const c = await demarrer();
    const t = await ouvrirSessionVisiteur(base.pool, cfg, (await finir(c.retour, c.temoin)).sujet);
    const s = await validerSessionVisiteur(base.pool, cfg, t, new Date());
    expect(() => {
      exigerAuthentificationRecente(s, cfg, new Date());
    }).not.toThrow();
    expect(() => {
      exigerAuthentificationRecente(s, cfg, new Date(Date.now() + 700_000));
    }).toThrow(/reconnectez/);
    await expect(validerSessionVisiteur(base.pool, cfg, t, new Date(Date.now() + 31 * 60_000))).rejects.toMatchObject({
      code: 'SESSION_EXPIRED',
    });
    // Une session refusée une fois ne revit jamais, même si l'horloge recule.
    await expect(validerSessionVisiteur(base.pool, cfg, t, new Date())).rejects.toMatchObject({
      code: 'SESSION_EXPIRED',
    });
    await expect(validerSessionVisiteur(base.pool, cfg, 'x'.repeat(43), new Date())).rejects.toMatchObject({
      code: 'SESSION_EXPIRED',
    });
  });
});
