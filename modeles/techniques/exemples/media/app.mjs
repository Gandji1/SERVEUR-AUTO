// Modèle « média » : dépôt et lecture de médias, demande de transcodage au service de la plateforme (MEDIA_API_URL,
// MEDIA_TOKEN). Sans le service, la demande est refusée (503) : jamais acceptée « à moitié ». FFmpeg n'est pas
// exécuté ici : c'est le service de la plateforme qui l'exécute (APP-07).
import { createHash } from 'node:crypto';
import { repondre, texteBorne } from '../commun/http.mjs';

const TYPES = new Set(['video/mp4', 'audio/mpeg', 'image/png', 'image/jpeg', 'application/octet-stream']);
const MAX = 5 * 1024 * 1024;

function corpsBrut(req) {
  return new Promise((ok, ko) => {
    const m = [];
    let n = 0;
    req.on('data', (b) => {
      n += b.length;
      if (n > MAX) {
        ko(Object.assign(new Error('média trop grand (5 Mio dans cet exemple)'), { statut: 413 }));
        req.destroy();
      } else m.push(b);
    });
    req.on('end', () => ok(Buffer.concat(m)));
    req.on('error', ko);
  });
}

export default function creer({ bd, env }) {
  const exiger = () => {
    if (bd === null) throw Object.assign(new Error('service de base de données non configuré'), { statut: 503 });
    return bd;
  };
  return {
    async gerer(req, res, url) {
      if (url.pathname === '/api/medias' && req.method === 'POST') {
        const titre = texteBorne(url.searchParams.get('titre'), 200);
        const type = req.headers['content-type'] ?? '';
        if (!TYPES.has(type)) return repondre(res, 415, { erreur: 'type de média non admis' });
        const octets = await corpsBrut(req);
        if (octets.length === 0) return repondre(res, 422, { erreur: 'média vide' });
        const empreinte = createHash('sha256').update(octets).digest('hex');
        const r = await exiger().requete(
          'INSERT INTO medias (titre, type, octets, empreinte, contenu) VALUES ($1, $2, $3, $4, $5) RETURNING id',
          [titre, type, octets.length, empreinte, octets],
        );
        return repondre(res, 201, { id: r.lignes[0].id, empreinte });
      }
      if (url.pathname === '/api/medias' && req.method === 'GET')
        return repondre(
          res,
          200,
          (
            await exiger().requete(
              'SELECT id, titre, type, octets, empreinte, transcodage FROM medias ORDER BY id DESC LIMIT 100',
            )
          ).lignes,
        );
      const c = /^\/api\/medias\/(\d{1,12})\/contenu$/.exec(url.pathname);
      if (c !== null && req.method === 'GET') {
        const r = await exiger().requete('SELECT type, contenu FROM medias WHERE id = $1', [c[1]]);
        return r.lignes[0] === undefined
          ? repondre(res, 404, { erreur: 'média inconnu' })
          : repondre(res, 200, r.lignes[0].contenu, r.lignes[0].type);
      }
      const t = /^\/api\/medias\/(\d{1,12})\/transcoder$/.exec(url.pathname);
      if (t !== null && req.method === 'POST') {
        if (!env.MEDIA_API_URL || !env.MEDIA_TOKEN)
          return repondre(res, 503, { erreur: 'service de transcodage non configuré' });
        const r = await fetch(`${env.MEDIA_API_URL}/taches`, {
          method: 'POST',
          headers: { authorization: `Bearer ${env.MEDIA_TOKEN}`, 'content-type': 'application/json' },
          body: JSON.stringify({ entree: `medias/${t[1]}`, profil: '240p' }),
          signal: AbortSignal.timeout(5000),
        });
        if (!r.ok) return repondre(res, 502, { erreur: 'le service de transcodage a refusé la tâche' });
        await exiger().requete("UPDATE medias SET transcodage = 'demande' WHERE id = $1", [t[1]]);
        return repondre(res, 202, { transcodage: 'demande' });
      }
      return false;
    },
  };
}
