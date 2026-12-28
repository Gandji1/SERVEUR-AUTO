/**
 * T3-01 — les gardes de la machine « noeud » (`quorum_et_reserve_preserves` à la vidange,
 * `repliques_reconstruites` au retrait) sont APPLIQUÉES par le plan de contrôle, sur la vraie base et les vraies
 * tâches : une vidange ou un retrait dangereux est refusé sans changer l'état du nœud (CLU-05) ; sans état de
 * grappe lisible, la décision est refusée par prudence. L'état de la grappe est ici fourni par l'essai ; la lecture
 * réelle (kubectl) est éprouvée par tests/grappe/noeuds.test.ts.
 */
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { EtatGrappe, NoeudGrappe, Replique } from '../../contracts/src/maintenance-noeuds.js';
import {
  executantsNoeuds,
  reconcilierNoeuds,
  creerJetonInscription,
  type GardeMaintenance,
  type PorteGrappe,
} from '../../apps/api/src/domaine/noeuds.js';
import { creerTache, executerSuivante } from '../../apps/api/src/domaine/taches.js';
import { transaction } from '../../apps/api/src/donnees/base.js';
import { banc, requete, type Banc } from './api-base.js';

const x = () => ({ auteur: 'essai:admin', correlation: randomBytes(8).toString('hex') });
const GO = 2 ** 30;
const noeud = (nom: string, serveur = false, pret = true): NoeudGrappe => ({
  nom,
  serveur,
  pret,
  planifiable: true,
  memoireUtileOctets: 100 * GO,
  cpuUtileMillicoeurs: 10_000,
});
const rep = (n: string | null, saine = true): Replique => ({ famille: 'postgresql', groupe: 'pg', noeud: n, saine });
const LEGER = { reserveMemoire: GO, reserveCpu: 100, limiteMemoire: GO, limiteCpu: 100 };

let etatGrappe: EtatGrappe;
let lecturesPossibles = true;
const garde: GardeMaintenance = {
  etatGrappe: () =>
    lecturesPossibles ? Promise.resolve(etatGrappe) : Promise.reject(new Error('API Kubernetes : 503')),
};

const noeuds = new Map<string, { pret: boolean; noeudId?: string; teinte: boolean }>();
const porte: PorteGrappe = {
  creerJetonAmorcage: () => Promise.resolve(`K10${'a'.repeat(64)}::abcdef.${randomBytes(8).toString('hex')}`),
  supprimerJetonAmorcage: () => Promise.resolve(),
  etatNoeud(nom) {
    const n = noeuds.get(nom);
    return Promise.resolve(
      n === undefined
        ? { present: false, pret: false }
        : { present: true, pret: n.pret, ...(n.noeudId !== undefined ? { noeudId: n.noeudId } : {}) },
    );
  },
  leverTeinte: () => Promise.resolve(),
  listerNoeudsGrappe: () =>
    Promise.resolve(
      [...noeuds].map(([nom, n]) => ({ nom, serveur: false, ...(n.noeudId ? { noeudId: n.noeudId } : {}) })),
    ),
  retirerNoeud: (nom) => (noeuds.delete(nom), Promise.resolve()),
  revoquerIdentites: () => Promise.resolve(),
};

let b: Banc;
beforeAll(async () => {
  b = await banc({ config: { grappe: porte } });
}, 120_000);
afterAll(async () => {
  await b.fermer();
}, 60_000);

const etat = async (id: string): Promise<string> =>
  (await b.pool.query<{ etat: string }>('SELECT etat FROM noeuds WHERE id = $1', [id])).rows[0]?.etat ?? '';
async function agir(
  id: string,
  evenement: string,
  g: GardeMaintenance | null = garde,
  p = {},
): Promise<{ etat: string; code: string | null }> {
  const t = await transaction(b.pool, (c) =>
    creerTache(c, x(), { organisationId: null, type: `noeud.${evenement}`, ressourceId: id, parametres: p }),
  );
  await executerSuivante(b.pool, executantsNoeuds(g ?? undefined));
  const l = (
    await b.pool.query<{ etat: string; erreur_code: string | null }>(
      'SELECT etat, erreur_code FROM taches WHERE id = $1',
      [t],
    )
  ).rows[0];
  return { etat: l?.etat ?? '', code: l?.erreur_code ?? null };
}
/** Nœud actif sous le nom d'hôte `nom`. */
async function actif(nom: string): Promise<string> {
  const j = await transaction(b.pool, (c) => creerJetonInscription(c, x(), 'mere', ['wrk']));
  const ek = randomBytes(32).toString('hex');
  const r = await requete(b.serveur, 'POST', '/api/v1/agent/inscription', {
    corps: { jeton: j.jeton, empreinteEk: ek, nomHote: nom },
  });
  expect(r.statut).toBe(201);
  expect((await agir(j.noeudId, 'approuver', null, { empreinteComparee: ek })).etat).toBe('REUSSIE');
  await requete(b.serveur, 'POST', '/api/v1/agent/adhesion', { jeton: r.corps['jetonAgent'] as string, corps: {} });
  noeuds.set(nom, { pret: true, noeudId: j.noeudId, teinte: true });
  await reconcilierNoeuds(b.pool, porte);
  expect(await etat(j.noeudId)).toBe('ACTIF');
  return j.noeudId;
}
const sain = (): EtatGrappe => ({
  noeuds: [noeud('s1', true), noeud('s2', true), noeud('s3', true), noeud('a1'), noeud('a2'), noeud('a3')],
  groupes: [{ famille: 'postgresql', groupe: 'pg', souhaitees: 3 }],
  repliques: [rep('s1'), rep('s2'), rep('a1')],
  totaux: LEGER,
});

describe('CLU-05 — le plan de contrôle refuse la vidange et le retrait dangereux', () => {
  it('CLU-05 : vidange permise sur un état sain ; le nœud passe en VIDANGE puis MAINTENANCE', async () => {
    etatGrappe = sain();
    const id = await actif('a2');
    expect((await agir(id, 'cordonner')).etat).toBe('REUSSIE');
    expect((await agir(id, 'vidanger')).etat).toBe('REUSSIE');
    expect(await etat(id)).toBe('VIDANGE');
  });

  it('CLU-05 : vidange refusée si une instance PostgreSQL est déjà perdue — l’état du nœud ne change pas', async () => {
    etatGrappe = { ...sain(), repliques: [rep('s1', false), rep('s2'), rep('a1')] };
    const id = await actif('a1');
    expect((await agir(id, 'cordonner')).etat).toBe('REUSSIE');
    const r = await agir(id, 'vidanger');
    expect(r.etat).toBe('COMPENSEE');
    expect(r.code).toBe('DRAIN_REFUSED');
    expect(await etat(id)).toBe('CORDONNE');
  });

  it('CLU-05 : vidange d’un serveur etcd refusée quand un autre serveur est déjà perdu', async () => {
    etatGrappe = { ...sain(), noeuds: sain().noeuds.map((n) => (n.nom === 's3' ? { ...n, pret: false } : n)) };
    const id = await actif('s1');
    await agir(id, 'cordonner');
    expect((await agir(id, 'vidanger')).code).toBe('DRAIN_REFUSED');
    expect(await etat(id)).toBe('CORDONNE');
  });

  it('CLU-05 : sans état de grappe lisible (ou sans garde câblée), la vidange est refusée par prudence', async () => {
    etatGrappe = sain();
    const id = await actif('a3');
    await agir(id, 'cordonner');
    lecturesPossibles = false;
    try {
      expect((await agir(id, 'vidanger')).code).toBe('CLUSTER_STATE_UNAVAILABLE');
    } finally {
      lecturesPossibles = true;
    }
    expect((await agir(id, 'vidanger', null)).code).toBe('CLUSTER_STATE_UNAVAILABLE');
    expect(await etat(id)).toBe('CORDONNE');
  });

  it('CLU-05 : retrait refusé tant que les répliques ne sont pas reconstruites ; permis ensuite', async () => {
    etatGrappe = sain();
    const id = await actif('a4');
    for (const e of ['cordonner', 'vidanger', 'terminer_vidange']) expect((await agir(id, e)).etat).toBe('REUSSIE');
    expect(await etat(id)).toBe('MAINTENANCE');
    etatGrappe = { ...sain(), noeuds: [...sain().noeuds, noeud('a4')], repliques: [rep('s1'), rep('s2'), rep('a4')] }; // encore une réplique sur a4
    const refus = await agir(id, 'retirer');
    expect(refus).toEqual({ etat: 'COMPENSEE', code: 'REMOVAL_REFUSED' });
    expect(await etat(id)).toBe('MAINTENANCE');
    etatGrappe = { ...sain(), noeuds: [...sain().noeuds, noeud('a4')], repliques: [rep('s1'), rep('s2'), rep('a1')] };
    expect((await agir(id, 'retirer')).etat).toBe('REUSSIE');
    expect(await etat(id)).toBe('RETIRE');
  });

  it('CLU-05 : un nœud en quarantaine (perdu ou volé) se retire sans attendre une reconstruction — il est déjà hors service', async () => {
    etatGrappe = { ...sain(), repliques: [rep('s1'), rep('s2'), rep(null, false)] }; // groupe incomplet
    const id = await actif('a5');
    await agir(id, 'mettre_en_quarantaine', null, { motif: 'volé' });
    expect((await agir(id, 'retirer')).etat).toBe('REUSSIE');
    expect(await etat(id)).toBe('RETIRE');
  });
});
