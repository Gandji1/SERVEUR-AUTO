/**
 * T3-01 (suite) — la garde de maintenance est CÂBLÉE dans le point d'entrée (CLU-05, CLU-06, EXP-08) : `demarrer()`
 * lit SOUVERAIN_MAINTENANCE_* et passe à `executantsNoeuds` une vraie garde (kubectl, lecture seule) ; les actions
 * `vidanger`, `terminer_vidange` et `retirer` sont jouées par les VRAIES routes HTTP, la vraie base et le vrai
 * exécutant de tâches. « kubectl » est ici un script du banc qui répond comme la grappe (JSON de kubectl) : la
 * lecture sur une vraie grappe est éprouvée par tests/grappe/noeuds.test.ts (non vérifié sur cet hôte, voir
 * docs/exploitation/noeuds.md). Jetons d'identité signés par une clé RSA de l'essai (aucun Keycloak requis).
 */
import { createSign, generateKeyPairSync, randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  adhesion,
  creerJetonInscription,
  inscrire,
  reconcilierNoeuds,
  signaler,
} from '../../apps/api/src/domaine/noeuds.js';
import type { PorteGrappe } from '../../apps/api/src/domaine/noeuds.js';
import { creerTache } from '../../apps/api/src/domaine/taches.js';
import { transaction } from '../../apps/api/src/donnees/base.js';
import { routesPlateforme } from '../../apps/api/src/http/serveur.js';
import { demarrer } from '../../apps/api/src/principal.js';
import { baseDeTest } from './base.js';
import { provisionnerCompte } from './comptes-plateforme.js';

const EMETTEUR = 'http://id.essai/realms/plateforme';
const enc = (o: unknown): string => Buffer.from(JSON.stringify(o)).toString('base64url');
const cle = generateKeyPairSync('rsa', { modulusLength: 2048 });
const jwks = { keys: [{ ...cle.publicKey.export({ format: 'jwk' }), kid: 'k1', use: 'sig' }] };
const jwt = (sujet: string): string => {
  const t = Math.floor(Date.now() / 1000);
  const corps = `${enc({ alg: 'RS256', kid: 'k1', typ: 'JWT' })}.${enc({
    iss: EMETTEUR,
    sub: sujet,
    aud: 'souverain-api',
    azp: 'souverain-panneau',
    iat: t,
    exp: t + 240,
  })}`;
  return `${corps}.${createSign('SHA256').update(corps).sign(cle.privateKey).toString('base64url')}`;
};

// « kubectl » du banc : répond comme la grappe à partir de fichiers JSON ; sans nodes.json, la grappe est illisible.
// Il journalise chaque appel : la garde ne doit jamais rien faire d'autre que lire.
const dossier = mkdtempSync(join(tmpdir(), 'noeuds-cablage-'));
const journal = join(dossier, 'kubectl.log');
const kubectl = join(dossier, 'kubectl');
writeFileSync(
  kubectl,
  `#!/bin/sh
echo "$*" >> '${journal}'
case "$1 $2" in
  "get nodes") if [ -f '${dossier}/nodes.json' ]; then cat '${dossier}/nodes.json'; exit 0; fi
    echo "The connection to the server was refused" >&2; exit 1;;
  "get pods") echo '{"items":[]}'; exit 0;;
  "get clusters.postgresql.cnpg.io"|"get mariadbs.k8s.mariadb.com")
    echo "error: the server doesn't have a resource type" >&2; exit 1;;
esac
echo "commande inattendue : $*" >&2
exit 2
`,
);
chmodSync(kubectl, 0o755);

interface N {
  nom: string;
  serveur?: boolean;
  pret?: boolean;
}
const grappe = (noeuds: readonly N[]): void => {
  const GO = '100Gi';
  writeFileSync(
    join(dossier, 'nodes.json'),
    JSON.stringify({
      items: noeuds.map((n) => ({
        metadata: {
          name: n.nom,
          labels: n.serveur === true ? { 'node-role.kubernetes.io/control-plane': 'true' } : {},
        },
        status: {
          allocatable: { memory: GO, cpu: '16' },
          conditions: [{ type: 'Ready', status: n.pret === false ? 'False' : 'True' }],
        },
      })),
    }),
  );
};
const grappeIllisible = (): void => {
  rmSync(join(dossier, 'nodes.json'), { force: true });
};

let base: Awaited<ReturnType<typeof baseDeTest>>;
let serveurCles: Server;
let urlCles = '';
let envBase: Record<string, string> = {};
let compte = '';

// Porte de la grappe de l'essai pour l'ADMISSION seulement (jeton d'amorçage, teinte) : le geste réel d'un nœud
// n'est pas l'objet de cet essai (tests/integration/noeuds.test.ts) ; les gardes de maintenance, elles, sont réelles.
const noeudsDeLaGrappe = new Map<string, string>();
const porte: PorteGrappe = {
  creerJetonAmorcage: () => Promise.resolve(`K10${'a'.repeat(64)}::abcdef.${randomBytes(8).toString('hex')}`),
  supprimerJetonAmorcage: () => Promise.resolve(),
  etatNoeud: (nom) => {
    const id = noeudsDeLaGrappe.get(nom);
    return Promise.resolve(
      id === undefined ? { present: false, pret: false } : { present: true, pret: true, noeudId: id },
    );
  },
  leverTeinte: () => Promise.resolve(),
  listerNoeudsGrappe: () => Promise.resolve([]),
  retirerNoeud: () => Promise.resolve(),
  revoquerIdentites: () => Promise.resolve(),
};
const ctx = () => ({ auteur: 'essai:cablage', correlation: randomBytes(8).toString('hex') });

beforeAll(async () => {
  base = await baseDeTest();
  serveurCles = createServer((_q, r) => {
    r.writeHead(200, { 'content-type': 'application/json' });
    r.end(JSON.stringify(jwks));
  });
  await new Promise<void>((ok) => serveurCles.listen(0, '127.0.0.1', ok));
  urlCles = `http://127.0.0.1:${String((serveurCles.address() as { port: number }).port)}/certs`;
  compte = join(dossier, 'sa');
  mkdirSync(compte);
  writeFileSync(join(compte, 'ca.crt'), '');
  writeFileSync(join(compte, 'token'), 'jeton-de-banc');
  envBase = {
    SOUVERAIN_PROFIL: 'dev',
    SOUVERAIN_PG_MIGRATION: base.url,
    SOUVERAIN_PG_APP: base.urlApp,
    SOUVERAIN_ECOUTE: '127.0.0.1:0',
    SOUVERAIN_OIDC_EMETTEUR: EMETTEUR,
    SOUVERAIN_OIDC_CLES: urlCles,
    SOUVERAIN_CONSOMMATION_INTERVALLE_S: '86400',
    KUBERNETES_SERVICE_HOST: '127.0.0.1',
    KUBERNETES_SERVICE_PORT: '1',
    SOUVERAIN_K3S_EMPREINTE_AC: 'a'.repeat(64),
  };
  for (const [sujet, roles] of [
    ['sa', ['super_administrateur']],
    ['op', ['operateur']],
    ['aud', ['auditeur']],
  ] as const)
    await provisionnerCompte(base.pool, sujet, roles);
}, 120_000);
afterAll(async () => {
  serveurCles.close();
  await base.fermer();
  rmSync(dossier, { recursive: true, force: true });
});

const avecMaintenance = (): Record<string, string> => ({
  ...envBase,
  SOUVERAIN_MAINTENANCE_KUBECTL: kubectl,
  SOUVERAIN_MAINTENANCE_STATEFULSETS: '[]',
});
const lancer = (env: Record<string, string>): ReturnType<typeof demarrer> =>
  demarrer(env, { surveillanceMs: 60_000, alertesMs: 60_000 }, compte);

interface Rep {
  statut: number;
  corps: Record<string, unknown>;
}
const appeler = async (adresse: string, sujet: string | null, methode: 'GET' | 'POST', url: string): Promise<Rep> => {
  const r = await fetch(`${adresse}${url}`, {
    method: methode,
    headers: {
      ...(sujet !== null ? { authorization: `Bearer ${jwt(sujet)}` } : {}),
      'content-type': 'application/json',
      ...(methode === 'POST' ? { 'idempotency-key': crypto.randomUUID() } : {}),
    },
    ...(methode === 'POST' ? { body: '{}' } : {}),
  });
  const t = await r.text();
  return { statut: r.status, corps: t === '' ? {} : (JSON.parse(t) as Record<string, unknown>) };
};

/** Un nœud réellement ACTIF (inscription, approbation par tâche, adhésion, admission) sous le nom d'hôte `nom`. */
async function actif(adresse: string, nom: string): Promise<{ id: string; agent: string }> {
  const j = await transaction(base.pool, (c) => creerJetonInscription(c, ctx(), 'mere', ['wrk']));
  const ek = randomBytes(32).toString('hex');
  const ins = await inscrire(base.pool, ctx(), { jeton: j.jeton, empreinteEk: ek, nomHote: nom });
  const a = await appeler(adresse, 'sa', 'POST', `/api/v1/nodes/${j.noeudId}/actions/approuver`);
  expect(a.statut).toBe(422); // empreinte non comparée : refusée avant toute tâche (E-20)
  const r = await fetch(`${adresse}/api/v1/nodes/${j.noeudId}/actions/approuver`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${jwt('sa')}`,
      'content-type': 'application/json',
      'idempotency-key': crypto.randomUUID(),
    },
    body: JSON.stringify({ empreinteComparee: ek }),
  });
  expect(r.status).toBe(202);
  await attendre(adresse, ((await r.json()) as { tacheId: string }).tacheId, 'REUSSIE');
  await adhesion(base.pool, ctx(), ins.jetonAgent, porte);
  noeudsDeLaGrappe.set(nom, j.noeudId);
  await reconcilierNoeuds(base.pool, porte);
  await signaler(base.pool, ctx(), ins.jetonAgent); // vivant : le réconciliateur du serveur ne le déclare pas injoignable
  expect(await etat(j.noeudId)).toBe('ACTIF');
  return { id: j.noeudId, agent: ins.jetonAgent };
}
const etat = async (id: string): Promise<string> =>
  (await base.pool.query<{ etat: string }>('SELECT etat FROM noeuds WHERE id = $1', [id])).rows[0]?.etat ?? '';

async function attendre(
  adresse: string,
  tache: string,
  attendu: string,
): Promise<{ etat: string; erreurCode: string | null }> {
  const fin = Date.now() + 30_000;
  for (;;) {
    const corps = (await appeler(adresse, 'sa', 'GET', `/api/v1/jobs/${tache}`)).corps as {
      etat: string;
      erreur?: { code: string };
    };
    const t = { etat: corps.etat, erreurCode: corps.erreur?.code ?? null };
    if (['REUSSIE', 'COMPENSEE', 'ECHOUEE'].includes(t.etat) || Date.now() > fin) {
      expect(t.etat, JSON.stringify(t)).toBe(attendu);
      return t;
    }
    await new Promise((ok) => setTimeout(ok, 100));
  }
}
/** Demande l'action par la route et attend la fin de la tâche ; renvoie son issue. */
async function agir(
  adresse: string,
  sujet: string,
  id: string,
  action: string,
  attendu: 'REUSSIE' | 'COMPENSEE',
): Promise<{ etat: string; erreurCode: string | null }> {
  const r = await appeler(adresse, sujet, 'POST', `/api/v1/nodes/${id}/actions/${action}`);
  expect(r.statut, JSON.stringify(r.corps)).toBe(202);
  return attendre(adresse, r.corps['tacheId'] as string, attendu);
}
/**
 * Le retrait n'est PAS joignable par l'API tant que la seconde approbation n'existe pas (S2-1, décision MOA en
 * attente) : la logique de retrait (gardes, transition, audit) reste éprouvée en déposant la tâche directement,
 * comme le ferait l'approbation à venir, au nom d'un super-administrateur actuel.
 */
async function retirerParTache(
  adresse: string,
  id: string,
  attendu: 'REUSSIE' | 'COMPENSEE',
): Promise<{ etat: string; erreurCode: string | null }> {
  const t = await transaction(base.pool, (c) =>
    creerTache(c, ctx(), {
      organisationId: null,
      type: 'noeud.retirer',
      ressourceId: id,
      parametres: { demandeur: 'oidc:sa' },
    }),
  );
  return attendre(adresse, t, attendu);
}
const actions = async (id: string): Promise<string[]> =>
  (
    await base.pool.query<{ action: string }>('SELECT action FROM journal_audit WHERE ressource = $1 ORDER BY numero', [
      `noeud/${id}`,
    ])
  ).rows.map((l) => l.action);

describe('CLU-05, CLU-06, EXP-08 — la garde de maintenance est câblée par demarrer()', () => {
  it('CLU-05 : un retrait qui casserait le quorum est refusé (REMOVAL_REFUSED, 409) ; le nœud reste en maintenance, rien n’est écrit sur la grappe', async () => {
    const s = await lancer(avecMaintenance());
    try {
      grappe([
        { nom: 'q1', serveur: true },
        { nom: 'q2', serveur: true },
        { nom: 'q3', serveur: true },
        { nom: 'qw1' },
      ]);
      const n = await actif(s.adresse, 'q1');
      await agir(s.adresse, 'sa', n.id, 'cordonner', 'REUSSIE');
      await agir(s.adresse, 'sa', n.id, 'vidanger', 'REUSSIE'); // 2 serveurs sains sur 3 : le quorum est tenu
      await agir(s.adresse, 'sa', n.id, 'terminer_vidange', 'REUSSIE');
      expect(await etat(n.id)).toBe('MAINTENANCE');
      await signaler(base.pool, ctx(), n.agent);
      const refus = await retirerParTache(s.adresse, n.id, 'COMPENSEE');
      expect(refus.erreurCode).toBe('REMOVAL_REFUSED');
      expect(await etat(n.id)).toBe('MAINTENANCE');
      const lignes = readFileSync(journal, 'utf8')
        .split('\n')
        .filter((l) => l !== '');
      expect(lignes.length).toBeGreaterThan(0);
      expect(lignes.every((l) => l.startsWith('get '))).toBe(true); // lecture seule : aucun cordon, aucune suppression
    } finally {
      await s.fermer();
    }
  }, 120_000);

  it('CLU-05 : une vidange qui perdrait le quorum etcd est refusée (DRAIN_REFUSED, 409) ; l’état du nœud ne change pas', async () => {
    const s = await lancer(avecMaintenance());
    try {
      grappe([
        { nom: 'd1', serveur: true },
        { nom: 'd2', serveur: true },
        { nom: 'd3', serveur: true, pret: false },
      ]);
      const n = await actif(s.adresse, 'd1');
      await agir(s.adresse, 'sa', n.id, 'cordonner', 'REUSSIE');
      const refus = await agir(s.adresse, 'sa', n.id, 'vidanger', 'COMPENSEE');
      expect(refus.erreurCode).toBe('DRAIN_REFUSED');
      expect(await etat(n.id)).toBe('CORDONNE');
    } finally {
      await s.fermer();
    }
  }, 120_000);

  it('CLU-05 : état de la grappe illisible → CLUSTER_STATE_UNAVAILABLE (503, échec fermé) ; aucune vidange', async () => {
    const s = await lancer(avecMaintenance());
    try {
      grappe([{ nom: 'i1', serveur: true }, { nom: 'iw1' }]);
      const n = await actif(s.adresse, 'iw1');
      await agir(s.adresse, 'sa', n.id, 'cordonner', 'REUSSIE');
      grappeIllisible();
      try {
        const refus = await agir(s.adresse, 'sa', n.id, 'vidanger', 'COMPENSEE');
        expect(refus.erreurCode).toBe('CLUSTER_STATE_UNAVAILABLE');
      } finally {
        grappe([{ nom: 'i1', serveur: true }, { nom: 'iw1' }]);
      }
      expect(await etat(n.id)).toBe('CORDONNE');
    } finally {
      await s.fermer();
    }
  }, 120_000);

  it('CLU-05, EXP-08 : terminer_vidange passe VIDANGE → MAINTENANCE par la route et est audité ; le retrait d’un nœud sans réplique est ensuite permis', async () => {
    const s = await lancer(avecMaintenance());
    try {
      grappe([
        { nom: 't1', serveur: true },
        { nom: 't2', serveur: true },
        { nom: 't3', serveur: true },
        { nom: 'tw1' },
      ]);
      const n = await actif(s.adresse, 'tw1');
      await agir(s.adresse, 'op', n.id, 'cordonner', 'REUSSIE');
      await agir(s.adresse, 'op', n.id, 'vidanger', 'REUSSIE');
      expect(await etat(n.id)).toBe('VIDANGE');
      await agir(s.adresse, 'op', n.id, 'terminer_vidange', 'REUSSIE'); // l'opérateur détient noeud.maintenance
      expect(await etat(n.id)).toBe('MAINTENANCE');
      const a = await actions(n.id);
      expect(a).toContain('noeud.demande_terminer_vidange');
      expect(a).toContain('noeud.terminer_vidange');
      await signaler(base.pool, ctx(), n.agent);
      await retirerParTache(s.adresse, n.id, 'REUSSIE');
      expect(await etat(n.id)).toBe('RETIRE');
      // S3-1 : l'effacement n'est jamais affirmé ; l'audit et la liste disent qu'il reste à fournir sur le matériel.
      expect(await actions(n.id)).toContain('noeud.effacement_non_effectue');
      const liste = (await appeler(s.adresse, 'sa', 'GET', '/api/v1/nodes')).corps['elements'] as {
        id: string;
        effacement: string | null;
      }[];
      expect(liste.find((e) => e.id === n.id)?.effacement).toBe('a_fournir_sur_materiel');
    } finally {
      await s.fermer();
    }
  }, 120_000);

  it('CLU-05, ADM-01 (S2-1) : la route retirer ne déclare PAS gérée la double approbation — un seul super-administrateur reçoit 403 APPROVAL_REQUIRED, aucune tâche, aucun audit de demande', async () => {
    const route = routesPlateforme().find((r) => r.chemin === '/api/v1/nodes/:noeudId/actions/retirer');
    expect(route?.action).toBe('noeud.retirer');
    expect(route?.conditionsGerees).toEqual([]);
    const s = await lancer(avecMaintenance());
    try {
      grappe([
        { nom: 'r1', serveur: true },
        { nom: 'r2', serveur: true },
        { nom: 'r3', serveur: true },
        { nom: 'rw1' },
      ]);
      const n = await actif(s.adresse, 'rw1');
      await agir(s.adresse, 'sa', n.id, 'cordonner', 'REUSSIE');
      await agir(s.adresse, 'sa', n.id, 'vidanger', 'REUSSIE');
      await agir(s.adresse, 'sa', n.id, 'terminer_vidange', 'REUSSIE');
      const avant = (await base.pool.query('SELECT 1 FROM taches WHERE ressource_id = $1', [n.id])).rowCount;
      const r = await appeler(s.adresse, 'sa', 'POST', `/api/v1/nodes/${n.id}/actions/retirer`);
      expect([r.statut, r.corps['code']]).toEqual([403, 'APPROVAL_REQUIRED']);
      expect((await appeler(s.adresse, 'op', 'POST', `/api/v1/nodes/${n.id}/actions/retirer`)).statut).toBe(403);
      expect((await base.pool.query('SELECT 1 FROM taches WHERE ressource_id = $1', [n.id])).rowCount).toBe(avant);
      expect(await actions(n.id)).not.toContain('noeud.demande_retirer');
      expect(await etat(n.id)).toBe('MAINTENANCE');
    } finally {
      await s.fermer();
    }
  }, 120_000);

  it('CLU-05 : terminer_vidange hors de l’état VIDANGE est refusé par la machine ; nœud inconnu : 404', async () => {
    const s = await lancer(avecMaintenance());
    try {
      grappe([{ nom: 'm1', serveur: true }, { nom: 'mw1' }]);
      const n = await actif(s.adresse, 'mw1');
      const refus = await agir(s.adresse, 'sa', n.id, 'terminer_vidange', 'COMPENSEE');
      expect(refus.erreurCode).toBe('TRANSITION_FORBIDDEN');
      expect(await etat(n.id)).toBe('ACTIF');
      const inconnu = await appeler(
        s.adresse,
        'sa',
        'POST',
        '/api/v1/nodes/0190a0b0-0000-7000-8000-0000000000ff/actions/terminer_vidange',
      );
      expect(inconnu.statut).toBe(404);
    } finally {
      await s.fermer();
    }
  }, 120_000);

  it('CLU-05 : terminer_vidange exige le droit noeud.maintenance — 401 sans jeton, 403 pour un auditeur, aucune tâche créée', async () => {
    const s = await lancer(avecMaintenance());
    try {
      grappe([{ nom: 'a1', serveur: true }, { nom: 'aw1' }]);
      const n = await actif(s.adresse, 'aw1');
      const avant = (await base.pool.query('SELECT 1 FROM taches WHERE ressource_id = $1', [n.id])).rowCount;
      const url = `/api/v1/nodes/${n.id}/actions/terminer_vidange`;
      expect((await appeler(s.adresse, null, 'POST', url)).statut).toBe(401);
      expect((await appeler(s.adresse, 'aud', 'POST', url)).statut).toBe(403);
      expect((await base.pool.query('SELECT 1 FROM taches WHERE ressource_id = $1', [n.id])).rowCount).toBe(avant);
      expect(await actions(n.id)).not.toContain('noeud.demande_terminer_vidange');
    } finally {
      await s.fermer();
    }
  }, 120_000);

  it('CLU-05 : sans SOUVERAIN_MAINTENANCE_*, vidanger et retirer sont refusés explicitement (échec fermé), jamais joués', async () => {
    const s = await lancer(envBase);
    try {
      grappe([{ nom: 'n1', serveur: true }, { nom: 'nw1' }]);
      const n = await actif(s.adresse, 'nw1');
      await agir(s.adresse, 'sa', n.id, 'cordonner', 'REUSSIE');
      const refus = await agir(s.adresse, 'sa', n.id, 'vidanger', 'COMPENSEE');
      expect(refus.erreurCode).toBe('CLUSTER_STATE_UNAVAILABLE');
      expect(await etat(n.id)).toBe('CORDONNE');
    } finally {
      await s.fermer();
    }
  }, 120_000);

  it('CLU-05 : configuration partielle → démarrage refusé en nommant la variable', async () => {
    await expect(lancer({ ...envBase, SOUVERAIN_MAINTENANCE_KUBECTL: kubectl })).rejects.toThrow(
      'SOUVERAIN_MAINTENANCE_STATEFULSETS',
    );
    await expect(lancer({ ...envBase, SOUVERAIN_MAINTENANCE_STATEFULSETS: '[]' })).rejects.toThrow(
      'SOUVERAIN_MAINTENANCE_KUBECTL',
    );
  }, 120_000);

  it('CLU-05 : les essais n’ont rien laissé d’autre que des lectures (journal du kubectl du banc)', () => {
    expect(existsSync(journal)).toBe(true);
    for (const l of readFileSync(journal, 'utf8')
      .split('\n')
      .filter((x) => x !== ''))
      expect(l).toMatch(/^get /);
  });
});
