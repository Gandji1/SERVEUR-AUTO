/**
 * T1-08 — API-06 et E-14 : crochets sortants signés à reprises bornées, garde de sortie, flux temps réel.
 * Destinataire : vrai serveur HTTPS local (certificat éphémère généré par openssl dans un dossier temporaire,
 * hors du dépôt). Seule l'adresse 127.0.0.1 est admise par exception d'essai ; le profil prod refuse cette
 * exception (api.test.ts).
 */
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import https from 'node:https';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { verifierCrochet } from '@souverainnet/contracts';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import {
  ABANDONS_AVANT_DESACTIVATION,
  DELAIS_S,
  jitter,
  livrerCrochets,
  planifierLivraisons,
  TENTATIVES_MAX,
} from '../../apps/api/src/domaine/crochets.js';
import { executerSuivante } from '../../apps/api/src/domaine/taches.js';
import { transaction } from '../../apps/api/src/donnees/base.js';
import { publier } from '../../apps/api/src/donnees/evenements.js';
import { executantEssaiCrochet } from '../../apps/api/src/http/serveur.js';
import { envoyer, politiqueSortie, type PolitiqueSortie } from '../../apps/api/src/http/sortie.js';
import { diffuser } from '../../apps/api/src/http/temps-reel.js';
import { banc, requete, type Banc, type Locataire } from './api-base.js';

const dossier = mkdtempSync(join(tmpdir(), 'souverain-crochets-'));
execFileSync(
  'openssl',
  [
    'req',
    '-x509',
    '-newkey',
    'ec',
    '-pkeyopt',
    'ec_paramgen_curve:prime256v1',
    '-nodes',
    '-days',
    '1',
    '-subj',
    '/CN=crochet.essai',
    '-addext',
    'subjectAltName=DNS:crochet.essai',
    '-keyout',
    join(dossier, 'k.pem'),
    '-out',
    join(dossier, 'c.pem'),
  ],
  { stdio: 'ignore' },
);
const cert = readFileSync(join(dossier, 'c.pem'));

interface Recu {
  chemin: string;
  entetes: Record<string, string | undefined>;
  corps: string;
}
const recus: Recu[] = [];
const compteurs = new Map<string, number>();
const destinataire = https.createServer({ key: readFileSync(join(dossier, 'k.pem')), cert }, (req, rep) => {
  let corps = '';
  req.on('data', (b: Buffer) => (corps += b.toString()));
  req.on('end', () => {
    const chemin = req.url ?? '';
    recus.push({ chemin, entetes: req.headers as Record<string, string | undefined>, corps });
    const n = (compteurs.get(chemin) ?? 0) + 1;
    compteurs.set(chemin, n);
    if (chemin.startsWith('/ok')) rep.writeHead(204).end();
    else if (chemin.startsWith('/panne-puis-ok')) rep.writeHead(n <= 2 ? 503 : 200).end();
    else if (chemin.startsWith('/panne')) rep.writeHead(500).end();
    else if (chemin.startsWith('/redir')) rep.writeHead(302, { location: 'https://169.254.169.254/' }).end();
    else if (chemin.startsWith('/refus')) rep.writeHead(400).end();
    else if (chemin.startsWith('/lent')) setTimeout(() => rep.writeHead(200).end(), 3000);
    else rep.writeHead(404).end();
  });
});
const tunnels: string[] = [];
const proxy = net.createServer((client) => {
  client.once('data', (b: Buffer) => {
    const cible = /^CONNECT (\S+) HTTP/.exec(b.toString())?.[1] ?? '';
    tunnels.push(cible);
    const [hote, port] = [cible.slice(0, cible.lastIndexOf(':')), Number(cible.slice(cible.lastIndexOf(':') + 1))];
    const amont = net.connect(port, hote, () => {
      client.write('HTTP/1.1 200 Connection established\r\n\r\n');
      amont.pipe(client);
      client.pipe(amont);
    });
    amont.on('error', () => client.destroy());
  });
});

const dns = new Map<string, string[]>([
  ['crochet.essai', ['127.0.0.1']],
  ['autre.essai', ['127.0.0.1']],
  ['interne.essai', ['10.1.2.3']],
  ['grappe.essai', ['10.42.7.9']],
  ['mixte.essai', ['127.0.0.1', '10.0.0.1']],
  ['metadonnees.essai', ['169.254.169.254']],
]);
const resoudre = (nom: string): Promise<string[]> => {
  // Zone dont le serveur faisant autorité ne répond jamais (S2-3).
  if (nom.endsWith('.lent.essai')) return new Promise(() => undefined);
  const a = dns.get(nom);
  return a === undefined ? Promise.reject(new Error('NXDOMAIN')) : Promise.resolve(a);
};
let port = 0;
let politique: PolitiqueSortie;
let b: Banc;
let l: Locataire;

beforeAll(async () => {
  await new Promise<void>((ok) => destinataire.listen(0, '127.0.0.1', ok));
  await new Promise<void>((ok) => proxy.listen(0, '127.0.0.1', ok));
  port = (destinataire.address() as net.AddressInfo).port;
  politique = {
    ...politiqueSortie(['10.42.0.0/16'], { ca: [cert], delaiMs: 1500 }),
    exceptionsPourEssai: ['127.0.0.1'],
  };
  b = await banc({ politique, resoudre });
  l = await b.locataire();
}, 120_000);
afterAll(async () => {
  await b.fermer();
  destinataire.closeAllConnections();
  destinataire.close();
  proxy.close();
  rmSync(dossier, { recursive: true, force: true });
});

const url = (chemin: string, hote = 'crochet.essai') => `https://${hote}:${String(port)}${chemin}`;
const creer = (chemin: string, types = ['organisation.*', 'acces.*'], hote = 'crochet.essai') =>
  requete(b.serveur, 'POST', '/api/v1/webhooks', { jeton: l.jeton, corps: { url: url(chemin, hote), types } });
const secretDe = (s: unknown): Buffer => Buffer.from(String(s).replace(/^whsec_/, ''), 'base64');
const publierTout = async (): Promise<void> => {
  while (
    (await publier(b.pool, async (e) => {
      await planifierLivraisons(b.pool, e);
      await diffuser(b.valkey, e, b.espace);
    })) > 0
  );
};
/** Rend dues toutes les livraisons en attente (avance de l'horloge, faite par le propriétaire). */
const avancer = () =>
  b.proprietaire.query(
    "UPDATE livraisons_crochet SET prochaine_tentative = now() - interval '1 second' WHERE etat = 'EN_ATTENTE'",
  );
const nouvelEvenement = async (org: string, createur?: string): Promise<string> =>
  transaction(b.pool, async (c) => {
    const { creerJeton } = await import('../../apps/api/src/domaine/jetons-api.js');
    const r = await creerJeton(
      c,
      { auteur: 'essai', correlation: 'x' },
      {
        organisationId: org,
        creePar: createur ?? l.utilisateurId,
        nom: 'evt',
        portees: ['taches:lire'],
        dureeJours: 1,
      },
    );
    return r.public.id;
  });
/** Remet tout ce qui est dû, lot après lot (au plus 3 livraisons par organisation et par lot : équité). */
const toutLivrer = async (): Promise<void> => {
  for (;;) {
    const r = await livrerCrochets(b.pool, b.config.crochets, 50);
    if (r.livrees + r.reprises + r.abandonnees === 0) return;
  }
};
const livraisonDe = async (crochet: string) =>
  (
    await b.pool.query<{
      etat: string;
      tentatives: number;
      derniere_erreur: string | null;
      dernier_statut: number | null;
      prochaine_tentative: Date;
    }>(
      'SELECT etat, tentatives, derniere_erreur, dernier_statut, prochaine_tentative FROM livraisons_crochet WHERE crochet_id = $1 ORDER BY id',
      [crochet],
    )
  ).rows;

describe('API-06 — délai de reprise', () => {
  it('API-06 : la gigue reste dans ±10 % du délai prévu et varie aussi pour les petits délais', () => {
    for (const d of DELAIS_S) {
      const tirages = Array.from({ length: 2000 }, () => jitter(d));
      for (const t of tirages) {
        expect(t).toBeGreaterThanOrEqual(d * 0.9);
        expect(t).toBeLessThanOrEqual(d * 1.1);
      }
      // Arrondie à la seconde, la gigue d'un délai de 5 s ne prenait que deux valeurs (5 et 6).
      expect(new Set(tirages).size).toBeGreaterThan(50);
    }
  });
});

describe('API-06 — crochets sortants signés', () => {
  it('API-06 : essai de bout en bout — 202, tâche, événement, remise signée vérifiable par le destinataire', async () => {
    await publierTout(); // les événements antérieurs au crochet ne lui sont pas destinés
    const c = await creer('/ok/essai', ['organisation.*']);
    expect(c.statut).toBe(201);
    expect(String(c.corps['secret'])).toMatch(/^whsec_[A-Za-z0-9+/]{43}=$/);
    const t = await requete(b.serveur, 'POST', `/api/v1/webhooks/${String(c.corps['id'])}/actions/essayer`, {
      jeton: l.jeton,
    });
    expect(t.statut).toBe(202);
    await executerSuivante(b.pool, { 'crochet.essai': executantEssaiCrochet });
    await publierTout();
    const bilan = await livrerCrochets(b.pool, b.config.crochets);
    expect(bilan.livrees).toBe(1);
    // L'événement d'essai n'est remis qu'au crochet essayé, même si ses types ne le couvrent pas.
    expect(await livraisonDe(String(c.corps['id']))).toHaveLength(1);
    const r = recus.find((x) => x.chemin === '/ok/essai');
    expect(r).toBeDefined();
    if (!r) return;
    expect(verifierCrochet(secretDe(c.corps['secret']), r.corps, r.entetes, Date.now())).toBe(true);
    expect(verifierCrochet(secretDe(c.corps['secret']), `${r.corps} `, r.entetes, Date.now())).toBe(false);
    const msg = JSON.parse(r.corps) as { id: string; type: string; organisationId: string; survenuLe: string };
    expect(msg).toMatchObject({ type: 'crochet.essai', organisationId: l.organisationId });
    expect(r.entetes['webhook-id']).toBe(msg.id);
    expect(msg.survenuLe).toMatch(/Z$/);
    // Réémis (remise au moins une fois) : le même webhook-id permet au destinataire de dédoublonner.
    expect((await livrerCrochets(b.pool, b.config.crochets)).livrees).toBe(0);
  });

  it('API-06 : panne temporaire — reprise après le délai prévu, puis remise ; la tentative est comptée', async () => {
    const c = await creer('/panne-puis-ok');
    await nouvelEvenement(l.organisationId);
    await publierTout();
    expect((await livrerCrochets(b.pool, b.config.crochets)).reprises).toBe(1);
    const [p1] = await livraisonDe(String(c.corps['id']));
    expect(p1).toMatchObject({ etat: 'EN_ATTENTE', tentatives: 1, dernier_statut: 503, derniere_erreur: 'HTTP_ERROR' });
    const attente = ((p1?.prochaine_tentative.getTime() ?? 0) - Date.now()) / 1000;
    expect(attente).toBeGreaterThan(DELAIS_S[0] * 0.85);
    expect(attente).toBeLessThan(DELAIS_S[0] * 1.15);
    // Pas encore due : rien n'est renvoyé.
    expect((await livrerCrochets(b.pool, b.config.crochets)).reprises).toBe(0);
    await avancer();
    await livrerCrochets(b.pool, b.config.crochets);
    await avancer();
    expect((await livrerCrochets(b.pool, b.config.crochets)).livrees).toBe(1);
    expect((await livraisonDe(String(c.corps['id'])))[0]).toMatchObject({
      etat: 'LIVREE',
      tentatives: 3,
      dernier_statut: 200,
    });
  });

  it('API-06 : reprises bornées — exactement 8 tentatives, puis abandon ; aucune neuvième', async () => {
    const c = await creer('/panne/borne');
    await nouvelEvenement(l.organisationId);
    await publierTout();
    for (let i = 0; i < TENTATIVES_MAX + 3; i++) {
      await livrerCrochets(b.pool, b.config.crochets);
      await avancer();
    }
    expect(compteurs.get('/panne/borne')).toBe(TENTATIVES_MAX);
    expect((await livraisonDe(String(c.corps['id'])))[0]).toMatchObject({
      etat: 'ABANDONNEE',
      tentatives: 8,
      derniere_erreur: 'RETRIES_EXHAUSTED',
    });
    expect(DELAIS_S.reduce((x, y) => x + y, 0) / 3600).toBeLessThan(30);
  });

  it('API-06 et E-14 : une redirection n’est jamais suivie — abandon immédiat, journalisé dans l’audit', async () => {
    const c = await creer('/redir');
    await nouvelEvenement(l.organisationId);
    await publierTout();
    await livrerCrochets(b.pool, b.config.crochets);
    expect(compteurs.get('/redir')).toBe(1);
    expect((await livraisonDe(String(c.corps['id'])))[0]).toMatchObject({
      etat: 'ABANDONNEE',
      derniere_erreur: 'EGRESS_REDIRECT_REFUSED',
    });
    const a = await b.pool.query(
      "SELECT 1 FROM journal_audit WHERE action = 'crochet.sortie_refusee' AND apres->>'code' = 'EGRESS_REDIRECT_REFUSED'",
    );
    expect(a.rowCount).toBeGreaterThanOrEqual(1);
  });

  it('E-14 : destinations internes, réservées ou ambiguës refusées dès la création (422) et journalisées', async () => {
    const avant =
      (
        await b.pool.query<{ n: number }>(
          "SELECT count(*)::int AS n FROM journal_audit WHERE action = 'crochet.sortie_refusee'",
        )
      ).rows[0]?.n ?? 0;
    const refusees = [
      'https://10.0.0.1/x',
      'https://127.0.0.2:8443/x',
      'https://169.254.169.254/latest/meta-data',
      'https://[::1]:8443/x',
      'https://[::ffff:10.0.0.1]:8443/x',
      'https://[fd00::1]:8443/x',
      url('/x', 'interne.essai'),
      url('/x', 'grappe.essai'),
      url('/x', 'mixte.essai'),
      url('/x', 'metadonnees.essai'),
      `https://u:p@crochet.essai:${String(port)}/x`,
      'https://crochet.essai:22/x',
    ];
    for (const u of refusees) {
      const r = await requete(b.serveur, 'POST', '/api/v1/webhooks', {
        jeton: l.jeton,
        corps: { url: u, types: ['*'] },
      });
      expect({ u, statut: r.statut, code: r.corps['code'] }).toEqual({
        u,
        statut: 422,
        code: 'WEBHOOK_DESTINATION_REFUSED',
      });
    }
    const apres =
      (
        await b.pool.query<{ n: number }>(
          "SELECT count(*)::int AS n FROM journal_audit WHERE action = 'crochet.sortie_refusee'",
        )
      ).rows[0]?.n ?? 0;
    expect(apres - avant).toBe(refusees.length);
    const http = await requete(b.serveur, 'POST', '/api/v1/webhooks', {
      jeton: l.jeton,
      corps: { url: url('/x').replace('https', 'http'), types: ['*'] },
    });
    expect(http).toMatchObject({ statut: 400, corps: { code: 'VALIDATION_FAILED' } });
    const n = await b.pool.query("SELECT 1 FROM crochets WHERE url LIKE '%interne%' OR url LIKE '%10.0.0.1%'");
    expect(n.rowCount).toBe(0);
  });

  it('E-14 : un nom qui se met à résoudre vers une adresse interne est refusé à la remise (pas de rebond DNS)', async () => {
    dns.set('bascule.essai', ['127.0.0.1']);
    const c = await creer('/ok/bascule', ['organisation.*', 'acces.*'], 'bascule.essai');
    expect(c.statut).toBe(201);
    dns.set('bascule.essai', ['10.9.9.9']);
    await nouvelEvenement(l.organisationId);
    await publierTout();
    await toutLivrer();
    expect(compteurs.get('/ok/bascule')).toBeUndefined();
    expect((await livraisonDe(String(c.corps['id'])))[0]).toMatchObject({
      etat: 'ABANDONNEE',
      derniere_erreur: 'EGRESS_ADDRESS_REFUSED',
    });
  });

  it('E-14 et SVC-11 : par le proxy de sortie, le tunnel vise l’adresse vérifiée, jamais le nom', async () => {
    const p = { ...politique, proxy: { hote: '127.0.0.1', port: (proxy.address() as net.AddressInfo).port } };
    const r = await envoyer(url('/ok/proxy'), { 'content-type': 'application/json' }, Buffer.from('{}'), p, resoudre);
    expect(r.statut).toBe(204);
    expect(tunnels).toEqual([`127.0.0.1:${String(port)}`]);
    expect(recus.find((x) => x.chemin === '/ok/proxy')?.entetes['host']).toBe(`crochet.essai:${String(port)}`);
  });

  it('E-14 : certificat qui ne couvre pas le nom, ou délai dépassé — échec reprenable, sans remise', async () => {
    await expect(
      envoyer(url('/ok/tls', 'autre.essai'), {}, Buffer.from('{}'), politique, resoudre),
    ).rejects.toMatchObject({ code: 'EGRESS_TLS', definitive: false });
    await expect(
      envoyer(url('/lent'), {}, Buffer.from('{}'), { ...politique, delaiMs: 300 }, resoudre),
    ).rejects.toMatchObject({ code: 'EGRESS_TIMEOUT', definitive: false });
    await expect(
      envoyer(url('/ok/x', 'inconnu.essai'), {}, Buffer.from('{}'), politique, resoudre),
    ).rejects.toMatchObject({ code: 'EGRESS_RESOLUTION_FAILED' });
  });

  it('API-06 : après 10 remises abandonnées de suite, le crochet est désactivé (événement et audit)', async () => {
    const c = await creer('/refus');
    const id = String(c.corps['id']);
    for (let i = 0; i < ABANDONS_AVANT_DESACTIVATION; i++) await nouvelEvenement(l.organisationId);
    await publierTout();
    await toutLivrer();
    const k = await b.pool.query<{ etat: string }>('SELECT etat FROM crochets WHERE id = $1', [id]);
    expect(k.rows[0]?.etat).toBe('DESACTIVE');
    const ev = await b.pool.query(
      "SELECT 1 FROM evenements_sortants WHERE agregat_id = $1 AND type = 'crochet.desactive'",
      [id],
    );
    expect(ev.rowCount).toBe(1);
    // Désactivé : plus aucune livraison planifiée.
    await nouvelEvenement(l.organisationId);
    await publierTout();
    expect((await livraisonDe(id)).length).toBe(ABANDONS_AVANT_DESACTIVATION);
  });
});

describe('Relecture de sécurité — crochets (S2-3, S2-4, S3-1, S3-4)', () => {
  it('S2-3 : une résolution qui ne répond jamais échoue dans le délai, sans retenir de connexion à la base', async () => {
    await b.viderDebit();
    const debut = Date.now();
    const r = await Promise.all(
      Array.from({ length: 12 }, (_v, i) =>
        requete(b.serveur, 'POST', '/api/v1/webhooks', {
          jeton: l.jeton,
          corps: { url: `https://h${String(i)}.lent.essai/x`, types: ['*'] },
        }),
      ),
    );
    expect(r.every((x) => x.statut === 422 && x.corps['code'] === 'WEBHOOK_DESTINATION_REFUSED')).toBe(true);
    expect(Date.now() - debut).toBeLessThan(politique.delaiMs + 1500);
    // Pendant ce temps, le pool restait disponible : aucune connexion n'attendait le DNS.
    expect(b.pool.waitingCount).toBe(0);
  });

  it('S3-1 : le refus ne révèle ni l’adresse résolue ni le nom (pas d’oracle de résolution interne) ; l’audit garde le détail', async () => {
    const r = await requete(b.serveur, 'POST', '/api/v1/webhooks', {
      jeton: l.jeton,
      corps: { url: url('/x', 'interne.essai'), types: ['*'] },
    });
    expect(r.statut).toBe(422);
    const texte = JSON.stringify(r.corps);
    expect(texte).not.toContain('10.1.2.3');
    expect(texte).not.toContain('interne.essai');
    const a = await b.pool.query<{ motif: string }>(
      "SELECT apres->>'motif' AS motif FROM journal_audit WHERE action = 'crochet.sortie_refusee' AND apres->>'url' LIKE '%interne.essai%' ORDER BY numero DESC LIMIT 1",
    );
    expect(a.rows[0]?.motif).toContain('10.1.2.3');
  });

  it('S3-4 : l’événement crochet.cree ne porte que l’origine de l’URL, jamais son chemin ni sa requête', async () => {
    const autre = await b.locataire();
    const c = await requete(b.serveur, 'POST', '/api/v1/webhooks', {
      jeton: autre.jeton,
      corps: { url: `${url('/services/T0/B1/capacite-secrete')}?k=v`, types: ['*'] },
    });
    expect(c.statut).toBe(201);
    const ev = await b.pool.query<{ d: Record<string, unknown> }>(
      "SELECT donnees AS d FROM evenements_sortants WHERE agregat_id = $1 AND type = 'crochet.cree'",
      [c.corps['id']],
    );
    expect(ev.rows[0]?.d).toEqual({ origine: `https://crochet.essai:${String(port)}`, types: ['*'] });
    expect(JSON.stringify(ev.rows[0]?.d)).not.toContain('capacite-secrete');
  });

  it('S2-4 : au plus 10 crochets par organisation', async () => {
    const autre = await b.locataire();
    for (let i = 0; i < 10; i++)
      expect(
        (
          await requete(b.serveur, 'POST', '/api/v1/webhooks', {
            jeton: autre.jeton,
            corps: { url: url(`/ok/quota${String(i)}`), types: ['crochet.essai'] },
          })
        ).statut,
      ).toBe(201);
    const r = await requete(b.serveur, 'POST', '/api/v1/webhooks', {
      jeton: autre.jeton,
      corps: { url: url('/ok/quota10'), types: ['*'] },
    });
    expect(r).toMatchObject({ statut: 409, corps: { code: 'WEBHOOK_QUOTA_EXCEEDED' } });
  });

  it('S2-4 : équité — un locataire aux remises en panne n’affame pas les autres dans le même lot', async () => {
    await toutLivrer();
    const bruyant = await b.locataire();
    const sobre = await b.locataire();
    for (let i = 0; i < 5; i++)
      await requete(b.serveur, 'POST', '/api/v1/webhooks', {
        jeton: bruyant.jeton,
        corps: { url: url(`/lent/${String(i)}`), types: ['acces.*'] },
      });
    await requete(b.serveur, 'POST', '/api/v1/webhooks', {
      jeton: sobre.jeton,
      corps: { url: url('/ok/sobre'), types: ['acces.*'] },
    });
    for (let i = 0; i < 4; i++) await nouvelEvenement(bruyant.organisationId, bruyant.utilisateurId);
    await nouvelEvenement(sobre.organisationId, sobre.utilisateurId);
    await publierTout();
    // Lot de 4 : sans équité, les 20 remises « lentes » du bruyant, plus anciennes, le rempliraient.
    const lot = await livrerCrochets(b.pool, { ...b.config.crochets, politique: { ...politique, delaiMs: 400 } }, 4);
    expect(lot.livrees).toBe(1);
    expect(compteurs.get('/ok/sobre')).toBe(1);
  });
});

describe('API-06 et ADM-10 — flux temps réel par WebSocket', () => {
  let adresse = '';
  beforeAll(async () => {
    await b.serveur.app.listen(0, '127.0.0.1');
    adresse = await b.serveur.app.getUrl();
  });

  const ouvrir = (
    jeton: string | undefined,
    suffixe = '',
    entetes: Record<string, string> = {},
  ): Promise<{ ws: WebSocket; messages: Record<string, unknown>[] }> =>
    new Promise((ok, ko) => {
      const ws = new WebSocket(`${adresse.replace('http', 'ws')}/api/v1/events${suffixe}`, {
        headers: { ...(jeton !== undefined ? { authorization: `Bearer ${jeton}` } : {}), ...entetes },
      });
      const messages: Record<string, unknown>[] = [];
      ws.on('message', (d: Buffer) => messages.push(JSON.parse(d.toString()) as Record<string, unknown>));
      ws.once('open', () => {
        ok({ ws, messages });
      });
      ws.once('unexpected-response', (_req, rep) => {
        let corps = '';
        rep.on('data', (x: Buffer) => (corps += x.toString()));
        rep.on('end', () => {
          ko(Object.assign(new Error('refus'), { statut: rep.statusCode, corps: JSON.parse(corps) as unknown }));
        });
      });
      ws.once('error', ko);
    });
  const attendre = async (cond: () => boolean, ms = 3000): Promise<void> => {
    const fin = Date.now() + ms;
    while (!cond() && Date.now() < fin) await new Promise((r) => setTimeout(r, 25));
  };

  it('API-06 : chaque organisation ne reçoit que ses événements, en direct', async () => {
    const autre = await b.locataire();
    await publierTout();
    const ca = await ouvrir(l.jeton);
    const cz = await ouvrir(autre.jeton);
    const id = await nouvelEvenement(l.organisationId);
    await publierTout();
    await attendre(() => ca.messages.some((m) => (m['agregat'] as { id: string }).id === id));
    expect(ca.messages.find((m) => (m['agregat'] as { id: string }).id === id)).toMatchObject({
      type: 'acces.jeton_cree',
      organisationId: l.organisationId,
      sequence: 1,
    });
    await new Promise((r) => setTimeout(r, 300));
    expect(cz.messages).toEqual([]);
    ca.ws.close();
    cz.ws.close();
  });

  it('API-06 : reprise avec depuis — les événements manqués sont rejoués', async () => {
    await publierTout();
    const premier = await nouvelEvenement(l.organisationId);
    await publierTout();
    const ref =
      (await b.pool.query<{ id: string }>('SELECT id FROM evenements_sortants WHERE agregat_id = $1', [premier]))
        .rows[0]?.id ?? '';
    const manques = [await nouvelEvenement(l.organisationId), await nouvelEvenement(l.organisationId)];
    await publierTout();
    const c = await ouvrir(l.jeton, `?depuis=${ref}`);
    await attendre(() => manques.every((m) => c.messages.some((x) => (x['agregat'] as { id: string }).id === m)));
    for (const m of manques) expect(c.messages.some((x) => (x['agregat'] as { id: string }).id === m)).toBe(true);
    c.ws.close();
  });

  it('API-06 : le rejeu (depuis) ne livre jamais les événements d’une autre organisation', async () => {
    const z = await b.locataire();
    const ref = await nouvelEvenement(l.organisationId);
    for (let i = 0; i < 3; i++) await nouvelEvenement(z.organisationId, z.utilisateurId);
    await publierTout();
    const idRef =
      (await b.pool.query<{ id: string }>('SELECT id FROM evenements_sortants WHERE agregat_id = $1', [ref])).rows[0]
        ?.id ?? '';
    const idZ =
      (
        await b.pool.query<{ id: string }>('SELECT id FROM evenements_sortants WHERE organisation_id = $1 LIMIT 1', [
          z.organisationId,
        ])
      ).rows[0]?.id ?? '';
    const avecRef = await ouvrir(l.jeton, `?depuis=${idRef}`);
    const avecZ = await ouvrir(l.jeton, `?depuis=${idZ}`);
    await new Promise((r) => setTimeout(r, 500));
    expect(avecRef.messages.length).toBeGreaterThan(0);
    // Contrôle sur les identifiants RÉELS des événements reçus, pas sur un champ que le serveur pourrait recopier.
    const ids = [...avecRef.messages, ...avecZ.messages].map((m) => String(m['id']));
    const orgs = await b.pool.query<{ o: string }>(
      'SELECT DISTINCT organisation_id AS o FROM evenements_sortants WHERE id = ANY($1::uuid[])',
      [ids],
    );
    expect(orgs.rows.map((x) => x.o)).toEqual([l.organisationId]);
    for (const m of [...avecRef.messages, ...avecZ.messages]) expect(m['organisationId']).toBe(l.organisationId);
    expect(avecZ.messages).toEqual([]);
    avecRef.ws.close();
    avecZ.ws.close();
  });

  it('API-06 : mise à niveau refusée sans jeton (401), sans portée (403), d’une origine étrangère (403), paramètre inconnu (400)', async () => {
    const sansPortee = await b.jetonDe(l, ['taches:lire']);
    const cas: [string | undefined, string, Record<string, string>, number, string][] = [
      [undefined, '', {}, 401, 'UNAUTHENTICATED'],
      [sansPortee, '', {}, 403, 'SCOPE_INSUFFICIENT'],
      [l.jeton, '', { origin: 'https://site-hostile.example' }, 403, 'ORIGIN_REFUSED'],
      [l.jeton, '?depuis=x&autre=1', {}, 400, 'FILTER_UNKNOWN'],
      [l.jeton, '?depuis=pas-un-id', {}, 400, 'VALIDATION_FAILED'],
    ];
    for (const [jeton, suffixe, entetes, statut, code] of cas)
      await expect(ouvrir(jeton, suffixe, entetes)).rejects.toMatchObject({ statut, corps: { code, status: statut } });
  });

  it('API-06 : le flux est en lecture seule ; un événement de la plateforme n’est jamais diffusé', async () => {
    const c = await ouvrir(l.jeton);
    const ferme = new Promise<number>((ok) => c.ws.once('close', ok));
    c.ws.send('bonjour');
    expect(await ferme).toBe(1003);
    const espion = b.valkey.duplicate();
    const vus: string[] = [];
    await espion.psubscribe(`${b.espace}:evenements:*`);
    espion.on('pmessage', (_m: string, canal: string) => vus.push(canal));
    await diffuser(b.valkey, {
      id: 'x',
      agregat: { type: 'noeud', id: 'y' },
      sequence: 1,
      type: 'noeud.approuve',
      donnees: {},
      organisationId: null,
      survenuLe: '',
    });
    await new Promise((r) => setTimeout(r, 200));
    expect(vus).toEqual([]);
    espion.disconnect();
  });

  it('API-06 : un client trop lent est déconnecté (1013) et reprend avec depuis', async () => {
    const lent = await banc({ politique, resoudre, config: { tamponTempsReel: 8 } });
    try {
      const ll = await lent.locataire();
      await lent.serveur.app.listen(0, '127.0.0.1');
      const adr = await lent.serveur.app.getUrl();
      const ws = new WebSocket(`${adr.replace('http', 'ws')}/api/v1/events`, {
        headers: { authorization: `Bearer ${ll.jeton}` },
      });
      await new Promise((ok) => ws.once('open', ok));
      const ferme = new Promise<number>((ok) => ws.once('close', ok));
      await transaction(lent.pool, async (c) => {
        const { creerJeton } = await import('../../apps/api/src/domaine/jetons-api.js');
        await creerJeton(
          c,
          { auteur: 'essai', correlation: 'x' },
          {
            organisationId: ll.organisationId,
            creePar: ll.utilisateurId,
            nom: 'evt',
            portees: ['taches:lire'],
            dureeJours: 1,
          },
        );
      });
      while ((await publier(lent.pool, (e) => diffuser(lent.valkey, e, lent.espace))) > 0);
      expect(await ferme).toBe(1013);
    } finally {
      await lent.fermer();
    }
  });
});
