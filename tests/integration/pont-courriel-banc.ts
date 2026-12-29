/**
 * Banc des essais du pont de courriel (D33, E-36) : FAUX RELAIS SMTP LOCAL (vrai protocole sur un vrai port, STARTTLS
 * avec un certificat éphémère produit par openssl pendant l'essai), faux PROXY DE SORTIE (tunnel HTTP CONNECT à liste
 * d'autorisation) et clés DKIM éphémères. Aucune clé ni secret dans le dépôt : tout naît dans un dossier temporaire
 * et disparaît à la fin (ENG-10). Rien de ce banc ne touche Internet.
 */
import { execFileSync } from 'node:child_process';
import { generateKeyPairSync, type KeyObject } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import tls from 'node:tls';

export interface MessageRecu {
  readonly de: string;
  readonly a: readonly string[];
  readonly data: string;
}

export interface FauxRelais {
  readonly port: number;
  readonly messages: MessageRecu[];
  readonly connexions: () => number;
  readonly ca: string;
  /** Étape → code de réponse forcé (ex. { data: 451 }) ; absent : 250. Modifiable pendant l'essai. */
  readonly forcer: Record<string, number>;
  fermer(): Promise<void>;
}

export function certificatEphemere(): { cle: string; certificat: string; nettoyer: () => void } {
  const d = mkdtempSync(join(tmpdir(), 'pont-tls-'));
  execFileSync(
    'openssl',
    [
      'req',
      '-x509',
      '-newkey',
      'rsa:2048',
      '-nodes',
      '-days',
      '1',
      '-subj',
      '/CN=relais.moa.test',
      '-addext',
      'subjectAltName=DNS:relais.moa.test',
      '-keyout',
      join(d, 'k.pem'),
      '-out',
      join(d, 'c.pem'),
    ],
    { stdio: 'ignore' },
  );
  return {
    cle: readFileSync(join(d, 'k.pem'), 'utf8'),
    certificat: readFileSync(join(d, 'c.pem'), 'utf8'),
    nettoyer: () => {
      rmSync(d, { recursive: true, force: true });
    },
  };
}

export async function fauxRelais(o: { starttls?: boolean } = {}): Promise<FauxRelais> {
  const cert = certificatEphemere();
  const messages: MessageRecu[] = [];
  const forcer: Record<string, number> = {};
  let nb = 0;
  const sockets = new Set<net.Socket>();
  const serveur = net.createServer((brut) => {
    nb++;
    sockets.add(brut);
    brut.on('close', () => sockets.delete(brut));
    let s: net.Socket = brut;
    let tampon = '';
    let de = '';
    let a: string[] = [];
    let data: string[] | null = null;
    let securise = o.starttls !== true;
    const dire = (t: string): void => void s.write(`${t}\r\n`);
    const traiter = (l: string): void => {
      if (data !== null) {
        if (l === '.') {
          const code = forcer['data'] ?? 250;
          if (code === 250) messages.push({ de, a, data: data.join('\r\n') });
          dire(code === 250 ? '250 2.0.0 accepté' : `${String(code)} refus de test`);
          data = null;
        } else data.push(l.startsWith('..') ? l.slice(1) : l);
        return;
      }
      const u = l.toUpperCase();
      if (u.startsWith('EHLO'))
        dire(securise ? '250-relais.moa.test\r\n250 8BITMIME' : '250-relais.moa.test\r\n250-STARTTLS\r\n250 8BITMIME');
      else if (u === 'STARTTLS') {
        dire('220 prêt');
        s.removeAllListeners('data');
        const t = new tls.TLSSocket(s, { isServer: true, key: cert.cle, cert: cert.certificat });
        s = t;
        securise = true;
        t.on('data', (d: Buffer) => {
          suite(d);
        });
      } else if (u.startsWith('MAIL FROM:')) {
        const c = forcer['mail'] ?? 250;
        de = l.slice(10).replace(/[<>]/g, '');
        a = [];
        dire(c === 250 ? '250 ok' : `${String(c)} refus de test`);
      } else if (u.startsWith('RCPT TO:')) {
        const c = forcer['rcpt'] ?? 250;
        if (c === 250) a.push(l.slice(8).replace(/[<>]/g, ''));
        dire(c === 250 ? '250 ok' : `${String(c)} refus de test`);
      } else if (u === 'DATA') {
        data = [];
        dire('354 envoyez');
      } else if (u === 'RSET') dire('250 ok');
      else if (u === 'QUIT') {
        dire('221 au revoir');
        s.end();
      } else dire('500 commande inconnue');
    };
    const suite = (d: Buffer): void => {
      tampon += d.toString('latin1');
      let i: number;
      while ((i = tampon.indexOf('\r\n')) >= 0) {
        const l = tampon.slice(0, i);
        tampon = tampon.slice(i + 2);
        traiter(l);
      }
    };
    brut.on('data', (d: Buffer) => {
      suite(d);
    });
    brut.on('error', () => undefined);
    dire('220 relais.moa.test prêt');
  });
  await new Promise<void>((ok) => serveur.listen(0, '127.0.0.1', ok));
  return {
    port: (serveur.address() as net.AddressInfo).port,
    messages,
    connexions: () => nb,
    ca: cert.certificat,
    forcer,
    fermer: () =>
      new Promise<void>((ok) => {
        serveur.close(() => {
          cert.nettoyer();
          ok();
        });
        for (const s of sockets) s.destroy();
      }),
  };
}

export interface FauxProxy {
  readonly port: number;
  /** Cibles demandées par CONNECT, dans l'ordre. */
  readonly connects: string[];
  fermer(): Promise<void>;
}

/** Tunnel CONNECT : seules les cibles de `autorisees` (hôte:port → port local réel) passent ; le reste : 403. */
export async function fauxProxy(autorisees: Record<string, number>): Promise<FauxProxy> {
  const connects: string[] = [];
  const sockets = new Set<net.Socket>();
  const serveur = net.createServer((c) => {
    sockets.add(c);
    c.on('close', () => sockets.delete(c));
    c.on('error', () => undefined);
    let tete = Buffer.alloc(0);
    const lire = (d: Buffer): void => {
      tete = Buffer.concat([tete, d]);
      const f = tete.indexOf('\r\n\r\n');
      if (f < 0) return;
      c.removeListener('data', lire);
      const cible = /^CONNECT (\S+) HTTP/.exec(tete.subarray(0, f).toString('latin1'))?.[1] ?? '';
      connects.push(cible);
      const local = autorisees[cible];
      if (local === undefined) {
        c.end('HTTP/1.1 403 Forbidden\r\n\r\n');
        return;
      }
      const u = net.connect(local, '127.0.0.1', () => {
        c.write('HTTP/1.1 200 Connection established\r\n\r\n');
        const reste = tete.subarray(f + 4);
        if (reste.length > 0) u.write(reste);
        c.pipe(u);
        u.pipe(c);
      });
      sockets.add(u);
      u.on('close', () => sockets.delete(u));
      u.on('error', () => c.destroy());
    };
    c.on('data', lire);
  });
  await new Promise<void>((ok) => serveur.listen(0, '127.0.0.1', ok));
  return {
    port: (serveur.address() as net.AddressInfo).port,
    connects,
    fermer: () =>
      new Promise<void>((ok) => {
        for (const s of sockets) s.destroy();
        serveur.close(() => {
          ok();
        });
      }),
  };
}

/** Clé DKIM RSA éphémère (jamais écrite dans le dépôt). */
export const cleDkimEphemere = (bits = 2048): { privee: KeyObject; publique: KeyObject } => {
  const k = generateKeyPairSync('rsa', { modulusLength: bits });
  return { privee: k.privateKey, publique: k.publicKey };
};

/** Fichier de clé privée dans un dossier temporaire (référence `SOUVERAIN_PONT_DKIM_CLE`). */
export function fichierCle(cle: KeyObject): { chemin: string; nettoyer: () => void } {
  const d = mkdtempSync(join(tmpdir(), 'pont-dkim-'));
  const chemin = join(d, 'dkim.pem');
  writeFileSync(chemin, cle.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 });
  return {
    chemin,
    nettoyer: () => {
      rmSync(d, { recursive: true, force: true });
    },
  };
}

/** Message interne typique, chargé d'en-têtes qui trahissent l'interne. */
export const messageInterne = (o: { de: string; a: string[]; objet?: string; extra?: string[] }): Buffer =>
  Buffer.from(
    [
      'Received: from poste.interne.local (10.0.0.12) by mx.interne.local with ESMTPS; Mon, 28 Dec 2026 10:00:00 +0000',
      'X-Originating-IP: [10.0.0.12]',
      'X-Mailer: Webmail interne 1.0',
      'User-Agent: Client interne',
      'Return-Path: <' + o.de + '>',
      'Sender: ' + o.de,
      'Bcc: caché@exemple.test',
      'X-Souverain-Origin: usurpé',
      'DKIM-Signature: v=1; a=rsa-sha256; d=interne.local; s=x; b=AAAA',
      'Message-ID: <abc123@mx.interne.local>',
      `From: "Awa Diop" <${o.de}>`,
      `To: ${o.a.join(', ')}`,
      `Subject: ${o.objet ?? 'Bonjour'}`,
      'Date: Mon, 28 Dec 2026 10:00:00 +0000',
      'MIME-Version: 1.0',
      'Content-Type: text/plain; charset=utf-8',
      ...(o.extra ?? []),
      '',
      'Corps du message.',
      'Deuxième ligne.',
      '',
    ].join('\r\n'),
    'latin1',
  );
