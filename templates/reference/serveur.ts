// Application de référence (T0-09, plan §8.2) : page d'environ 1 Mo, sondes de santé, API de lecture/écriture.
// Respecte le contrat double origine (E-03) : URL relatives uniquement.
import { randomBytes } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';

const TAILLE_PAGE = Number(process.env['TAILLE_PAGE'] ?? 1_000_000);
const charge = randomBytes(Math.floor(TAILLE_PAGE * 0.75)).toString('base64');
const PAGE =
  '<!doctype html><html lang="fr"><meta charset="utf-8"><title>Référence SouverainNet</title>' +
  `<link rel="stylesheet" href="/static/style.css"><h1>Boutique de référence</h1><div hidden>${charge}</div></html>`;
const articles = new Map<string, { id: string; cree: string }>();
let pret = true;

export function definirPret(v: boolean): void {
  pret = v;
}

export function traiter(req: IncomingMessage, res: ServerResponse): void {
  const url = new URL(req.url ?? '/', 'http://local');
  if (url.pathname === '/health/live') {
    res.writeHead(200).end('vivant');
  } else if (url.pathname === '/health/ready') {
    res.writeHead(pret ? 200 : 503).end(pret ? 'pret' : 'indisponible');
  } else if (url.pathname === '/' && req.method === 'GET') {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' }).end(PAGE);
  } else if (url.pathname === '/api/articles' && req.method === 'POST') {
    const id = req.headers['idempotency-key'];
    if (typeof id !== 'string' || id.length < 8) {
      res.writeHead(400).end('Idempotency-Key requise');
      return;
    }
    const existant = articles.get(id) ?? { id, cree: new Date().toISOString() };
    articles.set(id, existant);
    res.writeHead(201, { 'content-type': 'application/json' }).end(JSON.stringify(existant));
  } else if (url.pathname === '/api/articles' && req.method === 'GET') {
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ total: articles.size }));
  } else {
    res.writeHead(404).end();
  }
}
