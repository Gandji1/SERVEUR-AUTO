/**
 * T4-05 — application Android (clients/android) : le noyau Kotlin/JVM est construit et éprouvé, le gabarit de l'application
 * est contrôlé statiquement.
 *
 * Identifiants cités : CLI-12 (configuration et mises à jour signées, retour en arrière refusé), CLI-14 (proxy interne
 * borné : boucle locale, CONNECT 443), CLI-19 (aucune activation sans consentement visible), CLI-21 et CLI-28 (chaîne de
 * repli dans l'ordre), CLI-26 (appareil administré : décision signée du MOA, journal local), CLI-27 (lien d'application
 * vérifié : `autoVerify`, hôte et chemin `/ouvrir/`), CLI-20 et ADR-23 (le paquet de l'application est celui que la
 * passerelle déclare dans assetlinks.json), CLI-09 (aucun VPN), CLI-13 (aucune télémétrie), INV-02 (jamais le résolveur du
 * système pour un nom de l'écosystème), ADR-16 (Kotlin), ADR-24 (navigateur intégré, aucune modification du système).
 *
 * NON VÉRIFIÉ (ENG-07) : la compilation du module `app` (SDK Android injoignable), tout essai sur appareil réel (TST-42 :
 * liens vérifiés, attente de 24 h, WebView, vidéo, envoi de fichiers), toute signature réelle, tout magasin.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { RACINE } from './outils/agent.js';

const ANDROID = join(RACINE, 'clients/android');
const lire = (p: string): string => readFileSync(join(ANDROID, p), 'utf8');
const gradleDispo = spawnSync('gradle', ['--version'], { encoding: 'utf8' }).status === 0;

function sources(dossier: string): string[] {
  const sortie: string[] = [];
  for (const e of readdirSync(join(ANDROID, dossier), { withFileTypes: true })) {
    const rel = join(dossier, e.name);
    if (e.isDirectory()) sortie.push(...sources(rel));
    else sortie.push(rel);
  }
  return sortie;
}

describe('T4-05 : noyau Kotlin éprouvé par gradle', () => {
  const cas: { nom: string; ok: boolean }[] = [];
  beforeAll(() => {
    expect(gradleDispo, 'gradle est requis pour éprouver le noyau Android').toBe(true);
    rmSync(join(ANDROID, 'noyau/build/test-results'), { recursive: true, force: true });
    const r = spawnSync('gradle', [':noyau:test', '--no-daemon', '--rerun-tasks', '-q'], {
      cwd: ANDROID,
      encoding: 'utf8',
      timeout: 900_000,
      maxBuffer: 64 << 20,
    });
    expect(r.status, r.stdout + r.stderr).toBe(0);
    const dossier = join(ANDROID, 'noyau/build/test-results/test');
    for (const f of readdirSync(dossier).filter((x) => x.endsWith('.xml'))) {
      const xml = readFileSync(join(dossier, f), 'utf8');
      for (const m of xml.matchAll(/<testcase name="([^"]*)"[^>]*?(\/>|>([\s\S]*?)<\/testcase>)/g)) {
        cas.push({ nom: m[1] ?? '', ok: !/<failure|<error|<skipped/.test(m[3] ?? '') });
      }
    }
  }, 900_000);

  it('tous les essais du noyau ont tourné et réussi, aucun n’est ignoré', () => {
    expect(cas.length).toBeGreaterThanOrEqual(35);
    expect(cas.filter((c) => !c.ok).map((c) => c.nom)).toEqual([]);
  });

  it.each([
    ['CLI-12', 6],
    ['CLI-14', 1],
    ['CLI-19', 3],
    ['CLI-21', 4],
    ['CLI-26', 2],
    ['CLI-28', 6],
    ['CLI-01', 1],
    ['CLI-05', 1],
    ['INV-02', 3],
    ['SEC-11', 1],
    ['AUT-16', 1],
    ['CLI-06', 1],
  ])('%s : au moins %i essai(s) du noyau le citent et ont réussi', (id, n) => {
    const ceux = cas.filter((c) => c.nom.startsWith(id));
    expect(ceux.length).toBeGreaterThanOrEqual(n);
    expect(ceux.every((c) => c.ok)).toBe(true);
  });
});

describe('T4-05 : gabarit de l’application (contrôle statique)', () => {
  const manifeste = (): string => lire('app/src/main/AndroidManifest.xml');

  it('CLI-27 : lien d’application vérifié (autoVerify, https, chemin /ouvrir/, hôte à remplacer à la construction)', () => {
    const m = manifeste();
    expect(m).toContain('android:autoVerify="true"');
    expect(m).toContain('android:scheme="https"');
    expect(m).toContain('android:pathPrefix="/ouvrir/"');
    // L'hôte est un gabarit explicite : jamais un domaine inventé.
    expect(m).toContain('acces.DOMAINE-AMORCAGE-A-REMPLACER');
    expect(m).not.toMatch(/android:scheme="http"/);
  });

  it('CLI-20 ADR-23 : identifiant de paquet identique à celui que la passerelle déclare, aucune clé dans le dépôt', () => {
    const g = lire('app/build.gradle.kts');
    expect(g).toContain('applicationId = "net.souverain.navigateur"');
    expect(g).toContain('namespace = "net.souverain.navigateur"');
    expect(readFileSync(join(RACINE, 'contracts/src/android.ts'), 'utf8')).toContain('net.souverain.navigateur');
    const fichiers = sources('.').filter((f) => !f.startsWith('noyau/build') && !f.startsWith('.gradle'));
    expect(fichiers.filter((f) => /\.(jks|keystore|p12|pfx|pem|key)$/.test(f))).toEqual([]);
    expect(fichiers.map((f) => lire(f)).join('\n')).not.toMatch(
      /storePassword|keyPassword|BEGIN (RSA |EC )?PRIVATE KEY/,
    );
  });

  it('CLI-09 CLI-13 ADR-24 : un seul droit (INTERNET), ni VPN, ni accessibilité, ni sauvegarde, ni trafic en clair', () => {
    const m = manifeste();
    expect([...m.matchAll(/<uses-permission android:name="([^"]+)"/g)].map((x) => x[1])).toEqual([
      'android.permission.INTERNET',
    ]);
    expect(m).not.toMatch(/BIND_VPN_SERVICE|VpnService|BIND_ACCESSIBILITY|AccessibilityService|DeviceAdminReceiver/);
    expect(m).toContain('android:allowBackup="false"');
    expect(m).toContain('android:usesCleartextTraffic="false"');
    const net = lire('app/src/main/res/xml/network_security_config.xml');
    expect(net).toContain('cleartextTrafficPermitted="false"');
    expect(net).toContain('src="system"');
    expect(net).not.toContain('src="user"');
  });

  it('CLI-26 : l’appareil administré fournit la décision signée par les restrictions gérées', () => {
    expect(lire('app/src/main/res/xml/app_restrictions.xml')).toMatch(/decision_organisation"/);
    expect(manifeste()).toContain('android.content.APP_RESTRICTIONS');
  });

  it('CLI-19 : l’écran de consentement n’est pas dismissible et précède toute activation hors décision signée', () => {
    const a = lire('app/src/main/kotlin/net/souverain/navigateur/MainActivity.kt');
    expect(a).toContain('setCancelable(false)');
    expect(a).toContain('Politique.activation(');
    expect(a).toMatch(
      /is Activation\.Administree\) activer\(cfg, admin\.decision\.organisation\) else demanderConsentement\(cfg\)/,
    );
    // Aucune autre voie d'activation que la décision signée ou le bouton « Activer ».
    expect([...a.matchAll(/activer\(cfg, /g)]).toHaveLength(2);
  });

  it('INV-02 ADR-24 : le proxy ne touche que cette application (ProxyController), aucun réglage système, aucun VPN', () => {
    const a = lire('app/src/main/kotlin/net/souverain/navigateur/MainActivity.kt');
    expect(a).toContain('ProxyController');
    expect(a).not.toMatch(/VpnService|Settings\.Global|Settings\.Secure|DevicePolicyManager|KeyChain|installCaCert/);
  });

  it('ADR-16 : le noyau est en Kotlin pur JVM, sans API Android (donc éprouvé ici)', () => {
    const noyau = sources('noyau/src/main').map((f) => lire(f));
    expect(noyau.length).toBeGreaterThanOrEqual(6);
    for (const s of noyau) expect(s).not.toMatch(/^import android\./m);
    expect(lire('noyau/build.gradle.kts')).toContain('allWarningsAsErrors.set(true)');
    expect(existsSync(join(ANDROID, 'settings.gradle.kts'))).toBe(true);
  });
});
