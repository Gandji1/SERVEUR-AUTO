/**
 * ENG-10, ADM-12, EXP-06 — le kit du poste d'amélioration (infra/livraison/poste-amelioration) joué CONTRE la vraie API
 * (PostgreSQL et Valkey réels) : les deux scripts `bash` appellent un relais HTTP local qui transmet à l'application réelle.
 * Éprouvé : le jeton passe sans fuir (ni argument, ni sortie), le diagnostic reçu est vérifié par son empreinte et sans
 * secret, une altération est refusée, un jeton révoqué ou sans la bonne portée est refusé, une proposition crée un
 * changement « demandé » d'origine « poste d'amélioration » (jamais appliqué) et se rejoue sans doublon.
 */
import { execFile } from 'node:child_process';
import { createSign, generateKeyPairSync, randomBytes } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { JournalRecent } from '../../apps/api/src/domaine/diagnostic-sources.js';
import { definirReglagesMaintenance } from '../../apps/api/src/http/maintenance.js';
import { VerificateurOidc } from '../../apps/api/src/http/oidc.js';
import { banc, requete, type Banc } from './api-base.js';
import { provisionnerCompte } from './comptes-plateforme.js';

const KIT = new URL('../../infra/livraison/poste-amelioration/', import.meta.url).pathname;
const ISS = 'https://id.essai/realms/plateforme';
const enc = (o: unknown): string => Buffer.from(JSON.stringify(o)).toString('base64url');
const cle = generateKeyPairSync('rsa', { modulusLength: 2048 });
const jwks = { keys: [{ ...cle.publicKey.export({ format: 'jwk' }), kid: 'k1', use: 'sig' }] };
const jwt = (sujet: string): string => {
  const t = Math.floor(Date.now() / 1000);
  const corps = `${enc({ alg: 'RS256', kid: 'k1', typ: 'JWT' })}.${enc({ iss: ISS, sub: sujet, aud: 'souverain-api', iat: t, exp: t + 240 })}`;
  return `${corps}.${createSign('SHA256').update(corps).sign(cle.privateKey).toString('base64url')}`;
};

let b: Banc;
let relais: Server;
let url = '';
let dossier = '';
/** Altération du corps par le relais (essai de l'empreinte). */
const relaisEtat = { alterer: false, corpsVus: [] as string[], entetesVus: [] as Record<string, string>[] };
const sujet = `chef-${randomBytes(3).toString('hex')}`;
const journal = new JournalRecent();
const SECRET_ESSAI = `pst_${'ab'.repeat(36)}`;

beforeAll(async () => {
  const oidc = new VerificateurOidc([{ issuer: ISS, realm: 'plateforme', audience: 'souverain-api' }], Date.now, () =>
    Promise.resolve(jwks),
  );
  b = await banc({ config: { oidc } });
  await provisionnerCompte(b.pool, sujet, ['super_administrateur']);
  definirReglagesMaintenance({ journalRecent: journal });
  dossier = mkdtempSync(join(tmpdir(), 'h45-poste-'));
  relais = createServer((req, res) => {
    void (async () => {
      const morceaux: Buffer[] = [];
      for await (const m of req) morceaux.push(m as Buffer);
      const corps = Buffer.concat(morceaux);
      relaisEtat.corpsVus.push(corps.toString('utf8'));
      const e: Record<string, string> = {};
      for (const [k, v] of Object.entries(req.headers))
        if (typeof v === 'string' && !['host', 'connection', 'content-length'].includes(k)) e[k] = v;
      relaisEtat.entetesVus.push(e);
      const r = await b.serveur.app
        .getHttpAdapter()
        .getInstance()
        .inject({
          method: (req.method ?? 'GET') as 'GET' | 'POST',
          url: req.url ?? '/',
          headers: e,
          ...(corps.length > 0 ? { payload: corps } : {}),
        });
      const sortie: Record<string, string | string[]> = {};
      for (const [k, v] of Object.entries(r.headers))
        if (v !== undefined && !['content-length', 'connection', 'transfer-encoding'].includes(k))
          sortie[k] = Array.isArray(v) ? v : String(v);
      let corpsRendu = r.rawPayload;
      if (relaisEtat.alterer && r.statusCode === 200 && r.body.includes('souverainnet-diagnostic/1'))
        corpsRendu = Buffer.from(r.body.replace('"masque": ', '"masque": 1'), 'utf8');
      res.writeHead(r.statusCode, sortie).end(corpsRendu);
    })();
  });
  await new Promise<void>((ok) => relais.listen(0, '127.0.0.1', ok));
  url = `http://127.0.0.1:${String((relais.address() as AddressInfo).port)}`;
}, 120_000);
afterAll(async () => {
  definirReglagesMaintenance({});
  relais.close();
  await b.fermer();
  rmSync(dossier, { recursive: true, force: true });
});

interface Sortie {
  code: number;
  stdout: string;
  stderr: string;
}
const lancer = (script: string, args: string[], env: Record<string, string> = {}, cwd = dossier): Promise<Sortie> =>
  new Promise((ok) => {
    execFile(
      'bash',
      [join(KIT, script), ...args],
      { cwd, env: { PATH: process.env['PATH'] ?? '', HOME: dossier, ...env }, timeout: 60_000 },
      (err, stdout, stderr) => {
        ok({ code: err === null ? 0 : typeof err.code === 'number' ? err.code : 99, stdout, stderr });
      },
    );
  });
const creerJeton = async (portees: string[]): Promise<{ id: string; jeton: string; fichier: string }> => {
  const r = await requete(b.serveur, 'POST', '/api/v1/maintenance/postes', {
    jeton: jwt(sujet),
    corps: { nom: 'poste d’essai', portees, dureeHeures: 2, confirmer: true, motif: 'essai du kit du poste' },
  });
  expect(r.statut, JSON.stringify(r.corps)).toBe(201);
  const fichier = join(dossier, `jeton-${randomBytes(3).toString('hex')}`);
  writeFileSync(fichier, `${String(r.corps['jeton'])}\n`, { mode: 0o600 });
  return { id: String(r.corps['id']), jeton: String(r.corps['jeton']), fichier };
};
const env = (fichier: string): Record<string, string> => ({
  SOUVERAIN_API_URL: url,
  SOUVERAIN_POSTE_JETON_FICHIER: fichier,
});

describe('ENG-10, ADM-12 — recuperer-diagnostic.sh contre l’API réelle', () => {
  it('ADM-12 : télécharge un diagnostic sans secret, en droits 0600, dont l’empreinte annoncée est recalculée et concorde ; le jeton ne fuit pas', async () => {
    journal.ajouter('alerte', `échec avec password=hunter2-essai et ${SECRET_ESSAI} depuis 10.9.8.7`);
    const j = await creerJeton(['poste:lire']);
    const r = await lancer('recuperer-diagnostic.sh', ['--sortie', 'sortie-1'], env(j.fichier));
    expect(r.code, r.stderr).toBe(0);
    expect(r.stdout).toContain('concordante');
    const fichiers = readdirSync(join(dossier, 'sortie-1'));
    const json = fichiers.find((f) => f.endsWith('.json')) ?? '';
    expect(json).toMatch(/^diagnostic-\d{8}T\d{6}Z\.json$/);
    expect(fichiers.some((f) => f.endsWith('.empreinte'))).toBe(true);
    expect(statSync(join(dossier, 'sortie-1', json)).mode & 0o777).toBe(0o600);
    const contenu = readFileSync(join(dossier, 'sortie-1', json), 'utf8');
    for (const secret of ['hunter2-essai', SECRET_ESSAI, '10.9.8.7', j.jeton])
      expect(contenu, secret).not.toContain(secret);
    expect(JSON.parse(contenu)).toMatchObject({ format: 'souverainnet-diagnostic/1', adressesPriveesMasquees: true });
    // Le jeton ne fuit ni dans la sortie du script, ni dans la ligne de commande (il voyage par l'entrée de curl).
    expect(r.stdout + r.stderr).not.toContain(j.jeton);
    expect(readFileSync(join(KIT, 'commun.sh'), 'utf8')).toContain('curl -K -');
    expect(relaisEtat.entetesVus.at(-1)?.['authorization']).toBe(`Bearer ${j.jeton}`);
  });

  it('ENG-10 : l’état et le journal des changements se récupèrent aussi ; un autre nom de ressource est refusé avant tout envoi', async () => {
    const j = await creerJeton(['poste:lire']);
    for (const ressource of ['etat', 'changements']) {
      const r = await lancer(
        'recuperer-diagnostic.sh',
        ['--ressource', ressource, '--sortie', 'sortie-2'],
        env(j.fichier),
      );
      expect(r.code, r.stderr).toBe(0);
    }
    const avant = relaisEtat.corpsVus.length;
    expect((await lancer('recuperer-diagnostic.sh', ['--ressource', 'audit'], env(j.fichier))).code).toBe(2);
    expect(relaisEtat.corpsVus.length).toBe(avant);
  });

  it('ADM-12 : un paquet altéré en route est refusé (empreinte non concordante, code 3) et rien n’est gardé comme valide', async () => {
    const j = await creerJeton(['poste:lire']);
    relaisEtat.alterer = true;
    try {
      const r = await lancer('recuperer-diagnostic.sh', ['--sortie', 'sortie-3'], env(j.fichier));
      expect(r.code).toBe(3);
      expect(r.stderr).toContain('NON concordante');
      expect(readdirSync(join(dossier, 'sortie-3')).filter((f) => f.endsWith('.empreinte'))).toEqual([]);
    } finally {
      relaisEtat.alterer = false;
    }
  });

  it('ENG-10 : configuration refusée avant tout envoi — pas d’adresse, http distant, jeton mal formé, fichier trop ouvert, jeton absent', async () => {
    const j = await creerJeton(['poste:lire']);
    const avant = relaisEtat.corpsVus.length;
    expect((await lancer('recuperer-diagnostic.sh', [], { SOUVERAIN_POSTE_JETON_FICHIER: j.fichier })).code).toBe(2);
    expect(
      (await lancer('recuperer-diagnostic.sh', [], { ...env(j.fichier), SOUVERAIN_API_URL: 'http://api.exemple.test' }))
        .code,
    ).toBe(2);
    expect(
      (await lancer('recuperer-diagnostic.sh', [], { ...env(j.fichier), SOUVERAIN_API_URL: 'ftp://x' })).code,
    ).toBe(2);
    const mauvais = join(dossier, 'mauvais');
    writeFileSync(mauvais, 'snk_pas-un-jeton-de-poste\n', { mode: 0o600 });
    expect((await lancer('recuperer-diagnostic.sh', [], env(mauvais))).code).toBe(2);
    const ouvert = join(dossier, 'ouvert');
    writeFileSync(ouvert, `${j.jeton}\n`);
    chmodSync(ouvert, 0o644);
    const r = await lancer('recuperer-diagnostic.sh', [], env(ouvert));
    expect(r.code).toBe(2);
    expect(r.stderr).toContain('0600');
    expect((await lancer('recuperer-diagnostic.sh', [], { SOUVERAIN_API_URL: url })).code).toBe(2);
    expect(relaisEtat.corpsVus.length).toBe(avant);
  });

  it('ADM-01 : un jeton révoqué (ou sans la portée de lecture) est refusé par la plateforme, code 4', async () => {
    const j = await creerJeton(['poste:lire']);
    const rev = await requete(b.serveur, 'POST', `/api/v1/maintenance/postes/${j.id}/actions/revoquer`, {
      jeton: jwt(sujet),
      corps: { confirmer: true, motif: 'fin de la séance d’essai' },
    });
    expect(rev.statut).toBe(200);
    const r = await lancer('recuperer-diagnostic.sh', ['--sortie', 'sortie-4'], env(j.fichier));
    expect(r.code).toBe(4);
    expect(r.stderr).toContain('expiré ou révoqué');
    expect(readdirSync(join(dossier, 'sortie-4')).filter((f) => f.endsWith('.json'))).toEqual([]);
    const p = await creerJeton(['poste:proposer']);
    const r2 = await lancer('recuperer-diagnostic.sh', ['--sortie', 'sortie-4'], env(p.fichier));
    expect(r2.code).toBe(4);
    expect(r2.stderr).toContain('poste:lire');
  });
});

describe('ENG-10, EXP-06 — proposer-changement.sh contre l’API réelle', () => {
  const preparer = (nom: string): { desc: string; contenu: string } => {
    mkdirSync(join(dossier, nom), { recursive: true });
    const desc = join(dossier, nom, 'description.txt');
    const contenu = join(dossier, nom, 'correctif.diff');
    writeFileSync(desc, 'Branche amelioration/delai : passe le délai de relance de 30 à 45 secondes ; essais verts.\n');
    writeFileSync(contenu, `--- a/x\n+++ b/x\n@@ -1 +1 @@\n-30\n+45 ${randomBytes(4).toString('hex')}\n`);
    return { desc, contenu };
  };
  const compter = async (empreinte: string): Promise<number> =>
    Number(
      (
        await b.proprietaire.query<{ n: string }>('SELECT count(*) AS n FROM changements WHERE empreinte = $1', [
          empreinte,
        ])
      ).rows[0]?.n,
    );

  it('EXP-06 : la proposition crée un changement DEMANDEE d’origine « poste d’amélioration », lié au diagnostic, non appliqué ; la rejouer ne crée pas de doublon', async () => {
    const j = await creerJeton(['poste:lire', 'poste:proposer']);
    expect((await lancer('recuperer-diagnostic.sh', ['--sortie', 'p1'], env(j.fichier))).code).toBe(0);
    const diag = readdirSync(join(dossier, 'p1')).find((f) => f.endsWith('.json')) ?? '';
    const { desc, contenu } = preparer('p1');
    const args = [
      '--titre',
      'Délai de relance à 45 secondes',
      '--description-fichier',
      desc,
      '--cible',
      'parametre',
      '--contenu',
      contenu,
      '--diagnostic-fichier',
      join(dossier, 'p1', diag),
    ];
    const r = await lancer('proposer-changement.sh', args, env(j.fichier));
    expect(r.code, r.stderr).toBe(0);
    expect(r.stdout).toContain('Proposition déposée');
    expect(r.stdout).toContain('origine poste_amelioration');
    const id = /changement ([0-9a-f-]{36})/.exec(r.stdout)?.[1] ?? '';
    const l = await b.proprietaire.query<{ etat: string; demandeur: string; urgent: boolean; empreinte: string }>(
      'SELECT etat, demandeur, urgent, empreinte FROM changements WHERE id = $1',
      [id],
    );
    expect(l.rows[0]).toMatchObject({ etat: 'DEMANDEE', urgent: false });
    expect(l.rows[0]?.demandeur).toBe(`poste:${j.id}`);
    expect(l.rows[0]?.empreinte).toMatch(/^sha256:[0-9a-f]{64}$/);
    const empreinteDiag = readFileSync(join(dossier, 'p1', diag.replace('.json', '.empreinte')), 'utf8').trim();
    const p = await b.proprietaire.query<{ origine: string; diagnostic_empreinte: string | null }>(
      'SELECT origine, diagnostic_empreinte FROM propositions_poste WHERE changement_id = $1',
      [id],
    );
    expect(p.rows[0]).toEqual({ origine: 'poste_amelioration', diagnostic_empreinte: empreinteDiag });
    // Rejeu : même changement, aucun doublon.
    const rejeu = await lancer('proposer-changement.sh', args, env(j.fichier));
    expect(rejeu.code, rejeu.stderr).toBe(0);
    expect(rejeu.stdout).toContain(id);
    expect(await compter(l.rows[0]?.empreinte ?? '')).toBe(1);
    // Le jeton ne fuit pas ; le corps envoyé ne contient que les champs du contrat.
    expect(r.stdout + r.stderr).not.toContain(j.jeton);
    const envoye = JSON.parse(relaisEtat.corpsVus.at(-1) ?? '{}') as Record<string, string>;
    expect(Object.keys(envoye).sort()).toEqual(['cible', 'description', 'diagnosticEmpreinte', 'empreinte', 'titre']);
  });

  it('ENG-10 : sans la portée de proposition (403→4), avec un jeton révoqué (401→4), avec une cible inconnue ou un fichier absent (2) : rien n’est créé', async () => {
    const lecteur = await creerJeton(['poste:lire']);
    const { desc, contenu } = preparer('p2');
    const base = ['--titre', 'Proposition refusée', '--description-fichier', desc, '--contenu', contenu];
    const empreinte = `sha256:${createHashHex(readFileSync(contenu))}`;
    const r = await lancer('proposer-changement.sh', [...base, '--cible', 'parametre'], env(lecteur.fichier));
    expect(r.code).toBe(4);
    expect(r.stderr).toContain('poste:proposer');
    expect(
      (await lancer('proposer-changement.sh', [...base, '--cible', 'production'], env(lecteur.fichier))).code,
    ).toBe(2);
    expect((await lancer('proposer-changement.sh', ['--titre', 'x'], env(lecteur.fichier))).code).toBe(2);
    expect(
      (
        await lancer(
          'proposer-changement.sh',
          [...base.slice(0, 4), '--contenu', join(dossier, 'absent'), '--cible', 'parametre'],
          env(lecteur.fichier),
        )
      ).code,
    ).toBe(2);
    const proposeur = await creerJeton(['poste:proposer']);
    await requete(b.serveur, 'POST', `/api/v1/maintenance/postes/${proposeur.id}/actions/revoquer`, {
      jeton: jwt(sujet),
      corps: { confirmer: true, motif: 'jeton révoqué pour l’essai' },
    });
    expect(
      (await lancer('proposer-changement.sh', [...base, '--cible', 'parametre'], env(proposeur.fichier))).code,
    ).toBe(4);
    expect(await compter(empreinte)).toBe(0);
  });
});

describe('ENG-10 — contenu du kit', () => {
  it('ENG-10 : le kit ne contient aucun secret, les scripts sont exécutables, les consignes portent les interdits', () => {
    const fichiers = readdirSync(KIT);
    for (const f of [
      'CLAUDE.md.exemple',
      'LISEZMOI.md',
      'commandes-portes.txt',
      'poste.env.exemple',
      'commun.sh',
      'recuperer-diagnostic.sh',
      'proposer-changement.sh',
    ])
      expect(fichiers, f).toContain(f);
    for (const f of fichiers) {
      const t = readFileSync(join(KIT, f), 'utf8');
      expect(t, f).not.toMatch(/pst_[0-9a-f]{16}|snk_[0-9a-f]{16}|BEGIN [A-Z ]*PRIVATE KEY|:\/\/[^\s/:@]+:[^\s/@]+@/);
    }
    for (const f of ['recuperer-diagnostic.sh', 'proposer-changement.sh'])
      expect(statSync(join(KIT, f)).mode & 0o111, f).not.toBe(0);
    const c = readFileSync(join(KIT, 'CLAUDE.md.exemple'), 'utf8');
    for (const m of [
      'jamais un serveur de production',
      'Interdits',
      'secret',
      'Affaiblir, ignorer ou supprimer un test',
      'branche',
      'approuve',
    ])
      expect(c, m).toContain(m);
    expect(readFileSync(join(KIT, 'commandes-portes.txt'), 'utf8')).toContain('make verifier');
  });
});

import { createHash } from 'node:crypto';
function createHashHex(b: Buffer): string {
  return createHash('sha256').update(b).digest('hex');
}
