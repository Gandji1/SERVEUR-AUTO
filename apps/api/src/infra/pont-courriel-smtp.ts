import net from 'node:net';
import tls from 'node:tls';
import type { IssueRelais, PorteRelais } from '../domaine/pont-courriel.js';

/**
 * D33, E-36 n° 4 et 8 — client SMTP du pont : envoie un courriel à la MACHINE DU MOA (le relais) en passant par le proxy de
 * sortie (SVC-11) par un tunnel HTTP CONNECT. Il n'ouvre JAMAIS de connexion directe : sans proxy joignable, l'envoi
 * échoue (temporaire) et le message reste en file. Le chiffrement est exigé (STARTTLS ou TLS implicite) ; le mode
 * `aucun` n'existe que pour le faux relais local des essais et n'est pas atteignable par l'environnement.
 * Aucun composant n'est choisi : tout serveur SMTP qui parle le protocole standard convient.
 */
export interface OptionsRelaisSmtp {
  readonly hote: string;
  readonly port: number;
  readonly proxy: { readonly hote: string; readonly port: number };
  readonly tls: 'starttls' | 'implicite' | 'aucun';
  readonly ca?: string;
  readonly identifiants?: { readonly utilisateur: string; readonly secret: string };
  /** Nom annoncé dans EHLO (le domaine du relais). */
  readonly nomLocal: string;
  readonly delaiMs?: number;
}

interface Reponse {
  readonly code: number;
  readonly texte: string;
}

class Dialogue {
  private tampon = '';
  private attente: (() => void) | undefined;
  private erreur: Error | undefined;
  constructor(
    readonly socket: net.Socket,
    private readonly delaiMs: number,
  ) {
    socket.on('data', (d: Buffer) => {
      this.tampon += d.toString('latin1');
      this.attente?.();
    });
    const fin = (e: Error): void => {
      this.erreur = e;
      this.attente?.();
    };
    socket.on('error', fin);
    socket.on('close', () => {
      fin(new Error('connexion fermée'));
    });
  }

  detacher(): void {
    this.socket.removeAllListeners('data');
  }

  async reponse(): Promise<Reponse> {
    const fin = Date.now() + this.delaiMs;
    for (;;) {
      const lignes = this.tampon.split('\r\n');
      const i = lignes.findIndex((l) => /^\d{3} /.test(l));
      if (i >= 0) {
        const prises = lignes.slice(0, i + 1);
        this.tampon = lignes.slice(i + 1).join('\r\n');
        return { code: Number((prises[i] as string).slice(0, 3)), texte: prises.join('\n') };
      }
      if (this.erreur !== undefined) throw this.erreur;
      const reste = fin - Date.now();
      if (reste <= 0) throw new Error('délai du relais dépassé');
      await new Promise<void>((ok) => {
        const t = setTimeout(ok, reste);
        this.attente = () => {
          clearTimeout(t);
          ok();
        };
      });
      this.attente = undefined;
    }
  }

  async commande(l: string): Promise<Reponse> {
    this.socket.write(`${l}\r\n`);
    return this.reponse();
  }
}

/** Tunnel CONNECT vers hote:port par le proxy de sortie ; tout autre statut que 200 : erreur (message resté en file). */
async function tunnel(o: OptionsRelaisSmtp, delaiMs: number): Promise<net.Socket> {
  const s = net.connect(o.proxy.port, o.proxy.hote);
  s.setTimeout(delaiMs, () => s.destroy(new Error('délai du proxy dépassé')));
  await new Promise<void>((ok, ko) => {
    s.once('connect', ok);
    s.once('error', ko);
  });
  s.write(`CONNECT ${o.hote}:${String(o.port)} HTTP/1.1\r\nHost: ${o.hote}:${String(o.port)}\r\n\r\n`);
  let tete = Buffer.alloc(0);
  for (;;) {
    const d = await new Promise<Buffer>((ok, ko) => {
      s.once('data', ok);
      s.once('error', ko);
      s.once('close', () => {
        ko(new Error('proxy fermé'));
      });
    });
    tete = Buffer.concat([tete, d]);
    const f = tete.indexOf('\r\n\r\n');
    if (f >= 0) {
      const statut = /^HTTP\/1\.[01] (\d{3})/.exec(tete.subarray(0, f).toString('latin1'))?.[1];
      if (statut !== '200') {
        s.destroy();
        throw new Error(`proxy de sortie : refus (${statut ?? 'réponse illisible'})`);
      }
      const reste = tete.subarray(f + 4);
      if (reste.length > 0) s.unshift(reste);
      s.setTimeout(0);
      return s;
    }
  }
}

const classe = (r: Reponse): IssueRelais | undefined =>
  r.code >= 500
    ? { issue: 'REFUSE', code: String(r.code) }
    : r.code >= 400
      ? { issue: 'TEMPORAIRE', code: String(r.code) }
      : undefined;

export function relaisSmtp(o: OptionsRelaisSmtp): PorteRelais {
  const delaiMs = o.delaiMs ?? 30_000;
  return {
    async envoyer(m) {
      let socket = await tunnel(o, delaiMs);
      try {
        if (o.tls === 'implicite')
          socket = tls.connect({ socket, servername: o.hote, ...(o.ca !== undefined ? { ca: o.ca } : {}) });
        let d = new Dialogue(socket, delaiMs);
        const banniere = await d.reponse();
        if (banniere.code !== 220) return classe(banniere) ?? { issue: 'TEMPORAIRE', code: String(banniere.code) };
        let ehlo = await d.commande(`EHLO ${o.nomLocal}`);
        if (ehlo.code !== 250) return classe(ehlo) ?? { issue: 'TEMPORAIRE', code: String(ehlo.code) };
        if (o.tls === 'starttls') {
          if (!/STARTTLS/i.test(ehlo.texte)) return { issue: 'TEMPORAIRE', code: 'STARTTLS_ABSENT' };
          const st = await d.commande('STARTTLS');
          if (st.code !== 220) return classe(st) ?? { issue: 'TEMPORAIRE', code: String(st.code) };
          d.detacher();
          socket = tls.connect({ socket, servername: o.hote, ...(o.ca !== undefined ? { ca: o.ca } : {}) });
          d = new Dialogue(socket, delaiMs);
          ehlo = await d.commande(`EHLO ${o.nomLocal}`);
          if (ehlo.code !== 250) return classe(ehlo) ?? { issue: 'TEMPORAIRE', code: String(ehlo.code) };
        }
        if (o.identifiants !== undefined) {
          const a = await d.commande(
            `AUTH PLAIN ${Buffer.from(`\u0000${o.identifiants.utilisateur}\u0000${o.identifiants.secret}`).toString('base64')}`,
          );
          if (a.code !== 235) return classe(a) ?? { issue: 'TEMPORAIRE', code: String(a.code) };
        }
        const de = await d.commande(`MAIL FROM:<${m.de}>`);
        if (de.code !== 250) return classe(de) ?? { issue: 'TEMPORAIRE', code: String(de.code) };
        let refus: IssueRelais | undefined;
        for (const a of m.a) {
          const r = await d.commande(`RCPT TO:<${a}>`);
          if (r.code !== 250 && r.code !== 251)
            refus = refus?.issue === 'REFUSE' ? refus : (classe(r) ?? { issue: 'TEMPORAIRE', code: String(r.code) });
        }
        if (refus !== undefined) {
          await d.commande('RSET').catch(() => undefined);
          return refus;
        }
        const data = await d.commande('DATA');
        if (data.code !== 354) return classe(data) ?? { issue: 'TEMPORAIRE', code: String(data.code) };
        const corps = m.message.toString('latin1').replace(/^\./gm, '..');
        socket.write(`${corps}${corps.endsWith('\r\n') ? '' : '\r\n'}.\r\n`, 'latin1');
        const fin = await d.reponse();
        if (fin.code === 250) {
          await d.commande('QUIT').catch(() => undefined);
          return { issue: 'ACCEPTE' };
        }
        return classe(fin) ?? { issue: 'TEMPORAIRE', code: String(fin.code) };
      } finally {
        socket.destroy();
      }
    },
  };
}
