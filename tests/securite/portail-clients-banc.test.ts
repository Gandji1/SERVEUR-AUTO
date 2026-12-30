/**
 * D32 (décision de l'utilisateur, à signer) — lien PUBLIC du portail des clients : comportement de Caddy RÉEL (image locale de la
 * passerelle : Caddy 2 + Coraza + limitation de débit), configuration GÉNÉRÉE par genererConfiguration. L'hôte du portail sert la
 * racine comme portail.html et les routes d'API du portail, et RIEN d'autre (404 par défaut, même quand l'amont répondrait) : ni la
 * console, ni les routes de plateforme, ni une action de plateforme sur une organisation, ni une remontée de chemin ; il répond à toute
 * source (le lien est public) ; les autres sites ne sont pas touchés. Amont : un serveur HTTP réel qui sert tout ce qui existe. Réseau
 * Docker d'essai (préfixe h55-), supprimé en fin d'essai. NON VÉRIFIÉ : certificat public (ici : autorité interne de Caddy), passerelle
 * derrière un répartiteur, WAF avec le vrai trafic d'un navigateur.
 */
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  CHEMINS_SUSPECTS_REGEXP,
  genererConfiguration,
  type RoutePasserelle,
} from '../../apps/api/src/domaine/passerelles.js';

const IMAGE = 'a5-passerelle:essai';
const IMAGE_AMONT = 'mirror.gcr.io/library/python:3.13-slim';
const docker = (args: string[], timeout = 60_000) => spawnSync('docker', args, { encoding: 'utf8', timeout });
const disponible =
  spawnSync('docker', ['image', 'inspect', IMAGE], { encoding: 'utf8' }).status === 0 &&
  spawnSync('docker', ['image', 'inspect', IMAGE_AMONT], { encoding: 'utf8' }).status === 0;

const SOUS_RESEAU = '10.155.52.0/24';
const IP = { passerelle: '10.155.52.2', client: '10.155.52.3', amont: '10.155.52.4', dehors: '10.155.52.200' };
const RESEAU = `h55-por-${String(process.pid)}`;
const HOTE = 'portail.exemple.invalid';
const UUID = '0193a2c7-4528-76a3-8464-8731ba3c318f';
const T0 = new Date('2026-12-01T00:00:00Z');
const route = (nom: string): RoutePasserelle => ({
  nom,
  amont: `${IP.amont}:8080`,
  enLigneLe: T0,
  niveauCrs: 2,
  websocket: true,
  corpsMaxOctets: 1_048_576,
  debitParMinute: 600,
  actif: true,
});
const OPTIONS = {
  maintenant: new Date('2026-12-30T00:00:00Z'),
  socketAdmin: '/run/passerelle/admin.sock',
  dossierJournal: '/var/log/passerelle',
  dossierDonnees: '/data',
  certificatsInternes: true,
};

let dossier = '';
/** Requête HTTPS d'une adresse source donnée ; `chemin` est envoyé tel quel (--path-as-is) ; renvoie le statut et le corps. */
const requete = (
  chemin: string,
  o: { hote?: string; depuis?: string; methode?: string } = {},
): { statut: string; corps: string } => {
  const hote = o.hote ?? HOTE;
  const depuis = o.depuis ?? IP.client;
  const r = docker([
    'run',
    '--rm',
    '--network',
    RESEAU,
    '--ip',
    depuis,
    '--add-host',
    `${hote}:${IP.passerelle}`,
    IMAGE,
    'curl',
    '-sk',
    '--path-as-is',
    '--max-time',
    '10',
    '-X',
    o.methode ?? 'GET',
    '-w',
    '\n%{http_code}',
    `https://${hote}${chemin}`,
  ]);
  const lignes = r.stdout.trimEnd().split('\n');
  return { statut: lignes.pop() ?? '', corps: lignes.join('\n').trim() };
};

describe.skipIf(!disponible)('D32 : Caddy réel, hôte public du portail des clients', () => {
  beforeAll(async () => {
    dossier = mkdtempSync(join(tmpdir(), 'h55-banc-'));
    const c = genererConfiguration([route(HOTE), route('boutique.exemple.invalid')], [], {
      ...OPTIONS,
      portailClients: { hote: HOTE },
    });
    expect(c.anomalies).toEqual([]);
    writeFileSync(join(dossier, 'Caddyfile'), c.caddyfile);
    expect(docker(['network', 'create', '--subnet', SOUS_RESEAU, RESEAU]).status).toBe(0);
    // Amont : sert TOUT ce qui existe, y compris la console (index.html) et des routes de plateforme : seule la passerelle les arrête.
    // L'amont NORMALISE le chemin (comme un serveur naïf) : sans le refus de la passerelle, `/api/v1/applications/../audit` atteindrait `audit`.
    const amont = `
import http.server, posixpath, urllib.parse
PAGES = {
  '/index.html': 'console-ko', '/portail.html': 'portail-ok', '/assets/app.js': 'asset-ok',
  '/api/v1/moi': 'moi-ok', '/api/v1/tarifs': 'tarifs-ok', '/api/v1/connexion': 'connexion-ok', '/api/v1/audit': 'audit-ok',
  '/api/v1/settings': 'settings-ok', '/api/v1/sessions': 'sessions-ok', '/api/v1/nodes': 'nodes-ok', '/api/v1/events': 'events-ok',
  '/api/v1/organizations': 'organisations-ok', '/api/v1/organizations/index.json': 'organisations-ok',
  '/api/v1/organizations/${UUID}/actions/suspendre': 'suspendre-ok', '/api/v1/organizations/${UUID}/actions/renommer': 'renommer-ok',
  '/plateforme/': 'plateforme-ko', '/plateforme/index.html': 'plateforme-ko', '/api/v1/applications/liste': 'applis-ok',
}
class H(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        chemin = posixpath.normpath(urllib.parse.unquote(self.path.split('?')[0]))
        if self.path.endswith('/') and chemin != '/': chemin += '/'
        corps = PAGES.get(chemin)
        self.send_response(200 if corps is not None else 404); self.end_headers()
        self.wfile.write((corps or 'absent').encode())
    def log_message(self, *a): pass
http.server.ThreadingHTTPServer(('0.0.0.0', 8080), H).serve_forever()
`;
    expect(
      docker([
        'run',
        '-d',
        '--name',
        `${RESEAU}-amont`,
        '--network',
        RESEAU,
        '--ip',
        IP.amont,
        IMAGE_AMONT,
        'python',
        '-c',
        amont,
      ]).status,
    ).toBe(0);
    const p = docker([
      'run',
      '-d',
      '--name',
      `${RESEAU}-passerelle`,
      '--network',
      RESEAU,
      '--ip',
      IP.passerelle,
      '-v',
      `${dossier}/Caddyfile:/tmp/Caddyfile:ro`,
      IMAGE,
      'sh',
      '-c',
      'mkdir -p /run/passerelle /var/log/passerelle /data && chmod 700 /run/passerelle && exec caddy run --config /tmp/Caddyfile --adapter caddyfile',
    ]);
    expect(p.status, p.stderr).toBe(0);
    for (let i = 0; i < 60; i += 1) {
      if (requete('/').statut === '200') break;
      await new Promise((ok) => setTimeout(ok, 1000));
    }
  }, 180_000);
  afterAll(() => {
    for (const n of ['passerelle', 'amont']) docker(['rm', '-f', `${RESEAU}-${n}`]);
    docker(['network', 'rm', RESEAU]);
    if (dossier !== '') rmSync(dossier, { recursive: true, force: true });
  }, 60_000);

  it('D32 : la racine de l’hôte du portail sert portail.html, jamais la console ; la page, ses ressources et ses routes d’API répondent', () => {
    const racine = requete('/');
    expect([racine.statut, racine.corps]).toEqual(['200', 'portail-ok']);
    expect(requete('/portail.html').corps).toBe('portail-ok');
    expect(requete('/assets/app.js').corps).toBe('asset-ok');
    for (const [chemin, corps] of [
      ['/api/v1/moi', 'moi-ok'],
      ['/api/v1/tarifs', 'tarifs-ok'],
      ['/api/v1/connexion', 'connexion-ok'],
      ['/api/v1/applications/liste', 'applis-ok'],
      [`/api/v1/organizations/${UUID}/actions/renommer`, 'renommer-ok'],
    ] as const)
      expect(requete(chemin), chemin).toEqual({ statut: '200', corps });
  }, 120_000);

  it('D32 : SEC-01 — ni la console, ni une route de plateforme, ni une action de plateforme sur une organisation : 404 sans joindre l’amont', () => {
    for (const chemin of [
      '/index.html',
      '/plateforme/',
      '/plateforme/index.html',
      '/api/v1/audit',
      '/api/v1/settings',
      '/api/v1/sessions',
      '/api/v1/nodes',
      '/api/v1/organizations/index.json',
      `/api/v1/organizations/${UUID}/actions/suspendre`,
      '/api/v1/events',
    ]) {
      const r = requete(chemin);
      expect([r.statut, r.corps], chemin).toEqual(['404', 'Introuvable']);
    }
  }, 180_000);

  it('D32 : remontée de chemin, double barre, séparateurs encodés : refusés avant tout relais', () => {
    // Caddy fusionne les barres doubles et nettoie le chemin AVANT la comparaison : `//api/v1/moi` est la route permise `moi`, ce n'est pas un contournement.
    for (const chemin of [
      '/api/v1/applications/../audit',
      '/api/v1/applications/%2e%2e/audit',
      '/api/v1/applications/..%2faudit',
      '/api/v1/applications/%2E%2E%2Faudit',
      '//api/v1/audit',
      '/api/v1//audit',
      '/assets/../index.html',
      // Normalisés, ces chemins donneraient une route PERMISE : la passerelle (refus des chemins suspects, ou pare-feu applicatif) les arrête avant le relais.
      '/api/v1/audit/../moi',
      '/assets/../portail.html',
    ]) {
      const r = requete(chemin);
      expect(r.corps, chemin).not.toMatch(/-ok|-ko/);
      expect(['404', '403', '400'], chemin).toContain(r.statut);
    }
  }, 180_000);

  it('D32 : le lien est PUBLIC : une source quelconque est servie, sans liste blanche', () => {
    expect(requete('/', { depuis: IP.dehors })).toEqual({ statut: '200', corps: 'portail-ok' });
  }, 60_000);

  it('D32 : un autre site de la passerelle n’est pas touché (sa console reste ce que l’amont sert)', () => {
    const r = requete('/index.html', { hote: 'boutique.exemple.invalid' });
    expect([r.statut, r.corps]).toEqual(['200', 'console-ko']);
  }, 60_000);
});

describe('D32 : configuration générée pour le portail des clients (sans conteneur)', () => {
  const rt = (nom: string): RoutePasserelle => route(nom);
  it('SEC-01 : option absente : l’hôte est un site ordinaire, sans refus par défaut ni réécriture de la racine', () => {
    const c = genererConfiguration([rt(HOTE)], [], OPTIONS);
    expect(c.anomalies).toEqual([]);
    expect(c.caddyfile).not.toMatch(/portail_permis|portail\.html/);
  });
  it('SEC-01 : option présente : liste fermée, chemins suspects refusés, racine = portail.html ; un autre hôte n’est pas touché', () => {
    const c = genererConfiguration([rt(HOTE), rt('boutique.exemple.invalid')], [], {
      ...OPTIONS,
      portailClients: { hote: HOTE },
    });
    expect(c.anomalies).toEqual([]);
    expect(c.caddyfile.match(/portail_permis/g)).toHaveLength(1);
    expect(c.caddyfile.match(/rewrite @portail_racine \/portail\.html/g)).toHaveLength(1);
    expect(c.caddyfile).not.toMatch(/remote_ip/);
  });
  it('SEC-01 : l’expression des chemins suspects retient les remontées, doubles barres et barres inverses, et laisse passer les chemins du portail', () => {
    const suspect = new RegExp(CHEMINS_SUSPECTS_REGEXP);
    for (const ko of ['/a/../b', '/..', '/a/.', '//x', '/a//b', '/a\\\\b', '/./x'])
      expect(suspect.test(ko), ko).toBe(true);
    for (const ok of [
      '/',
      '/portail.html',
      '/assets/app-1a2b.js',
      '/api/v1/moi',
      `/api/v1/organizations/${UUID}/actions/renommer`,
    ])
      expect(suspect.test(ok), ok).toBe(false);
  });
  it('SEC-01 : hôte invalide, ou égal à celui de l’accès administrateur : refusé à la génération (échec fermé)', () => {
    for (const hote of ['PORTAIL', 'portail', 'a b.exemple.invalid', '']) {
      expect(() => genererConfiguration([rt(HOTE)], [], { ...OPTIONS, portailClients: { hote } }), hote).toThrow();
    }
    expect(() =>
      genererConfiguration([rt(HOTE)], [], {
        ...OPTIONS,
        accesAdmin: { hote: HOTE, reseau: '10.60.0.0/24' },
        portailClients: { hote: HOTE },
      }),
    ).toThrow(/administrat|panneau/);
  });
  it('SEC-01 : route absente du registre : anomalie signalée, le portail n’est PAS exposé', () => {
    const c = genererConfiguration([rt('boutique.exemple.invalid')], [], {
      ...OPTIONS,
      portailClients: { hote: HOTE },
    });
    expect(c.anomalies.join('\n')).toMatch(/portail des clients.*absente du registre/);
    expect(c.caddyfile).not.toContain(HOTE);
  });
  it('SEC-01 : la liste fermée admet le portail et ses routes, et refuse la console, la plateforme et les actions de plateforme', () => {
    const c = genererConfiguration([rt(HOTE)], [], { ...OPTIONS, portailClients: { hote: HOTE } });
    const m = /@hors_portail not path_regexp portail_permis `([^`]+)`/.exec(c.caddyfile);
    expect(m).not.toBeNull();
    const permis = new RegExp((m as RegExpExecArray)[1] as string);
    for (const ok of [
      '/',
      '/portail.html',
      '/assets/app-1a2b.js',
      '/api/v1/moi',
      '/api/v1/tarifs',
      '/api/v1/connexion',
      '/api/v1/connexion/retour',
      '/api/v1/portail/deconnexion',
      '/api/v1/applications',
      `/api/v1/organizations/${UUID}/actions/renommer`,
    ])
      expect(permis.test(ok), ok).toBe(true);
    for (const ko of [
      '/index.html',
      '/plateforme/',
      '/api/v1/audit',
      '/api/v1/organizations',
      `/api/v1/organizations/${UUID}/actions/suspendre`,
      '/api/v1/moi/../audit',
      '/assets/../index.html',
    ])
      expect(permis.test(ko), ko).toBe(false);
  });
});
