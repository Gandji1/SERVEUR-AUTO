/**
 * T2-08 — stockage d'objets et de médias sur Garage réel, dans la grappe simulée (DAT-09 à DAT-14).
 * Le client S3 est écrit ici (signature v4, 40 lignes) : aucune dépendance n'est ajoutée au dépôt pour un
 * essai, et les requêtes envoyées sont celles qu'une application enverrait.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash, createHmac, randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const R = new URL('../../', import.meta.url).pathname;
const NOM = 'souverain-grappe-essai';
const NS = 'objets';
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
        ports: [{ port: 3900, targetPort: 3900, nodePort: 31900 }],
      },
    }),
    encoding: 'utf8',
  });
  const ip = docker('inspect', '-f', '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}', `k3d-${NOM}-server-1`);
  s3Base = `http://${ip}:31900`;
}, 2_400_000);

afterAll(() => {
  // Garage est gardé pour les essais suivants, comme la grappe elle-même : le reconstruire coûte plusieurs
  // minutes. Chaque essai nomme ses compartiments et ses clés au hasard, donc rien n'est partagé.
});

/** Crée une clé et un compartiment pour une application, et rend la clé. */
const attribuer = (app: string): Cle => {
  const sortie = garage('key', 'create', `cle-${app}`);
  const id = /GK[0-9a-f]+/.exec(sortie)?.[0] ?? '';
  const secret = /Secret key:\s+([0-9a-f]{64})/.exec(sortie)?.[1] ?? '';
  expect(id, sortie).toMatch(/^GK[0-9a-f]+$/);
  expect(secret, sortie).toMatch(/^[0-9a-f]{64}$/);
  garage('bucket', 'create', `c-${app}`);
  garage('bucket', 'allow', '--read', '--write', `c-${app}`, '--key', `cle-${app}`);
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

  it('DAT-09 : une clé par application et par compartiment — la clé de l’une n’ouvre pas le compartiment de l’autre', async () => {
    const a = `a${randomBytes(3).toString('hex')}`;
    const b = `b${randomBytes(3).toString('hex')}`;
    const cleA = attribuer(a);
    attribuer(b);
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
    const cle = attribuer(app);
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
    const cle = attribuer(app);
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
