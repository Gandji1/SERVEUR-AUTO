// Exemple « cache » : SET puis GET sur Valkey (protocole RESP, sans dépendance). Les clés sont sous le préfixe de l'application.
import { connect } from 'node:net';
const url = new URL(process.env.CACHE_URL ?? '');
const resp = (...a) => `*${a.length}\r\n${a.map((x) => `$${Buffer.byteLength(x)}\r\n${x}\r\n`).join('')}`;
const s = connect({ host: url.hostname, port: Number(url.port || 6379) });
let tampon = '';
s.on('data', (d) => {
  tampon += d.toString();
});
await new Promise((ok) => s.once('connect', ok));
if (url.password)
  s.write(resp('AUTH', decodeURIComponent(url.username || 'default'), decodeURIComponent(url.password)));
const prefixe = process.env.CACHE_PREFIXE ?? '';
s.write(resp('SET', `${prefixe}exemple`, 'bonjour'));
s.write(resp('GET', `${prefixe}exemple`));
await new Promise((ok) => setTimeout(ok, 500));
s.end();
console.log(JSON.stringify({ reponses: tampon.split('\r\n').filter(Boolean) }));
