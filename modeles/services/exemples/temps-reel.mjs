// Exemple « temps réel » : serveur WebSocket minimal (Node 26, sans dépendance) derrière la passerelle.
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const serveur = createServer((req, res) => res.end('ok'));
serveur.on('upgrade', (req, socket) => {
  const accept = createHash('sha1').update(`${req.headers['sec-websocket-key']}${GUID}`).digest('base64');
  socket.write(
    `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
  );
  socket.end();
});
serveur.listen(Number(process.env.PORT ?? 8080), () => console.log(JSON.stringify({ ecoute: serveur.address().port })));
if (process.env.EXEMPLE_UNIQUE === '1') setTimeout(() => serveur.close(), 200);
