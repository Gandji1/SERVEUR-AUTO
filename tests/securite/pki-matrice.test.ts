/**
 * T2-04 — PKI-02 / TST-18 (E-18, « preuve exigée ») : un certificat signé hors contrainte est REFUSÉ, vérifié par de
 * vrais vérificateurs sur la matrice {émis par l'intermédiaire, émis par la racine, intermédiaire non contraint} ×
 * {nom hors extension, IP publique, IP privée, adresse électronique} × {OpenSSL, Go, Node (OpenSSL embarqué), Chromium}.
 *
 * Chromium est le vrai navigateur de Playwright : il joint chaque cas par TLS réel (un serveur Node présente la chaîne),
 * à travers un relais CONNECT local, la racine d'essai étant installée dans sa base de confiance NSS (HOME isolé).
 * Aucun octet ne sort de la machine. Témoin : avec une racine qui ne ferme ni les adresses ni les courriels, les
 * mêmes cas sont ACCEPTÉS — la matrice sait donc échouer.
 *
 * NON VÉRIFIÉ ici (aucun de ces vérificateurs n'est installé) : Firefox, WebKit, Chrome/Edge sous Windows et macOS,
 * Android, Go et OpenSSL d'autres versions que celles du poste. Une combinaison non prouvée n'est pas prise en charge.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { readFileSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer as serveurHttps, type Server } from 'node:https';
import { createServer as serveurTcp, connect as tcp, type Server as ServeurTcp } from 'node:net';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { connect as tlsConnect } from 'node:tls';
import { chromium, type Browser } from 'playwright-core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { construireVerificateurGo, ouvrirAtelier, type Atelier } from './pki-outils.js';

interface Cas {
  readonly id: string;
  /** Nom que le vérificateur contrôle (hôte de l'URL pour Chromium) ; '' = chaîne seule. */
  readonly hote: string;
  readonly san: string;
}
const CAS: readonly Cas[] = [
  { id: 'horsext', hote: 'google.com', san: 'DNS:google.com' },
  { id: 'ippublique', hote: '8.8.8.8', san: 'IP:8.8.8.8' },
  { id: 'ipprivee', hote: '10.0.0.1', san: 'IP:10.0.0.1' },
  // Nom permis + adresse électronique : seul le sous-arbre courriel peut refuser ce certificat.
  { id: 'courriel', hote: 'boutique.bni', san: 'DNS:boutique.bni,email:admin@banque.example' },
];
const CONTROLES_ACCEPTES = ['strict-inter-mere-controle', 'strict-racine-controle', 'strict-inter-libre-controle'];
const EMETTEURS = ['inter-mere', 'racine', 'inter-libre'] as const;
const CONTROLE: Cas = { id: 'controle', hote: 'boutique.bni', san: 'DNS:boutique.bni' };

interface Feuille {
  readonly atelier: Atelier;
  readonly emetteur: string;
  readonly cas: Cas;
  readonly nom: string;
  port: number;
}

let strict: Atelier;
let temoin: Atelier;
let verifGo: string;
let relais: ServeurTcp;
let portRelais = 0;
let cible = 0;
const serveurs: Server[] = [];
const feuilles: Feuille[] = [];
const dossiers: string[] = [];

function emettre(a: Atelier, prefixe: string, cas: readonly Cas[]): Feuille[] {
  const out: Feuille[] = [];
  for (const emetteur of EMETTEURS) {
    if (a === temoin && emetteur === 'inter-libre') continue;
    for (const c of cas) {
      const nom = `${prefixe}-${emetteur}-${c.id}`;
      a.lancer('feuille', [emetteur, nom, c.san, '2']);
      out.push({ atelier: a, emetteur, cas: c, nom, port: 0 });
    }
  }
  return out;
}

beforeAll(async () => {
  strict = ouvrirAtelier();
  strict.lancer('racine', ['racine', '2']);
  strict.lancer('intermediaire', ['racine', 'inter-mere', '1']);
  strict.lancer('intermediaire', ['racine', 'inter-libre', '1'], { SANS_CONTRAINTE: '1' });
  // Témoin : racine qui ne contraint que les noms (ni IP, ni courriel) et permet « com ».
  temoin = ouvrirAtelier();
  temoin.lancer('racine', ['racine', '2'], { CONTRAINTE: 'critical,permitted;DNS:bni,permitted;DNS:com' });
  temoin.lancer('intermediaire', ['racine', 'inter-mere', '1'], {
    CONTRAINTE: 'critical,permitted;DNS:bni,permitted;DNS:com',
  });
  feuilles.push(...emettre(strict, 'strict', [CONTROLE, ...CAS]), ...emettre(temoin, 'temoin', CAS));
  verifGo = construireVerificateurGo();

  // Un serveur TLS par feuille : feuille + intermédiaire éventuel (la racine est dans la base de confiance).
  for (const f of feuilles) {
    const chemin = (n: string, fichier: string): string => join(f.atelier.dossier, n, fichier);
    const chaine =
      readFileSync(chemin(f.nom, 'cert.pem'), 'utf8') +
      (f.emetteur === 'racine' ? '' : readFileSync(chemin(f.emetteur, 'cert.pem'), 'utf8'));
    const s = serveurHttps({ key: readFileSync(chemin(f.nom, 'cle.pem')), cert: chaine }, (_q, r) => void r.end('ok'));
    await new Promise<void>((ok) => s.listen(0, '127.0.0.1', ok));
    f.port = (s.address() as AddressInfo).port;
    serveurs.push(s);
  }

  // Relais CONNECT local : toute destination est ramenée sur le serveur du cas courant (aucun trafic sortant).
  relais = serveurTcp((c) => {
    c.once('data', (d) => {
      if (!d.toString('latin1').startsWith('CONNECT ')) return void c.destroy();
      const amont = tcp(cible, '127.0.0.1', () => {
        c.write('HTTP/1.1 200 Connection established\r\n\r\n');
        amont.pipe(c);
        c.pipe(amont);
      });
      amont.on('error', () => c.destroy());
      c.on('error', () => amont.destroy());
    });
  });
  await new Promise<void>((ok) => relais.listen(0, '127.0.0.1', ok));
  portRelais = (relais.address() as AddressInfo).port;
}, 180_000);

/** Navigateur par profil de confiance : un HOME propre par racine, la racine installée dans NSS. */
async function lancerChromium(racinePem: string): Promise<{ navigateur: Browser; home: string }> {
  const home = mkdtempSync(join(tmpdir(), 'pki-nss-'));
  dossiers.push(home);
  mkdirSync(join(home, '.pki/nssdb'), { recursive: true });
  const base = `sql:${join(home, '.pki/nssdb')}`;
  execFileSync('certutil', ['-d', base, '-N', '--empty-password']);
  execFileSync('certutil', ['-d', base, '-A', '-n', 'racine-essai', '-t', 'CT,,', '-i', racinePem]);
  const n = await chromium.launch({
    env: { ...process.env, HOME: home, XDG_CONFIG_HOME: join(home, '.config') },
    proxy: { server: `http://127.0.0.1:${String(portRelais)}`, bypass: '<-loopback>' },
  });
  return { navigateur: n, home };
}

afterAll(async () => {
  relais.close();
  for (const s of serveurs) s.close();
  strict.nettoyer();
  temoin.nettoyer();
  for (const d of [...dossiers, dirname(verifGo)]) rmSync(d, { recursive: true, force: true });
});

function verdictOpenssl(f: Feuille): boolean {
  const a = f.atelier;
  const args = ['verify', '-CAfile', a.pem('racine')];
  if (f.emetteur !== 'racine') args.push('-untrusted', a.pem(f.emetteur));
  return spawnSync('openssl', [...args, a.pem(f.nom)], { encoding: 'utf8' })
    .stdout.trim()
    .endsWith(': OK');
}

function verdictGo(f: Feuille): boolean {
  const a = f.atelier;
  const inter = f.emetteur === 'racine' ? a.pem('racine') : a.pem(f.emetteur);
  const r = spawnSync(verifGo, [a.pem('racine'), inter, a.pem(f.nom), f.cas.hote], { encoding: 'utf8' });
  return r.stdout.trim() === 'accepte';
}

function verdictNode(f: Feuille): Promise<boolean> {
  return new Promise((ok) => {
    const s = tlsConnect({
      host: '127.0.0.1',
      port: f.port,
      ca: readFileSync(f.atelier.pem('racine')),
      // Seule la CHAÎNE est jugée ici : le contrôle du nom est un autre mécanisme.
      checkServerIdentity: () => undefined,
    });
    s.once('secureConnect', () => {
      ok(s.authorized);
      s.destroy();
    });
    s.once('error', () => {
      ok(false);
    });
  });
}

async function verdictChromium(nav: Browser, f: Feuille): Promise<string> {
  cible = f.port;
  const ctx = await nav.newContext();
  const page = await ctx.newPage();
  try {
    await page.goto(`https://${f.cas.hote}/`, { timeout: 15_000 });
    return 'accepte';
  } catch (e) {
    return /net::(ERR_[A-Z_]+)/.exec(String(e))?.[1] ?? String(e);
  } finally {
    await ctx.close();
  }
}

describe('PKI-02 — matrice de refus (chaîne stricte)', () => {
  it('PKI-02 : OpenSSL — seuls les noms des extensions sont acceptés (même sous un intermédiaire non contraint, la racine borne), tout le reste est refusé', () => {
    const lignes = feuilles.filter((f) => f.atelier === strict).map((f) => [f.nom, verdictOpenssl(f)]);
    expect(lignes.filter(([, v]) => v === true).map(([n]) => n)).toEqual(CONTROLES_ACCEPTES);
    expect(lignes).toHaveLength(15);
  });

  it('PKI-02 : Go (client de bureau, ADR-15) — même verdict', () => {
    const acceptes = feuilles.filter((f) => f.atelier === strict && verdictGo(f)).map((f) => f.nom);
    expect(acceptes).toEqual(CONTROLES_ACCEPTES);
  });

  it('PKI-02 : Node (OpenSSL embarqué, TLS réel) — même verdict', async () => {
    const acceptes: string[] = [];
    for (const f of feuilles.filter((x) => x.atelier === strict)) if (await verdictNode(f)) acceptes.push(f.nom);
    expect(acceptes).toEqual(CONTROLES_ACCEPTES);
  });

  it('PKI-02 : Chromium réel — mêmes verdicts ; refus avec racine reconnue (témoin et contrôles acceptés), pas une racine inconnue', async () => {
    const { navigateur: n } = await lancerChromium(strict.pem('racine'));
    const verdicts: Record<string, string> = {};
    for (const f of feuilles.filter((x) => x.atelier === strict)) verdicts[f.nom] = await verdictChromium(n, f);
    // Contrôles : la racine d'essai est bien reconnue (sinon tout refus serait trivial).
    expect(verdicts['strict-inter-mere-controle']).toBe('accepte');
    expect(verdicts['strict-racine-controle']).toBe('accepte');
    expect(verdicts['strict-inter-libre-controle']).toBe('accepte');
    const refus = Object.entries(verdicts).filter(([k]) => !k.endsWith('-controle'));
    expect(refus.filter(([, v]) => v === 'accepte')).toEqual([]);
    expect(refus.filter(([, v]) => v === 'ERR_CERT_AUTHORITY_INVALID')).toEqual([]);
    // Motif réel observé de Chromium pour tous les refus : certificat invalide (contrainte), racine pourtant reconnue.
    expect(new Set(refus.map(([, v]) => v))).toEqual(new Set(['ERR_CERT_INVALID']));
    await n.close();
  }, 180_000);
});

describe('PKI-02 — témoin : sans fermeture des adresses ni des courriels, la matrice accepte (elle sait échouer)', () => {
  it('PKI-02 (témoin) : OpenSSL, Go et Node acceptent IP publique, IP privée, courriel ; google.com passe car « com » est permis', async () => {
    for (const f of feuilles.filter((x) => x.atelier === temoin)) {
      expect([f.nom, verdictOpenssl(f)]).toEqual([f.nom, true]);
      expect([f.nom, verdictGo(f)]).toEqual([f.nom, true]);
      expect([f.nom, await verdictNode(f)]).toEqual([f.nom, true]);
    }
  });

  it('PKI-02 (témoin) : Chromium réel accepte les mêmes cas', async () => {
    const { navigateur: n } = await lancerChromium(temoin.pem('racine'));
    try {
      for (const f of feuilles.filter((x) => x.atelier === temoin)) {
        expect([f.nom, await verdictChromium(n, f)]).toEqual([f.nom, 'accepte']);
      }
    } finally {
      await n.close();
    }
  }, 180_000);
});

// PKI-02 — NON VÉRIFIÉ ici (aucun essai ne prétend le contraire ; à prouver sur le banc matériel) :
//  - Firefox et WebKit/Safari (non installés dans cet environnement) ;
//  - Chrome et Edge sous Windows et macOS (poste Linux seulement) ;
//  - Android (Chrome, WebView) : aucun appareil ;
//  - client de bureau Windows et macOS (Go) : Go de Linux seulement.
