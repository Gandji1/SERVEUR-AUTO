// Aides HTTP communes des exemples : corps JSON borné, réponses, échappement HTML.
export const BORNE_CORPS = 64 * 1024;

export const echapper = (t) =>
  String(t).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

export function lireJson(req, borne = BORNE_CORPS) {
  return new Promise((ok, ko) => {
    const morceaux = [];
    let n = 0;
    req.on('data', (b) => {
      n += b.length;
      if (n > borne) {
        ko(Object.assign(new Error('corps trop grand'), { statut: 413 }));
        req.destroy();
      } else morceaux.push(b);
    });
    req.on('end', () => {
      try {
        ok(JSON.parse(Buffer.concat(morceaux).toString('utf8') || 'null'));
      } catch {
        ko(Object.assign(new Error('JSON invalide'), { statut: 400 }));
      }
    });
    req.on('error', ko);
  });
}

export function repondre(res, statut, corps, type = 'application/json; charset=utf-8') {
  const octets = Buffer.isBuffer(corps)
    ? corps
    : Buffer.from(typeof corps === 'string' ? corps : JSON.stringify(corps));
  res.writeHead(statut, { 'content-type': type, 'content-length': octets.length, 'cache-control': 'no-store' });
  res.end(octets);
}

export const texteBorne = (v, max) => {
  if (typeof v !== 'string' || v.trim() === '' || v.length > max)
    throw Object.assign(new Error(`champ texte invalide (1 à ${String(max)} caractères)`), { statut: 422 });
  return v.trim();
};
