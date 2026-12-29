// Client PostgreSQL minimal, sans dépendance (APP-10) : protocole v3, authentification SCRAM-SHA-256 (défaut de
// PostgreSQL 14+), mot de passe en clair ou MD5, TLS (sslmode=require|verify-full), requêtes PARAMÉTRÉES
// (protocole étendu : jamais de valeur collée dans le texte SQL). Une seule connexion, requêtes sérialisées :
// c'est un EXEMPLE ; une vraie application emploie le pilote de son langage (pg, psycopg…).
import { createHash, createHmac, pbkdf2Sync, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import net from 'node:net';
import tls from 'node:tls';

const i32 = (n) => {
  const b = Buffer.alloc(4);
  b.writeInt32BE(n);
  return b;
};
const i16 = (n) => {
  const b = Buffer.alloc(2);
  b.writeInt16BE(n);
  return b;
};
const cstr = (s) => Buffer.concat([Buffer.from(s, 'utf8'), Buffer.from([0])]);
const message = (type, ...morceaux) => {
  const corps = Buffer.concat(morceaux);
  return Buffer.concat([Buffer.from(type, 'latin1'), i32(corps.length + 4), corps]);
};
const xor = (a, b) => Buffer.from(a.map((x, i) => x ^ b[i]));
const hmac = (cle, donnees) => createHmac('sha256', cle).update(donnees).digest();

export class ErreurPg extends Error {
  constructor(champs) {
    super(champs.M ?? 'erreur PostgreSQL');
    this.code = champs.C;
  }
}

function analyserUrl(texte) {
  const u = new URL(texte);
  if (u.protocol !== 'postgresql:' && u.protocol !== 'postgres:')
    throw new Error('DATABASE_URL : postgresql:// attendu');
  return {
    hote: u.hostname,
    port: Number(u.port || 5432),
    utilisateur: decodeURIComponent(u.username),
    motDePasse: decodeURIComponent(u.password),
    base: decodeURIComponent(u.pathname.slice(1)) || decodeURIComponent(u.username),
    sslmode: u.searchParams.get('sslmode') ?? 'require',
    racine: u.searchParams.get('sslrootcert'),
  };
}

/** Convertit une valeur du format texte selon l'OID du type (entiers, booléens, octets ; le reste reste du texte). */
function convertir(oid, texte) {
  if (texte === null) return null;
  if (oid === 21 || oid === 23 || oid === 20 || oid === 700 || oid === 701) return Number(texte);
  if (oid === 16) return texte === 't';
  if (oid === 17) return Buffer.from(texte.slice(2), 'hex');
  if (oid === 114 || oid === 3802) return JSON.parse(texte);
  return texte;
}

export async function connecter(url) {
  const p = analyserUrl(url);
  let socket = await new Promise((ok, ko) => {
    const s = net.connect({ host: p.hote, port: p.port }, () => ok(s));
    s.once('error', ko);
  });
  if (p.sslmode !== 'disable') {
    socket.write(Buffer.concat([i32(8), i32(80877103)]));
    const rep = await new Promise((ok) => socket.once('data', ok));
    if (rep.toString('latin1')[0] !== 'S') {
      if (p.sslmode !== 'prefer') throw new Error('le serveur PostgreSQL refuse TLS');
    } else {
      socket = tls.connect({
        socket,
        servername: p.hote,
        ...(p.racine !== null ? { ca: readFileSync(p.racine) } : { rejectUnauthorized: p.sslmode === 'verify-full' }),
      });
      await new Promise((ok, ko) => {
        socket.once('secureConnect', ok);
        socket.once('error', ko);
      });
    }
  }
  let tampon = Buffer.alloc(0);
  const file = [];
  let attente = null;
  const pousser = () => {
    for (;;) {
      if (tampon.length < 5) return;
      const longueur = tampon.readInt32BE(1);
      if (tampon.length < 1 + longueur) return;
      const m = { type: String.fromCharCode(tampon[0]), corps: tampon.subarray(5, 1 + longueur) };
      tampon = tampon.subarray(1 + longueur);
      file.push(m);
    }
  };
  let fin = null;
  socket.on('data', (d) => {
    tampon = Buffer.concat([tampon, d]);
    pousser();
    if (attente !== null) {
      const a = attente;
      attente = null;
      a();
    }
  });
  socket.on('error', (e) => {
    fin = e;
    attente?.();
  });
  socket.on('close', () => {
    fin ??= new Error('connexion PostgreSQL fermée');
    attente?.();
  });
  const suivant = async () => {
    while (file.length === 0) {
      if (fin !== null) throw fin;
      await new Promise((ok) => {
        attente = ok;
      });
    }
    return file.shift();
  };
  const champs = (corps) => {
    const r = {};
    let i = 0;
    while (corps[i] !== 0 && i < corps.length) {
      const f = String.fromCharCode(corps[i]);
      const j = corps.indexOf(0, i + 1);
      r[f] = corps.subarray(i + 1, j).toString('utf8');
      i = j + 1;
    }
    return r;
  };

  socket.write(
    (() => {
      const corps = Buffer.concat([
        i32(196608),
        cstr('user'),
        cstr(p.utilisateur),
        cstr('database'),
        cstr(p.base),
        Buffer.from([0]),
      ]);
      return Buffer.concat([i32(corps.length + 4), corps]);
    })(),
  );
  // Authentification.
  let nonce = '';
  let premier = '';
  let signatureServeur = Buffer.alloc(0);
  for (;;) {
    const m = await suivant();
    if (m.type === 'E') throw new ErreurPg(champs(m.corps));
    if (m.type === 'R') {
      const t = m.corps.readInt32BE(0);
      if (t === 0) continue;
      if (t === 3) socket.write(message('p', cstr(p.motDePasse)));
      else if (t === 5) {
        const interne = createHash('md5')
          .update(p.motDePasse + p.utilisateur)
          .digest('hex');
        const sel = m.corps.subarray(4, 8);
        socket.write(
          message(
            'p',
            cstr(
              'md5' +
                createHash('md5')
                  .update(Buffer.concat([Buffer.from(interne), sel]))
                  .digest('hex'),
            ),
          ),
        );
      } else if (t === 10) {
        nonce = randomBytes(18).toString('base64');
        premier = `n=*,r=${nonce}`;
        const initial = Buffer.from(`n,,${premier}`);
        socket.write(message('p', cstr('SCRAM-SHA-256'), i32(initial.length), initial));
      } else if (t === 11) {
        const serveur = m.corps.subarray(4).toString('utf8');
        const kv = Object.fromEntries(serveur.split(',').map((x) => [x[0], x.slice(2)]));
        if (!kv.r.startsWith(nonce)) throw new Error('SCRAM : nonce du serveur invalide');
        const sale = pbkdf2Sync(
          Buffer.from(p.motDePasse.normalize('NFKC')),
          Buffer.from(kv.s, 'base64'),
          Number(kv.i),
          32,
          'sha256',
        );
        const cleClient = hmac(sale, 'Client Key');
        const sansPreuve = `c=biws,r=${kv.r}`;
        const authentification = `${premier},${serveur},${sansPreuve}`;
        const preuve = xor(cleClient, hmac(createHash('sha256').update(cleClient).digest(), authentification));
        signatureServeur = hmac(hmac(sale, 'Server Key'), authentification);
        socket.write(message('p', Buffer.from(`${sansPreuve},p=${preuve.toString('base64')}`)));
      } else if (t === 12) {
        const v = m.corps.subarray(4).toString('utf8');
        if (v !== `v=${signatureServeur.toString('base64')}`) throw new Error('SCRAM : signature du serveur invalide');
      } else throw new Error(`authentification PostgreSQL non prise en charge (${String(t)})`);
    } else if (m.type === 'Z') break;
  }
  let chaine = Promise.resolve();
  const requete = (sql, parametres = []) => {
    const faire = async () => {
      const envoi = [
        message('P', cstr(''), cstr(sql), i16(0)),
        message(
          'B',
          cstr(''),
          cstr(''),
          i16(0),
          i16(parametres.length),
          ...parametres.map((v) => {
            if (v === null || v === undefined) return i32(-1);
            const t = Buffer.isBuffer(v) ? Buffer.from(`\\x${v.toString('hex')}`) : Buffer.from(String(v), 'utf8');
            return Buffer.concat([i32(t.length), t]);
          }),
          i16(0),
        ),
        message('D', Buffer.from('P'), cstr('')),
        message('E', cstr(''), i32(0)),
        message('S'),
      ];
      socket.write(Buffer.concat(envoi));
      let colonnes = [];
      const lignes = [];
      let erreur = null;
      let commande = '';
      for (;;) {
        const m = await suivant();
        if (m.type === 'E') erreur = new ErreurPg(champs(m.corps));
        else if (m.type === 'T') {
          colonnes = [];
          let i = 2;
          for (let n = 0; n < m.corps.readInt16BE(0); n++) {
            const j = m.corps.indexOf(0, i);
            colonnes.push({ nom: m.corps.subarray(i, j).toString('utf8'), oid: m.corps.readInt32BE(j + 7) });
            i = j + 19;
          }
        } else if (m.type === 'D') {
          const ligne = {};
          let i = 2;
          colonnes.forEach((c) => {
            const l = m.corps.readInt32BE(i);
            i += 4;
            ligne[c.nom] = l < 0 ? null : convertir(c.oid, m.corps.subarray(i, i + l).toString('utf8'));
            if (l > 0) i += l;
          });
          lignes.push(ligne);
        } else if (m.type === 'C') commande = m.corps.subarray(0, m.corps.length - 1).toString('utf8');
        else if (m.type === 'Z') break;
      }
      if (erreur !== null) throw erreur;
      return { lignes, commande };
    };
    const resultat = chaine.then(faire, faire);
    chaine = resultat.then(
      () => undefined,
      () => undefined,
    );
    return resultat;
  };
  return {
    requete,
    fermer: () => {
      socket.write(message('X'));
      socket.end();
    },
  };
}

/** Connexion paresseuse et reprise : une panne de la base ne tue pas l'application (readiness la signale). */
export function base(url) {
  let c = null;
  const obtenir = async () => {
    c ??= connecter(url).catch((e) => {
      c = null;
      throw e;
    });
    return c;
  };
  return {
    async requete(sql, parametres) {
      try {
        return await (await obtenir()).requete(sql, parametres);
      } catch (e) {
        if (!(e instanceof ErreurPg)) c = null;
        throw e;
      }
    },
  };
}
