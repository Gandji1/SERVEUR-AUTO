// Modèle « temps réel » : discussion par salons en WebSocket (/ws?salon=…), historique durable dans PostgreSQL.
// La diffusion est celle de CETTE instance ; entre instances elle passerait par le cache (Valkey, CACHE_URL), non câblé
// ici : un client voit en direct les messages des clients de la même instance, et tous les messages via l'historique.
import { repondre, texteBorne } from '../commun/http.mjs';
import { accepter } from '../commun/ws.mjs';

const SALON = /^[a-z0-9-]{1,40}$/;

export default function creer({ bd }) {
  const salons = new Map();
  const exiger = () => {
    if (bd === null) throw Object.assign(new Error('service de base de données non configuré'), { statut: 503 });
    return bd;
  };
  return {
    upgrade(req, socket, url) {
      const salon = url.searchParams.get('salon') ?? '';
      if (url.pathname !== '/ws' || !SALON.test(salon) || bd === null)
        return socket.end('HTTP/1.1 400 Bad Request\r\n\r\n');
      const client = accepter(
        req,
        socket,
        (texte, c) => {
          void (async () => {
            try {
              const m = JSON.parse(texte);
              const auteur = texteBorne(m.auteur, 40);
              const corps = texteBorne(m.texte, 1000);
              const r = await bd.requete(
                'INSERT INTO messages (salon, auteur, texte) VALUES ($1, $2, $3) RETURNING id',
                [salon, auteur, corps],
              );
              const diffusion = JSON.stringify({ id: r.lignes[0].id, auteur, texte: corps });
              for (const x of salons.get(salon) ?? []) x.envoyer(diffusion);
            } catch {
              c.envoyer(JSON.stringify({ erreur: 'message refusé' }));
            }
          })();
        },
        (c) => salons.get(salon)?.delete(c),
      );
      if (client === null) return undefined;
      if (!salons.has(salon)) salons.set(salon, new Set());
      salons.get(salon).add(client);
      client.envoyer(JSON.stringify({ bienvenue: salon }));
      return undefined;
    },
    async gerer(req, res, url) {
      if (url.pathname === '/api/messages' && req.method === 'GET') {
        const salon = url.searchParams.get('salon') ?? '';
        if (!SALON.test(salon)) return repondre(res, 422, { erreur: 'salon invalide' });
        return repondre(
          res,
          200,
          (await exiger().requete('SELECT id, auteur, texte FROM messages WHERE salon = $1 ORDER BY id', [salon]))
            .lignes,
        );
      }
      return false;
    },
  };
}
