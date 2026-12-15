/** Outils communs des bancs de passerelles (T2-05) : image construite, réseau, amont HTTP, client HTTPS, Caddy interne. */
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { request as httpsRequest } from 'node:https';
import type { AddressInfo } from 'node:net';
import { connect as tlsConnect } from 'node:tls';
import { join } from 'node:path';
import { RACINE_DEPOT } from './pki-outils.js';

export const docker = (args: string[], entree?: string): { status: number | null; sortie: string } => {
  const r = spawnSync('docker', args, { encoding: 'utf8', input: entree });
  return { status: r.status, sortie: `${r.stdout}${r.stderr}` };
};

export function construireImage(etiquette: string): void {
  const b = spawnSync('bash', [join(RACINE_DEPOT, 'infra/passerelle/construire.sh'), etiquette], { encoding: 'utf8' });
  if (b.status !== 0) throw new Error(`construction : ${`${b.stdout}${b.stderr}`.slice(-1500)}`);
}

export const attendre = async (cond: () => boolean | Promise<boolean>, ms: number, quoi: string): Promise<void> => {
  const fin = Date.now() + ms;
  for (;;) {
    if (await cond()) return;
    if (Date.now() > fin) throw new Error(`délai dépassé : ${quoi}`);
    await new Promise((ok) => setTimeout(ok, 400));
  }
};

export interface Banc {
  readonly reseau: string;
  readonly passerelleHote: string;
  /** Amont du banc : écho JSON ({octets, url}), joint par adresse IP littérale. */
  readonly amont: string;
  readonly nettoyer: () => void;
}

export async function ouvrirBanc(reseau: string): Promise<Banc> {
  if (docker(['network', 'create', reseau]).status !== 0) throw new Error('réseau du banc');
  const net = JSON.parse(docker(['network', 'inspect', reseau]).sortie) as {
    IPAM: { Config: { Gateway: string }[] };
  }[];
  const passerelleHote = net[0]?.IPAM.Config[0]?.Gateway ?? '';
  const serveur: Server = createServer((req, res) => {
    let n = 0;
    req.on('data', (c: Buffer) => (n += c.length));
    req.on('end', () => {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ url: req.url, octets: n }));
    });
  });
  await new Promise<void>((ok) => serveur.listen(0, '0.0.0.0', ok));
  return {
    reseau,
    passerelleHote,
    amont: `${passerelleHote}:${String((serveur.address() as AddressInfo).port)}`,
    nettoyer: () => {
      serveur.close();
      docker(['network', 'rm', reseau]);
    },
  };
}

/** Passerelle sur l'ENTRYPOINT réel de l'image (demarrer.sh) ; dossiers hôte dans `base`. Rend son adresse IP. */
export function lancerPasserelle(image: string, nom: string, banc: Banc, base: string, aliases: string[]): string {
  for (const d of ['sock', 'data', 'journal']) mkdirSync(join(base, d), { recursive: true });
  chmodSync(join(base, 'sock'), 0o700);
  const r = docker([
    'run',
    '-d',
    '--init',
    '--name',
    nom,
    '--network',
    banc.reseau,
    ...aliases.flatMap((x) => ['--network-alias', x]),
    '-v',
    `${join(base, 'sock')}:/run/passerelle`,
    '-v',
    `${join(base, 'data')}:/data`,
    '-v',
    `${join(base, 'journal')}:/var/log/passerelle`,
    image,
  ]);
  if (r.status !== 0) throw new Error(r.sortie);
  return docker([
    'inspect',
    '-f',
    `{{(index .NetworkSettings.Networks "${banc.reseau}").IPAddress}}`,
    nom,
  ]).sortie.trim();
}

/** Racine de l'autorité interne de Caddy (certificats internes du banc), lue dans la passerelle une fois créée. */
export const racineInterne = (nom: string): string =>
  docker(['exec', nom, 'cat', '/data/caddy/pki/authorities/local/root.crt']).sortie;

export interface Reponse {
  statut: number;
  corps: string;
}
export interface OptionsRequete {
  chemin?: string;
  methode?: string;
  corps?: Buffer | string;
  entetes?: Record<string, string>;
}
/** Client HTTPS : adresse IP, nom demandé par SNI, chaîne vérifiée contre `racine`. La réponse reçue prime sur une coupure. */
export function requete(ip: string, nom: string, racine: string, o: OptionsRequete = {}): Promise<Reponse> {
  return new Promise((resolve, reject) => {
    let vu: Reponse | null = null;
    const r = httpsRequest(
      {
        host: ip,
        port: 443,
        servername: nom,
        path: o.chemin ?? '/',
        method: o.methode ?? 'GET',
        headers: { host: nom, 'user-agent': 'banc-essai/1.0', ...(o.entetes ?? {}) },
        ca: racine,
        agent: false,
        timeout: 60_000,
      },
      (res) => {
        vu = { statut: res.statusCode ?? 0, corps: '' };
        const m: Buffer[] = [];
        res.on('data', (c: Buffer) => m.push(c));
        res.on('end', () => {
          resolve({ statut: res.statusCode ?? 0, corps: Buffer.concat(m).toString() });
        });
      },
    );
    r.on('error', (e) => {
      if (vu !== null) resolve(vu);
      else reject(e);
    });
    r.on('timeout', () => r.destroy(new Error('délai dépassé')));
    r.end(o.corps);
  });
}

export const certificatPret = (ip: string, nom: string, racine: string): Promise<boolean> =>
  new Promise((ok) => {
    const s = tlsConnect({ host: ip, port: 443, servername: nom, ca: racine }, () => {
      const bon = s.authorized;
      s.end();
      ok(bon);
    });
    s.on('error', () => {
      ok(false);
    });
  });

export function ecrire(dossier: string, nom: string, contenu: string): void {
  mkdirSync(dossier, { recursive: true });
  writeFileSync(join(dossier, nom), contenu);
}
