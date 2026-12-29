// Modèle « API avec tâches » : API JSON et file de tâches durable dans la base ; un travailleur interne réclame
// une tâche à la fois (FOR UPDATE SKIP LOCKED : plusieurs instances ne prennent jamais la même). Le cache (CACHE_URL,
// Valkey) du modèle n'est pas utilisé par cet exemple.
import { createHash } from 'node:crypto';
import { lireJson, repondre, texteBorne } from '../commun/http.mjs';

export default function creer({ bd }) {
  const exiger = () => {
    if (bd === null) throw Object.assign(new Error('service de base de données non configuré'), { statut: 503 });
    return bd;
  };
  let minuterie = null;
  const traiter = async () => {
    if (bd === null) return;
    try {
      const r = await bd.requete(
        "UPDATE taches SET etat = 'en_cours' WHERE id = (SELECT id FROM taches WHERE etat = 'attente' ORDER BY id FOR UPDATE SKIP LOCKED LIMIT 1) RETURNING id, titre",
      );
      const t = r.lignes[0];
      if (t === undefined) return;
      const resultat = createHash('sha256').update(t.titre).digest('hex');
      await bd.requete("UPDATE taches SET etat = 'terminee', resultat = $2, termine_le = now() WHERE id = $1", [
        t.id,
        resultat,
      ]);
    } catch {
      // base momentanément indisponible : le tour suivant reprend (la tâche « en_cours » d'un arrêt brutal est visible).
    }
  };
  return {
    demarrer() {
      minuterie = setInterval(() => void traiter(), 300);
    },
    arreter() {
      if (minuterie !== null) clearInterval(minuterie);
    },
    async gerer(req, res, url) {
      if (url.pathname === '/api/taches' && req.method === 'POST') {
        const c = await lireJson(req);
        const r = await exiger().requete('INSERT INTO taches (titre) VALUES ($1) RETURNING id', [
          texteBorne(c?.titre, 200),
        ]);
        return repondre(res, 202, { id: r.lignes[0].id });
      }
      if (url.pathname === '/api/taches' && req.method === 'GET')
        return repondre(
          res,
          200,
          (await exiger().requete('SELECT id, titre, etat, resultat FROM taches ORDER BY id DESC LIMIT 100')).lignes,
        );
      const m = /^\/api\/taches\/(\d{1,12})$/.exec(url.pathname);
      if (m !== null && req.method === 'GET') {
        const r = await exiger().requete('SELECT id, titre, etat, resultat FROM taches WHERE id = $1', [m[1]]);
        return r.lignes[0] === undefined
          ? repondre(res, 404, { erreur: 'tâche inconnue' })
          : repondre(res, 200, r.lignes[0]);
      }
      return false;
    },
  };
}
