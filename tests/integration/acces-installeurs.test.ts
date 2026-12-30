/**
 * T4-03, T4-06 — l'installateur léger relié au parcours « clic → question → Oui → installation » (CLI-01, CLI-18, CLI-19,
 * CLI-25, CLI-29, INV-03, INV-09, ADR-21), sur PostgreSQL et serveur NestJS RÉELS. Les installateurs sont écrits par le
 * VRAI `publier.sh` (avec son inventaire `installeurs.json`), servis depuis `SOUVERAIN_INSTALLEURS_DIR`.
 * Non vérifié ici : installation réelle sur Windows ou macOS, SmartScreen, Gatekeeper, autres navigateurs, appareil Android.
 */
import { createHash, randomBytes } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import {
  appendFileSync,
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { attribuer, reserver } from '../../apps/api/src/domaine/noms.js';
import { CHEMINS_AMORCAGE } from '../../apps/api/src/domaine/passerelles-acces.js';
import { validerInventaire } from '../../apps/api/src/domaine/installeurs-acces.js';
import { transaction } from '../../apps/api/src/donnees/base.js';
import { enregistrerEvenement } from '../../apps/api/src/donnees/evenements.js';
import { BOUTON_OUI, MESSAGE_ACTIVATION, PROCEDURE_N2 } from '../../contracts/src/index.js';
import { banc, type Banc } from './api-base.js';
import { signataire } from './liste-signee.js';

const sfx = randomBytes(3).toString('hex');
const DOM = {
  a1: `acces-un-${sfx}.fr`,
  a2: `acces-deux-${sfx}.net`,
  id: `identite-${sfx}.org`,
  c1: `contenus-${sfx}.com`,
  c2: `contenus-${sfx}.eu`,
};
const D = (role: string, domaine: string, o: Record<string, unknown> = {}): Record<string, unknown> => ({
  role,
  domaine,
  bureau: 'Bureau 1',
  emetteur: 'Emetteur 1',
  expireLe: '2036-01-01T00:00:00Z',
  certificatExpireLe: '2037-01-01T00:00:00Z',
  ...o,
});
const A = '/api/v1/acces';
const UA = {
  windows: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/130.0 Safari/537.36',
  mac: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Version/17.0 Safari/605.1.15',
  android: 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 Chrome/130.0 Mobile Safari/537.36',
  iphone:
    'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 Version/17.0 Mobile Safari/604.1',
  ubuntu: 'Mozilla/5.0 (X11; Ubuntu; Linux x86_64; rv:130.0) Gecko/20100101 Firefox/130.0',
  fedora: 'Mozilla/5.0 (X11; Fedora; Linux x86_64; rv:130.0) Gecko/20100101 Firefox/130.0',
  chromeLinux: 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/130.0 Safari/537.36',
  inconnu: 'curl/8.0',
};
const HTML = { accept: 'text/html,application/xhtml+xml' };

let b: Banc;
let dossier = '';
let racine = '';
const octetsDe = (f: string): Buffer => readFileSync(join(dossier, f));
const sha = (o: Buffer): string => createHash('sha256').update(o).digest('hex');
const PAQUET = 'souverain-agent_1.0.0_amd64.deb';
const INSTALLATEURS = [
  'installer-linux-deb.sh',
  'installer-linux-rpm.sh',
  'installer-windows.ps1',
  'installer-macos-arm64.sh',
  'installer-macos-amd64.sh',
];

async function req(
  url: string,
  entetes: Record<string, string> = {},
  methode: 'GET' | 'POST' = 'GET',
): Promise<{
  statut: number;
  corps: string;
  octets: Buffer;
  h: Record<string, string | string[] | number | undefined>;
}> {
  await b.viderDebit();
  const r = await b.serveur.app.getHttpAdapter().getInstance().inject({ method: methode, url, headers: entetes });
  return { statut: r.statusCode, corps: r.body, octets: r.rawPayload, h: r.headers };
}
// Lecture typée d'une réponse JSON : le type est celui que l'essai attend.
// eslint-disable-next-line @typescript-eslint/no-unnecessary-type-parameters
const json = <T = Record<string, unknown>>(corps: string): T => JSON.parse(corps) as T;
const utiliser = (d: string | undefined): void => {
  const c = b.config as { installeursDir?: string };
  if (d === undefined) delete c.installeursDir;
  else c.installeursDir = d;
};

function publier(paquet: string, url: string, avecPaquet = false): void {
  execFileSync(
    'bash',
    [
      join(process.cwd(), 'clients/agent/installateur-leger/publier.sh'),
      join(racine, 'paquets', paquet),
      url,
      '--sortie',
      dossier,
      ...(avecPaquet ? ['--avec-paquet'] : []),
    ],
    { stdio: 'pipe' },
  );
}
/** Remet le dossier dans l'état publié (installateurs, paquet, inventaire). */
function republier(): void {
  rmSync(dossier, { recursive: true, force: true });
  mkdirSync(dossier, { recursive: true });
  const base = 'https://plateforme.exemple.fr/agent';
  publier(PAQUET, `${base}/${PAQUET}`, true);
  for (const p of [
    'souverain-agent-1.0.0-1.x86_64.rpm',
    'souverain-agent-1.0.0.msi',
    'souverain-agent-1.0.0-darwin-arm64.pkg',
    'souverain-agent-1.0.0-darwin-amd64.pkg',
  ])
    publier(p, `${base}/${p}`);
}

beforeAll(async () => {
  racine = mkdtempSync(join(tmpdir(), 'h50-installeurs-'));
  mkdirSync(join(racine, 'paquets'));
  for (const p of [
    PAQUET,
    'souverain-agent-1.0.0-1.x86_64.rpm',
    'souverain-agent-1.0.0.msi',
    'souverain-agent-1.0.0-darwin-arm64.pkg',
    'souverain-agent-1.0.0-darwin-amd64.pkg',
  ])
    writeFileSync(join(racine, 'paquets', p), randomBytes(4096 + (p.length % 7)));
  dossier = join(racine, 'publication');
  republier();
  const s = signataire();
  b = await banc({ config: { clesConfiguration: s.cles } });
  const l = await b.locataire();
  const utilisateur = await transaction(b.pool, async (c) => {
    const u = await c.query<{ id: string }>(
      "INSERT INTO utilisateurs (sujet_oidc, realm) VALUES ($1, 'plateforme') RETURNING id",
      [`inst-${sfx}`],
    );
    const id = u.rows[0]?.id ?? '';
    await enregistrerEvenement(c, {
      agregatType: 'utilisateur',
      agregatId: id,
      version: 1,
      type: 'utilisateur.cree',
      donnees: {},
      correlation: 'essai',
    });
    return id;
  });
  const ext = await transaction(b.pool, async (c) => {
    const e = await c.query<{ id: string }>('INSERT INTO extensions (nom, cree_par) VALUES ($1, $2) RETURNING id', [
      'bni',
      utilisateur,
    ]);
    const id = e.rows[0]?.id ?? '';
    await enregistrerEvenement(c, {
      agregatType: 'extension',
      agregatId: id,
      version: 1,
      type: 'extension.creee',
      donnees: {},
      correlation: 'essai',
    });
    return id;
  });
  const x = { auteur: 'essai:installeurs', correlation: 'essai-installeurs' };
  await transaction(b.pool, async (c) => {
    const n = await reserver(c, x, 'boutique', ext);
    await attribuer(c, x, n.id, l.organisationId);
  });
  const contenu = Buffer.from(
    JSON.stringify({
      version: 1,
      serie: 1,
      domaines: [
        D('amorcage', DOM.a1),
        D('amorcage', DOM.a2, { bureau: 'Bureau 2', emetteur: 'Emetteur 2' }),
        D('identite', DOM.id),
        D('contenus', DOM.c1, { psl: 'inscrite' }),
        D('contenus_secours', DOM.c2, { bureau: 'Bureau 2' }),
      ],
    }),
  );
  await b.viderDebit();
  const r = await b.serveur.app
    .getHttpAdapter()
    .getInstance()
    .inject({
      method: 'POST',
      url: `${A}/configuration`,
      headers: { 'content-type': 'application/json', 'idempotency-key': crypto.randomUUID() },
      payload: JSON.stringify({ contenu: contenu.toString('base64'), signature: s.signer(contenu) }),
    });
  expect(r.statusCode, r.body).toBe(200);
}, 120_000);

afterAll(async () => {
  await b.fermer();
  rmSync(racine, { recursive: true, force: true });
});

describe('CLI-29, INV-09 — dossier absent : le comportement d’avant, aucune impasse', () => {
  it('CLI-29 : sans SOUVERAIN_INSTALLEURS_DIR, aucun installateur ; JSON disponible:false ; la liste est vide', async () => {
    utiliser(undefined);
    const n2 = json((await req(`${A}/n2/boutique.bni`)).corps);
    expect(n2['installeurs']).toEqual([]);
    expect(n2['disponible']).toBe(false);
    expect(n2['systemeRecommande']).toBeNull();
    expect(n2['repli']).toEqual([`https://boutique--bni.c.${DOM.c1}/`, `https://boutique--bni.c.${DOM.c2}/`]);
    const l = await req(`${A}/installeurs`);
    expect(l.statut).toBe(200);
    expect(json(l.corps)).toEqual({ disponible: false, installeurs: [], systemeRecommande: null });
    expect((await req(`${A}/installeurs/installer-windows.ps1`)).statut).toBe(404);
  });

  it('INV-09 : la page de la procédure N2, sans installateur, dit l’indisponibilité et offre « Continuer sans installer »', async () => {
    utiliser(undefined);
    const r = await req(`${A}/n2/boutique.bni`, HTML);
    expect(r.statut).toBe(200);
    expect(String(r.h['content-type'])).toContain('text/html');
    expect(r.corps).toContain('id="indisponible"');
    expect(r.corps).not.toContain('id="oui"');
    expect(r.corps).toContain(`id="sans-installer" href="https://boutique--bni.c.${DOM.c1}/"`);
  });

  it('CLI-29 : dossier inexistant, inventaire absent ou illisible : même résultat (jamais une erreur 500)', async () => {
    for (const d of [join(racine, 'nexiste-pas'), mkdtempSync(join(racine, 'vide-'))]) {
      utiliser(d);
      const r = await req(`${A}/installeurs`);
      expect(r.statut).toBe(200);
      expect(json(r.corps)['disponible']).toBe(false);
    }
    const mauvais = mkdtempSync(join(racine, 'mauvais-'));
    writeFileSync(join(mauvais, 'installeurs.json'), '{pas du json');
    utiliser(mauvais);
    expect(json((await req(`${A}/installeurs`)).corps)['disponible']).toBe(false);
  });
});

describe('CLI-18, CLI-29 — liste des installateurs, taille et somme recalculées', () => {
  it('CLI-29 : la liste donne système, fichier, taille, SHA-256 (ceux du disque) et reste complète ; Android sans téléchargement', async () => {
    utiliser(dossier);
    const r = await req(`${A}/installeurs`, { 'user-agent': UA.windows });
    expect(r.statut).toBe(200);
    const j = json<{ disponible: boolean; systemeRecommande: string; installeurs: Record<string, unknown>[] }>(r.corps);
    expect(j.disponible).toBe(true);
    expect(j.installeurs.map((i) => i['systeme']).sort()).toEqual([
      'android',
      'linux-deb',
      'linux-rpm',
      'macos-amd64',
      'macos-arm64',
      'windows',
    ]);
    for (const f of INSTALLATEURS) {
      const e = j.installeurs.find((i) => i['fichier'] === f);
      expect(e, f).toBeDefined();
      expect(e?.['taille']).toBe(octetsDe(f).length);
      expect(e?.['sha256']).toBe(sha(octetsDe(f)));
      expect(e?.['url']).toBe(`/installeurs/${f}`);
      // CLI-08, « très léger » : l'installateur est de moins d'un Mio.
      expect(Number(e?.['taille'])).toBeLessThan(1_048_576);
    }
    const android = j.installeurs.find((i) => i['systeme'] === 'android');
    expect(android).toMatchObject({ fichier: null, url: null, sha256: null });
    expect(String(android?.['note'])).toContain('PWA');
  });

  it('CLI-29 : le système est détecté par le User-Agent, jamais imposé — la liste complète reste', async () => {
    utiliser(dossier);
    const cas: [string, string | null][] = [
      [UA.windows, 'windows'],
      [UA.mac, 'macos-arm64'],
      [UA.android, 'android'], // l'UA d'Android contient « Linux » : Android d'abord
      [UA.iphone, null],
      [UA.ubuntu, 'linux-deb'],
      [UA.fedora, 'linux-rpm'],
      [UA.chromeLinux, 'linux-deb'],
      [UA.inconnu, null],
    ];
    for (const [ua, attendu] of cas) {
      const j = json<{ systemeRecommande: string | null; installeurs: { systeme: string; recommande: boolean }[] }>(
        (await req(`${A}/installeurs`, { 'user-agent': ua })).corps,
      );
      expect(j.systemeRecommande, ua).toBe(attendu);
      expect(j.installeurs, ua).toHaveLength(6);
      expect(
        j.installeurs.filter((i) => i.recommande).map((i) => i.systeme),
        ua,
      ).toEqual(attendu === null ? [] : [attendu]);
    }
    const sans = json<{ systemeRecommande: unknown }>((await req(`${A}/installeurs`)).corps);
    expect(sans.systemeRecommande).toBeNull();
  });

  it('CLI-29 : la procédure N2 (JSON) rend les installateurs, le système recommandé et disponible:true', async () => {
    utiliser(dossier);
    const j = json((await req(`${A}/n2/boutique.bni`, { 'user-agent': UA.windows })).corps);
    expect(j['disponible']).toBe(true);
    expect(j['systemeRecommande']).toBe('windows');
    expect((j['installeurs'] as unknown[]).length).toBe(6);
    expect(j['consentement']).toEqual({ porte: 'procedure_n2', etapes: [...PROCEDURE_N2], annulable: true });
    expect(j['repli']).toEqual([`https://boutique--bni.c.${DOM.c1}/`, `https://boutique--bni.c.${DOM.c2}/`]);
  });

  it('CLI-29 : si le système détecté n’a pas d’installateur publié, rien n’est recommandé et la liste reste', async () => {
    const partiel = mkdtempSync(join(racine, 'partiel-'));
    for (const f of ['installer-linux-deb.sh', 'installeurs.json']) copyFileSync(join(dossier, f), join(partiel, f));
    const inv = json<{ installateurs: { fichier: string }[] }>(readFileSync(join(partiel, 'installeurs.json'), 'utf8'));
    inv.installateurs = inv.installateurs.filter((i) => i.fichier === 'installer-linux-deb.sh');
    writeFileSync(join(partiel, 'installeurs.json'), JSON.stringify({ ...inv, paquets: [] }));
    utiliser(partiel);
    const j = json<{ systemeRecommande: unknown; installeurs: unknown[] }>(
      (await req(`${A}/installeurs`, { 'user-agent': UA.windows })).corps,
    );
    expect(j.systemeRecommande).toBeNull();
    expect(j.installeurs).toHaveLength(2); // linux-deb + Android
    utiliser(dossier);
  });
});

describe('CLI-19, INV-03 — téléchargement : octet pour octet, jamais un fichier non contrôlé', () => {
  it('CLI-29 : chaque installateur et le paquet sont servis OCTET POUR OCTET, en pièce jointe, sans reniflage de type', async () => {
    utiliser(dossier);
    for (const f of [...INSTALLATEURS, PAQUET]) {
      const r = await req(`${A}/installeurs/${f}`);
      expect(r.statut, f).toBe(200);
      expect(Buffer.compare(r.octets, octetsDe(f)), f).toBe(0);
      expect(r.h['content-disposition'], f).toBe(`attachment; filename="${f}"`);
      expect(r.h['x-content-type-options'], f).toBe('nosniff');
      expect(r.h['content-type'], f).toBe('application/octet-stream');
      expect(r.h['etag'], f).toBe(`"${sha(octetsDe(f))}"`);
      expect(String(r.h['content-disposition'])).not.toContain('inline');
    }
  });

  it('CLI-19 : somme falsifiée (même taille) — le fichier n’est ni proposé ni JAMAIS servi, ni la page, ni le JSON', async () => {
    utiliser(dossier);
    const f = 'installer-windows.ps1';
    const original = octetsDe(f);
    const faux = Buffer.from(original);
    faux[10] = (faux[10] ?? 0) ^ 0xff;
    writeFileSync(join(dossier, f), faux);
    try {
      const d = await req(`${A}/installeurs/${f}`);
      expect(d.statut).toBe(404);
      expect(d.octets.includes(faux.subarray(0, 40))).toBe(false);
      const l = json<{ installeurs: { fichier: string | null }[] }>(
        (await req(`${A}/installeurs`, { 'user-agent': UA.windows })).corps,
      );
      expect(l.installeurs.map((i) => i.fichier)).not.toContain(f);
      const n2 = json<{ installeurs: { fichier: string | null }[]; systemeRecommande: unknown }>(
        (await req(`${A}/n2/boutique.bni`, { 'user-agent': UA.windows })).corps,
      );
      expect(n2.installeurs.map((i) => i.fichier)).not.toContain(f);
      expect(n2.systemeRecommande).toBeNull();
      // Page : le « Oui » de Windows n'existe plus, et l'adresse du système falsifié mène à un refus.
      const p = await req(`${A}/n2/boutique.bni`, { ...HTML, 'user-agent': UA.windows });
      expect(p.corps).not.toContain('systeme=windows');
      expect((await req(`${A}/n2/boutique.bni?systeme=windows`, HTML)).statut).toBe(404);
      // Les autres installateurs, eux, restent servis.
      expect((await req(`${A}/installeurs/installer-linux-deb.sh`)).statut).toBe(200);
    } finally {
      writeFileSync(join(dossier, f), original);
    }
    expect((await req(`${A}/installeurs/${f}`)).statut).toBe(200);
  });

  it('CLI-19 : fichier tronqué ou allongé (taille différente) : refusé ; paquet altéré : refusé ; somme falsifiée dans l’inventaire : refusée', async () => {
    utiliser(dossier);
    const f = 'installer-linux-rpm.sh';
    const original = octetsDe(f);
    appendFileSync(join(dossier, f), '# ajout\n');
    expect((await req(`${A}/installeurs/${f}`)).statut).toBe(404);
    writeFileSync(join(dossier, f), original.subarray(0, original.length - 5));
    expect((await req(`${A}/installeurs/${f}`)).statut).toBe(404);
    writeFileSync(join(dossier, f), original);
    expect((await req(`${A}/installeurs/${f}`)).statut).toBe(200);

    const paquet = octetsDe(PAQUET);
    const faux = Buffer.from(paquet);
    faux[100] = (faux[100] ?? 0) ^ 1;
    writeFileSync(join(dossier, PAQUET), faux);
    expect((await req(`${A}/installeurs/${PAQUET}`)).statut).toBe(404);
    writeFileSync(join(dossier, PAQUET), paquet);
    expect((await req(`${A}/installeurs/${PAQUET}`)).statut).toBe(200);

    const inv = readFileSync(join(dossier, 'installeurs.json'), 'utf8');
    writeFileSync(join(dossier, 'installeurs.json'), inv.replace(sha(original), '0'.repeat(64)));
    expect((await req(`${A}/installeurs/${f}`)).statut).toBe(404);
    writeFileSync(join(dossier, 'installeurs.json'), inv);
    expect((await req(`${A}/installeurs/${f}`)).statut).toBe(200);
    // Taille déclarée fausse (la somme, elle, est celle du fichier) : l'inventaire est incohérent, rien n'est servi.
    writeFileSync(
      join(dossier, 'installeurs.json'),
      inv.replace(`"taille":${String(original.length)},`, `"taille":${String(original.length + 1)},`),
    );
    expect((await req(`${A}/installeurs/${f}`)).statut).toBe(404);
    writeFileSync(join(dossier, 'installeurs.json'), inv);
  });

  it('CLI-19 : un lien symbolique ou un fichier absent, même inscrit à l’inventaire, n’est jamais servi', async () => {
    const piege = mkdtempSync(join(racine, 'piege-'));
    const secret = join(racine, 'secret-hors-dossier.txt');
    writeFileSync(secret, 'SECRET-HORS-DOSSIER\n');
    symlinkSync(secret, join(piege, 'installer-linux-deb.sh'));
    writeFileSync(
      join(piege, 'installeurs.json'),
      JSON.stringify({
        version: 1,
        installateurs: [
          {
            systeme: 'linux-deb',
            fichier: 'installer-linux-deb.sh',
            taille: readFileSync(secret).length,
            sha256: sha(readFileSync(secret)),
          },
          { systeme: 'windows', fichier: 'installer-windows.ps1', taille: 10, sha256: '1'.repeat(64) },
        ],
      }),
    );
    utiliser(piege);
    const r = await req(`${A}/installeurs/installer-linux-deb.sh`);
    expect(r.statut).toBe(404);
    expect(r.corps).not.toContain('SECRET');
    expect((await req(`${A}/installeurs/installer-windows.ps1`)).statut).toBe(404);
    expect(json((await req(`${A}/installeurs`)).corps)['disponible']).toBe(false);
    utiliser(dossier);
  });
});

describe('CLI-02 — aucune traversée de chemin, jamais un fichier hors liste', () => {
  it.each([
    '..%2F..%2F..%2Fetc%2Fpasswd',
    '%2e%2e%2f%2e%2e%2fetc%2fpasswd',
    '..',
    '%2e%2e',
    'installeurs.json',
    'SHA256SUMS',
    'secret.txt',
    'installer-windows.ps1%00.txt',
    'installer-windows.ps1%2F..%2Finstalleurs.json',
    '..%5C..%5Cwindows',
    'installer-windows.PS1',
    '.cache',
  ])('CLI-02 : « %s » → 404, rien du disque n’est rendu', async (nom) => {
    utiliser(dossier);
    writeFileSync(join(dossier, 'secret.txt'), 'SECRET-DU-DOSSIER');
    try {
      const r = await req(`${A}/installeurs/${nom}`);
      expect(r.statut, nom).toBeGreaterThanOrEqual(400);
      expect(r.statut, nom).toBeLessThan(500);
      expect(r.corps).not.toContain('SECRET');
      expect(r.corps).not.toContain('root:');
      expect(r.corps).not.toContain('"sha256"');
    } finally {
      rmSync(join(dossier, 'secret.txt'), { force: true });
    }
  });

  it('CLI-02 : les écritures et autres méthodes ne servent rien ; le dossier n’est jamais énuméré', async () => {
    utiliser(dossier);
    for (const u of [`${A}/installeurs`, `${A}/installeurs/installer-windows.ps1`, `${A}/n2/boutique.bni`]) {
      const r = await req(u, { 'content-type': 'application/json' }, 'POST');
      expect(r.statut, u).toBeGreaterThanOrEqual(400);
    }
    expect((await req(`${A}/installeurs/`)).statut).toBeGreaterThanOrEqual(400);
  });

  it('CLI-02 : l’inventaire refuse tout nom hors liste de caractères, tout doublon, toute clé inconnue et lui-même', () => {
    const e = (f: string, systeme = 'windows'): Record<string, unknown> => ({
      systeme,
      fichier: f,
      taille: 10,
      sha256: 'a'.repeat(64),
    });
    const ok = (installateurs: unknown[], extra: Record<string, unknown> = {}): string =>
      validerInventaire({ version: 1, installateurs, ...extra }).etat;
    expect(ok([e('installer-windows.ps1')])).toBe('ok');
    for (const mauvais of [
      '../x.sh',
      'a/b.sh',
      '/etc/passwd',
      'a\\b',
      '..',
      'a..b',
      '.cache',
      'installeurs.json',
      'x y',
      '',
      'é.sh',
      'a'.repeat(101),
    ])
      expect(ok([e(mauvais)]), mauvais).toBe('invalide');
    expect(ok([e('a.sh'), e('b.sh')])).toBe('invalide'); // même système deux fois
    expect(ok([e('a.sh'), e('a.sh', 'linux-deb')])).toBe('invalide'); // même nom deux fois
    expect(ok([e('a.sh', 'beos')])).toBe('invalide');
    expect(ok([{ ...e('a.sh'), extra: 1 }])).toBe('invalide');
    expect(ok([{ ...e('a.sh'), sha256: 'A'.repeat(64) }])).toBe('invalide');
    expect(ok([{ ...e('a.sh'), sha256: 'a'.repeat(63) }])).toBe('invalide');
    expect(ok([{ ...e('a.sh'), taille: 1_048_576 }])).toBe('invalide'); // un installateur léger tient dans moins d'un Mio
    expect(ok([{ ...e('a.sh'), taille: 0 }])).toBe('invalide');
    expect(ok([])).toBe('invalide');
    expect(ok([e('a.sh')], { autre: 1 })).toBe('invalide');
    expect(ok([e('a.sh')], { paquets: [{ fichier: '../p.deb', taille: 5, sha256: 'a'.repeat(64) }] })).toBe('invalide');
    expect(validerInventaire({ version: 2, installateurs: [e('a.sh')] }).etat).toBe('invalide');
    expect(validerInventaire('x').etat).toBe('invalide');
  });

  it('CLI-02 : la passerelle n’admet que ces chemins publics (chemin brut) : pas de traversée, pas de sous-dossier', () => {
    const re = new RegExp(CHEMINS_AMORCAGE);
    for (const ok of [
      '/installeurs',
      '/installeurs/installer-windows.ps1',
      '/installeurs/souverain-agent_1.0.0_amd64.deb',
      '/manifest.webmanifest',
      '/icone.svg',
    ])
      expect(re.test(ok), ok).toBe(true);
    for (const mal of [
      '/installeurs/../amorcage.json',
      '/installeurs/a/b',
      '/installeurs/',
      '/installeurs/%2e%2e',
      '/installeurs/.x',
      '/installeurs/a b',
      '/manifest.webmanifest/x',
      '/icone.svg/../x',
      '/installeurs/..',
    ])
      expect(re.test(mal), mal).toBe(false);
  });
});

describe('CLI-01, CLI-19, CLI-29, INV-09 — la page de la procédure N2 : une question, un « Oui », l’installateur', () => {
  it('CLI-01, CLI-29 : une seule question (message et bouton du catalogue), Oui présélectionné pour le système détecté, autres choix visibles', async () => {
    utiliser(dossier);
    const r = await req(`${A}/n2/boutique.bni`, { ...HTML, 'user-agent': UA.windows });
    expect(r.statut).toBe(200);
    expect(String(r.h['content-type'])).toContain('text/html');
    expect(String(r.h['vary'])).toContain('Accept');
    expect(r.corps).toContain(`<p id="message">${MESSAGE_ACTIVATION}</p>`);
    expect(r.corps).toContain(`<a class="bouton" id="oui" href="/n2/boutique.bni?systeme=windows">${BOUTON_OUI}</a>`);
    expect(r.corps).toContain('pour Windows');
    expect(r.corps.match(/id="message"/g)).toHaveLength(1);
    for (const s of ['linux-deb', 'linux-rpm', 'macos-arm64', 'macos-amd64'])
      expect(r.corps).toContain(`?systeme=${s}"`);
    expect(r.corps).toContain('Android');
    expect(r.corps).toContain('application web (PWA)');
    expect(r.corps).toContain('>Ce que cela installe</a>');
    expect(r.corps).toContain('id="ce-que-cela-installe"');
    for (const rubrique of ['Composants', 'Certificat', 'Données', 'Suppression'])
      expect(r.corps).toContain(`<strong>${rubrique}</strong>`);
  });

  it('INV-09 : « Continuer sans installer » est toujours offert (système reconnu ou non, Android compris), vers l’origine N0', async () => {
    utiliser(dossier);
    for (const ua of [UA.windows, UA.android, UA.iphone, UA.inconnu]) {
      const r = await req(`${A}/n2/boutique.bni`, { ...HTML, 'user-agent': ua });
      expect(r.corps, ua).toContain(
        `id="sans-installer" href="https://boutique--bni.c.${DOM.c1}/">Continuer sans installer</a>`,
      );
    }
    const etape = await req(`${A}/n2/boutique.bni?systeme=windows`, HTML);
    expect(etape.corps).toContain('Continuer sans installer');
    // Android et appareil inconnu : pas de « Oui » trompeur.
    const android = await req(`${A}/n2/boutique.bni`, { ...HTML, 'user-agent': UA.android });
    expect(android.corps).not.toContain('id="oui"');
    expect(android.corps).toContain('id="android"');
    const inconnu = await req(`${A}/n2/boutique.bni`, { ...HTML, 'user-agent': UA.inconnu });
    expect(inconnu.corps).not.toContain('id="oui"');
    expect(inconnu.corps).toContain('id="inconnu"');
  });

  it('CLI-29 : au « Oui », le téléchargement de l’installateur du bon système et les 3 lignes de marche à suivre', async () => {
    utiliser(dossier);
    const r = await req(`${A}/n2/boutique.bni?systeme=windows`, HTML);
    expect(r.statut).toBe(200);
    expect(r.corps).toContain('<meta http-equiv="refresh" content="1;url=/installeurs/installer-windows.ps1">');
    expect(r.corps).toContain('id="telecharger" href="/installeurs/installer-windows.ps1" download');
    expect(r.corps).toContain(sha(octetsDe('installer-windows.ps1')));
    const marche = /<ol id="marche">(.*?)<\/ol>/s.exec(r.corps)?.[1] ?? '';
    expect(marche.match(/<li>/g)).toHaveLength(3);
    expect(marche).toContain('Ouvrez le fichier téléchargé');
    expect(marche).toContain('acceptez la confirmation affichée par votre système');
    expect(marche).toContain('C’est fini');
    const linux = await req(`${A}/n2/boutique.bni?systeme=linux-deb`, HTML);
    expect(linux.corps).toContain('<code>sh installer-linux-deb.sh</code>');
    expect(linux.corps).toContain('url=/installeurs/installer-linux-deb.sh');
    // Le « Oui » ne vaut que pour une entrée de la liste contrôlée.
    for (const mauvais of ['android', 'beos', '..%2Fx', 'installer-windows.ps1', '']) {
      const x = await req(`${A}/n2/boutique.bni?systeme=${mauvais}`, HTML);
      expect(x.statut, mauvais).toBe(404);
      expect(x.corps, mauvais).not.toContain('refresh');
    }
  });

  it('CLI-19 : aucune installation silencieuse ni dissimulée — la page le dit, aucun script, le système confirme', async () => {
    utiliser(dossier);
    for (const u of [`${A}/n2/boutique.bni`, `${A}/n2/boutique.bni?systeme=windows`]) {
      const r = await req(u, { ...HTML, 'user-agent': UA.windows });
      expect(r.corps).toContain('id="cli-19"');
      expect(r.corps).toContain('votre système affiche lui-même sa confirmation');
      expect(r.corps).toContain('Aucune installation n’est faite en silence');
    }
  });

  it('CLI-01 : sans JavaScript — ni script, ni gestionnaire d’événement, ni ressource externe ; politique de contenu stricte', async () => {
    utiliser(dossier);
    for (const u of [
      `${A}/n2/boutique.bni`,
      `${A}/n2/boutique.bni?systeme=windows`,
      `${A}/n2/boutique.bni?systeme=macos-arm64`,
    ]) {
      const r = await req(u, { ...HTML, 'user-agent': UA.mac });
      expect(r.statut).toBe(200);
      expect(r.corps).not.toMatch(
        /<script|javascript:|\son[a-z]+=|<iframe|<object|<embed|<form|<img|<link rel="(stylesheet|preload)"/i,
      );
      const csp = String(r.h['content-security-policy']);
      expect(csp).toContain("default-src 'none'");
      expect(csp).not.toContain('script-src');
      expect(csp).not.toContain('unsafe-inline');
      expect(csp).toContain("frame-ancestors 'none'");
      expect(csp).toContain("form-action 'none'");
      const style = /<style>(.*?)<\/style>/s.exec(r.corps)?.[1] ?? '';
      expect(csp).toContain(`style-src 'sha256-${createHash('sha256').update(style).digest('base64')}'`);
      expect(String(r.h['referrer-policy'])).toBe('no-referrer');
      expect(r.h['cache-control']).toBe('no-store');
      // Aucune ressource externe : tout lien est relatif ou mène à l'origine N0 du site.
      for (const m of r.corps.matchAll(/(?:href|src|url)=["']?(https?:[^"'\s>]+)/g))
        expect([`https://boutique--bni.c.${DOM.c1}/`, `https://boutique--bni.c.${DOM.c2}/`], u).toContain(m[1]);
    }
  });

  it('CLI-05 : la page n’émet aucune redirection ouverte ; le nom est validé, les paramètres ne changent aucune destination', async () => {
    utiliser(dossier);
    const r = await req(`${A}/n2/boutique.bni?next=https://evil.example&url=//evil.example&systeme=windows`, {
      ...HTML,
      host: 'evil.example',
      'x-forwarded-host': 'evil.example',
    });
    expect(r.corps).not.toContain('evil');
    expect(r.h['location']).toBeUndefined();
    for (const nom of ['evil.example', 'inconnu.bni'])
      expect((await req(`${A}/n2/${nom}`, HTML)).statut).toBeGreaterThanOrEqual(400);
  });

  it('CLI-29 : sans Accept: text/html, la route reste le JSON de la procédure (les essais et clients existants)', async () => {
    utiliser(dossier);
    for (const a of [{}, { accept: 'application/json' }, { accept: '*/*' }]) {
      const r = await req(`${A}/n2/boutique.bni`, a);
      expect(String(r.h['content-type'])).toContain('application/json');
      expect(json(r.corps)['niveau']).toBe('N2');
    }
  });

  it('CLI-25 : la page d’amorçage garde son « Oui » vers la procédure N2 (le parcours clic → question → Oui → installation)', async () => {
    utiliser(dossier);
    const r = await req(`${A}/ouvrir/boutique.bni?bloque=1`);
    expect(r.corps).toMatch(/<a class="bouton" id="oui" href="\/n2\/boutique\.bni">Oui<\/a>/);
    expect(r.corps).toContain(`<p id="message">${MESSAGE_ACTIVATION}</p>`);
    expect(r.corps).toContain('Continuer sans installer');
  });
});

describe('CLI-19, INV-03 — aucune route ne déclenche une installation', () => {
  it('CLI-19 : les routes de l’accès sont des lectures (GET), sauf le chargement de la configuration SIGNÉE ; aucune ne lance de processus', () => {
    const routes = b.serveur.app.getHttpAdapter().getInstance().printRoutes({ commonPrefix: false });
    const lignes = routes.split('\n').filter((l) => l.includes('acces'));
    expect(lignes.join('\n')).toContain('installeurs');
    expect(lignes.join('\n')).toContain('manifest.webmanifest');
    const source =
      readFileSync(join(process.cwd(), 'apps/api/src/http/acces.ts'), 'utf8') +
      readFileSync(join(process.cwd(), 'apps/api/src/domaine/installeurs-acces.ts'), 'utf8');
    expect(source).not.toMatch(/child_process|execFile|spawn\(|exec\(|\bPost\(['"](?!configuration)/);
    // Les méthodes d'écriture refusent sur toutes les routes d'installateurs (vu ci-dessus) ; le téléchargement est une pièce jointe.
  });
});

describe('ADR-21 — application web installable (PWA) : le minimum, sans service worker ni cache', () => {
  it('ADR-21 : le manifeste est servi, autonome (standalone), avec une icône vectorielle et sans service worker', async () => {
    const m = await req(`${A}/manifest.webmanifest`);
    expect(m.statut).toBe(200);
    expect(String(m.h['content-type'])).toContain('application/manifest+json');
    const j = json<{
      display: string;
      name: string;
      start_url: string;
      scope: string;
      icons: { src: string; type: string }[];
    }>(m.corps);
    expect(j).toMatchObject({ name: 'SouverainNet', display: 'standalone', start_url: '/portail', scope: '/' });
    expect(j.icons[0]).toMatchObject({ src: '/icone.svg', type: 'image/svg+xml' });
    expect(m.corps).not.toMatch(/service|worker/i);
    const i = await req(`${A}/icone.svg`);
    expect(i.statut).toBe(200);
    expect(String(i.h['content-type'])).toContain('image/svg+xml');
    expect(i.corps).toMatch(/^<svg /);
    expect(i.corps).not.toMatch(/<script|href=|onload|https?:\/\/(?!www\.w3\.org)/);
  });

  it('ADR-21 : les pages d’accès (amorçage, procédure N2, portail) déclarent le manifeste ; la politique de contenu l’admet (même origine) ; aucun service worker', async () => {
    utiliser(dossier);
    for (const [u, h] of [
      [`${A}/ouvrir/boutique.bni`, {}],
      [`${A}/n2/boutique.bni`, HTML],
      [`${A}/n2/boutique.bni?systeme=windows`, HTML],
      [`${A}/portail`, {}],
    ] as [string, Record<string, string>][]) {
      const r = await req(u, h);
      expect(r.corps, u).toContain('<link rel="manifest" href="/manifest.webmanifest">');
      expect(String(r.h['content-security-policy']), u).toContain("manifest-src 'self'");
      expect(r.corps, u).not.toContain('serviceWorker');
    }
  });
});
