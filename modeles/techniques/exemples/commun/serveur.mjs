// Serveur commun des exemples Node (APP-10) : sondes, journal sans secret, délégation au module du modèle
// (`../app.mjs`, ou APP_MODULE). Variables : PORT (8080), DATABASE_URL (service BD, §10.4), MODELE (nom du modèle),
// ETAPE_SCHEMA (étape de schéma que cette version connaît), SANTE_EXEMPLE=ko (version défectueuse : la sonde
// de disponibilité échoue, ce qui exerce le retour arrière automatique, APP-06).
import { createServer } from 'node:http';
import { pathToFileURL } from 'node:url';
import { base } from './pgmini.mjs';
import { repondre } from './http.mjs';

const port = Number(process.env.PORT ?? '8080');
const etape = Number(process.env.ETAPE_SCHEMA ?? '999');
const bd = process.env.DATABASE_URL ? base(process.env.DATABASE_URL) : null;
const moduleApp = process.env.APP_MODULE
  ? pathToFileURL(process.env.APP_MODULE).href
  : new URL('../app.mjs', import.meta.url).href;
const app = (await import(moduleApp)).default({ bd, etape, env: process.env });

const serveur = createServer(async (req, res) => {
  const url = new URL(req.url ?? '/', 'http://exemple.invalid');
  try {
    if (url.pathname === '/sante/vive') return repondre(res, 200, 'ok', 'text/plain');
    if (url.pathname === '/sante/prete')
      return process.env.SANTE_EXEMPLE === 'ko'
        ? repondre(res, 503, 'défectueuse', 'text/plain')
        : repondre(res, 200, 'ok', 'text/plain');
    if (await app.gerer(req, res, url)) return undefined;
    return repondre(res, 404, { erreur: 'introuvable' });
  } catch (e) {
    // Jamais le texte d'une erreur de base ni d'une pile dans la réponse (fuite d'information) : code seulement.
    const statut =
      typeof e?.statut === 'number' ? e.statut : e?.code !== undefined || e?.syscall !== undefined ? 503 : 500;
    if (!res.headersSent)
      repondre(res, statut, {
        erreur: statut < 500 ? e.message : statut === 503 ? 'service de données indisponible' : 'erreur interne',
      });
    else res.destroy();
    if (statut >= 500) console.error(JSON.stringify({ niveau: 'erreur', code: e?.code ?? null, chemin: url.pathname }));
    return undefined;
  }
});
if (typeof app.upgrade === 'function')
  serveur.on('upgrade', (req, socket) => app.upgrade(req, socket, new URL(req.url ?? '/', 'http://exemple.invalid')));
serveur.listen(port, '0.0.0.0', () => {
  console.log(JSON.stringify({ niveau: 'info', ecoute: port, modele: process.env.MODELE ?? null }));
  app.demarrer?.();
});
for (const s of ['SIGTERM', 'SIGINT'])
  process.on(s, () => {
    app.arreter?.();
    serveur.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 5000).unref();
  });
