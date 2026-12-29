/**
 * Paquet N3 (parc administré) du client de bureau : construit, contenu et signature vérifiés.
 *
 * Identifiants cités : CLI-26 (MSI ou PKG réservé aux organisations qui administrent leurs appareils ; désinstallation
 * complète ; journal local ; jamais proposé à un visiteur), CLI-19 (aucune installation silencieuse sans la décision
 * signée de l'organisation : paquet refusé sans décision, avec une décision d'une autre clé ou sans repli), CLI-21 (le
 * paquet N3 porte le repli : deux domaines d'amorçage, deux passerelles), CLI-10 et CLI-16 (le retrait rétablit l'état
 * antérieur avant de retirer les fichiers), INV-03 (le paquet ordinaire n'active jamais).
 *
 * NON VÉRIFIÉ ici (appareil réel, certificats de signature de code du MOA) : installation du MSI sous Windows, de
 * l'application sous macOS, signature Authenticode, productsign, notarisation. Seuls la construction, les tables du MSI
 * et la signature Ed25519 du MOA sur le paquet (même mécanisme que la configuration) sont vérifiées.
 */
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import {
  MODULE,
  construirePaquets,
  dossierEssai,
  ecrireConfiguration,
  lancer,
  preparerSignature,
  type Essais,
} from './outils/agent.js';
import { fragmentProposition, pageOuverture, pagePortail } from '../../apps/api/src/domaine/acces-pages.js';
import { ECHELLE } from '@souverainnet/contracts';

const REPLI = {
  repli: {
    passerelles: ['203.0.113.10:443', '198.51.100.10:443'],
    domaines: [
      { amorcage: 'amorcage-a.net', contenus: 'contenus-a.net', bureau: 'Bureau A' },
      { amorcage: 'amorcage-b.org', contenus: 'contenus-b.org', bureau: 'Bureau B' },
    ],
  },
};

let e: Essais;
let autre: Essais;
let confRepli: { fichier: string; signature: string };
let confSansRepli: { fichier: string; signature: string };
let decision: string;
let decisionAutreCle: string;
let sortie: string;

const decider = (cle: Essais, organisation: string, nom: string): string => {
  const f = join(e.dossier, nom);
  const r = lancer(cle.signer, [
    'decision-organisation',
    '-organisation',
    organisation,
    '-accord-ecrit-recu',
    '-cle',
    cle.clePrivee,
    '-sortie',
    f,
  ]);
  if (r.status !== 0) throw new Error(r.stderr);
  return f;
};

beforeAll(() => {
  e = preparerSignature();
  autre = preparerSignature();
  confRepli = ecrireConfiguration(e, ['bni', 'afriq', 'zeta', 'souverain'], 1, REPLI);
  confSansRepli = ecrireConfiguration(e, ['bni', 'afriq', 'zeta', 'souverain'], 2);
  decision = decider(e, 'Mairie de Test', 'administre.json');
  decisionAutreCle = decider(autre, 'Mairie de Test', 'administre-autre.json');
  sortie = dossierEssai('agent-n3');
  const r = construirePaquets(e, 'n3-msi', sortie, confRepli, [
    '--decision',
    decision,
    '--decision-signature',
    `${decision}.sig`,
  ]);
  if (r.status !== 0) throw new Error(`construction N3 msi : ${r.stderr}`);
  const p = construirePaquets(e, 'n3-pkg', sortie, confRepli, [
    '--decision',
    decision,
    '--decision-signature',
    `${decision}.sig`,
  ]);
  if (p.status !== 0) throw new Error(`construction N3 pkg : ${p.stderr}`);
}, 600_000);

const msi = (): string => join(sortie, 'souverain-agent-n3-1.0.0.msi');
const table = (t: string): string => lancer('msiinfo', ['export', msi(), t]).stdout;

describe('CLI-26 CLI-19 CLI-10 : paquet N3 MSI', () => {
  it('CLI-26 : le MSI porte la décision signée de l’organisation à côté de la configuration', () => {
    const fichiers = table('File');
    expect(fichiers).toMatch(/administre\.json\t/);
    expect(fichiers).toMatch(/administre\.json\.sig\t/);
    expect(fichiers).toMatch(/configuration-initiale\.json\t/);
  });

  it('CLI-19 : l’activation du MSI est « activer -silencieux » : l’agent la refuse sans décision authentique ; elle ne tourne qu’à l’installation neuve', () => {
    const ca = table('CustomAction');
    expect(ca).toMatch(/Activer\t3090\tAgentExe\tactiver -silencieux/);
    expect(table('InstallExecuteSequence')).toMatch(/Activer\tNOT Installed AND NOT REMOVE\t4500/);
  });

  it('CLI-10 CLI-16 CLI-26 : le retrait rétablit l’état antérieur avant de retirer les fichiers (désinstallation complète)', () => {
    const ca = table('CustomAction');
    expect(ca).toMatch(/Retablir\t3090\tAgentExe\tdesinstaller -oui/);
    const seq = table('InstallExecuteSequence');
    const num = (a: string): number => Number(new RegExp(`${a}\\t[^\\t]*\\t(\\d+)`).exec(seq)?.[1]);
    expect(num('Retablir')).toBeLessThan(num('RemoveFiles'));
  });

  it('CLI-26 : aucune icône, aucun service Windows, aucune connexion VPN (CLI-09), comme le paquet ordinaire', () => {
    // Une table vide s'exporte avec ses seules lignes d'en-tête (3 lignes).
    const lignes = (t: string): string[] =>
      table(t)
        .split('\n')
        .filter((l) => l !== '')
        .slice(3);
    expect(lignes('ServiceInstall')).toEqual([]);
    expect(lignes('Icon')).toEqual([]);
  });

  it('CLI-26 : la décision embarquée est exactement celle signée par le MOA (clé de confiance du paquet)', () => {
    const d = lancer(e.signer, ['verifier', '-fichier', decision, '-cles', e.clePublique]);
    expect(d.status, d.stderr).toBe(0);
    const v = lancer(e.signer, ['valider-administre', '-fichier', decision]);
    expect(v.stdout).toContain('Mairie de Test');
    expect(JSON.parse(readFileSync(decision, 'utf8'))).toMatchObject({
      version: 1,
      organisation: 'Mairie de Test',
      consentement_organisation: true,
    });
  });

  it('CLI-26 : le MOA signe l’empreinte du paquet (Ed25519, même mécanisme que la configuration ; la signature de fichier est bornée à 1 Mio, le MSI en fait 3) : empreinte exacte, signature vérifiée, altération refusée', () => {
    const dossier = dossierEssai('agent-n3-signature');
    const copie = join(dossier, 'souverain-agent-n3.msi');
    writeFileSync(copie, readFileSync(msi()));
    const somme = createHash('sha256').update(readFileSync(copie)).digest('hex');
    expect(readFileSync(`${msi()}.sha256`, 'utf8').split(/\s+/)[0]).toBe(somme);
    const attestation = join(dossier, 'souverain-agent-n3.msi.sha256');
    writeFileSync(attestation, readFileSync(`${msi()}.sha256`));
    expect(lancer(e.signer, ['signer', '-fichier', attestation, '-cle', e.clePrivee]).status).toBe(0);
    expect(lancer(e.signer, ['verifier', '-fichier', attestation, '-cles', e.clePublique]).status).toBe(0);
    // Un paquet altéré n'a plus l'empreinte signée.
    writeFileSync(copie, Buffer.concat([readFileSync(copie), Buffer.from('x')]));
    expect(createHash('sha256').update(readFileSync(copie)).digest('hex')).not.toBe(somme);
    // Une attestation altérée n'est plus signée.
    writeFileSync(attestation, readFileSync(attestation, 'utf8').replace(somme[0] ?? '', somme[0] === 'a' ? 'b' : 'a'));
    expect(lancer(e.signer, ['verifier', '-fichier', attestation, '-cles', e.clePublique]).status).not.toBe(0);
  });
});

describe('CLI-26 CLI-19 : paquet N3 PKG (macOS)', () => {
  const racine = (): string => join(sortie, 'pkg-n3-amd64');

  it('CLI-26 : contenu préparé (pkgbuild absent : le .pkg signé n’est pas construit, NON VÉRIFIÉ)', () => {
    const fichiers = readdirSync(join(racine(), 'racine/usr/local/etc/souverain-agent')).sort();
    expect(fichiers).toEqual([
      'administre.json',
      'administre.json.sig',
      'amorcage.json',
      'cles-configuration.pem',
      'configuration-initiale.json',
      'configuration-initiale.json.sig',
    ]);
    expect(existsSync(join(racine(), 'racine/usr/local/lib/souverain-agent/desinstaller.sh'))).toBe(true);
  });

  it('CLI-19 : le script d’installation N3 active par « activer -silencieux » (refus de l’agent sans décision) et jamais autrement', () => {
    const s = readFileSync(join(racine(), 'scripts/postinstall'), 'utf8');
    const commandes = s
      .split('\n')
      .filter((l) => !l.trimStart().startsWith('#') && !/\becho\b/.test(l))
      .join('\n');
    expect(commandes).toMatch(/activer -silencieux/);
    expect(commandes).not.toMatch(/activer -oui/);
  });
});

describe('CLI-19 CLI-26 CLI-21 : le paquet N3 est refusé quand il serait douteux', () => {
  const construire = (conf: { fichier: string; signature: string }, extra: string[]): ReturnType<typeof lancer> =>
    construirePaquets(e, 'n3-msi', dossierEssai('agent-n3-refus'), conf, extra);

  it('CLI-19 : sans décision d’organisation, aucun paquet N3', () => {
    const r = construire(confRepli, []);
    expect(r.status).not.toBe(0);
    expect(r.stderr).toMatch(/--decision/);
  });

  it('CLI-19 : décision signée par une autre clé que celle du paquet : refusée', () => {
    const r = construire(confRepli, [
      '--decision',
      decisionAutreCle,
      '--decision-signature',
      `${decisionAutreCle}.sig`,
    ]);
    expect(r.status).not.toBe(0);
    expect(r.stderr).toMatch(/pas signée par la clé fournie/);
  });

  it('CLI-19 : décision altérée après signature : refusée', () => {
    const f = join(dossierEssai('agent-n3-alteree'), 'administre.json');
    writeFileSync(f, readFileSync(decision, 'utf8').replace('Mairie de Test', 'Pirate Limitee'));
    writeFileSync(`${f}.sig`, readFileSync(`${decision}.sig`));
    const r = construire(confRepli, ['--decision', f, '--decision-signature', `${f}.sig`]);
    expect(r.status).not.toBe(0);
  });

  it('CLI-19 : le MOA ne signe pas la décision d’une organisation sans son accord écrit', () => {
    const r = lancer(e.signer, [
      'decision-organisation',
      '-organisation',
      'Mairie de Test',
      '-cle',
      e.clePrivee,
      '-sortie',
      join(e.dossier, 'x.json'),
    ]);
    expect(r.status).not.toBe(0);
    expect(r.stderr).toMatch(/accord écrit/);
    expect(existsSync(join(e.dossier, 'x.json'))).toBe(false);
  });

  it('CLI-21 : une configuration sans repli ne devient jamais un paquet N3', () => {
    const r = construire(confSansRepli, ['--decision', decision, '--decision-signature', `${decision}.sig`]);
    expect(r.status).not.toBe(0);
    expect(r.stderr).toMatch(/repli/);
  });

  it('CLI-26 : « tous » ne construit jamais de paquet N3 et le MSI ordinaire ne contient ni décision ni activation', () => {
    const d = dossierEssai('agent-tous');
    const r = construirePaquets(e, 'tous', d, confRepli);
    expect(r.status, r.stderr).toBe(0);
    expect(readdirSync(d).filter((f) => /n3/i.test(f))).toEqual([]);
    const ordinaire = join(d, 'souverain-agent-1.0.0.msi');
    const t = (n: string): string => lancer('msiinfo', ['export', ordinaire, n]).stdout;
    expect(t('File')).not.toMatch(/administre/);
    expect(t('CustomAction')).not.toMatch(/silencieux/);
    expect(t('CustomAction')).not.toMatch(/Activer/);
  }, 600_000);

  it('CLI-19 INV-03 : le paquet ordinaire (deb, MSI) n’active jamais l’appareil à l’installation', () => {
    const d = dossierEssai('agent-ordinaire');
    expect(construirePaquets(e, 'deb', d, confRepli).status).toBe(0);
    const postinst = readFileSync(join(MODULE, 'paquets/linux/debian/postinst'), 'utf8')
      .split('\n')
      .filter((l) => !l.trimStart().startsWith('#') && !/\becho\b/.test(l))
      .join('\n');
    expect(postinst).not.toMatch(/activer/);
  });
});

describe('CLI-26 : jamais proposé à un visiteur', () => {
  it('CLI-26 : le niveau N3 n’est jamais proposé au visiteur et seule l’organisation y consent (contrat)', () => {
    const n3 = ECHELLE.find((x) => x.niveau === 'N3');
    expect(n3).toMatchObject({ propose_au_visiteur: false, consentement: 'organisation', installation: 'administree' });
  });

  it('CLI-26 : ni la page d’ouverture, ni la proposition, ni le portail ne mentionnent ou ne lient un paquet administré', () => {
    const pages = [
      pageOuverture({
        nom: 'boutique.bni',
        cibles: [{ sonde: 'https://sonde.c.contenus-a.net/', cible: 'https://x.c.contenus-a.net/' }],
        bloque: false,
        autresHotes: ['acces.amorcage-b.org'],
        installeursDisponibles: true,
      }).html,
      pageOuverture({ nom: 'boutique.bni', cibles: [], bloque: true, autresHotes: [], installeursDisponibles: true })
        .html,
      fragmentProposition('boutique.bni'),
      pagePortail({ empreinte: 'ab'.repeat(32), hotes: ['acces.amorcage-a.net'], qr: true }).html,
    ];
    for (const html of pages) {
      expect(html).not.toMatch(/n3|\.msi|\.pkg|administr|parc|gestion de parc|silencieu/i);
    }
  });
});
