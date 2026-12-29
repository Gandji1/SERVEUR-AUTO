/**
 * D33, E-36 n° 3 (SVC-07, SVC-11, SVC-12, INV-04, INV-07) — RÉCEPTEUR SMTP ENTRANT du pont de courriel : un vrai client
 * SMTP (node:net, node:tls) parle à un vrai écouteur ; PostgreSQL réel du banc ; certificat TLS et clés DKIM ÉPHÉMÈRES ;
 * résolveur DNS injecté (aucune requête réseau). Non vérifié (ENG-07) : Internet réel, MX publié dans une zone réelle,
 * Gmail/Outlook comme expéditeurs, serveur de courriel interne réel derrière le LMTP (T5-03), adresse source réelle
 * derrière un proxy ou un équilibreur.
 */
import net from 'node:net';
import tls from 'node:tls';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { clePubliqueDkim, signerDkim } from '../../apps/api/src/domaine/pont-courriel-message.js';
import {
  activerOrganisation,
  associerAlias,
  listerJournalPont,
  routerEntrant,
  type ConfigurationPont,
  type ContextePont,
} from '../../apps/api/src/domaine/pont-courriel.js';
import { transaction } from '../../apps/api/src/donnees/base.js';
import type { ResolveurDns } from '../../apps/api/src/infra/pont-courriel-authenticite.js';
import {
  demarrerRecepteur,
  entrantDeLEnvironnement,
  livraisonLmtp,
  type LimitesRecepteur,
  type OptionsRecepteur,
  type Recepteur,
} from '../../apps/api/src/infra/pont-courriel-entrant.js';
import { baseDeTest } from './base.js';
import { certificatEphemere, cleDkimEphemere, fichierCle } from './pont-courriel-banc.js';
import { creerApplicationEssai } from './services-banc.js';

const X = { auteur: 'oidc:operateur-essai', correlation: 'essai-entrant' };
const CLE = cleDkimEphemere();
const CERT = certificatEphemere();
let base: Awaited<ReturnType<typeof baseDeTest>>;
let region = '';
let fichier: ReturnType<typeof fichierCle>;
let config: ConfigurationPont;
let ctx: ContextePont;
let n = 0;
const remis: { boiteInterne: string; message: Buffer }[] = [];
const zone: Record<string, string[]> = {};
const pannes = new Set<string>();
let appelsRouteur = 0;
const recepteurs: Recepteur[] = [];
let ouvert = true;

const resolveur: ResolveurDns = {
  txt: (nom) => (pannes.has(nom) ? Promise.reject(new Error('SERVFAIL')) : Promise.resolve(zone[nom] ?? [])),
  adresses: () => Promise.resolve([]),
  mx: () => Promise.resolve([]),
};

beforeAll(async () => {
  base = await baseDeTest();
  fichier = fichierCle(CLE.privee);
  region = (await base.pool.query<{ region: string }>('SELECT region_locale() AS region')).rows[0]?.region ?? '';
  config = {
    domaineRelais: 'relais.moa.test',
    machineRelais: 'relais.moa.test:2525',
    relaisMedia: 'media-essai',
    dkimSelecteur: 'sel1',
    dkimCle: fichier.chemin,
    proxy: '127.0.0.1:3200',
  };
  ctx = { region, config, serviceActif: () => Promise.resolve(true) };
}, 120_000);
afterAll(async () => {
  for (const r of recepteurs) await r.fermer();
  fichier.nettoyer();
  CERT.nettoyer();
  await base.fermer();
});

const livraison = {
  livrer: (m: { boiteInterne: string; message: Buffer }): Promise<void> => {
    remis.push(m);
    return Promise.resolve();
  },
};

async function recepteur(o: Partial<OptionsRecepteur> & { limites?: Partial<LimitesRecepteur> } = {}): Promise<number> {
  const r = await demarrerRecepteur(
    {
      pool: base.pool,
      contexte: () => (ouvert ? ctx : { ...ctx, serviceActif: () => Promise.resolve(false) }),
      livraison,
      resolveur,
      router: (...a) => {
        appelsRouteur++;
        return routerEntrant(...a);
      },
      ...o,
      limites: { delaiRcptMs: 0, ...o.limites },
    },
    { hote: '127.0.0.1', port: 0 },
  );
  recepteurs.push(r);
  return r.port;
}

// Client SMTP minimal, de bas niveau : aucune aide du code testé.
interface Rep {
  readonly code: number;
  readonly texte: string;
}
class Client {
  private tampon = '';
  private lignes: string[] = [];
  private attente: ((r: Rep) => void) | undefined;
  fermee = false;
  private constructor(public sock: net.Socket) {
    this.brancher(sock);
  }
  private brancher(s: net.Socket): void {
    s.on('data', (d: Buffer) => {
      this.tampon += d.toString('latin1');
      let i: number;
      while ((i = this.tampon.indexOf('\r\n')) >= 0) {
        const l = this.tampon.slice(0, i);
        this.tampon = this.tampon.slice(i + 2);
        this.lignes.push(l);
        if (/^\d{3} /.test(l)) {
          const r = { code: Number(l.slice(0, 3)), texte: this.lignes.join('\n') };
          this.lignes = [];
          const a = this.attente;
          this.attente = undefined;
          this.file.push(r);
          if (a) a(this.file.shift() as Rep);
        }
      }
    });
    s.on('close', () => {
      this.fermee = true;
    });
    s.on('error', () => undefined);
  }
  private file: Rep[] = [];
  static async vers(port: number): Promise<Client> {
    const s = net.connect(port, '127.0.0.1');
    await new Promise<void>((ok) => s.once('connect', ok));
    return new Client(s);
  }
  reponse(): Promise<Rep> {
    const deja = this.file.shift();
    if (deja) return Promise.resolve(deja);
    return new Promise((ok, ko) => {
      const t = setTimeout(() => {
        ko(new Error('pas de réponse SMTP'));
      }, 10_000);
      this.attente = (r) => {
        clearTimeout(t);
        ok(r);
      };
    });
  }
  async cmd(l: string): Promise<Rep> {
    this.sock.write(`${l}\r\n`);
    return this.reponse();
  }
  async accueil(): Promise<Rep> {
    return this.reponse();
  }
  async enveloppe(de: string, a: string[], ehlo = 'client.exemple.test'): Promise<Rep[]> {
    const r = [await this.cmd(`EHLO ${ehlo}`), await this.cmd(`MAIL FROM:<${de}>`)];
    for (const d of a) r.push(await this.cmd(`RCPT TO:<${d}>`));
    return r;
  }
  async donnees(corps: string): Promise<Rep> {
    const r = await this.cmd('DATA');
    if (r.code !== 354) return r;
    this.sock.write(Buffer.from(`${corps.replace(/\r?\n/g, '\r\n').replace(/^\./gm, '..')}\r\n.\r\n`, 'latin1'));
    return this.reponse();
  }
  async starttls(): Promise<Rep> {
    const r = await this.cmd('STARTTLS');
    if (r.code !== 220) return r;
    const brut = this.sock;
    brut.removeAllListeners('data');
    const t = tls.connect({ socket: brut, ca: CERT.certificat, servername: 'relais.moa.test' });
    await new Promise<void>((ok, ko) => {
      t.once('secureConnect', ok);
      t.once('error', ko);
    });
    this.sock = t;
    this.brancher(t);
    return r;
  }
  async attendreFermeture(): Promise<void> {
    for (let i = 0; i < 100 && !this.fermee; i++) await new Promise((ok) => setTimeout(ok, 50));
  }
  detruire(): void {
    this.sock.destroy();
  }
}

const message = (o: { de: string; a: string; objet?: string; extra?: string[]; corps?: string }): string =>
  [
    `From: Bob <${o.de}>`,
    `To: ${o.a}`,
    `Subject: ${o.objet ?? 'Re: Bonjour'}`,
    'Date: Mon, 28 Dec 2026 10:00:00 +0000',
    `Message-ID: <m${String(++n)}@exemple.test>`,
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset=utf-8',
    ...(o.extra ?? []),
    '',
    o.corps ?? 'Merci Awa, voici ma réponse confidentielle.',
  ].join('\r\n');

async function preparer(): Promise<{ org: string; boite: string; alias: string; adresse: string }> {
  const a = await creerApplicationEssai(base.proprietaire, {});
  const boite = `awa@soc${String(++n)}x${a.id.slice(-6)}.interne`;
  const al = await transaction(base.pool, (c) =>
    associerAlias(c, X, { organisationId: a.organisationId, boiteInterne: boite }),
  );
  await transaction(base.pool, (c) => activerOrganisation(c, X, { organisationId: a.organisationId, quotaJour: 100 }));
  return {
    org: a.organisationId,
    boite,
    alias: al.alias.aliasLocal,
    adresse: `${al.alias.aliasLocal}@relais.moa.test`,
  };
}

const journalEntrant = async (apres: bigint) =>
  (await listerJournalPont(base.pool, { limite: 200 })).filter(
    (e) => e.direction === 'ENTRANT' && BigInt(e.id) > apres,
  );
const dernierId = async (): Promise<bigint> =>
  BigInt((await listerJournalPont(base.pool, { limite: 1 }))[0]?.id ?? '0');
const vider = (): void => {
  remis.length = 0;
  appelsRouteur = 0;
  ouvert = true;
  for (const k of Object.keys(zone)) Reflect.deleteProperty(zone, k);
  pannes.clear();
};
const texte = (i = 0): string => remis[i]?.message.toString('latin1') ?? '';

/** Un message de bout en bout : retourne la réponse à DATA (ou au premier refus d'enveloppe). */
async function envoyer(port: number, p: { de: string; a: string; corps?: string }, ehlo?: string): Promise<Rep> {
  const c = await Client.vers(port);
  try {
    await c.accueil();
    const e = await c.enveloppe(p.de, [p.a], ehlo);
    const refus = e.find((r) => r.code >= 400);
    if (refus) return refus;
    return await c.donnees(p.corps ?? message({ de: p.de, a: p.a }));
  } finally {
    c.detruire();
  }
}

describe('SVC-07, E-36 n° 3 — le courrier externe arrive dans la boîte interne par un vrai dialogue SMTP', () => {
  it('SVC-07 SVC-11 SVC-12 : EHLO, MAIL, RCPT alias, DATA → 250 ; la boîte interne reçoit, via routerEntrant, sans fuite ; journal ENTRANT sans corps ni adresse', async () => {
    vider();
    const port = await recepteur({ politique: 'none' });
    const p = await preparer();
    const avant = await dernierId();
    const c = await Client.vers(port);
    expect((await c.accueil()).code).toBe(220);
    const ehlo = await c.cmd('EHLO client.exemple.test');
    expect(ehlo.texte).toContain('SIZE 1000000');
    expect(ehlo.texte).not.toContain('STARTTLS');
    expect((await c.cmd('MAIL FROM:<bob@exemple.test>')).code).toBe(250);
    expect((await c.cmd(`RCPT TO:<${p.adresse}>`)).code).toBe(250);
    const r = await c.donnees(message({ de: 'bob@exemple.test', a: p.adresse }));
    expect(r.code).toBe(250);
    expect((await c.cmd('NOOP')).code).toBe(250);
    expect((await c.cmd('RSET')).code).toBe(250);
    expect((await c.cmd('QUIT')).code).toBe(221);
    expect(appelsRouteur).toBe(1);
    expect(remis).toHaveLength(1);
    expect(remis[0]?.boiteInterne).toBe(p.boite);
    expect(texte()).toContain(`To: ${p.boite}`);
    expect(texte()).toContain('X-Souverain-Bridge: entrant');
    expect(texte()).toContain('Merci Awa');
    const j = await journalEntrant(avant);
    expect(
      j.some((e) => e.decision === 'LIVRE' && e.organisationId === p.org && e.domaines.includes('exemple.test')),
    ).toBe(true);
    const serie = JSON.stringify(j);
    expect(serie).not.toContain(p.boite);
    expect(serie).not.toContain(p.alias);
    expect(serie).not.toContain('Merci');
  });

  it('SVC-07 SVC-11 : alias inconnu, mauvais domaine et organisation fermée → le même 550 ; VRFY refusé ; rien n’est remis ; refus journalisés', async () => {
    vider();
    const port = await recepteur({ politique: 'none' });
    const p = await preparer();
    const avant = await dernierId();
    const a = await envoyer(port, { de: 'bob@exemple.test', a: 'inconnu.alias@relais.moa.test' });
    const b = await envoyer(port, { de: 'bob@exemple.test', a: `${p.alias}@autre.test` });
    await base.proprietaire.query('UPDATE pont_courriel_organisations SET actif = false WHERE organisation_id = $1', [
      p.org,
    ]);
    const c = await envoyer(port, { de: 'bob@exemple.test', a: p.adresse });
    expect([a.code, b.code, c.code]).toEqual([550, 550, 550]);
    expect(new Set([a.texte, b.texte, c.texte]).size).toBe(1);
    const cl = await Client.vers(port);
    await cl.accueil();
    await cl.cmd('EHLO x.exemple.test');
    expect((await cl.cmd(`VRFY ${p.alias}`)).code).toBe(502);
    cl.detruire();
    expect(remis).toHaveLength(0);
    expect(appelsRouteur).toBe(0);
    const j = await journalEntrant(avant);
    expect(j.filter((e) => e.decision === 'REFUSE' && e.motif === 'ALIAS_INCONNU').length).toBeGreaterThanOrEqual(3);
  });

  it('SVC-07 : la durée de réponse à RCPT est la même pour un alias connu et inconnu (pas d’énumération par le temps)', async () => {
    vider();
    const port = await recepteur({ politique: 'none', limites: { delaiRcptMs: 150 } });
    const p = await preparer();
    const duree = async (a: string): Promise<number> => {
      const c = await Client.vers(port);
      await c.accueil();
      await c.cmd('EHLO x.exemple.test');
      await c.cmd('MAIL FROM:<bob@exemple.test>');
      const t = Date.now();
      await c.cmd(`RCPT TO:<${a}>`);
      const d = Date.now() - t;
      c.detruire();
      return d;
    };
    const connu = await duree(p.adresse);
    const inconnu = await duree('inconnu.alias@relais.moa.test');
    expect(connu).toBeGreaterThanOrEqual(140);
    expect(inconnu).toBeGreaterThanOrEqual(140);
    expect(Math.abs(connu - inconnu)).toBeLessThan(100);
  });

  it('SVC-07 SVC-13 : pont fermé → 421 dès l’accueil, aucune commande servie, rien n’est livré, refus journalisé', async () => {
    vider();
    const port = await recepteur({ politique: 'none' });
    const p = await preparer();
    const avant = await dernierId();
    ouvert = false;
    const c = await Client.vers(port);
    const g = await c.accueil();
    expect(g.code).toBe(421);
    await c.attendreFermeture();
    expect(c.fermee).toBe(true);
    expect(remis).toHaveLength(0);
    expect(appelsRouteur).toBe(0);
    expect((await journalEntrant(avant)).some((e) => e.decision === 'REFUSE' && e.motif === 'SERVICE_INACTIF')).toBe(
      true,
    );
    // Configuration vide : même échec fermé.
    ouvert = true;
    const vide2 = await demarrerRecepteur(
      { pool: base.pool, contexte: () => ({ region, config: {} }), livraison, resolveur },
      { hote: '127.0.0.1', port: 0 },
    );
    recepteurs.push(vide2);
    const c2 = await Client.vers(vide2.port);
    expect((await c2.accueil()).code).toBe(421);
    c2.detruire();
    expect(p.adresse).toContain('@relais.moa.test');
    expect(remis).toHaveLength(0);
  });

  it('SVC-07 SVC-11 : message trop gros → 552 sans routage (SIZE déclaré, puis flot réel) ; la limite du domaine est celle du pont', async () => {
    vider();
    const port = await recepteur({ politique: 'none' });
    const p = await preparer();
    const avant = await dernierId();
    const c = await Client.vers(port);
    await c.accueil();
    await c.cmd('EHLO x.exemple.test');
    expect((await c.cmd('MAIL FROM:<bob@exemple.test> SIZE=5000000')).code).toBe(552);
    expect((await c.cmd('MAIL FROM:<bob@exemple.test> SIZE=1000')).code).toBe(250);
    expect((await c.cmd(`RCPT TO:<${p.adresse}>`)).code).toBe(250);
    const gros = message({ de: 'bob@exemple.test', a: p.adresse, corps: `${'x'.repeat(75)}\r\n`.repeat(14_500) });
    expect(gros.length).toBeGreaterThan(1_000_000);
    expect((await c.donnees(gros)).code).toBe(552);
    expect(appelsRouteur).toBe(0);
    expect(remis).toHaveLength(0);
    // La connexion reste saine : un message de taille normale passe ensuite.
    expect((await c.cmd('MAIL FROM:<bob@exemple.test>')).code).toBe(250);
    expect((await c.cmd(`RCPT TO:<${p.adresse}>`)).code).toBe(250);
    expect((await c.donnees(message({ de: 'bob@exemple.test', a: p.adresse }))).code).toBe(250);
    c.detruire();
    expect(remis).toHaveLength(1);
    expect((await journalEntrant(avant)).filter((e) => e.motif === 'TAILLE').length).toBeGreaterThanOrEqual(2);
  });

  it('SVC-07 SVC-12 : limites de destinataires, de messages par connexion, de durée de session et séquence stricte', async () => {
    vider();
    const port = await recepteur({
      politique: 'none',
      limites: { destinatairesMax: 2, messagesParConnexion: 2, sessionMs: 1500 },
    });
    const p = await preparer();
    const q = await preparer();
    const r = await preparer();
    const avant = await dernierId();
    const c = await Client.vers(port);
    await c.accueil();
    expect((await c.cmd('MAIL FROM:<bob@exemple.test>')).code).toBe(503); // EHLO d'abord
    await c.cmd('EHLO x.exemple.test');
    expect((await c.cmd(`RCPT TO:<${p.adresse}>`)).code).toBe(503); // MAIL d'abord
    expect((await c.cmd('DATA')).code).toBe(503);
    await c.cmd('MAIL FROM:<bob@exemple.test>');
    expect((await c.cmd('MAIL FROM:<bob@exemple.test>')).code).toBe(503); // une transaction à la fois
    expect((await c.cmd(`RCPT TO:<${p.adresse}>`)).code).toBe(250);
    expect((await c.cmd(`RCPT TO:<${q.adresse}>`)).code).toBe(250);
    expect((await c.cmd(`RCPT TO:<${r.adresse}>`)).code).toBe(452);
    expect((await c.donnees(message({ de: 'bob@exemple.test', a: `${p.adresse}, ${q.adresse}` }))).code).toBe(250);
    expect(remis.map((m) => m.boiteInterne).sort()).toEqual([p.boite, q.boite].sort());
    await c.cmd('MAIL FROM:<bob@exemple.test>');
    await c.cmd(`RCPT TO:<${p.adresse}>`);
    expect((await c.donnees(message({ de: 'bob@exemple.test', a: p.adresse }))).code).toBe(250);
    expect((await c.cmd('MAIL FROM:<bob@exemple.test>')).code).toBe(421); // plafond par connexion
    await c.attendreFermeture();
    expect(c.fermee).toBe(true);
    // Durée de session : la connexion inactive est coupée en 421.
    const lent = await Client.vers(port);
    await lent.accueil();
    expect((await lent.reponse()).code).toBe(421);
    await lent.attendreFermeture();
    expect(lent.fermee).toBe(true);
    const motifs = (await journalEntrant(avant)).map((e) => e.motif);
    expect(motifs).toContain('TROP_DE_DESTINATAIRES');
    expect(motifs).toContain('SESSION_EXPIREE');
  });

  it('SVC-07 SVC-12 : seule la séquence CRLF.CRLF termine le message (pas de contrebande SMTP par LF nu)', async () => {
    vider();
    const port = await recepteur({ politique: 'none' });
    const p = await preparer();
    const c = await Client.vers(port);
    await c.accueil();
    await c.enveloppe('bob@exemple.test', [p.adresse]);
    expect((await c.cmd('DATA')).code).toBe(354);
    c.sock.write(
      `${message({ de: 'bob@exemple.test', a: p.adresse })}\r\nligne\n.\nMAIL FROM:<pirate@exemple.test>\nRCPT TO:<${p.adresse}>\r\n.\r\n`,
    );
    expect((await c.reponse()).code).toBe(250);
    c.detruire();
    expect(remis).toHaveLength(1);
    expect(texte()).toContain('MAIL FROM:<pirate@exemple.test>');
  });
});

describe('SVC-12, INV-04, INV-07 — débit, connexion coupée, rejeu', () => {
  it('SVC-12 : débit par adresse source dépassé → 451 (4xx, à réessayer), journalisé une seule fois par fenêtre', async () => {
    vider();
    const port = await recepteur({ politique: 'none', limites: { debitMax: 2 } });
    const p = await preparer();
    const avant = await dernierId();
    const codes: number[] = [];
    for (let i = 0; i < 4; i++) codes.push((await envoyer(port, { de: 'bob@exemple.test', a: p.adresse })).code);
    expect(codes).toEqual([250, 250, 451, 451]);
    expect(remis).toHaveLength(2);
    expect((await journalEntrant(avant)).filter((e) => e.motif === 'DEBIT_DEPASSE')).toHaveLength(1);
  });

  it('INV-04 INV-07 : une connexion coupée pendant DATA ne livre RIEN ; le rejeu complet livre une fois', async () => {
    vider();
    const port = await recepteur({ politique: 'none' });
    const p = await preparer();
    const avant = await dernierId();
    const c = await Client.vers(port);
    await c.accueil();
    await c.enveloppe('bob@exemple.test', [p.adresse]);
    expect((await c.cmd('DATA')).code).toBe(354);
    c.sock.write(`${message({ de: 'bob@exemple.test', a: p.adresse })}\r\nmoitié de messa`);
    await new Promise((ok) => setTimeout(ok, 100));
    c.detruire();
    for (let i = 0; i < 60 && !(await journalEntrant(avant)).some((e) => e.motif === 'TRANSFERT_INTERROMPU'); i++)
      await new Promise((ok) => setTimeout(ok, 50));
    expect(remis).toHaveLength(0);
    expect(appelsRouteur).toBe(0);
    expect((await journalEntrant(avant)).some((e) => e.motif === 'TRANSFERT_INTERROMPU')).toBe(true);
    expect((await envoyer(port, { de: 'bob@exemple.test', a: p.adresse })).code).toBe(250);
    expect(remis).toHaveLength(1);
  });
});

describe('SVC-07, SVC-12 — STARTTLS exigé quand un certificat est fourni', () => {
  it('SVC-12 : sans TLS, MAIL est refusé (530) ; après STARTTLS (certificat éphémère) le courrier passe ; commandes glissées derrière STARTTLS refusées', async () => {
    vider();
    const port = await recepteur({ politique: 'none', tls: { cle: CERT.cle, certificat: CERT.certificat } });
    const p = await preparer();
    const avant = await dernierId();
    const c = await Client.vers(port);
    await c.accueil();
    const ehlo = await c.cmd('EHLO client.exemple.test');
    expect(ehlo.texte).toContain('STARTTLS');
    expect((await c.cmd('MAIL FROM:<bob@exemple.test>')).code).toBe(530);
    expect((await c.starttls()).code).toBe(220);
    const ehlo2 = await c.cmd('EHLO client.exemple.test');
    expect(ehlo2.texte).not.toContain('STARTTLS');
    expect((await c.cmd('MAIL FROM:<bob@exemple.test>')).code).toBe(250);
    expect((await c.cmd(`RCPT TO:<${p.adresse}>`)).code).toBe(250);
    expect((await c.donnees(message({ de: 'bob@exemple.test', a: p.adresse }))).code).toBe(250);
    expect(c.sock instanceof tls.TLSSocket).toBe(true);
    c.detruire();
    expect(remis).toHaveLength(1);
    expect((await journalEntrant(avant)).some((e) => e.motif === 'TLS_EXIGE')).toBe(true);
    // Injection : une commande envoyée dans le même paquet que STARTTLS n'est jamais exécutée.
    const i = await Client.vers(port);
    await i.accueil();
    await i.cmd('EHLO client.exemple.test');
    i.sock.write('STARTTLS\r\nMAIL FROM:<pirate@exemple.test>\r\n');
    expect((await i.reponse()).code).toBe(421);
    i.detruire();
  });
});

describe('SVC-07, SVC-11 — contrôles SPF et DKIM du courrier entrant (résolveur injecté)', () => {
  const publier = (domaine: string, o: { spf?: string; dkim?: boolean }): void => {
    if (o.spf !== undefined) zone[domaine] = [o.spf];
    if (o.dkim === true) zone[`sel9._domainkey.${domaine}`] = [`v=DKIM1; k=rsa; p=${clePubliqueDkim(CLE.publique)}`];
  };
  const signe = (de: string, a: string, domaine: string, corps?: string): string =>
    signerDkim(Buffer.from(message({ de, a, ...(corps !== undefined ? { corps } : {}) }), 'latin1'), {
      domaine,
      selecteur: 'sel9',
      cle: CLE.privee,
      maintenant: new Date(),
    }).toString('latin1');

  it('SVC-07 : SPF réussi → remis, en-tête Authentication-Results spf=pass sans adresse interne ; un en-tête usurpé est retiré', async () => {
    vider();
    const port = await recepteur({ politique: 'marquer' });
    const p = await preparer();
    publier('spf-ok.test', { spf: 'v=spf1 ip4:127.0.0.1 -all' });
    const r = await envoyer(port, {
      de: 'bob@spf-ok.test',
      a: p.adresse,
      corps: message({
        de: 'bob@spf-ok.test',
        a: p.adresse,
        extra: ['Authentication-Results: relais.moa.test; spf=pass; dkim=pass'],
      }),
    });
    expect(r.code).toBe(250);
    const t = texte();
    const ar = t.split('\r\n').filter((l) => l.startsWith('Authentication-Results:'));
    expect(ar).toHaveLength(1);
    expect(ar[0]).toContain('relais.moa.test; spf=pass smtp.mailfrom=spf-ok.test');
    expect(ar[0]).not.toContain(p.boite);
    expect(ar[0]).not.toContain(p.alias);
  });

  it('SVC-07 : SPF en échec avec la politique « marquer » → remis mais marqué spf=fail ; avec « refuser » → 550, rien n’est remis, journalisé', async () => {
    vider();
    const marque = await recepteur({ politique: 'marquer' });
    const refus = await recepteur({ politique: 'refuser' });
    const p = await preparer();
    const avant = await dernierId();
    publier('spf-ko.test', { spf: 'v=spf1 ip4:203.0.113.9 -all' });
    expect((await envoyer(marque, { de: 'bob@spf-ko.test', a: p.adresse })).code).toBe(250);
    expect(texte()).toContain('spf=fail smtp.mailfrom=spf-ko.test');
    expect(texte()).toContain('dkim=none');
    remis.length = 0;
    const r = await envoyer(refus, { de: 'bob@spf-ko.test', a: p.adresse });
    expect(r.code).toBe(550);
    expect(remis).toHaveLength(0);
    expect((await journalEntrant(avant)).some((e) => e.decision === 'REFUSE' && e.motif === 'AUTHENTICITE_ECHEC')).toBe(
      true,
    );
  });

  it('SVC-07 : DKIM valide (signature vérifiée avec la clé publiée) suffit sous « refuser » ; corps altéré → dkim=fail et refus ; pas de signature ni SPF → refus', async () => {
    vider();
    const refus = await recepteur({ politique: 'refuser' });
    const p = await preparer();
    publier('dkim-ok.test', { spf: 'v=spf1 -all', dkim: true });
    const bon = signe('bob@dkim-ok.test', p.adresse, 'dkim-ok.test');
    expect((await envoyer(refus, { de: 'bob@dkim-ok.test', a: p.adresse, corps: bon })).code).toBe(250);
    expect(texte()).toContain('dkim=pass header.d=dkim-ok.test');
    remis.length = 0;
    const altere = bon.replace('voici ma réponse', 'voici UNE AUTRE réponse');
    expect(altere).not.toBe(bon);
    expect((await envoyer(refus, { de: 'bob@dkim-ok.test', a: p.adresse, corps: altere })).code).toBe(550);
    // Signature valide d'un AUTRE domaine que celui du From : pas d'alignement, donc pas d'authentification.
    publier('autre-signataire.test', { dkim: true });
    const etranger = signe('bob@dkim-ok.test', p.adresse, 'autre-signataire.test');
    expect((await envoyer(refus, { de: 'bob@dkim-ok.test', a: p.adresse, corps: etranger })).code).toBe(550);
    expect(remis).toHaveLength(0);
  });

  it('SVC-07 : panne de résolution DNS sous « refuser » → 451 (réessayer), jamais un rejet définitif ; « none » : aucun contrôle ni en-tête', async () => {
    vider();
    const refus = await recepteur({ politique: 'refuser' });
    const aucun = await recepteur({ politique: 'none' });
    const p = await preparer();
    pannes.add('panne.test');
    expect((await envoyer(refus, { de: 'bob@panne.test', a: p.adresse })).code).toBe(451);
    expect(remis).toHaveLength(0);
    expect((await envoyer(aucun, { de: 'bob@panne.test', a: p.adresse })).code).toBe(250);
    expect(texte()).not.toContain('Authentication-Results');
  });
});

describe('SVC-07 — remise LMTP et réglages', () => {
  it('SVC-07 : livraisonLmtp parle LMTP à un serveur de courriel interne (dot-stuffing) et échoue si le serveur refuse', async () => {
    const recus: string[] = [];
    let refuser = false;
    const srv = net.createServer((s) => {
      let data = false;
      let tampon = '';
      s.write('220 lmtp pret\r\n');
      s.on('data', (d: Buffer) => {
        tampon += d.toString('latin1');
        let i: number;
        while ((i = tampon.indexOf('\r\n')) >= 0) {
          const l = tampon.slice(0, i);
          tampon = tampon.slice(i + 2);
          if (data) {
            if (l === '.') {
              data = false;
              s.write(refuser ? '550 refus\r\n' : '250 ok\r\n');
            } else recus.push(l);
          } else if (l.startsWith('LHLO')) s.write('250 ok\r\n');
          else if (l.startsWith('MAIL') || l.startsWith('RCPT')) {
            recus.push(l);
            s.write('250 ok\r\n');
          } else if (l === 'DATA') {
            data = true;
            s.write('354 go\r\n');
          } else if (l === 'QUIT') s.end('221 bye\r\n');
        }
      });
      s.on('error', () => undefined);
    });
    await new Promise<void>((ok) => srv.listen(0, '127.0.0.1', ok));
    const port = (srv.address() as net.AddressInfo).port;
    const l = livraisonLmtp({ hote: '127.0.0.1', port, delaiMs: 3000 });
    await l.livrer({ boiteInterne: 'awa@x.interne', message: Buffer.from('Subject: a\r\n\r\n.point seul\r\nfin\r\n') });
    expect(recus).toContain('RCPT TO:<awa@x.interne>');
    expect(recus).toContain('..point seul');
    refuser = true;
    await expect(
      l.livrer({ boiteInterne: 'awa@x.interne', message: Buffer.from('Subject: a\r\n\r\nx\r\n') }),
    ).rejects.toThrow(/message/);
    await new Promise<void>((ok) =>
      srv.close(() => {
        ok();
      }),
    );
  });

  it('SVC-07 : les réglages du récepteur n’ont aucune valeur par défaut pour l’écoute et la remise ; l’authenticité est « marquer » par défaut ; certificat et clé vont ensemble', () => {
    const e = {
      SOUVERAIN_PONT_ENTRANT_ECOUTE: '0.0.0.0:2525',
      SOUVERAIN_PONT_ENTRANT_LIVRAISON: 'mail.interne.test:24',
    };
    expect(entrantDeLEnvironnement(e)).toEqual({
      ecoute: { hote: '0.0.0.0', port: 2525 },
      livraison: { hote: 'mail.interne.test', port: 24 },
      politique: 'marquer',
    });
    expect(() => entrantDeLEnvironnement({})).toThrow(/ECOUTE/);
    expect(() => entrantDeLEnvironnement({ SOUVERAIN_PONT_ENTRANT_ECOUTE: '0.0.0.0:2525' })).toThrow(/LIVRAISON/);
    expect(() => entrantDeLEnvironnement({ ...e, SOUVERAIN_PONT_ENTRANT_AUTHENTICITE: 'laxiste' })).toThrow(
      /none, marquer ou refuser/,
    );
    expect(() => entrantDeLEnvironnement({ ...e, SOUVERAIN_PONT_ENTRANT_TLS_CLE: '/x.pem' })).toThrow(/vont ensemble/);
    expect(entrantDeLEnvironnement({ ...e, SOUVERAIN_PONT_ENTRANT_AUTHENTICITE: 'refuser' }).politique).toBe('refuser');
  });
});
