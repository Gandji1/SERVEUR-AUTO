// Exemple « courriel » : message de notification par le relais interne (SMTP, sans dépendance). Exécuté contre un serveur SMTP
// réel (Mailpit) ; non vérifié sur le relais interne de la plateforme (non livré).
import { connect } from 'node:net';
const url = new URL(process.env.SMTP_URL ?? '');
const s = connect({ host: url.hostname, port: Number(url.port || 25) });
const dialogue = [
  'HELO exemple',
  'MAIL FROM:<app@exemple.invalid>',
  'RCPT TO:<admin@exemple.invalid>',
  'DATA',
  'From: app@exemple.invalid\r\nTo: admin@exemple.invalid\r\nSubject: Exemple\r\n\r\nBonjour.\r\n.',
  'QUIT',
];
s.on('data', () => {
  const l = dialogue.shift();
  if (l !== undefined) s.write(`${l}\r\n`);
});
s.on('close', () => console.log(JSON.stringify({ termine: true })));
