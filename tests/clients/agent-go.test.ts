/**
 * Client de bureau SouverainNet (clients/agent, Go) : essais de l'agent lui-même.
 *
 * Identifiants cités : CLI-06 et CLI-14 (résolution des seules extensions signées, écoute de bouclage, sans privilège,
 * rejet de tout autre nom), INV-02 (aucune requête hors extension n'atteint l'amont), CLI-07 et CLI-13 (aucun trafic
 * classique ni télémétrie), CLI-08 (taille et mémoire mesurées sur le vrai exécutable), CLI-09 (aucune icône : aucun
 * composant graphique), CLI-10 et CLI-16 (sauvegarde avant modification, retrait qui rétablit l'état antérieur),
 * CLI-11 (paquet altéré, ancien ou révoqué refusé ; retour arrière), CLI-12 (configuration signée, cache, rotation de
 * clé), CLI-15 et INV-08 (repli sur les résolveurs locaux), CLI-17 (sonde d'activité face aux restrictions des
 * navigateurs), INV-03 (aucune modification sans accord), SEC-11 (signature au format cosign), ENG-07 (mesures réelles).
 *
 * Le fond de chaque exigence est dans les tests Go (go test, vrais sockets, vrais exécutables) : ce fichier les LANCE,
 * exige que chacun nommé ci-dessous ait réellement tourné et réussi, puis mesure l'exécutable livré.
 */
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import {
  RACINE,
  MODULE,
  construire,
  dossierEssai,
  go,
  lancer,
  preparerSignature,
  versionGoFigee,
  type Essais,
} from './outils/agent.js';

/** Chaque exigence → les tests Go (paquet, nom) qui la vérifient. */
const COUVERTURE: Record<string, [string, string][]> = {
  'CLI-06': [
    ['internal/dnsd', 'TestSeulesLesExtensionsSontResolues'],
    ['internal/dnsd', 'TestRequetesAnormales'],
    ['internal/dnsd', 'TestSocketsReelles'],
    ['cmd/souverain-agent', 'TestAgentReel'],
  ],
  'INV-02': [
    ['internal/dnsd', 'TestSeulesLesExtensionsSontResolues'],
    ['internal/dnsd', 'TestExtensionRetireeNEstPlusResolue'],
    ['internal/systeme', 'TestContenuDesPlans'],
    ['internal/systeme', 'TestFichierSurveilleModifie'],
    ['cmd/souverain-agent', 'TestAgentReel'],
  ],
  'CLI-14': [
    ['internal/dnsd', 'TestEcouteBouclageSeulement'],
    ['internal/sonde', 'TestSondeBouclage'],
    ['internal/config', 'TestAmorcageBouclage'],
    ['cmd/souverain-agent', 'TestRefusAdministrateur'],
    ['cmd/souverain-agent', 'TestAgentRefuseRoot'],
  ],
  'CLI-07': [
    ['internal/amont', 'TestClientHTTPRestreint'],
    ['cmd/souverain-agent', 'TestActualisationEtRechargement'],
  ],
  'CLI-13': [
    ['cmd/souverain-agent', 'TestAgentReel'],
    ['cmd/souverain-agent', 'TestActualisationEtRechargement'],
  ],
  'CLI-08': [
    ['internal/config', 'TestIntervalleMinimum'],
    ['cmd/souverain-agent', 'TestAgentReel'],
  ],
  'CLI-10': [
    ['internal/systeme', 'TestEtatAvantApresIdentique'],
    ['cmd/souverain-agent', 'TestActivationConsentementEtDesactivationEnDeuxActions'],
  ],
  'CLI-16': [
    ['internal/systeme', 'TestEtatAvantApresIdentique'],
    ['internal/systeme', 'TestFichierPreexistantRestaure'],
    ['internal/systeme', 'TestSauvegardeAvantModification'],
    ['internal/systeme', 'TestEchecMilieuEtIdempotence'],
    ['internal/systeme', 'TestDejaFaitNEstPasDefait'],
    ['internal/systeme', 'TestMagasinRegenereApresSuppressionDuCertificat'],
    ['cmd/souverain-agent', 'TestDesinstallation'],
  ],
  'INV-03': [['cmd/souverain-agent', 'TestActivationConsentementEtDesactivationEnDeuxActions']],
  'CLI-11': [
    ['internal/maj', 'TestMiseAJourEtRetourArriere'],
    ['internal/maj', 'TestRefusDesPaquets'],
    ['internal/maj', 'TestAutoTestEnEchec'],
    ['internal/maj', 'TestRetourArriereAutomatique'],
    ['internal/maj', 'TestChoisir'],
    ['internal/maj', 'TestRetourArriereVersRevoquee'],
    ['cmd/souverain-agent', 'TestMiseAJourBoutEnBout'],
  ],
  'CLI-12': [
    ['internal/magasin', 'TestConfigurationInitialeEtCache'],
    ['internal/magasin', 'TestRefusRetourEnArriere'],
    ['internal/magasin', 'TestRefusSignatureInvalide'],
    ['internal/magasin', 'TestRotationDeCle'],
    ['internal/magasin', 'TestCacheAltere'],
    ['internal/maj', 'TestRotationCleMiseAJour'],
    ['internal/signature', 'TestDoubleSignature'],
    ['internal/amont', 'TestEmpreinteEpinglee'],
    ['cmd/souverain-agent', 'TestActualisationEtRechargement'],
  ],
  'CLI-15': [
    ['internal/amont', 'TestReplisSansReseauMondial'],
    ['internal/amont', 'TestPointsLocauxDeLaConfiguration'],
    ['internal/amont', 'TestReponseUsurpee'],
  ],
  'INV-08': [['internal/amont', 'TestReplisSansReseauMondial']],
  'CLI-17': [
    ['internal/sonde', 'TestOrigineAutorisee'],
    ['internal/sonde', 'TestOrigineEtrangere'],
    ['internal/sonde', 'TestPrealableReseauPrive'],
  ],
  'SEC-11': [['internal/signature', 'TestFormatCosign']],
};

describe('CLI-06 CLI-14 CLI-11 CLI-12 : tests Go de clients/agent', () => {
  let sortie = '';
  beforeAll(() => {
    const r = go(['test', '-count=1', '-v', './...'], { timeout: 900_000 });
    sortie = `${r.stdout}\n${r.stderr}`;
    writeFileSync(join(dossierEssai('agent-go-sortie'), 'go-test.txt'), sortie);
    if (r.status !== 0) throw new Error(`go test en échec :\n${sortie.slice(-6000)}`);
  }, 900_000);

  it('CLI-06 CLI-14 : go vet et gofmt sont propres', () => {
    expect(go(['vet', './...']).status).toBe(0);
    const f = lancer('gofmt', ['-l', '.'], { cwd: MODULE });
    expect(f.stdout.trim()).toBe('');
  });

  it('CLI-06 : staticcheck (outil du dépôt) est propre sur le module', () => {
    const bin = join(RACINE, '.outils/bin/staticcheck');
    expect(existsSync(bin)).toBe(true);
    const r = lancer(bin, ['./...'], {
      cwd: MODULE,
      env: { ...process.env, GOTOOLCHAIN: 'local', GOFLAGS: '-mod=readonly' },
    });
    expect(r.stdout + r.stderr).toBe('');
    expect(r.status).toBe(0);
  });

  for (const [id, tests] of Object.entries(COUVERTURE)) {
    it(`${id} : chaque essai Go qui la vérifie a tourné et réussi (${String(tests.length)})`, () => {
      for (const [, nom] of tests) {
        expect(sortie, `${nom} absent ou en échec`).toMatch(new RegExp(`--- PASS: ${nom} \\(`));
        expect(sortie).not.toMatch(new RegExp(`--- FAIL: ${nom}\\b`));
      }
    });
  }
});

describe('CLI-08 CLI-09 CLI-13 ENG-01 : chaîne de construction, dépendances et exécutable livré', () => {
  it('ENG-01 : aucune dépendance (bibliothèque standard seulement), module propre, version de Go compatible avec versions.lock', () => {
    const mod = readFileSync(join(MODULE, 'go.mod'), 'utf8');
    expect(mod).toMatch(/^module souverainnet\/clients\/agent$/m);
    expect(mod).not.toMatch(/^\s*require\b/m);
    expect(mod).not.toMatch(/^\s*toolchain\b/m);
    expect(existsSync(join(MODULE, 'go.sum'))).toBe(false);
    const directive = /^go (\d+)\.(\d+)/m.exec(mod);
    const figee = /^(\d+)\.(\d+)/.exec(versionGoFigee());
    expect(directive && figee).toBeTruthy();
    expect(Number(directive?.[1])).toBe(Number(figee?.[1]));
    expect(Number(directive?.[2])).toBeLessThanOrEqual(Number(figee?.[2]));
  });

  it('CLI-09 CLI-13 : le graphe des dépendances ne contient que la bibliothèque standard et le module (aucune bibliothèque graphique ni de télémétrie)', () => {
    const r = go(['list', '-deps', '-f', '{{if not .Standard}}{{.ImportPath}}{{end}}', './cmd/souverain-agent']);
    expect(r.status).toBe(0);
    const tiers = r.stdout.split('\n').filter((l) => l !== '' && !l.startsWith('souverainnet/clients/agent'));
    expect(tiers).toEqual([]);
    const std = go(['list', '-deps', './cmd/souverain-agent']).stdout.split('\n');
    for (const interdit of ['syscall/js', 'net/http/pprof', 'expvar', 'runtime/pprof', 'runtime/trace', 'log/syslog']) {
      expect(std, `${interdit} lié à l'agent`).not.toContain(interdit);
    }
  });

  it('CLI-08 CLI-14 : exécutable statique, sans symboles, mesuré ≤ 20 Mo ; les cinq plateformes se construisent', () => {
    const d = dossierEssai('agent-bin');
    const bin = join(d, 'souverain-agent');
    construire('souverain-agent', bin, { version: '1.0.0' });
    const taille = statSync(bin).size;
    // eslint-disable-next-line no-console -- mesure réelle consignée (ENG-07)
    console.log(`CLI-08 : exécutable linux/amd64 = ${String(taille)} octets (${(taille / 1048576).toFixed(2)} Mio)`);
    expect(taille).toBeLessThan(20 * 1024 * 1024);
    const ldd = lancer('ldd', [bin]);
    expect(ldd.stdout + ldd.stderr).toMatch(/not a dynamic executable|statically linked/);
    const v = lancer(bin, ['version', '-json']);
    expect(JSON.parse(v.stdout)).toMatchObject({ version: '1.0.0', os: 'linux', arch: 'amd64' });
    for (const [goos, goarch] of [
      ['linux', 'arm64'],
      ['windows', 'amd64'],
      ['darwin', 'amd64'],
      ['darwin', 'arm64'],
    ] as const) {
      const sortie = join(d, `agent-${goos}-${goarch}`);
      construire('souverain-agent', sortie, { goos, goarch });
      expect(statSync(sortie).size).toBeLessThan(20 * 1024 * 1024);
    }
  }, 300_000);

  it('CLI-08 CLI-09 : les plans Windows et macOS compilent et passent go vet (exécution : non vérifiée, appareil réel requis)', () => {
    for (const goos of ['windows', 'darwin']) {
      const r = go(['vet', './...'], { env: { GOOS: goos, GOARCH: 'amd64' } });
      expect(r.stderr, goos).toBe('');
      expect(r.status).toBe(0);
    }
  }, 300_000);

  it("CLI-08 : l'unique activité périodique est bornée à une fois par heure par la validation de l'amorçage", () => {
    const e: Essais = preparerSignature();
    const f = join(e.dossier, 'amorcage.json');
    for (const [h, ok] of [
      [1, true],
      [6, true],
      [168, true],
      [-1, false],
      [169, false],
    ] as const) {
      writeFileSync(
        f,
        JSON.stringify({ url_configuration: 'https://acces.exemple.test/c.json', intervalle_heures: h }),
      );
      expect(lancer(e.signer, ['valider-amorcage', '-fichier', f]).status === 0, `${String(h)} h`).toBe(ok);
    }
    writeFileSync(f, JSON.stringify({ url_configuration: 'https://acces.exemple.test/c.json', adresse: '0.0.0.0' }));
    expect(lancer(e.signer, ['valider-amorcage', '-fichier', f]).status).not.toBe(0);
  }, 120_000);
});

describe('CLI-11 CLI-12 SEC-11 : signature au format cosign et outil de signature du MOA', () => {
  const COSIGN = join(RACINE, '.outils/bin/cosign');
  let e: Essais;
  beforeAll(() => {
    e = preparerSignature();
  }, 120_000);

  it("SEC-11 CLI-12 : une signature produite par le vrai cosign (sign-blob) est vérifiée par l'outil du client ; altérée, elle est refusée", () => {
    expect(existsSync(COSIGN)).toBe(true);
    const d = dossierEssai('agent-cosign');
    const env = { ...process.env, COSIGN_PASSWORD: '' };
    expect(lancer(COSIGN, ['generate-key-pair'], { cwd: d, env }).status).toBe(0);
    const fichier = join(d, 'configuration.json');
    writeFileSync(fichier, '{"version":1,"exemple":"contenu signé par cosign"}');
    const s = lancer(
      COSIGN,
      [
        'sign-blob',
        '--key',
        join(d, 'cosign.key'),
        '--yes',
        '--use-signing-config=false',
        '--new-bundle-format=false',
        '--tlog-upload=false',
        fichier,
      ],
      { cwd: d, env },
    );
    expect(s.status, s.stderr).toBe(0);
    writeFileSync(`${fichier}.sig`, s.stdout);
    const ok = lancer(e.signer, ['verifier', '-fichier', fichier, '-cles', join(d, 'cosign.pub')]);
    expect(ok.status, ok.stderr).toBe(0);
    writeFileSync(fichier, '{"version":1,"exemple":"contenu ALTÉRÉ"}');
    expect(lancer(e.signer, ['verifier', '-fichier', fichier, '-cles', join(d, 'cosign.pub')]).status).not.toBe(0);
    // Une autre clé cosign ne vérifie pas non plus.
    const d2 = dossierEssai('agent-cosign2');
    lancer(COSIGN, ['generate-key-pair'], { cwd: d2, env });
    writeFileSync(fichier, '{"version":1,"exemple":"contenu signé par cosign"}');
    expect(lancer(e.signer, ['verifier', '-fichier', fichier, '-cles', join(d2, 'cosign.pub')]).status).not.toBe(0);
  }, 120_000);

  it("CLI-12 : l'outil refuse de signer une configuration invalide et la double signature vérifie avec chaque clé (rotation)", () => {
    const faux = join(e.dossier, 'faux.json');
    writeFileSync(faux, '{"version":1}');
    expect(lancer(e.signer, ['valider-configuration', '-fichier', faux]).status).not.toBe(0);
    const k2 = join(e.dossier, 'cle2');
    expect(lancer(e.signer, ['cle-essai', '-essai', '-sortie', k2]).status).toBe(0);
    expect(lancer(e.signer, ['cle-essai', '-sortie', join(e.dossier, 'refusee')]).status, 'sans -essai').not.toBe(0);
    const f = join(e.dossier, 'doc.json');
    mkdirSync(e.dossier, { recursive: true });
    writeFileSync(f, '{"a":1}');
    expect(lancer(e.signer, ['signer', '-fichier', f, '-cle', e.clePrivee, '-cle', `${k2}.pem`]).status).toBe(0);
    expect(readFileSync(`${f}.sig`, 'utf8').trim().split('\n')).toHaveLength(2);
    for (const pub of [e.clePublique, `${k2}.pub.pem`]) {
      expect(lancer(e.signer, ['verifier', '-fichier', f, '-cles', pub]).status).toBe(0);
    }
  }, 120_000);
});
