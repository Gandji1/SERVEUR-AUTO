// WebSocket serveur minimal (RFC 6455), sans dépendance : poignée de main, trames texte masquées du client, ping/pong,
// fermeture. Sert l'exemple « temps réel » : la passerelle ouvre le WebSocket (route avec websocket: true).
import { createHash } from 'node:crypto';

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const TAILLE_MAX = 64 * 1024;

export function accepter(req, socket, surMessage, surFermeture) {
  const cle = req.headers['sec-websocket-key'];
  if (typeof cle !== 'string' || req.headers['upgrade']?.toLowerCase() !== 'websocket') {
    socket.end('HTTP/1.1 400 Bad Request\r\n\r\n');
    return null;
  }
  const accept = createHash('sha1')
    .update(cle + GUID)
    .digest('base64');
  socket.write(
    `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
  );
  let tampon = Buffer.alloc(0);
  const trame = (opcode, charge) => {
    const n = charge.length;
    const tete = n < 126 ? Buffer.from([0x80 | opcode, n]) : Buffer.from([0x80 | opcode, 126, n >> 8, n & 255]);
    return Buffer.concat([tete, charge]);
  };
  const client = {
    envoyer: (texte) => socket.write(trame(1, Buffer.from(texte, 'utf8'))),
    fermer: () => {
      socket.write(trame(8, Buffer.alloc(0)));
      socket.end();
    },
  };
  socket.on('data', (d) => {
    tampon = Buffer.concat([tampon, d]);
    for (;;) {
      if (tampon.length < 2) return;
      const opcode = tampon[0] & 15;
      const masque = (tampon[1] & 128) !== 0;
      let n = tampon[1] & 127;
      let debut = 2;
      if (n === 126) {
        if (tampon.length < 4) return;
        n = tampon.readUInt16BE(2);
        debut = 4;
      } else if (n === 127 || n > TAILLE_MAX || !masque) {
        // Trame géante ou non masquée (le client DOIT masquer) : protocole violé, on ferme.
        socket.destroy();
        return;
      }
      if (tampon.length < debut + 4 + n) return;
      const m = tampon.subarray(debut, debut + 4);
      const charge = Buffer.from(tampon.subarray(debut + 4, debut + 4 + n));
      for (let i = 0; i < n; i++) charge[i] ^= m[i % 4];
      tampon = tampon.subarray(debut + 4 + n);
      if (opcode === 1) surMessage(charge.toString('utf8'), client);
      else if (opcode === 9) socket.write(trame(10, charge));
      else if (opcode === 8) {
        client.fermer();
        return;
      }
    }
  });
  socket.on('close', () => surFermeture(client));
  socket.on('error', () => undefined);
  return client;
}
