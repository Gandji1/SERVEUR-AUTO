/**
 * Banc de T4-07 en navigateur : un « site de locataire » réel (serveur HTTP, une ORIGINE par site comme E-01) qui relaie
 * `/_souverain/…` vers l'API réelle, exactement comme la passerelle doit le faire. Le réseau est coupé pour de bon : le
 * serveur détruit les connexions (`coupe`), ou perd l'accusé d'une écriture que l'API a pourtant appliquée.
 */
import {
  createServer,
  request as requeteHttp,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from 'node:http';

export type Sort = 'normal' | 'couper-avant' | 'perdre-accuse';

export interface SiteHttp {
  readonly origine: string;
  readonly serveur: Server;
  /** Toute connexion est détruite : plus de réseau jusqu'à la remise à faux. */
  coupe: boolean;
  /** Décide du sort de la n-ième requête d'écriture (à partir de 1). */
  sortEcriture: (n: number, corps: string) => Sort;
  ecritures: number;
  /** Requêtes reçues, par chemin (pour prouver qu'une ressource n'a pas été redemandée). */
  vues: string[];
  /** Réponse d'une page « droits » : 200 puis 403 quand l'accès est retiré. */
  droitAccorde: boolean;
  fermer: () => Promise<void>;
}

const page = (titre: string, corps = ''): string =>
  `<!doctype html><html lang="fr"><head><meta charset="utf-8"><title>${titre}</title></head><body><h1>${titre}</h1>${corps}
<script src="/_souverain/hors-connexion.js"></script>
<script>
SouverainHorsConnexion.init({ jeton: function () { return localStorage.getItem('jeton'); }, delaisMs: [200, 300, 400] }).then(function (e) { window.__pret = e; });
</script></body></html>`;

export async function demarrerSite(o: { api: string; nom: string }): Promise<SiteHttp> {
  const site: SiteHttp = {
    origine: '',
    serveur: createServer(),
    coupe: false,
    sortEcriture: () => 'normal',
    ecritures: 0,
    vues: [],
    droitAccorde: true,
    fermer: async () => {
      site.serveur.closeAllConnections();
      await new Promise<void>((ok) =>
        site.serveur.close(() => {
          ok();
        }),
      );
    },
  };
  const relayer = (req: IncomingMessage, rep: ServerResponse, chemin: string, corps: string | null): void => {
    const url = new URL(o.api);
    const entetes: Record<string, string> = {};
    for (const k of ['authorization', 'idempotency-key', 'content-type'])
      if (typeof req.headers[k] === 'string') entetes[k] = req.headers[k];
    const n = req.method === 'POST' ? ++site.ecritures : 0;
    const sort = req.method === 'POST' ? site.sortEcriture(n, corps ?? '') : 'normal';
    if (sort === 'couper-avant') {
      req.socket.destroy();
      return;
    }
    const amont = requeteHttp(
      { host: url.hostname, port: url.port, path: chemin, method: req.method, headers: entetes },
      (r) => {
        if (sort === 'perdre-accuse') {
          // L'API a APPLIQUÉ l'écriture ; le client ne le saura jamais par cette réponse.
          r.resume();
          r.on('end', () => req.socket.destroy());
          return;
        }
        const h: Record<string, string> = {};
        for (const [k, v] of Object.entries(r.headers))
          if (typeof v === 'string' && !['connection', 'keep-alive', 'transfer-encoding'].includes(k)) h[k] = v;
        rep.writeHead(r.statusCode ?? 502, h);
        r.pipe(rep);
      },
    );
    amont.on('error', () => req.socket.destroy());
    amont.end(corps ?? undefined);
  };
  site.serveur.on('request', (req, rep) => {
    if (site.coupe) {
      req.socket.destroy();
      return;
    }
    const u = new URL(req.url ?? '/', 'http://x');
    site.vues.push(`${req.method ?? 'GET'} ${u.pathname}${u.search}`);
    const base = `/api/v1/hors-connexion`;
    const html = (statut: number, corps: string, cc?: string): void => {
      rep.writeHead(statut, {
        'content-type': 'text/html; charset=utf-8',
        ...(cc !== undefined ? { 'cache-control': cc } : {}),
      });
      rep.end(corps);
    };
    // Relais de la passerelle : `/_souverain/…` vers l'API (la même table que docs/exploitation/hors-connexion.md).
    if (u.pathname === '/_souverain/sw.js') {
      relayer(req, rep, `${base}/sites/${o.nom}/sw.js`, null);
      return;
    }
    if (u.pathname === '/_souverain/hors-connexion.js') {
      relayer(req, rep, `${base}/client.js`, null);
      return;
    }
    if (u.pathname === '/_souverain/politique') {
      relayer(req, rep, `${base}/sites/${o.nom}/politique`, null);
      return;
    }
    if (u.pathname === '/_souverain/actions' && req.method === 'POST') {
      const morceaux: Buffer[] = [];
      req.on('data', (m: Buffer) => morceaux.push(m));
      req.on('end', () => {
        relayer(req, rep, `${base}/sites/${o.nom}/actions`, Buffer.concat(morceaux).toString('utf8'));
      });
      return;
    }
    const taille = /^\/gros\/(\d+)\.(\d+)$/.exec(u.pathname);
    if (taille !== null) {
      rep.writeHead(200, { 'content-type': 'application/octet-stream', 'cache-control': 'public, max-age=60' });
      rep.end(Buffer.alloc(Number(taille[2]), 0x61));
      return;
    }
    switch (u.pathname) {
      case '/': {
        html(200, page('Accueil'));
        return;
      }
      case '/catalogue': {
        html(200, page('Catalogue'), 'public, max-age=60');
        return;
      }
      case '/produit/1':
      case '/produit/2': {
        html(200, page(`Produit ${u.pathname.slice(-1)}`));
        return;
      }
      case '/secret': {
        html(200, page('Non déclaré'));
        return;
      }
      case '/compte': {
        html(200, page('Mon compte'), 'private, max-age=0');
        return;
      }
      case '/sans-stockage': {
        html(200, page('Jamais stocké'), 'no-store');
        return;
      }
      case '/produit/rouge': {
        html(200, page('Variante'), 'private');
        return;
      }
      case '/droit': {
        if (site.droitAccorde) html(200, page('Droit accordé'), 'public');
        else html(403, page('Interdit'));
        return;
      }
      case '/page': {
        html(200, page('Avec requête'));
        return;
      }
      default: {
        html(404, page('Introuvable'));
        return;
      }
    }
  });
  await new Promise<void>((ok) => site.serveur.listen(0, '127.0.0.1', ok));
  const adr = site.serveur.address();
  if (adr === null || typeof adr === 'string') throw new Error('adresse du site inconnue');
  (site as { origine: string }).origine = `http://127.0.0.1:${String(adr.port)}`;
  return site;
}
