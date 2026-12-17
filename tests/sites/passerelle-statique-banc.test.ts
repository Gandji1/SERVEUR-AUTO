/**
 * T2-13 — ADR-20, APP-18 : la route d'un site statique, GÉNÉRÉE par passerelles.ts, sur Caddy + Coraza RÉELS (image de
 * infra/passerelle, bancs de tests/securite) : lecture seule (405 pour toute méthode d'écriture, sans que l'amont soit
 * contacté), CSP stricte sur chaque réponse, nom d'hôte du compartiment présenté à l'amont. Une route ordinaire, sur la
 * même passerelle, ne reçoit ni l'un ni l'autre.
 *
 * NON VÉRIFIÉ : Garage derrière cette passerelle (éprouvé par tests/grappe/sites-statiques.test.ts) ; certificat public.
 */
import { randomBytes } from 'node:crypto';
import { chmodSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { genererConfiguration, type RoutePasserelle } from '../../apps/api/src/domaine/passerelles.js';
import { CSP_SITE_STATIQUE } from '../../apps/api/src/domaine/site-statique.js';
import { executeurProcessus, SCRIPT_APPLICATION } from '../../apps/api/src/infra/passerelle-porte.js';
import {
  attendre,
  certificatPret,
  construireImage,
  docker,
  lancerPasserelle,
  ouvrirBanc,
  racineInterne,
  type Banc,
} from '../securite/passerelles-banc-outils.js';
import { requeteComplete } from './outils-site.js';

const sfx = randomBytes(4).toString('hex');
// Image construite à chaque exécution depuis infra/passerelle (comme tests/securite/passerelles-banc.test.ts) : une image
// « essai » restée d'une version antérieure n'a pas la socket d'administration d'aujourd'hui. SOUVERAIN_IMAGE_PASSERELLE
// désigne une image déjà construite depuis ce dépôt.
const IMAGE_EXISTANTE = process.env['SOUVERAIN_IMAGE_PASSERELLE'] ?? '';
const IMAGE = IMAGE_EXISTANTE !== '' ? IMAGE_EXISTANTE : `a5-passerelle:c4-${sfx}`;
const GW = `c1-pass-statique-${sfx}`;
const HOTE_SITE = 's-exemple-0a1b2c3d.web.souverain.internal';
let banc: Banc;
let amont: Server;
let amontAdresse = '';
let dossier = '';
let ip = '';
let racine = '';
const vus: { methode: string; host: string; url: string }[] = [];

beforeAll(async () => {
  if (IMAGE !== IMAGE_EXISTANTE) construireImage(IMAGE);
  banc = await ouvrirBanc(`c1-pass-statique-${sfx}`);
  amont = createServer((req, res) => {
    vus.push({ methode: req.method ?? '', host: req.headers.host ?? '', url: req.url ?? '' });
    req.resume();
    res.setHeader('content-type', 'text/html');
    res.end(req.method === 'HEAD' ? undefined : '<!doctype html><title>amont</title>');
  });
  await new Promise<void>((ok) => amont.listen(0, '0.0.0.0', ok));
  amontAdresse = `${banc.passerelleHote}:${String((amont.address() as AddressInfo).port)}`;
  dossier = mkdtempSync(join(tmpdir(), 'c1-pass-statique-'));
  chmodSync(dossier, 0o755);
  ip = lancerPasserelle(IMAGE, GW, banc, join(dossier, 'gw'), ['statique.exemple', 'ordinaire.exemple']);
  const route = (nom: string, o: Partial<RoutePasserelle>): RoutePasserelle => ({
    nom,
    amont: amontAdresse,
    enLigneLe: new Date(Date.now() - 30 * 86_400_000),
    niveauCrs: 2,
    websocket: false,
    corpsMaxOctets: 1_048_576,
    debitParMinute: 6000,
    actif: true,
    ...o,
  });
  const c = genererConfiguration(
    [route('statique.exemple', { hoteAmont: HOTE_SITE }), route('ordinaire.exemple', {})],
    [],
    {
      maintenant: new Date(),
      socketAdmin: '/run/passerelle/admin.sock',
      dossierJournal: '/var/log/passerelle',
      dossierDonnees: '/data',
      certificatsInternes: true,
    },
  );
  expect(c.anomalies).toEqual([]);
  // L'ENTRYPOINT de l'image lance Caddy : on n'applique qu'une fois la socket d'administration ouverte.
  await attendre(
    () => docker(['exec', GW, 'test', '-S', '/run/passerelle/admin.sock']).status === 0,
    60_000,
    'socket d’administration de la passerelle',
  );
  expect(
    await executeurProcessus(['docker', 'exec', '-i', GW, 'sh', '-c', SCRIPT_APPLICATION], c.caddyfile, 120_000),
  ).toBe(0);
  await attendre(
    () => {
      racine = racineInterne(GW);
      return racine.includes('BEGIN CERTIFICATE');
    },
    60_000,
    'racine interne',
  );
  for (const n of ['statique.exemple', 'ordinaire.exemple'])
    await attendre(() => certificatPret(ip, n, racine), 60_000, `certificat de ${n}`);
}, 900_000);

afterAll(() => {
  docker(['rm', '-f', GW]);
  if (IMAGE !== IMAGE_EXISTANTE) docker(['rmi', '-f', IMAGE]);
  amont.close();
  banc.nettoyer();
  if (dossier !== '') rmSync(dossier, { recursive: true, force: true });
}, 120_000);

const appel = (nom: string, methode: string, chemin = '/x'): ReturnType<typeof requeteComplete> =>
  requeteComplete(ip, nom, racine, {
    methode,
    chemin,
    corps: methode === 'GET' || methode === 'HEAD' ? '' : '{"donnees":1}',
  });

describe('T2-13 — ADR-20, APP-18 : route statique sur Caddy réel (lecture seule, CSP, hôte du compartiment)', () => {
  it.each(['PUT', 'POST', 'DELETE', 'PATCH', 'PROPFIND', 'TRACE'])(
    'ADR-20 : %s sur un site statique → 405 « lecture seule », l’amont n’est PAS contacté',
    async (m) => {
      const avant = vus.length;
      const r = await appel('statique.exemple', m);
      expect(r.statut).toBe(405);
      expect(r.corps).toContain('Site statique : lecture seule');
      expect(vus.length).toBe(avant);
    },
  );

  it.each(['GET', 'HEAD', 'OPTIONS'])(
    'ADR-20, APP-18 : %s sur un site statique atteint l’amont, avec le nom d’hôte du compartiment, et la réponse porte la CSP stricte',
    async (m) => {
      const avant = vus.length;
      const r = await appel('statique.exemple', m, '/index.html');
      expect(r.statut).toBe(200);
      expect(vus.length).toBe(avant + 1);
      expect(vus.at(-1)).toEqual({ methode: m, host: HOTE_SITE, url: '/index.html' });
      expect(r.entetes['content-security-policy']).toBe(CSP_SITE_STATIQUE);
    },
  );

  it('ADR-20 (témoin) : une route ordinaire de la même passerelle laisse passer POST, sans CSP de site, avec son propre hôte', async () => {
    const r = await appel('ordinaire.exemple', 'POST');
    expect(r.statut).toBe(200);
    expect(vus.at(-1)?.host).toBe('ordinaire.exemple');
    expect(r.entetes['content-security-policy']).not.toBe(CSP_SITE_STATIQUE);
  });
});
