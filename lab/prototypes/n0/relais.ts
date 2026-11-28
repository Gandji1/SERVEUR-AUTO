/**
 * Prototype T0-07 du relais N0 (erratum E-01). Règles :
 *  - une origine par nom souverain, sous un domaine de contenus ; routage par le registre seul (E-14) ;
 *  - chaque Set-Cookie amont est réécrit en témoin « __Host- » (hôte seul, Secure, Path=/) ;
 *  - seuls les témoins « __Host- » sont transmis à l'amont, préfixe retiré : un témoin posé par un site voisin
 *    avec Domain= est ignoré, même sans inscription à la Public Suffix List ;
 *  - Service-Worker-Allowed et Alt-Svc retirés ; Forwarded posé par le relais, jamais repris du client.
 * Les modes « chemin » (schéma du TDR, l. 1062) et « sans-reecriture » existent pour l'essai témoin.
 * L'implantation définitive se fera dans la passerelle (Caddy, ADR-03) au ticket T4-02.
 */
import { createServer as creerHttps, type Server } from 'node:https';
import { request as requeteHttp, type IncomingHttpHeaders, type OutgoingHttpHeaders } from 'node:http';

export type Mode = 'origine' | 'chemin' | 'sans-reecriture';
export interface Route {
  readonly nom: string;
  readonly amont: number;
}

const PREFIXE = '__Host-';
const RETIRES_REPONSE = new Set(['service-worker-allowed', 'alt-svc', 'connection', 'keep-alive', 'transfer-encoding']);

export function reecrireSetCookie(valeur: string): string {
  const [paire = '', ...attributs] = valeur.split(';').map((s) => s.trim());
  const gardes = attributs.filter((a) => !/^(domain|path|secure)(=|$)/i.test(a));
  return [`${PREFIXE}${paire}`, 'Path=/', 'Secure', ...gardes].join('; ');
}

export function filtrerCookie(entete: string | undefined): string | undefined {
  if (entete === undefined) return undefined;
  const gardes = entete
    .split(';')
    .map((s) => s.trim())
    .filter((s) => s.startsWith(PREFIXE))
    .map((s) => s.slice(PREFIXE.length));
  return gardes.length > 0 ? gardes.join('; ') : undefined;
}

export function demarrerRelais(
  mode: Mode,
  routes: ReadonlyMap<string, Route>,
  tls: { key: string; cert: string },
  port: number,
): Promise<Server> {
  const serveur = creerHttps(tls, (req, res) => {
    const hote = (req.headers.host ?? '').split(':')[0] ?? '';
    let route: Route | undefined;
    let chemin = req.url ?? '/';
    if (mode === 'chemin') {
      const m = /^\/ouvrir\/([^/]+)(\/.*)?$/.exec(chemin);
      route = m?.[1] === undefined ? undefined : routes.get(m[1]);
      chemin = m?.[2] ?? '/';
    } else {
      route = routes.get(hote.split('.')[0] ?? '');
    }
    if (route === undefined) {
      res.writeHead(404).end('aucune route au registre');
      return;
    }
    const entetes: OutgoingHttpHeaders = { ...req.headers };
    for (const k of Object.keys(entetes))
      if (k === 'forwarded' || k.startsWith('x-forwarded-')) Reflect.deleteProperty(entetes, k);
    entetes['forwarded'] = `host=${route.nom};proto=https`;
    entetes['host'] = route.nom;
    const cookie = mode === 'origine' ? filtrerCookie(req.headers.cookie) : req.headers.cookie;
    if (cookie === undefined) Reflect.deleteProperty(entetes, 'cookie');
    else entetes['cookie'] = cookie;
    const amont = requeteHttp(
      { host: '127.0.0.1', port: route.amont, path: chemin, method: req.method, headers: entetes },
      (r) => {
        const sortie: IncomingHttpHeaders = {};
        for (const [k, v] of Object.entries(r.headers)) if (!RETIRES_REPONSE.has(k)) sortie[k] = v;
        const sc = r.headers['set-cookie'];
        if (sc !== undefined) sortie['set-cookie'] = mode === 'origine' ? sc.map(reecrireSetCookie) : sc;
        res.writeHead(r.statusCode ?? 502, sortie as OutgoingHttpHeaders);
        r.pipe(res);
      },
    );
    amont.on('error', () => res.writeHead(502).end());
    req.pipe(amont);
  });
  return new Promise((ok) =>
    serveur.listen(port, '127.0.0.1', () => {
      ok(serveur);
    }),
  );
}
