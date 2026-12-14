// Exemple « file » : une file Valkey simple (LPUSH / RPOP). Pour une tâche qui ne doit pas être perdue, utiliser une table de la base.
import { connect } from 'node:net';
const url = new URL(process.env.QUEUE_URL ?? '');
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
s.write(resp('LPUSH', `${prefixe}file-exemple`, 'tache-1'));
s.write(resp('RPOP', `${prefixe}file-exemple`));
await new Promise((ok) => setTimeout(ok, 500));
s.end();
console.log(JSON.stringify({ reponses: tampon.split('\r\n').filter(Boolean) }));
