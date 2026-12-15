// Exemple « objets » : dépose puis relit un objet par l'API S3 (signature v4, sans dépendance).
import { createHash, createHmac } from 'node:crypto';
const { S3_ENDPOINT, S3_BUCKET, S3_ACCESS_KEY, S3_SECRET_KEY } = process.env;
const REGION = process.env.S3_REGION ?? 'souverain';
const sha = (x) => createHash('sha256').update(x).digest('hex');
const hmac = (k, x) => createHmac('sha256', k).update(x).digest();
async function s3(methode, cle, corps = Buffer.alloc(0)) {
  const hote = new URL(S3_ENDPOINT).host;
  const chemin = `/${S3_BUCKET}/${cle}`;
  const t = new Date().toISOString().replace(/[-:]|\.\d{3}/g, '');
  const jour = t.slice(0, 8);
  const entetes = { host: hote, 'x-amz-content-sha256': sha(corps), 'x-amz-date': t };
  const noms = Object.keys(entetes).sort();
  const canonique = [
    methode,
    chemin,
    '',
    ...noms.map((n) => `${n}:${entetes[n]}`),
    '',
    noms.join(';'),
    sha(corps),
  ].join('\n');
  const portee = `${jour}/${REGION}/s3/aws4_request`;
  const aSigner = ['AWS4-HMAC-SHA256', t, portee, sha(canonique)].join('\n');
  const cleSig = hmac(hmac(hmac(hmac(`AWS4${S3_SECRET_KEY}`, jour), REGION), 's3'), 'aws4_request');
  const signature = createHmac('sha256', cleSig).update(aSigner).digest('hex');
  return fetch(`${S3_ENDPOINT}${chemin}`, {
    method: methode,
    headers: {
      ...entetes,
      authorization: `AWS4-HMAC-SHA256 Credential=${S3_ACCESS_KEY}/${portee}, SignedHeaders=${noms.join(';')}, Signature=${signature}`,
    },
    ...(corps.length > 0 ? { body: corps } : {}),
  });
}
const mis = await s3('PUT', 'exemple/bonjour.txt', Buffer.from('bonjour'));
const relu = await (await s3('GET', 'exemple/bonjour.txt')).text();
console.log(JSON.stringify({ depot: mis.status, relu }));
