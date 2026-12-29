// Modèle « web avec base » : un mini réseau social (publications et commentaires) servi dynamiquement, état dans
// PostgreSQL (DATABASE_URL). Page HTML générée à chaque requête, toutes les valeurs échappées.
import { echapper, lireJson, repondre, texteBorne } from '../commun/http.mjs';

export default function creer({ bd, etape }) {
  const exiger = () => {
    if (bd === null) throw Object.assign(new Error('service de base de données non configuré'), { statut: 503 });
    return bd;
  };
  return {
    async gerer(req, res, url) {
      if (url.pathname === '/' && req.method === 'GET') {
        const { lignes } = await exiger().requete(
          'SELECT id, texte, cree_le FROM publications ORDER BY id DESC LIMIT 50',
        );
        const items = lignes.map((l) => `<li id="p${l.id}">${echapper(l.texte)}</li>`).join('');
        return repondre(
          res,
          200,
          `<!doctype html><meta charset="utf-8"><title>Réseau</title><h1>Publications</h1><ul>${items}</ul>`,
          'text/html; charset=utf-8',
        );
      }
      if (url.pathname === '/api/publications' && req.method === 'GET') {
        const { lignes } = await exiger().requete(
          etape >= 2
            ? 'SELECT id, texte, auteur, cree_le FROM publications ORDER BY id DESC LIMIT 50'
            : 'SELECT id, texte, cree_le FROM publications ORDER BY id DESC LIMIT 50',
        );
        return repondre(res, 200, lignes);
      }
      if (url.pathname === '/api/publications' && req.method === 'POST') {
        const c = await lireJson(req);
        const texte = texteBorne(c?.texte, 2000);
        const r =
          etape >= 2
            ? await exiger().requete('INSERT INTO publications (texte, auteur) VALUES ($1, $2) RETURNING id', [
                texte,
                c?.auteur === undefined ? null : texteBorne(c.auteur, 80),
              ])
            : await exiger().requete('INSERT INTO publications (texte) VALUES ($1) RETURNING id', [texte]);
        return repondre(res, 201, { id: r.lignes[0].id });
      }
      const m = /^\/api\/publications\/(\d{1,12})\/commentaires$/.exec(url.pathname);
      if (m !== null && req.method === 'POST') {
        const c = await lireJson(req);
        const r = await exiger().requete(
          'INSERT INTO commentaires (publication_id, texte) VALUES ($1, $2) RETURNING id',
          [m[1], texteBorne(c?.texte, 1000)],
        );
        return repondre(res, 201, { id: r.lignes[0].id });
      }
      if (m !== null && req.method === 'GET') {
        const { lignes } = await exiger().requete(
          'SELECT id, texte FROM commentaires WHERE publication_id = $1 ORDER BY id',
          [m[1]],
        );
        return repondre(res, 200, lignes);
      }
      return false;
    },
  };
}
