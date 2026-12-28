/**
 * T2-08 — stockage d'objets et de médias sur Garage réel, dans la grappe simulée (DAT-09 à DAT-14).
 * Le client S3 est écrit ici (signature v4, 40 lignes) : aucune dépendance n'est ajoutée au dépôt pour un
 * essai, et les requêtes envoyées sont celles qu'une application enverrait.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash, createHmac, randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { AnalyseurAntivirus } from '../../apps/api/src/domaine/antivirus.js';
import { dechiffrerObjet } from '../../apps/api/src/domaine/chiffrement-objets.js';
import {
  configurationCycleDeVie,
  REGLE_ENVOIS_INACHEVES,
  REGLE_PREFIXE_TEMPORAIRE,
} from '../../apps/api/src/domaine/cycle-de-vie.js';
import { deposerMedia, lireMedia } from '../../apps/api/src/domaine/depot-medias.js';
import type { Limites } from '../../apps/api/src/domaine/medias.js';
import { urlPresignee, type MethodePresignee } from '../../apps/api/src/domaine/urls-presignees.js';
import { DepotGarage } from '../../apps/api/src/infra/depot-garage.js';

const R = new URL('../../', import.meta.url).pathname;
const NOM = 'souverain-grappe-essai';
const NS = process.env['SOUVERAIN_NS_OBJETS'] ?? 'objets';
const NODEPORT = Number(process.env['SOUVERAIN_NODEPORT_OBJETS'] ?? '31900');
const REGION = 'souverain';
const docker = (...a: string[]): string =>
  execFileSync('docker', a, { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 }).trim();
const kubectl = (...a: string[]): string => docker('exec', `k3d-${NOM}-server-1`, 'kubectl', ...a);
/** Commande d'administration de Garage, dans le conteneur d'une instance. */
const garage = (...a: string[]): string =>
  docker('exec', `k3d-${NOM}-server-1`, 'kubectl', '-n', NS, 'exec', 'garage-0', '--', '/garage', ...a);

let s3Base = '';
interface Cle {
  readonly id: string;
  readonly secret: string;
}

/* ----------------------------- client S3 minimal, signature v4 ----------------------------- */
const sha256Hex = (x: string | Uint8Array): string => createHash('sha256').update(x).digest('hex');
const hmac = (cle: Uint8Array | string, x: string): Buffer => createHmac('sha256', cle).update(x).digest();

function signer(
  cle: Cle,
  methode: string,
  chemin: string,
  requete: string,
  corps: Uint8Array,
  hote: string,
): Record<string, string> {
  const maintenant = new Date().toISOString().replace(/[-:]|\.\d{3}/g, '');
  const jour = maintenant.slice(0, 8);
  const empreinteCorps = sha256Hex(corps);
  const entetes: Record<string, string> = {
    host: hote,
    'x-amz-content-sha256': empreinteCorps,
    'x-amz-date': maintenant,
  };
  const signes = Object.keys(entetes).sort();
  const canonique = [
    methode,
    chemin,
    requete,
    ...signes.map((k) => `${k}:${entetes[k] ?? ''}`),
    '',
    signes.join(';'),
    empreinteCorps,
  ].join('\n');
  const portee = `${jour}/${REGION}/s3/aws4_request`;
  const aSigner = ['AWS4-HMAC-SHA256', maintenant, portee, sha256Hex(canonique)].join('\n');
  const cleSignature = hmac(hmac(hmac(hmac(`AWS4${cle.secret}`, jour), REGION), 's3'), 'aws4_request');
  const signature = createHmac('sha256', cleSignature).update(aSigner).digest('hex');
  return {
    ...entetes,
    authorization: `AWS4-HMAC-SHA256 Credential=${cle.id}/${portee}, SignedHeaders=${signes.join(';')}, Signature=${signature}`,
  };
}

async function s3(
  cle: Cle,
  methode: string,
  chemin: string,
  o: { requete?: string; corps?: Uint8Array } = {},
): Promise<{ statut: number; corps: string; entetes: Headers }> {
  const hote = new URL(s3Base).host;
  const corps = o.corps ?? new Uint8Array();
  const entetes = signer(cle, methode, chemin, o.requete ?? '', corps, hote);
  const r = await fetch(`${s3Base}${chemin}${o.requete ? `?${o.requete}` : ''}`, {
    method: methode,
    headers: entetes,
    // Le corps est converti : le type attendu par fetch n'admet pas un Uint8Array générique.
    ...(corps.length > 0 ? { body: corps.slice().buffer } : {}),
  });
  return { statut: r.status, corps: await r.text(), entetes: r.headers };
}
/* ------------------------------------------------------------------------------------------- */

const attendre = async (quoi: string, essais: number, cond: () => boolean): Promise<void> => {
  for (let i = 0; i < essais; i++) {
    if (cond()) return;
    await new Promise((r) => setTimeout(r, 2000));
  }
  throw new Error(`délai dépassé : ${quoi}`);
};

beforeAll(async () => {
  execFileSync(join(R, 'infra/grappe/simulation.sh'), ['creer'], { stdio: 'ignore', timeout: 1_200_000 });
  // L'installation de Garage est celle du dépôt, jouée telle quelle : image importée dans les nœuds,
  // manifeste appliqué, disposition assignée. Sa sortie est conservée en cas d'échec.
  try {
    execFileSync(join(R, 'infra/platform/garage/simulation.sh'), ['installer'], {
      encoding: 'utf8',
      timeout: 1_200_000,
      stdio: 'pipe',
    });
  } catch (e) {
    const r = e as { stdout?: string; stderr?: string; message?: string };
    throw new Error(`installation de Garage : ${r.stderr ?? ''}${r.stdout ?? ''}${r.message ?? ''}`, { cause: e });
  }
  await attendre('3 instances Garage prêtes', 300, () => {
    try {
      return (
        kubectl('-n', NS, 'get', 'pods', '-l', 'app=garage', '-o', 'jsonpath={.items[*].status.phase}')
          .split(' ')
          .filter((p) => p === 'Running').length === 3
      );
    } catch {
      return false;
    }
  });

  // Accès S3 depuis l'hôte : un service de type NodePort, créé pour l'essai seulement (la production ne
  // publie pas Garage sur un nœud ; elle passe par les passerelles, T2-05).
  spawnSync('docker', ['exec', '-i', `k3d-${NOM}-server-1`, 'kubectl', '-n', NS, 'apply', '-f', '-'], {
    input: JSON.stringify({
      apiVersion: 'v1',
      kind: 'Service',
      metadata: { name: 'garage-essai', namespace: NS },
      spec: {
        type: 'NodePort',
        selector: { app: 'garage' },
        ports: [{ port: 3900, targetPort: 3900, nodePort: NODEPORT }],
      },
    }),
    encoding: 'utf8',
  });
  const ip = docker('inspect', '-f', '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}', `k3d-${NOM}-server-1`);
  s3Base = `http://${ip}:${String(NODEPORT)}`;
}, 2_400_000);

afterAll(() => {
  // Garage est gardé pour les essais suivants, comme la grappe elle-même : le reconstruire coûte plusieurs
  // minutes. Chaque essai nomme ses compartiments et ses clés au hasard, donc rien n'est partagé.
});

/** Crée une clé et un compartiment pour une application, et rend la clé. */
const attribuer = async (app: string): Promise<Cle> => {
  const sortie = garage('key', 'create', `cle-${app}`);
  const id = /GK[0-9a-f]+/.exec(sortie)?.[0] ?? '';
  const secret = /Secret key:\s+([0-9a-f]{64})/.exec(sortie)?.[1] ?? '';
  expect(id, sortie).toMatch(/^GK[0-9a-f]+$/);
  expect(secret, sortie).toMatch(/^[0-9a-f]{64}$/);
  garage('bucket', 'create', `c-${app}`);
  garage('bucket', 'allow', '--read', '--write', `c-${app}`, '--key', `cle-${app}`);
  // Les permissions se propagent entre instances : on attend (borné) que 6 lectures de suite, réparties sur les
  // instances par le service, soient acceptées, pour qu'un 403 transitoire ne fausse pas l'essai.
  let suite = 0;
  for (let i = 0; i < 60 && suite < 6; i++) {
    const r = await s3({ id, secret }, 'HEAD', `/c-${app}`);
    suite = r.statut === 200 ? suite + 1 : 0;
    if (suite < 6) await dormir(500);
  }
  expect(suite, 'permissions non propagées').toBe(6);
  return { id, secret };
};

describe('T2-08 — objets et médias (Garage)', () => {
  it('DAT-09 : trois instances dans trois zones, facteur de réplication 3 et mode cohérent', () => {
    const disposition = garage('layout', 'show');
    for (const z of ['zone-1', 'zone-2', 'zone-3']) expect(disposition, z).toContain(z);
    const config = kubectl('-n', NS, 'get', 'configmap', 'garage-config', '-o', 'jsonpath={.data.garage\\.toml}');
    expect(config).toContain('replication_factor = 3');
    expect(config).toContain('consistency_mode = "consistent"');
    // E-17 §2 : écriture acquittée seulement une fois sur disque (la coupure réelle relève du banc, TST-32).
    expect(config).toMatch(/^\s*metadata_fsync = true$/m);
    expect(config).toMatch(/^\s*data_fsync = true$/m);
    // Les trois instances sont sur trois NŒUDS distincts : deux copies sur un même nœud ne protègent rien.
    const noeuds = kubectl('-n', NS, 'get', 'pods', '-l', 'app=garage', '-o', 'jsonpath={.items[*].spec.nodeName}')
      .split(' ')
      .filter(Boolean);
    expect(new Set(noeuds).size).toBe(3);
  });

  it('DAT-09 : l’API d’administration (3903) n’est pas joignable depuis le réseau ; l’API S3 (3900) l’est (E-17 §1)', () => {
    const ip = kubectl('-n', NS, 'get', 'pod', 'garage-0', '-o', 'jsonpath={.status.podIP}');
    // Le nœud n'a pas « nc » : wget (busybox) distingue une connexion établie (même refusée en HTTP, 403) d'une
    // connexion refusée ou sans réponse.
    const ouvert = (port: number): boolean => {
      const sortie = spawnSync(
        'docker',
        ['exec', `k3d-${NOM}-server-1`, 'sh', '-c', `wget -T 3 -S -O- http://${ip}:${String(port)}/ 2>&1`],
        { encoding: 'utf8' },
      ).stdout;
      return /HTTP\/1\.[01] \d{3}/.test(sortie);
    };
    expect(ouvert(3900), 'S3 doit répondre').toBe(true);
    expect(ouvert(3903), 'administration jointe depuis le réseau').toBe(false);
    // Et la ligne de commande d'administration, lancée dans l'instance, fonctionne bien par la boucle locale.
    expect(garage('status')).toContain('HEALTHY NODES');
  });

  it('DAT-09 : une clé par application et par compartiment — la clé de l’une n’ouvre pas le compartiment de l’autre', async () => {
    const a = `a${randomBytes(3).toString('hex')}`;
    const b = `b${randomBytes(3).toString('hex')}`;
    const cleA = await attribuer(a);
    await attribuer(b);
    // La clé de A écrit et relit chez A.
    const contenu = new TextEncoder().encode('bonjour');
    expect((await s3(cleA, 'PUT', `/c-${a}/essai.txt`, { corps: contenu })).statut).toBe(200);
    const lu = await s3(cleA, 'GET', `/c-${a}/essai.txt`);
    expect(lu.statut).toBe(200);
    expect(lu.corps).toBe('bonjour');
    // Et ne touche pas le compartiment de B : le refus vient de Garage.
    const vol = await s3(cleA, 'GET', `/c-${b}/essai.txt`);
    expect(vol.statut, 'une clé a lu le compartiment d’une autre application').toBe(403);
    const ecriture = await s3(cleA, 'PUT', `/c-${b}/vol.txt`, { corps: contenu });
    expect(ecriture.statut, 'une clé a écrit dans le compartiment d’une autre application').toBe(403);
  }, 300_000);

  it('DAT-10 : envoi fractionné interrompu puis REPRIS, sans recommencer les parties déjà envoyées', async () => {
    const app = `m${randomBytes(3).toString('hex')}`;
    const cle = await attribuer(app);
    const compartiment = `c-${app}`;
    const debut = await s3(cle, 'POST', `/${compartiment}/media.bin`, { requete: 'uploads=' });
    expect(debut.statut).toBe(200);
    const envoi = /<UploadId>([^<]+)<\/UploadId>/.exec(debut.corps)?.[1] ?? '';
    expect(envoi).not.toBe('');
    // Première partie envoyée, puis « interruption » : la seconde n'est envoyée qu'après.
    const partie = (n: number): Uint8Array => new Uint8Array(5 * 1024 * 1024).fill(n);
    const p1 = await s3(cle, 'PUT', `/${compartiment}/media.bin`, {
      requete: `partNumber=1&uploadId=${envoi}`,
      corps: partie(1),
    });
    expect(p1.statut).toBe(200);
    // L'envoi inachevé est retrouvé et ses parties listées : la reprise ne renvoie pas la partie 1.
    const parties = await s3(cle, 'GET', `/${compartiment}/media.bin`, { requete: `uploadId=${envoi}` });
    expect(parties.statut).toBe(200);
    expect(parties.corps).toContain('<PartNumber>1</PartNumber>');
    const etag1 = (/<ETag>([^<]+)<\/ETag>/.exec(parties.corps)?.[1] ?? '').replaceAll('&#34;', '"');
    expect(etag1, parties.corps).not.toBe('');
    const p2 = await s3(cle, 'PUT', `/${compartiment}/media.bin`, {
      requete: `partNumber=2&uploadId=${envoi}`,
      corps: partie(2),
    });
    expect(p2.statut).toBe(200);
    // L'empreinte d'une partie est rendue dans l'en-tête ETag, jamais dans le corps.
    const etag2 = p2.entetes.get('etag') ?? '';
    expect(etag2, 'la partie 2 n’a pas rendu son ETag').not.toBe('');
    const etags = [etag1.replaceAll('"', ''), etag2.replaceAll('"', '')];
    const fin = await s3(cle, 'POST', `/${compartiment}/media.bin`, {
      requete: `uploadId=${envoi}`,
      corps: new TextEncoder().encode(
        `<CompleteMultipartUpload>${etags
          .map((e, i) => `<Part><PartNumber>${String(i + 1)}</PartNumber><ETag>"${e}"</ETag></Part>`)
          .join('')}</CompleteMultipartUpload>`,
      ),
    });
    expect(fin.statut, fin.corps).toBe(200);
    const objet = await s3(cle, 'HEAD', `/${compartiment}/media.bin`);
    expect(objet.statut).toBe(200);
  }, 600_000);

  it('DAT-13 : Garage n’offre ni versionnage ni verrou d’objet — aucune application ne doit les supposer', async () => {
    const app = `v${randomBytes(3).toString('hex')}`;
    const cle = await attribuer(app);
    const activer = await s3(cle, 'PUT', `/c-${app}`, {
      requete: 'versioning=',
      corps: new TextEncoder().encode('<VersioningConfiguration><Status>Enabled</Status></VersioningConfiguration>'),
    });
    expect([400, 403, 404, 501], `versionnage : ${String(activer.statut)}`).toContain(activer.statut);
    const verrou = await s3(cle, 'GET', `/c-${app}`, { requete: 'object-lock=' });
    expect([400, 403, 404, 501], `verrou : ${String(verrou.statut)}`).toContain(verrou.statut);
    // Et l'administration n'offre aucune commande de versionnage : ce n'est pas un réglage oublié.
    // La bannière contient le numéro de version de Garage : seules les SOUS-COMMANDES sont examinées.
    const sousCommandes = garage('bucket', '--help')
      .split('\n')
      .map((l) => /^\s{2,}([a-z][a-z-]+)\s{2,}/.exec(l)?.[1] ?? '')
      .filter(Boolean);
    expect(sousCommandes.length, 'aucune sous-commande lue').toBeGreaterThan(3);
    expect(sousCommandes.filter((c) => /version|lock/.test(c))).toEqual([]);
  }, 300_000);
});

/* ------------- T2-08 (reprise) : URL présignées, cycle de vie, quotas, dépôt réel, chiffrement ------------- */
const dormir = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

describe('T2-08 — DAT-10 : URL présignées de courte durée, sur Garage réel', () => {
  const presigner = (
    cle: Cle,
    compartiment: string,
    methode: MethodePresignee,
    objet: string,
    expireS: number,
    parametres?: Record<string, string>,
  ): string =>
    urlPresignee({
      methode,
      base: s3Base,
      compartiment,
      cle: objet,
      region: REGION,
      acces: cle,
      expireS,
      ...(parametres ? { parametres } : {}),
    });
  const envoyer = (methode: string, url: string, corps?: string): Promise<Response> =>
    fetch(url, { method: methode, ...(corps === undefined ? {} : { body: corps }) });

  it('DAT-10 : le PUT par URL présignée réussit avant l’expiration, ÉCHOUE après (expiration réelle de 2 s)', async () => {
    const app = `p${randomBytes(3).toString('hex')}`;
    const cle = await attribuer(app);
    const c = `c-${app}`;
    // Avant l'expiration : l'objet est écrit, et relisible avec la clé.
    const avant = await envoyer('PUT', presigner(cle, c, 'PUT', 'avant.txt', 2), 'avant');
    expect(avant.status, await avant.text()).toBe(200);
    expect((await s3(cle, 'GET', `/${c}/avant.txt`)).corps).toBe('avant');
    // Une URL de 2 s, utilisée après 2 s : refusée, et l'objet n'existe pas.
    const url = presigner(cle, c, 'PUT', 'apres.txt', 2);
    await dormir(4000);
    const apres = await envoyer('PUT', url, 'apres');
    const corps = await apres.text();
    // Garage refuse une URL échue par « 400 Bad request: Date is too old » (constat sur v2.6.0).
    expect([400, 403], corps).toContain(apres.status);
    expect(corps, 'le refus doit venir de l’expiration').toMatch(/too old|expire/i);
    expect((await s3(cle, 'HEAD', `/${c}/apres.txt`)).statut).toBe(404);
  }, 300_000);

  it('DAT-10 : une URL altérée est refusée (clé d’objet, méthode, durée, signature, secret) ; l’intacte est acceptée', async () => {
    const app = `t${randomBytes(3).toString('hex')}`;
    const cle = await attribuer(app);
    const c = `c-${app}`;
    await s3(cle, 'PUT', `/${c}/cible.txt`, { corps: new TextEncoder().encode('secret') });
    const bonne = presigner(cle, c, 'GET', 'cible.txt', 60);
    const temoin = await envoyer('GET', bonne);
    expect(temoin.status).toBe(200);
    expect(await temoin.text()).toBe('secret');

    const u = new URL(bonne);
    const altere = (f: (x: URL) => void): string => {
      const x = new URL(bonne);
      f(x);
      return x.toString();
    };
    const sig = u.searchParams.get('X-Amz-Signature') ?? '';
    const cas: [string, string, string][] = [
      [
        'autre objet',
        altere((x) => {
          x.pathname = `/${c}/autre.txt`;
        }),
        'GET',
      ],
      [
        'autre compartiment',
        altere((x) => {
          x.pathname = `/c-autre/cible.txt`;
        }),
        'GET',
      ],
      [
        'durée allongée',
        altere((x) => {
          x.searchParams.set('X-Amz-Expires', '900');
        }),
        'GET',
      ],
      [
        'signature modifiée',
        altere((x) => {
          x.searchParams.set('X-Amz-Signature', (sig[0] === '0' ? '1' : '0') + sig.slice(1));
        }),
        'GET',
      ],
      [
        'signature retirée',
        altere((x) => {
          x.searchParams.delete('X-Amz-Signature');
        }),
        'GET',
      ],
      ['méthode changée (URL de lecture utilisée en suppression)', bonne, 'DELETE'],
      [
        'signée avec un autre secret',
        presigner({ id: cle.id, secret: '0'.repeat(64) }, c, 'GET', 'cible.txt', 60),
        'GET',
      ],
    ];
    for (const [nom, url, methode] of cas) {
      const r = await envoyer(methode, url);
      expect([400, 403], `${nom} : ${String(r.status)}`).toContain(r.status);
    }
    // L'objet est toujours là : la suppression « par URL de lecture » n'a pas eu lieu.
    expect((await s3(cle, 'HEAD', `/${c}/cible.txt`)).statut).toBe(200);
  }, 300_000);

  it('DAT-10 : envoi fractionné ENTIÈREMENT par URL présignées (ouverture, partie, achèvement)', async () => {
    const app = `f${randomBytes(3).toString('hex')}`;
    const cle = await attribuer(app);
    const c = `c-${app}`;
    const debut = await envoyer('POST', presigner(cle, c, 'POST', 'gros.bin', 60, { uploads: '' }));
    const xml = await debut.text();
    expect(debut.status, xml).toBe(200);
    const id = /<UploadId>([^<]+)<\/UploadId>/.exec(xml)?.[1] ?? '';
    expect(id).not.toBe('');
    const partie = await fetch(presigner(cle, c, 'PUT', 'gros.bin', 60, { partNumber: '1', uploadId: id }), {
      method: 'PUT',
      body: new Uint8Array(5 * 1024 * 1024 + 1).fill(7),
    });
    expect(partie.status, await partie.text()).toBe(200);
    const etag = (partie.headers.get('etag') ?? '').replaceAll('"', '');
    expect(etag).not.toBe('');
    const fin = await envoyer(
      'POST',
      presigner(cle, c, 'POST', 'gros.bin', 60, { uploadId: id }),
      `<CompleteMultipartUpload><Part><PartNumber>1</PartNumber><ETag>"${etag}"</ETag></Part></CompleteMultipartUpload>`,
    );
    expect(fin.status, await fin.text()).toBe(200);
    expect((await s3(cle, 'HEAD', `/${c}/gros.bin`)).statut).toBe(200);
  }, 300_000);
});

describe('T2-08 — DAT-12 : cycle de vie et quotas de compartiment, sur Garage réel', () => {
  it('DAT-12 : la règle (envois inachevés + préfixe temporaire) est posée sur Garage et relue à l’identique', async () => {
    const app = `l${randomBytes(3).toString('hex')}`;
    const cle = await attribuer(app);
    const c = `c-${app}`;
    // La configuration d'un compartiment exige la permission « propriétaire » : elle est posée par
    // l'approvisionnement, jamais par la clé de données d'une application (refus 403 sinon, constaté).
    garage('bucket', 'allow', '--owner', c, '--key', `cle-${app}`);
    const depot = new DepotGarage({ base: s3Base, region: REGION, compartiment: c, acces: cle });
    // La permission se propage entre instances : 403 transitoire possible juste après l'attribution.
    let avant: string | null | undefined;
    for (let i = 0; i < 15 && avant === undefined; i++) {
      try {
        avant = await depot.lireCycleDeVie();
      } catch {
        await dormir(1000);
      }
    }
    expect(avant, 'aucune règle avant la pose').toBeNull();
    // Même propagation pour la permission « propriétaire » : pose reprise (bornée) tant qu'elle est refusée.
    for (let i = 0; ; i++) {
      try {
        await depot.poserCycleDeVie(configurationCycleDeVie());
        break;
      } catch (e) {
        if (i >= 20) throw e;
        await dormir(1000);
      }
    }
    // La configuration de compartiment se propage entre instances : relecture bornée (15 s) jusqu'à voir la règle.
    let relue = '';
    for (let i = 0; i < 15 && !relue.includes(REGLE_ENVOIS_INACHEVES); i++) {
      relue = (await depot.lireCycleDeVie()) ?? '';
      if (!relue.includes(REGLE_ENVOIS_INACHEVES)) await dormir(1000);
    }
    expect(relue).toContain(`<ID>${REGLE_ENVOIS_INACHEVES}</ID>`);
    expect(relue).toContain(`<ID>${REGLE_PREFIXE_TEMPORAIRE}</ID>`);
    expect(relue).toMatch(/<DaysAfterInitiation>1<\/DaysAfterInitiation>/);
    expect(relue).toMatch(/<Prefix>tmp\/<\/Prefix>/);
    expect(relue).toMatch(/<Expiration>\s*<Days>1<\/Days>\s*<\/Expiration>/);
    expect(relue).not.toContain('Disabled');
    // LIMITE CONSIGNÉE : Garage applique ces règles par un passage quotidien, au jour près. L'effet (abandon
    // réel, suppression réelle) n'est pas observable dans la durée d'un essai : seule la POSE est prouvée.
  }, 300_000);

  it('DAT-12 : Garage offre des quotas de compartiment ; posés, ils sont relus et refusent le dépassement', async () => {
    const app = `q${randomBytes(3).toString('hex')}`;
    const cle = await attribuer(app);
    const c = `c-${app}`;
    garage('bucket', 'set-quotas', '--max-size', '200KiB', '--max-objects', '1000', c);
    const info = garage('bucket', 'info', c);
    expect(info, info).toMatch(/200\.0? ?KiB|204800|200 KiB/i);
    // Écritures de 60 Kio jusqu'au refus : Garage applique le quota de façon approchée, d'où une boucle bornée.
    let refus: number | null = null;
    for (let i = 0; i < 20 && refus === null; i++) {
      const r = await s3(cle, 'PUT', `/${c}/q${String(i)}.bin`, { corps: new Uint8Array(60 * 1024).fill(i) });
      if (r.statut !== 200) refus = r.statut;
      else await dormir(500);
    }
    expect(refus, 'le quota de taille n’a jamais refusé une écriture').not.toBeNull();
    expect([403, 413, 507]).toContain(refus);
  }, 300_000);
});

describe('T2-08 — DAT-11 et DAT-14 : dépôt réel — un refus n’atteint jamais Garage ; le sensible est chiffré', () => {
  const limites: Limites = {
    fichierOctets: 1 << 20,
    applicationUtiliseOctets: 0,
    applicationOctets: 1 << 30,
    locataireUtiliseOctets: 0,
    locataireOctets: 1 << 30,
  };
  const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4]);
  const sain: AnalyseurAntivirus = { analyser: () => Promise.resolve({ etat: 'sain' }) };
  const infecte: AnalyseurAntivirus = {
    analyser: () => Promise.resolve({ etat: 'infecte', signature: 'Eicar-Test-Signature' }),
  };

  it('DAT-11 : exécutable déguisé, type faux, trop grand, infecté, analyseur absent : AUCUN objet n’est créé', async () => {
    const app = `d${randomBytes(3).toString('hex')}`;
    const cle = await attribuer(app);
    const c = `c-${app}`;
    const depot = new DepotGarage({ base: s3Base, region: REGION, compartiment: c, acces: cle });
    // Témoin d'abord : un envoi conforme et analysé est écrit (la clé et le compartiment sont opérationnels,
    // donc un 404 ci-dessous signifie bien « jamais écrit »).
    const ok = await deposerMedia({
      depot,
      analyseur: sain,
      cle: 'ok.jpg',
      octets: JPEG,
      typeDeclare: 'image/jpeg',
      limites,
    });
    expect(ok).toEqual({ type: 'image/jpeg', chiffre: false });
    const lu = await s3(cle, 'HEAD', `/${c}/ok.jpg`);
    expect(lu.statut).toBe(200);
    expect(lu.entetes.get('content-type')).toBe('image/jpeg');
    const elf = new Uint8Array([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1]);
    const essais: [string, Parameters<typeof deposerMedia>[0]][] = [
      ['elf', { depot, analyseur: sain, cle: 'elf.png', octets: elf, typeDeclare: 'image/png', limites }],
      ['type-faux', { depot, analyseur: sain, cle: 'faux.png', octets: JPEG, typeDeclare: 'image/png', limites }],
      [
        'trop-grand',
        {
          depot,
          analyseur: sain,
          cle: 'grand.jpg',
          octets: JPEG,
          typeDeclare: 'image/jpeg',
          limites: { ...limites, fichierOctets: 4 },
        },
      ],
      ['infecte', { depot, analyseur: infecte, cle: 'virus.jpg', octets: JPEG, typeDeclare: 'image/jpeg', limites }],
      [
        'sans-analyseur',
        { depot, analyseur: undefined, cle: 'sans.jpg', octets: JPEG, typeDeclare: 'image/jpeg', limites },
      ],
    ];
    for (const [nom, d] of essais) {
      const r = await deposerMedia(d);
      expect(r, nom).toHaveProperty('refus');
      expect((await s3(cle, 'HEAD', `/${c}/${d.cle}`)).statut, `${nom} : l'objet existe sur Garage`).toBe(404);
    }
  }, 300_000);

  it('DAT-14 : un fichier sensible est chiffré par l’application AVANT Garage — Garage ne stocke que du chiffré', async () => {
    const app = `s${randomBytes(3).toString('hex')}`;
    const cle = await attribuer(app);
    const c = `c-${app}`;
    const depot = new DepotGarage({ base: s3Base, region: REGION, compartiment: c, acces: cle });
    const cleDonnees = randomBytes(32); // clé d'essai éphémère
    const clair = new TextEncoder().encode('dossier médical de test 0451, strictement confidentiel');
    const r = await deposerMedia({
      depot,
      analyseur: sain,
      cle: 'sensible.txt',
      octets: clair,
      typeDeclare: 'text/plain',
      limites,
      cleChiffrement: cleDonnees,
    });
    expect(r).toEqual({ type: 'text/plain', chiffre: true });
    // Ce que Garage détient réellement : relu SANS passer par le déchiffrement.
    const brut = await s3(cle, 'GET', `/${c}/sensible.txt`);
    expect(brut.statut).toBe(200);
    expect(brut.corps).not.toContain('confidentiel');
    expect(brut.corps).not.toContain('0451');
    // L'application, elle, relit le clair ; une autre clé échoue.
    expect(await lireMedia(depot, 'sensible.txt', cleDonnees)).toEqual(clair);
    await expect(lireMedia(depot, 'sensible.txt', randomBytes(32))).rejects.toThrow();
    // Copié sous un autre nom, l'objet ne se laisse pas déchiffrer (identité liée au chiffrement).
    const octetsBruts = (await depot.lire('sensible.txt')) ?? new Uint8Array();
    expect(() => dechiffrerObjet(octetsBruts, cleDonnees, 'autre.txt')).toThrow();
  }, 300_000);
});

/* ------- envoi présigné en QUARANTAINE, service et quota : sur Garage réel (correctifs après refus) ------- */
import { createServer } from 'node:http';
import { registreMemoire } from '../contracts/registre-memoire.js';
import { RegistreUsagePg, type RegistreUsage } from '../../apps/api/src/donnees/usage-stockage.js';
import { banc, requete } from '../integration/api-base.js';
import { creerApplication } from '../integration/application-essai.js';
import { configurationCycleDeVieQuarantaine } from '../../apps/api/src/domaine/cycle-de-vie.js';
import { demanderEnvoi, promouvoir, type Evenement } from '../../apps/api/src/domaine/envoi-presigne.js';
import { parametresLecture, servirMedia } from '../../apps/api/src/domaine/service-medias.js';

/** Le registre PostgreSQL n'existe qu'une fois le banc monté : la configuration du serveur le désigne par délégation. */
class RegistreUsagePgDelegue implements RegistreUsage {
  static readonly cible: { registre?: RegistreUsagePg } = {};
  private get r(): RegistreUsagePg {
    if (RegistreUsagePgDelegue.cible.registre === undefined) throw new Error('registre non monté');
    return RegistreUsagePgDelegue.cible.registre;
  }
  reserver: RegistreUsage['reserver'] = (...a) => this.r.reserver(...a);
  lire: RegistreUsage['lire'] = (...a) => this.r.lire(...a);
  lireConfirmee: RegistreUsage['lireConfirmee'] = (...a) => this.r.lireConfirmee(...a);
  confirmer: RegistreUsage['confirmer'] = (...a) => this.r.confirmer(...a);
  lierUpload: RegistreUsage['lierUpload'] = (...a) => this.r.lierUpload(...a);
  liberer: RegistreUsage['liberer'] = (...a) => this.r.liberer(...a);
  purgerExpirees: RegistreUsage['purgerExpirees'] = (...a) => this.r.purgerExpirees(...a);
  publierSousVerrou: RegistreUsage['publierSousVerrou'] = (...a) => this.r.publierSousVerrou(...a);
  marquerPubliee: RegistreUsage['marquerPubliee'] = (...a) => this.r.marquerPubliee(...a);
  publicationsEnAttente: RegistreUsage['publicationsEnAttente'] = (...a) => this.r.publicationsEnAttente(...a);
  signalerEchecPublication: RegistreUsage['signalerEchecPublication'] = (...a) => this.r.signalerEchecPublication(...a);
  autrePublicationEnCours: RegistreUsage['autrePublicationEnCours'] = (...a) => this.r.autrePublicationEnCours(...a);
}

describe('T2-08 — DAT-10/DAT-11/DAT-12 : envoi présigné → quarantaine → contrôle serveur → promotion (Garage réel)', () => {
  const PNG = (n: number): Uint8Array => {
    const o = new Uint8Array(n);
    o.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    return o;
  };
  const ELF = (n: number): Uint8Array => {
    const o = new Uint8Array(n);
    o.set([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1]);
    return o;
  };
  /** Registre d'usage en mémoire (le registre PostgreSQL est éprouvé dans tests/integration/usage-stockage.test.ts). */
  const registreMemoireLocal = () => registreMemoire();
  const sain: AnalyseurAntivirus = { analyser: () => Promise.resolve({ etat: 'sain' }) };

  /** Deux compartiments, DEUX clés : la zone servie (c-) et la quarantaine (q-), sans droit croisé. */
  const monter = async (prefixe: string) => {
    const app = `${prefixe}${randomBytes(3).toString('hex')}`;
    const servie = await attribuer(app);
    const sortie = garage('key', 'create', `cleq-${app}`);
    const id = /GK[0-9a-f]+/.exec(sortie)?.[0] ?? '';
    const secret = /Secret key:\s+([0-9a-f]{64})/.exec(sortie)?.[1] ?? '';
    garage('bucket', 'create', `q-${app}`);
    garage('bucket', 'allow', '--read', '--write', '--owner', `q-${app}`, '--key', `cleq-${app}`);
    const quar: Cle = { id, secret };
    let suite = 0;
    for (let i = 0; i < 60 && suite < 6; i++) {
      suite = (await s3(quar, 'HEAD', `/q-${app}`)).statut === 200 ? suite + 1 : 0;
      if (suite < 6) await dormir(500);
    }
    expect(suite, 'permissions de quarantaine non propagées').toBe(6);
    return {
      app,
      servie,
      quar,
      depotServi: new DepotGarage({ base: s3Base, region: REGION, compartiment: `c-${app}`, acces: servie }),
      depotQuar: new DepotGarage({ base: s3Base, region: REGION, compartiment: `q-${app}`, acces: quar }),
      acces: { base: s3Base, region: REGION, compartimentQuarantaine: `q-${app}`, cleQuarantaine: quar, expireS: 120 },
    };
  };
  const demande = (m: Awaited<ReturnType<typeof monter>>, reg: ReturnType<typeof registreMemoireLocal>, o: object) =>
    demanderEnvoi({
      registre: reg,
      acces: m.acces,
      locataire: 'loc',
      application: m.app,
      cle: 'media/image.png',
      typeDeclare: 'image/png',
      taille: 1000,
      fichierOctets: 4 * 1024 * 1024,
      plafonds: { application: 100 * 1024 * 1024, locataire: 100 * 1024 * 1024 },
      ...o,
    });

  it('DAT-11 : CONTOURNEMENT FERMÉ — ELF de 3 Mio déclaré image/png envoyé par URL présignée : refusé, jamais servi, quarantaine vidée', async () => {
    const m = await monter('x');
    const reg = registreMemoireLocal();
    const taille = 3 * 1024 * 1024;
    const e = await demande(m, reg, { taille });
    if ('refus' in e) throw new Error(JSON.stringify(e));
    // Le client dépose l'ELF : l'URL l'accepte (la signature ne couvre pas les octets) — mais en quarantaine seulement.
    const put = await fetch(e.url ?? '', {
      method: 'PUT',
      headers: { 'content-type': 'image/png' },
      body: ELF(taille).slice().buffer,
    });
    expect(put.status, await put.text()).toBe(200);
    expect(await m.depotQuar.taille(e.cleQuarantaine)).toBe(taille);
    // Rien n'est servi : ni dans la zone servie, ni lisible par la clé de dépôt ; et la clé de dépôt n'ouvre pas la zone servie.
    expect((await s3(m.servie, 'HEAD', `/c-${m.app}/media/image.png`)).statut).toBe(404);
    expect((await s3(m.quar, 'GET', `/c-${m.app}/media/image.png`)).statut).toBe(403);
    expect((await s3(m.quar, 'PUT', `/c-${m.app}/media/image.png`, { corps: PNG(10) })).statut).toBe(403);
    const evts: Evenement[] = [];
    const r = await promouvoir({
      registre: reg,
      quarantaine: m.depotQuar,
      servi: m.depotServi,
      analyseur: sain,
      locataire: 'loc',
      application: m.app,
      reservation: e.reservation,
      fichierOctets: 4 * 1024 * 1024,
      journal: (x) => evts.push(x),
    });
    expect(r).toMatchObject({ refus: { code: 'TYPE_EXECUTABLE' } });
    expect((await s3(m.servie, 'HEAD', `/c-${m.app}/media/image.png`)).statut).toBe(404);
    expect(await m.depotQuar.taille(e.cleQuarantaine), 'la quarantaine n’a pas été vidée').toBeNull();
    expect(reg.total()).toBe(0);
    expect(evts.map((x) => x.evenement)).toEqual(['ENVOI_REFUSE']);
  }, 600_000);

  it('DAT-11/DAT-12 : la signature impose type et taille — autre type ou autre taille : refusé par Garage ; taille trop grande refusée avant toute URL', async () => {
    const m = await monter('y');
    const reg = registreMemoireLocal();
    const e = await demande(m, reg, { taille: 100 });
    if ('refus' in e) throw new Error('refus');
    const mauvaisType = await fetch(e.url ?? '', {
      method: 'PUT',
      headers: { 'content-type': 'text/html' },
      body: PNG(100).slice().buffer,
    });
    expect([400, 403], await mauvaisType.text()).toContain(mauvaisType.status);
    const plusGros = await fetch(e.url ?? '', {
      method: 'PUT',
      headers: { 'content-type': 'image/png' },
      body: PNG(101).slice().buffer,
    });
    expect([400, 403], await plusGros.text()).toContain(plusGros.status);
    const sansType = await fetch(e.url ?? '', { method: 'PUT', body: PNG(100).slice().buffer });
    expect([400, 403]).toContain(sansType.status);
    expect(await m.depotQuar.taille(e.cleQuarantaine), 'un envoi non conforme a été écrit').toBeNull();
    // Témoin : l'envoi conforme passe.
    const bon = await fetch(e.url ?? '', {
      method: 'PUT',
      headers: { 'content-type': 'image/png' },
      body: PNG(100).slice().buffer,
    });
    expect(bon.status, await bon.text()).toBe(200);
    expect(await demande(m, reg, { taille: 5 * 1024 * 1024 })).toMatchObject({ refus: { code: 'FICHIER_TROP_GRAND' } });
  }, 300_000);

  it('DAT-12 : le quota du locataire est appliqué sur le chemin présigné (réservation avant URL)', async () => {
    const m = await monter('z');
    const reg = registreMemoireLocal();
    const p = { application: 1000, locataire: 1500 };
    expect('url' in (await demande(m, reg, { taille: 1000, plafonds: p }))).toBe(true);
    expect(await demande(m, reg, { taille: 1000, plafonds: p })).toMatchObject({ refus: { code: 'QUOTA_LOCATAIRE' } });
  }, 300_000);

  it('DAT-11 : un envoi sain est promu ; servi par l’API avec attachment/nosniff/sandbox (HTTP réel) ; la lecture présignée force type et disposition', async () => {
    const m = await monter('s');
    const reg = registreMemoireLocal();
    const e = await demande(m, reg, { taille: 2000 });
    if ('refus' in e) throw new Error('refus');
    const put = await fetch(e.url ?? '', {
      method: 'PUT',
      headers: { 'content-type': 'image/png' },
      body: PNG(2000).slice().buffer,
    });
    expect(put.status, await put.text()).toBe(200);
    const r = await promouvoir({
      registre: reg,
      quarantaine: m.depotQuar,
      servi: m.depotServi,
      analyseur: sain,
      locataire: 'loc',
      application: m.app,
      reservation: e.reservation,
      fichierOctets: 4 * 1024 * 1024,
    });
    expect(r).toEqual({ type: 'image/png', chiffre: false });
    expect(await m.depotQuar.taille(e.cleQuarantaine)).toBeNull();
    expect(reg.total()).toBe(2000);
    // Chemin réel de service : un serveur HTTP dont la réponse vient de servirMedia sur la zone servie de Garage.
    const serveur = createServer((_req, res) => {
      void servirMedia({
        depot: m.depotServi,
        cle: 'media/image.png',
        typeStocke: 'image/png',
        nomFichier: 'photo.png',
      }).then((s) => {
        res.writeHead(s.statut, s.statut === 200 ? s.entetes : {});
        res.end(s.statut === 200 ? Buffer.from(s.corps) : '');
      });
    });
    await new Promise<void>((ok) => serveur.listen(0, '127.0.0.1', ok));
    try {
      const port = (serveur.address() as { port: number }).port;
      const rep = await fetch(`http://127.0.0.1:${String(port)}/`);
      expect(rep.status).toBe(200);
      expect(rep.headers.get('content-disposition')).toMatch(/^attachment; filename="photo\.png"/);
      expect(rep.headers.get('x-content-type-options')).toBe('nosniff');
      expect(rep.headers.get('content-security-policy')).toContain('sandbox');
      expect(rep.headers.get('content-type')).toBe('image/png');
      expect((await rep.arrayBuffer()).byteLength).toBe(2000);
    } finally {
      serveur.close();
    }
    // Lecture présignée directe : Garage applique response-content-type et response-content-disposition signés.
    const url = urlPresignee({
      methode: 'GET',
      base: s3Base,
      compartiment: `c-${m.app}`,
      cle: 'media/image.png',
      region: REGION,
      acces: m.servie,
      expireS: 60,
      parametres: parametresLecture('photo.png'),
    });
    const lu = await fetch(url);
    expect(lu.status, await lu.text()).toBe(200);
    expect(lu.headers.get('content-type')).toBe('application/octet-stream');
    expect(lu.headers.get('content-disposition')).toMatch(/^attachment/);
  }, 600_000);

  it('DAT-11 : texte actif (HTML) déposé en quarantaine comme text/plain — refusé à la promotion, jamais servi', async () => {
    const m = await monter('h');
    const reg = registreMemoireLocal();
    const html = new TextEncoder().encode('<html><script>alert(1)</script></html>');
    const e = await demande(m, reg, { taille: html.length, typeDeclare: 'text/plain', cle: 'notes.txt' });
    if ('refus' in e) throw new Error('refus');
    const put = await fetch(e.url ?? '', {
      method: 'PUT',
      headers: { 'content-type': 'text/plain' },
      body: html.slice().buffer,
    });
    expect(put.status, await put.text()).toBe(200);
    const r = await promouvoir({
      registre: reg,
      quarantaine: m.depotQuar,
      servi: m.depotServi,
      analyseur: sain,
      locataire: 'loc',
      application: m.app,
      reservation: e.reservation,
      fichierOctets: 1 << 20,
    });
    expect(r).toMatchObject({ refus: { code: 'CONTENU_ACTIF' } });
    expect((await s3(m.servie, 'HEAD', `/c-${m.app}/notes.txt`)).statut).toBe(404);
  }, 300_000);

  it('DAT-10/DAT-11 : envoi FRACTIONNÉ présigné et REPRIS : la partie 1 déjà envoyée n’est pas renvoyée ; contrôlé puis promu', async () => {
    const m = await monter('f');
    const reg = registreMemoireLocal();
    const p1 = 5 * 1024 * 1024;
    const p2 = 1000;
    const e = await demande(m, reg, { taille: p1 + p2, fractionne: true, fichierOctets: 8 * 1024 * 1024 });
    if ('refus' in e || !e.fractionne) throw new Error('refus');
    const ouv = await fetch(e.fractionne.ouverture, { method: 'POST', headers: { 'content-type': 'image/png' } });
    const xml = await ouv.text();
    expect(ouv.status, xml).toBe(200);
    const id = /<UploadId>([^<]+)<\/UploadId>/.exec(xml)?.[1] ?? '';
    const a = await fetch(e.fractionne.partie(id, 1, p1), { method: 'PUT', body: PNG(p1).slice().buffer });
    expect(a.status, await a.text()).toBe(200);
    const etag1 = (a.headers.get('etag') ?? '').replaceAll('"', '');
    // Interruption : la reprise relit les parties déjà reçues et n'envoie que la suivante.
    const parties = await s3(m.quar, 'GET', `/q-${m.app}/${e.cleQuarantaine}`, { requete: `uploadId=${id}` });
    expect(parties.corps).toContain('<PartNumber>1</PartNumber>');
    expect(parties.corps).not.toContain('<PartNumber>2</PartNumber>');
    const b = await fetch(e.fractionne.partie(id, 2, p2), { method: 'PUT', body: new Uint8Array(p2).fill(9).buffer });
    expect(b.status, await b.text()).toBe(200);
    const etag2 = (b.headers.get('etag') ?? '').replaceAll('"', '');
    const fin = await fetch(e.fractionne.achevement(id), {
      method: 'POST',
      body: `<CompleteMultipartUpload><Part><PartNumber>1</PartNumber><ETag>"${etag1}"</ETag></Part><Part><PartNumber>2</PartNumber><ETag>"${etag2}"</ETag></Part></CompleteMultipartUpload>`,
    });
    expect(fin.status, await fin.text()).toBe(200);
    expect((await s3(m.servie, 'HEAD', `/c-${m.app}/media/image.png`)).statut).toBe(404);
    const r = await promouvoir({
      registre: reg,
      quarantaine: m.depotQuar,
      servi: m.depotServi,
      analyseur: sain,
      locataire: 'loc',
      application: m.app,
      reservation: e.reservation,
      fichierOctets: 8 * 1024 * 1024,
    });
    expect(r).toEqual({ type: 'image/png', chiffre: false });
    expect((await s3(m.servie, 'HEAD', `/c-${m.app}/media/image.png`)).statut).toBe(200);
    expect(await m.depotQuar.taille(e.cleQuarantaine)).toBeNull();
  }, 900_000);

  it('DAT-11 : promotion IDEMPOTENTE sur Garage réel — l’URL PUT rejouée après promotion et la promotion rappelée ne suppriment pas l’objet servi ni ne rendent le quota', async () => {
    const m = await monter('i');
    const reg = registreMemoireLocal();
    const e = await demande(m, reg, { taille: 2000 });
    if ('refus' in e) throw new Error('refus');
    const put = (remplissage: number) =>
      fetch(e.url ?? '', {
        method: 'PUT',
        headers: { 'content-type': 'image/png' },
        body: PNG(2000).fill(remplissage, 9).slice().buffer,
      });
    expect((await put(1)).status).toBe(200);
    const P = {
      registre: reg,
      quarantaine: m.depotQuar,
      servi: m.depotServi,
      analyseur: sain,
      locataire: 'loc',
      application: m.app,
      reservation: e.reservation,
      fichierOctets: 4 * 1024 * 1024,
    };
    expect(await promouvoir(P)).toEqual({ type: 'image/png', chiffre: false });
    expect((await m.depotServi.lire('media/image.png'))?.[9]).toBe(1);
    // L'URL PUT reste valable (120 s) : le client redépose d'autres octets, puis rappelle la promotion.
    const rejeu = await put(2);
    expect(rejeu.status, 'le dépôt rejoué est accepté par le stockage, mais reste sans effet').toBe(200);
    expect(await m.depotQuar.taille(e.cleQuarantaine)).toBe(2000);
    expect(await promouvoir(P)).toEqual({ type: 'image/png', chiffre: false });
    expect((await m.depotServi.lire('media/image.png'))?.[9], 'l’objet servi a été remplacé ou supprimé').toBe(1);
    expect(await m.depotQuar.taille(e.cleQuarantaine), 'la quarantaine n’a pas été vidée').toBeNull();
    expect(reg.total(), 'le quota a été rendu').toBe(2000);
    expect(reg.lignes.get(e.reservation)?.etat).toBe('CONFIRMEE');
  }, 600_000);

  it('DAT-11 : la clé servie vient de la réservation — sur Garage réel, une promotion ne peut pas écraser l’objet d’une autre clé', async () => {
    const m = await monter('k');
    const reg = registreMemoireLocal();
    await m.depotServi.deposer('media/victime.png', PNG(500).fill(7, 9), 'image/png');
    const e = await demande(m, reg, { taille: 1000, cle: 'media/mien.png' });
    if ('refus' in e) throw new Error('refus');
    const put = await fetch(e.url ?? '', {
      method: 'PUT',
      headers: { 'content-type': 'image/png' },
      body: PNG(1000).fill(3, 9).slice().buffer,
    });
    expect(put.status).toBe(200);
    const r = await promouvoir({
      registre: reg,
      quarantaine: m.depotQuar,
      servi: m.depotServi,
      analyseur: sain,
      locataire: 'loc',
      application: m.app,
      reservation: e.reservation,
      fichierOctets: 4 * 1024 * 1024,
      // Champs supprimés de l'interface : ignorés si un appelant les ajoute.
      ...({ cle: 'media/victime.png' } as object),
    });
    expect(r).toEqual({ type: 'image/png', chiffre: false });
    expect((await m.depotServi.lire('media/victime.png'))?.[9]).toBe(7);
    expect((await m.depotServi.lire('media/mien.png'))?.[9]).toBe(3);
  }, 300_000);

  it('DAT-10 et DAT-12 : parties bornées sur Garage réel — 6 291 456 octets sous une réservation de 100 : aucune URL signée, et envoi refusé par Garage même avec une URL signée pour 100 octets', async () => {
    const m = await monter('p');
    const reg = registreMemoireLocal();
    const e = await demande(m, reg, { taille: 100, fractionne: true });
    if ('refus' in e || !e.fractionne) throw new Error('refus');
    const ouv = await fetch(e.fractionne.ouverture, { method: 'POST', headers: { 'content-type': 'image/png' } });
    const id = /<UploadId>([^<]+)<\/UploadId>/.exec(await ouv.text())?.[1] ?? '';
    expect(id).not.toBe('');
    const n = 6 * 1024 * 1024;
    expect(n).toBe(6_291_456);
    // 1. Le serveur ne signe ni cette taille, ni ce numéro de partie.
    expect(() => e.fractionne?.partie(id, 1, n)).toThrow(RangeError);
    expect(() => e.fractionne?.partie(id, 10000, 5 * 1024 ** 3)).toThrow(RangeError);
    expect(() => e.fractionne?.partie(id, 2, 100)).toThrow(RangeError);
    // 2. Avec la seule URL signée (100 octets), Garage refuse un corps de 6 291 456 octets.
    // Garage répond 4xx dès les en-têtes (taille signée ≠ taille annoncée) puis ferme la connexion : le client
    // peut alors échouer en écriture (EPIPE/ECONNRESET) avant d'avoir lu la réponse. Les deux issues sont un refus
    // de Garage ; la preuve de fond est vérifiée ensuite : aucune partie de 6 Mio n'existe côté Garage.
    const trop = await fetch(e.fractionne.partie(id, 1, 100), { method: 'PUT', body: PNG(n).slice().buffer }).then(
      async (r) => ({ statut: r.status, corps: await r.text() }),
      (err: unknown) => {
        const brut = (err as { cause?: { code?: string } }).cause?.code;
        const code = typeof brut === 'string' ? brut : '';
        expect(['EPIPE', 'ECONNRESET'], String(err)).toContain(code);
        return { statut: 0, corps: code };
      },
    );
    expect([0, 400, 403], trop.corps).toContain(trop.statut);
    const apres = await s3(m.quar, 'GET', `/q-${m.app}/${e.cleQuarantaine}`, { requete: `uploadId=${id}` });
    expect(apres.corps).not.toContain(`<Size>${String(n)}</Size>`);
    expect(apres.corps).not.toContain('<PartNumber>1</PartNumber>');
    // Témoin : la partie conforme est acceptée.
    const bon = await fetch(e.fractionne.partie(id, 1, 100), { method: 'PUT', body: PNG(100).slice().buffer });
    expect(bon.status, await bon.text()).toBe(200);
    const parties = await s3(m.quar, 'GET', `/q-${m.app}/${e.cleQuarantaine}`, { requete: `uploadId=${id}` });
    expect(parties.corps).toContain('<Size>100</Size>');
    expect(parties.corps).not.toContain(`<Size>${String(n)}</Size>`);
  }, 300_000);

  it('DAT-10, DAT-11, DAT-12 : routes HTTP du serveur réel sur Garage réel — envoi présigné, dépôt direct dans Garage, promotion, service ; rejeu sans effet', async () => {
    const m = await monter('h');
    const b = await banc({
      config: {
        medias: {
          registre: new RegistreUsagePgDelegue(),
          portes: () => ({ acces: m.acces, quarantaine: m.depotQuar, servi: m.depotServi }),
          analyseur: sain,
          plafonds: { application: 10_000_000, locataire: 10_000_000 },
          fichierOctets: 4 * 1024 * 1024,
          purgeMs: 0,
        },
      },
    });
    try {
      Object.assign(RegistreUsagePgDelegue.cible, { registre: new RegistreUsagePg(b.pool) });
      const l = await b.locataire();
      const a = await creerApplication(b, l, `${m.app}-0a0a0a0a`);
      const post = (chemin: string, corps?: unknown) =>
        requete(b.serveur, 'POST', `/api/v1/applications/${a.id}/${chemin}`, {
          jeton: l.jeton,
          ...(corps !== undefined ? { corps } : {}),
        });
      const e = await post('media/uploads', { cle: 'media/photo.png', type: 'image/png', taille: 3000 });
      expect(e.statut, JSON.stringify(e.corps)).toBe(201);
      const reservation = String(e.corps['reservation']);
      const url = String(e.corps['url']);
      const put = (remplissage: number) =>
        fetch(url, {
          method: 'PUT',
          headers: { 'content-type': 'image/png' },
          body: PNG(3000).fill(remplissage, 9).slice().buffer,
        });
      expect((await put(4)).status).toBe(200);
      const p = await post(`media/uploads/${reservation}/actions/promouvoir`);
      expect(p.corps, JSON.stringify(p.corps)).toEqual({ type: 'image/png', chiffre: false });
      const lire = (q: string) =>
        b.serveur.app
          .getHttpAdapter()
          .getInstance()
          .inject({
            method: 'GET',
            url: `/api/v1/applications/${a.id}/media?cle=media/photo.png${q}`,
            headers: { authorization: `Bearer ${l.jeton}` },
          });
      const r = await lire('');
      expect(r.statusCode).toBe(200);
      expect(r.headers['content-disposition']).toMatch(/^attachment; filename="photo\.png"/);
      expect(r.headers['x-content-type-options']).toBe('nosniff');
      expect(r.headers['content-security-policy']).toBe("default-src 'none'; sandbox");
      expect(r.rawPayload.length).toBe(3000);
      expect((await lire('&affichage=integre')).headers['content-disposition']).toMatch(/^inline;/);
      // Rejeu : le client redépose avec la même URL, puis rappelle la promotion.
      expect((await put(8)).status).toBe(200);
      const rejeu = await post(`media/uploads/${reservation}/actions/promouvoir`);
      expect(rejeu.corps).toEqual({ type: 'image/png', chiffre: false });
      expect((await m.depotServi.lire('media/photo.png'))?.[9]).toBe(4);
      expect(await m.depotQuar.taille(`q/${reservation}`)).toBeNull();
      const usage = await b.proprietaire.query<{ octets: string }>(
        'SELECT octets FROM usage_locataire WHERE organisation_id = $1',
        [l.organisationId],
      );
      expect(Number(usage.rows[0]?.octets)).toBe(3000);
    } finally {
      await b.fermer();
    }
  }, 600_000);

  it('DAT-12 : la règle de cycle de vie de la quarantaine est posée et relue (l’effet du passage quotidien : non vérifié)', async () => {
    const m = await monter('v');
    let relue = '';
    for (let i = 0; i < 30 && !relue.includes('expiration-quarantaine'); i++) {
      try {
        await m.depotQuar.poserCycleDeVie(configurationCycleDeVieQuarantaine());
        relue = (await m.depotQuar.lireCycleDeVie()) ?? '';
      } catch {
        /* propagation des permissions : reprise bornée */
      }
      if (!relue.includes('expiration-quarantaine')) await dormir(1000);
    }
    expect(relue).toContain('<ID>expiration-quarantaine</ID>');
    expect(relue).toContain(`<ID>${REGLE_ENVOIS_INACHEVES}</ID>`);
  }, 300_000);
});
