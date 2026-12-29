// Modèle « données sensibles » : chiffrement APPLICATIF des dossiers (AES-256-GCM, clé CLE_DONNEES de 32 octets en
// base64, fournie par la plateforme comme secret : jamais dans l'image ni le journal). La base, ses sauvegardes et ses
// journaux ne contiennent que du chiffré. Sans clé, l'écriture et la lecture sont refusées (503), jamais en clair.
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { lireJson, repondre, texteBorne } from '../commun/http.mjs';

export default function creer({ bd, env }) {
  const cle = () => {
    const k = Buffer.from(env.CLE_DONNEES ?? '', 'base64');
    if (k.length !== 32)
      throw Object.assign(new Error('clé de chiffrement des données absente ou invalide'), { statut: 503 });
    return k;
  };
  const exiger = () => {
    if (bd === null) throw Object.assign(new Error('service de base de données non configuré'), { statut: 503 });
    return bd;
  };
  return {
    async gerer(req, res, url) {
      if (url.pathname === '/api/dossiers' && req.method === 'POST') {
        const c = await lireJson(req);
        const clair = Buffer.from(JSON.stringify({ nom: texteBorne(c?.nom, 200), notes: texteBorne(c?.notes, 4000) }));
        const nonce = randomBytes(12);
        const chiffreur = createCipheriv('aes-256-gcm', cle(), nonce);
        const chiffre = Buffer.concat([chiffreur.update(clair), chiffreur.final(), chiffreur.getAuthTag()]);
        const r = await exiger().requete('INSERT INTO dossiers (nonce, chiffre) VALUES ($1, $2) RETURNING id', [
          nonce,
          chiffre,
        ]);
        return repondre(res, 201, { id: r.lignes[0].id });
      }
      if (url.pathname === '/api/dossiers' && req.method === 'GET')
        return repondre(res, 200, (await exiger().requete('SELECT id, cree_le FROM dossiers ORDER BY id')).lignes);
      const m = /^\/api\/dossiers\/(\d{1,12})$/.exec(url.pathname);
      if (m !== null && req.method === 'GET') {
        const r = await exiger().requete('SELECT nonce, chiffre FROM dossiers WHERE id = $1', [m[1]]);
        const l = r.lignes[0];
        if (l === undefined) return repondre(res, 404, { erreur: 'dossier inconnu' });
        const dech = createDecipheriv('aes-256-gcm', cle(), l.nonce);
        dech.setAuthTag(l.chiffre.subarray(l.chiffre.length - 16));
        try {
          return repondre(
            res,
            200,
            Buffer.concat([dech.update(l.chiffre.subarray(0, l.chiffre.length - 16)), dech.final()]),
          );
        } catch {
          // Étiquette d'authentification fausse : donnée altérée ou mauvaise clé. Rien n'est rendu.
          return repondre(res, 409, { erreur: 'dossier illisible (altéré ou mauvaise clé)' });
        }
      }
      return false;
    },
  };
}
