/**
 * T4-09 — redémarrage COMPLET, Internet débranché (CLU-03, INV-08) : un réseau Docker `--internal` (aucune route vers
 * l'extérieur), une base PostgreSQL à volume persistant et un service applicatif dans leurs conteneurs. On prouve
 * (1) que l'Internet est bien coupé (sortie TCP et résolution publique échouent), (2) que les données écrites avant
 * l'arrêt sont servies après l'arrêt de TOUS les conteneurs puis leur redémarrage, sans aucun accès extérieur.
 * Ressources préfixées `h34-`, retirées en fin. La vue DNS différenciée (DNS-14) est prouvée par dns.test.ts (T2-02) ; ici, un serveur de noms réel sert la zone locale avant et après le redémarrage, sans relayer un nom extérieur.
 * Non prouvé ici : redémarrage de machines physiques et coupure d'alimentation (matériel du MOA).
 */
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const R = new URL('../../', import.meta.url).pathname;
const RESEAU = 'h34-isole';
const VOLUME = 'h34-donnees';
const PG = 'h34-pg';
const SERVICE = 'h34-service';
const IMAGE_NODE = 'mirror.gcr.io/library/node:26.13.1-slim';
const IMAGE_BUSYBOX = 'mirror.gcr.io/library/busybox:latest';
const DNS = 'h34-dns';
const NOM_SITE = 'boutique.essai';
const ADRESSE_LOCALE = '10.77.8.31';
const verrou = readFileSync(new URL('../../versions.lock', import.meta.url), 'utf8');
const section = /\[postgresql\][^[]*?image = (\S+)\s+empreinte = (\S+)/.exec(verrou);
const IMAGE_PG = `${section?.[1] ?? ''}@${section?.[2] ?? ''}`;
const MODULES = realpathSync(`${R}node_modules`);
const dnsAuth = /\[pdns-auth\][^[]*?image = (\S+)\s+empreinte = (\S+)/.exec(verrou);
const IMAGE_DNS = `mirror.gcr.io/${(dnsAuth?.[1] ?? '').replace(/^docker\.io\//, '')}@${dnsAuth?.[2] ?? ''}`;
let dossierDns = '';

const docker = (...a: string[]): string =>
  execFileSync('docker', a, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 120_000 });
const essaie = (...a: string[]): { ok: boolean; sortie: string } => {
  try {
    return { ok: true, sortie: docker(...a) };
  } catch (e) {
    const x = e as { stdout?: string; stderr?: string };
    return { ok: false, sortie: `${x.stdout ?? ''}${x.stderr ?? ''}` };
  }
};
const psql = (sql: string): string =>
  docker('exec', PG, 'psql', '-U', 'postgres', '-d', 'postgres', '-At', '-c', sql).trim();
const nettoyer = (): void => {
  for (const n of [SERVICE, PG, DNS]) essaie('rm', '-f', n);
  if (dossierDns !== '') rmSync(dossierDns, { recursive: true, force: true });
  essaie('network', 'rm', RESEAU);
  essaie('volume', 'rm', VOLUME);
};
const attendrePg = (): void => {
  for (let i = 0; i < 60; i++) {
    if (essaie('exec', PG, 'pg_isready', '-h', '127.0.0.1', '-U', 'postgres').ok) return;
    execFileSync('sleep', ['1']);
  }
  throw new Error('PostgreSQL ne répond pas');
};

/** Le service : lit la base par le réseau isolé et tente de joindre Internet (doit échouer). */
const SCRIPT = `
const pg = require('pg');
(async () => {
  const c = new pg.Client({ host: '${PG}', user: 'postgres', password: 'essai', database: 'postgres' });
  await c.connect();
  const lignes = (await c.query('SELECT valeur FROM hc_essai ORDER BY id')).rows.map((r) => r.valeur);
  await c.end();
  let internet = 'coupe';
  try { await fetch('https://example.com', { signal: AbortSignal.timeout(4000) }); internet = 'joignable'; } catch {}
  console.log(JSON.stringify({ lignes, internet }));
})().catch((e) => { console.error(String(e)); process.exit(1); });
`;
const lire = (): { lignes: string[]; internet: string } => {
  const r = docker('exec', SERVICE, 'node', '-e', SCRIPT).trim().split('\n').at(-1) ?? '';
  return JSON.parse(r) as { lignes: string[]; internet: string };
};

beforeAll(() => {
  nettoyer();
  docker('network', 'create', '--internal', RESEAU);
  docker('volume', 'create', VOLUME);
  // L'image PostgreSQL tourne sous un utilisateur non privilégié (26) : le volume neuf lui est remis avant le premier démarrage.
  docker(
    'run',
    '--rm',
    '-v',
    `${VOLUME}:/donnees`,
    IMAGE_BUSYBOX,
    'sh',
    '-c',
    'chown 26:26 /donnees && chmod 700 /donnees',
  );
  docker(
    'run',
    '-d',
    '--name',
    PG,
    '--network',
    RESEAU,
    '-v',
    `${VOLUME}:/donnees`,
    IMAGE_PG,
    'bash',
    '-c',
    '[ -f /donnees/PG_VERSION ] || { echo essai > /tmp/pw && initdb -D /donnees -U postgres --encoding=UTF8 --locale=C --auth-local=trust --auth-host=scram-sha-256 --pwfile=/tmp/pw >/dev/null && echo "host all all 0.0.0.0/0 scram-sha-256" >> /donnees/pg_hba.conf; }; exec postgres -D /donnees -c listen_addresses="*" -c timezone=UTC -c fsync=on',
  );
  attendrePg();
  // Serveur de noms local de la région : zone du site servie depuis sa propre configuration, aucun résolveur extérieur.
  dossierDns = mkdtempSync(join(tmpdir(), 'h34-dns-'));
  mkdirSync(join(dossierDns, 'z'));
  writeFileSync(join(dossierDns, 'z', 'named.conf'), `zone "essai" { type master; file "/z/essai.zone"; };\n`);
  writeFileSync(
    join(dossierDns, 'z', 'essai.zone'),
    `$TTL 60\n@ IN SOA ns.essai. admin.essai. 1 3600 600 86400 60\n@ IN NS ns.essai.\nns IN A 10.77.8.1\nboutique IN A ${ADRESSE_LOCALE}\n`,
  );
  writeFileSync(
    join(dossierDns, 'z', 'pdns.conf'),
    'launch=bind\nbind-config=/z/named.conf\nlocal-address=0.0.0.0\nlocal-port=53\ndisable-syslog=yes\nloglevel=3\n',
  );
  chmodSync(join(dossierDns, 'z'), 0o755);
  for (const f of ['named.conf', 'essai.zone', 'pdns.conf']) chmodSync(join(dossierDns, 'z', f), 0o644);
  docker('run', '-d', '--name', DNS, '--network', RESEAU, '-v', `${dossierDns}/z:/z:ro`, IMAGE_DNS, '--config-dir=/z');
  docker(
    'run',
    '-d',
    '--name',
    SERVICE,
    '--network',
    RESEAU,
    '-v',
    `${MODULES}:/app/node_modules:ro`,
    '-w',
    '/app',
    IMAGE_NODE,
    'sleep',
    '3600',
  );
}, 240_000);
afterAll(nettoyer, 120_000);

describe('CLU-03 INV-08 : tout redémarre, Internet débranché', () => {
  it('INV-08 : le réseau est bien isolé — sortie TCP vers une adresse publique et résolution publique échouent', () => {
    const reseau = JSON.parse(docker('network', 'inspect', RESEAU)) as { Internal: boolean }[];
    expect(reseau[0]?.Internal).toBe(true);
    const tcp = essaie(
      'run',
      '--rm',
      '--network',
      RESEAU,
      IMAGE_BUSYBOX,
      'wget',
      '-T',
      '3',
      '-q',
      '-O',
      '-',
      'http://1.1.1.1',
    );
    expect(tcp.ok, tcp.sortie).toBe(false);
    const dns = essaie('run', '--rm', '--network', RESEAU, IMAGE_BUSYBOX, 'nslookup', 'example.com');
    expect(dns.ok, dns.sortie).toBe(false);
  });

  it('CLU-03 : les données écrites sont servies par le service, puis après arrêt et redémarrage de TOUS les conteneurs', () => {
    psql('CREATE TABLE hc_essai (id serial PRIMARY KEY, valeur text NOT NULL)');
    psql("INSERT INTO hc_essai (valeur) VALUES ('avant-coupure-1'), ('avant-coupure-2')");
    psql('CHECKPOINT');
    const avant = lire();
    expect(avant).toEqual({ lignes: ['avant-coupure-1', 'avant-coupure-2'], internet: 'coupe' });

    // Arrêt complet (base d'abord : arrêt propre), puis redémarrage dans l'ordre inverse, toujours sans Internet.
    docker('stop', '-t', '30', SERVICE, PG);
    for (const n of [PG, SERVICE]) expect(docker('inspect', '-f', '{{.State.Running}}', n).trim()).toBe('false');
    docker('start', PG);
    attendrePg();
    docker('start', SERVICE);
    const apres = lire();
    expect(apres).toEqual({ lignes: ['avant-coupure-1', 'avant-coupure-2'], internet: 'coupe' });
    // Le service écrit de nouveau : la région isolée vit seule.
    psql("INSERT INTO hc_essai (valeur) VALUES ('apres-redemarrage')");
    expect(lire().lignes).toEqual(['avant-coupure-1', 'avant-coupure-2', 'apres-redemarrage']);
  });

  it('CLU-03 : arrêt BRUTAL (kill) puis redémarrage : aucune écriture confirmée perdue', () => {
    psql("INSERT INTO hc_essai (valeur) VALUES ('confirmee-avant-kill')");
    docker('kill', PG);
    docker('start', PG);
    attendrePg();
    expect(lire().lignes).toContain('confirmee-avant-kill');
    expect(lire().internet).toBe('coupe');
  });

  const nslookup = (nom: string): { ok: boolean; sortie: string } => {
    const ip = docker('inspect', '-f', `{{(index .NetworkSettings.Networks "${RESEAU}").IPAddress}}`, DNS).trim();
    return essaie('run', '--rm', '--network', RESEAU, IMAGE_BUSYBOX, 'nslookup', nom, ip);
  };

  it('INV-08 : le nom du site se résout localement, Internet débranché, avant et après le redémarrage complet ; un nom extérieur n’est pas relayé', () => {
    for (let i = 0; i < 20 && !nslookup(NOM_SITE).ok; i++) execFileSync('sleep', ['1']);
    const avant = nslookup(NOM_SITE);
    expect(avant.ok, avant.sortie).toBe(true);
    expect(avant.sortie).toContain(ADRESSE_LOCALE);
    // Arrêt complet puis redémarrage du serveur de noms : la zone locale est servie sans rien chercher à l'extérieur.
    docker('restart', '-t', '5', DNS);
    let apres = nslookup(NOM_SITE);
    for (let i = 0; i < 20 && !apres.ok; i++) {
      execFileSync('sleep', ['1']);
      apres = nslookup(NOM_SITE);
    }
    expect(apres.ok, apres.sortie).toBe(true);
    expect(apres.sortie).toContain(ADRESSE_LOCALE);
    // Aucune récursion : un nom du monde extérieur n'est pas résolu (le serveur local n'est pas un relais ouvert).
    const dehors = nslookup('example.com');
    expect(dehors.ok, dehors.sortie).toBe(false);
  });
});
