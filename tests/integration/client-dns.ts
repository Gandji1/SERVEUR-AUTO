/**
 * Client DNS minimal pour les essais (RFC 1035, 7766, 7858, 8484, 7871) : une question, la réponse décodée
 * avec ses DRAPEAUX (AA, RA) et ses durées de vie — ce qu'un outil de haut niveau masquerait. Aucun résolveur
 * du système n'est utilisé : chaque question va au serveur désigné, par le transport désigné.
 */
import { randomInt } from 'node:crypto';
import { createSocket } from 'node:dgram';
import { connect as connect2 } from 'node:http2';
import { connect as tcp } from 'node:net';
import { connect as tls } from 'node:tls';

export const TYPES = { A: 1, NS: 2, CNAME: 5, SOA: 6, MX: 15, TXT: 16, AAAA: 28, AXFR: 252 } as const;
export type TypeDns = keyof typeof TYPES;
const NOMS_TYPES = new Map<number, string>(Object.entries(TYPES).map(([k, v]) => [v, k]));

export interface Reponse {
  readonly id: number;
  readonly rcode: number;
  readonly aa: boolean;
  readonly ra: boolean;
  readonly tc: boolean;
  readonly reponses: readonly {
    readonly nom: string;
    readonly type: string;
    readonly ttl: number;
    readonly donnee: string;
  }[];
  readonly autorite: readonly {
    readonly nom: string;
    readonly type: string;
    readonly ttl: number;
    readonly donnee: string;
  }[];
}

export const RCODE = { NOERROR: 0, SERVFAIL: 2, NXDOMAIN: 3, REFUSED: 5, NOTAUTH: 9 } as const;

export interface Question {
  readonly nom: string;
  readonly type: TypeDns;
  /** Demande de récursion (RD). */
  readonly recursion?: boolean;
  /** Sous-réseau client EDNS (RFC 7871), « adresse/longueur » IPv4. */
  readonly sousReseau?: string;
  readonly id?: number;
}

export function encoder(q: Question): Buffer {
  const id = q.id ?? randomInt(0, 65536);
  const tete = Buffer.alloc(12);
  tete.writeUInt16BE(id, 0);
  tete.writeUInt16BE(q.recursion === true ? 0x0100 : 0, 2);
  tete.writeUInt16BE(1, 4);
  const nom = Buffer.concat([
    ...q.nom
      .replace(/\.$/, '')
      .split('.')
      .filter((e) => e !== '')
      .map((e) => Buffer.concat([Buffer.from([e.length]), Buffer.from(e, 'ascii')])),
    Buffer.from([0]),
  ]);
  const queue = Buffer.alloc(4);
  queue.writeUInt16BE(TYPES[q.type], 0);
  queue.writeUInt16BE(1, 2);
  // EDNS(0) : enregistrement OPT, et l'option de sous-réseau client si demandée.
  let options = Buffer.alloc(0);
  if (q.sousReseau !== undefined) {
    const [ip, l] = q.sousReseau.split('/');
    const longueur = Number(l);
    const octets = Buffer.from((ip ?? '').split('.').map(Number)).subarray(0, Math.ceil(longueur / 8));
    const o = Buffer.alloc(8);
    o.writeUInt16BE(8, 0);
    o.writeUInt16BE(4 + octets.length, 2);
    o.writeUInt16BE(1, 4);
    o.writeUInt8(longueur, 6);
    o.writeUInt8(0, 7);
    options = Buffer.concat([o, octets]);
  }
  const opt = Buffer.alloc(11);
  opt.writeUInt16BE(41, 1);
  opt.writeUInt16BE(1232, 3);
  opt.writeUInt16BE(options.length, 9);
  tete.writeUInt16BE(1, 10);
  return Buffer.concat([tete, nom, queue, opt, options]);
}

function lireNom(m: Buffer, debut: number): { nom: string; suite: number } {
  const etiquettes: string[] = [];
  let p = debut;
  let suite = -1;
  for (let sauts = 0; sauts < 64; sauts++) {
    const l = m.readUInt8(p);
    if (l === 0) {
      return { nom: `${etiquettes.join('.')}.`, suite: suite < 0 ? p + 1 : suite };
    }
    if ((l & 0xc0) === 0xc0) {
      if (suite < 0) suite = p + 2;
      p = m.readUInt16BE(p) & 0x3fff;
      continue;
    }
    etiquettes.push(m.toString('ascii', p + 1, p + 1 + l));
    p += 1 + l;
  }
  throw new Error('nom compressé en boucle');
}

function donnee(m: Buffer, type: number, p: number, l: number): string {
  switch (type) {
    case 1:
      return [...m.subarray(p, p + 4)].join('.');
    case 28: {
      const mots: string[] = [];
      for (let i = 0; i < 16; i += 2) mots.push(m.readUInt16BE(p + i).toString(16));
      return mots.join(':');
    }
    case 2:
    case 5:
      return lireNom(m, p).nom;
    case 15:
      return `${String(m.readUInt16BE(p))} ${lireNom(m, p + 2).nom}`;
    case 6: {
      const a = lireNom(m, p);
      const b = lireNom(m, a.suite);
      const n = [0, 4, 8, 12, 16].map((i) => String(m.readUInt32BE(b.suite + i)));
      return `${a.nom} ${b.nom} ${n.join(' ')}`;
    }
    case 16: {
      const morceaux: string[] = [];
      for (let i = p; i < p + l;) {
        const n = m.readUInt8(i);
        morceaux.push(m.toString('utf8', i + 1, i + 1 + n));
        i += 1 + n;
      }
      return morceaux.join('');
    }
    default:
      return m.subarray(p, p + l).toString('hex');
  }
}

export function decoder(m: Buffer): Reponse {
  const drapeaux = m.readUInt16BE(2);
  const [qd, an, ns] = [m.readUInt16BE(4), m.readUInt16BE(6), m.readUInt16BE(8)];
  let p = 12;
  for (let i = 0; i < qd; i++) p = lireNom(m, p).suite + 4;
  const lire = (n: number): Reponse['reponses'][number][] => {
    const r: Reponse['reponses'][number][] = [];
    for (let i = 0; i < n; i++) {
      const { nom, suite } = lireNom(m, p);
      const type = m.readUInt16BE(suite);
      const ttl = m.readUInt32BE(suite + 4);
      const l = m.readUInt16BE(suite + 8);
      r.push({ nom, type: NOMS_TYPES.get(type) ?? String(type), ttl, donnee: donnee(m, type, suite + 10, l) });
      p = suite + 10 + l;
    }
    return r;
  };
  const reponses = lire(an);
  const autorite = lire(ns);
  return {
    id: m.readUInt16BE(0),
    rcode: drapeaux & 0x0f,
    aa: (drapeaux & 0x0400) !== 0,
    tc: (drapeaux & 0x0200) !== 0,
    ra: (drapeaux & 0x0080) !== 0,
    reponses,
    autorite,
  };
}

/** UDP. Rejette après `delaiMs` sans réponse (une question écartée par la limitation de débit se tait). */
export function udp(serveur: string, q: Question, delaiMs = 2000, port = 53): Promise<Reponse> {
  return new Promise((ok, ko) => {
    const s = createSocket('udp4');
    const minuteur = setTimeout(() => {
      s.close();
      ko(new Error(`aucune réponse de ${serveur}:${String(port)} en ${String(delaiMs)} ms`));
    }, delaiMs);
    s.on('message', (m) => {
      clearTimeout(minuteur);
      s.close();
      ok(decoder(m));
    });
    s.on('error', (e) => {
      clearTimeout(minuteur);
      s.close();
      ko(e);
    });
    s.send(encoder(q), port, serveur);
  });
}

function flux(ouvrir: (pret: () => void) => import('node:net').Socket, q: Question, delaiMs: number): Promise<Reponse> {
  return new Promise((ok, ko) => {
    const corps = encoder(q);
    const longueur = Buffer.alloc(2);
    longueur.writeUInt16BE(corps.length);
    let recu = Buffer.alloc(0);
    const s = ouvrir(() => s.write(Buffer.concat([longueur, corps])));
    s.setTimeout(delaiMs, () => s.destroy(new Error(`délai dépassé (${String(delaiMs)} ms)`)));
    s.on('data', (d: Buffer) => {
      recu = Buffer.concat([recu, d]);
      if (recu.length >= 2 && recu.length >= 2 + recu.readUInt16BE(0)) {
        s.end();
        ok(decoder(recu.subarray(2, 2 + recu.readUInt16BE(0))));
      }
    });
    s.on('error', ko);
    s.on('close', () => {
      ko(new Error('connexion fermée sans réponse'));
    });
  });
}

/** TCP (RFC 7766) : une question préfixée de sa longueur. */
export function tcpDns(serveur: string, q: Question, delaiMs = 3000, port = 53): Promise<Reponse> {
  return flux((pret) => tcp({ host: serveur, port }, pret), q, delaiMs);
}

/** DNS sur TLS (RFC 7858), certificat du frontal vérifié contre `ca`. */
export function dot(serveur: string, q: Question, ca: Buffer, delaiMs = 3000): Promise<Reponse> {
  return flux(
    (pret) => tls({ host: serveur, port: 853, ca, servername: 'resolution.essai', minVersion: 'TLSv1.2' }, pret),
    q,
    delaiMs,
  );
}

/** DNS sur HTTPS (RFC 8484) en HTTP/2 — seul protocole servi par dnsdist, comme par les navigateurs. */
export function doh(serveur: string, q: Question, ca: Buffer, delaiMs = 3000): Promise<Reponse> {
  return new Promise((ok, ko) => {
    const session = connect2(`https://${serveur}:443`, { ca, servername: 'resolution.essai' });
    const fin = (e?: Error, r?: Reponse): void => {
      session.close();
      if (e !== undefined) ko(e);
      else if (r !== undefined) ok(r);
    };
    session.on('error', (e) => {
      fin(e);
    });
    session.setTimeout(delaiMs, () => {
      fin(new Error('DoH : délai dépassé'));
    });
    const req = session.request({
      ':method': 'POST',
      ':path': '/dns-query',
      'content-type': 'application/dns-message',
      accept: 'application/dns-message',
    });
    let statut = 0;
    const morceaux: Buffer[] = [];
    req.on('response', (h) => {
      statut = Number(h[':status']);
    });
    req.on('data', (d: Buffer) => morceaux.push(d));
    req.on('end', () => {
      if (statut !== 200) fin(new Error(`DoH : statut ${String(statut)}`));
      else fin(undefined, decoder(Buffer.concat(morceaux)));
    });
    req.on('error', (e) => {
      fin(e);
    });
    req.end(encoder(q));
  });
}

export const adresses = (r: Reponse, type: 'A' | 'AAAA' = 'A'): string[] =>
  r.reponses
    .filter((x) => x.type === type)
    .map((x) => x.donnee)
    .sort();
