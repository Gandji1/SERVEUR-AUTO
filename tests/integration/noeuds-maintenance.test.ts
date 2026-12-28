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
  listerNoeuds,
  reconcilierNoeuds,
  signaler,
  creerJetonInscription,
  type GardeMaintenance,
  type PorteGrappe,
} from '../../apps/api/src/domaine/noeuds.js';
import { creerTache, executerSuivante } from '../../apps/api/src/domaine/taches.js';
import { transaction } from '../../apps/api/src/donnees/base.js';
import { enregistrerEvenement } from '../../apps/api/src/donnees/evenements.js';
import { banc, requete, type Banc } from './api-base.js';
import { provisionnerCompte } from './comptes-plateforme.js';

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
/** Pods (hors DaemonSet) encore présents, par nom de nœud (S3-3 : terminer_vidange). */
const podsRestants = new Map<string, string[]>();
const garde: GardeMaintenance = {
  etatGrappe: () =>
    lecturesPossibles ? Promise.resolve(etatGrappe) : Promise.reject(new Error('API Kubernetes : 503')),
  podsSurNoeud: (nom) =>
    lecturesPossibles
      ? Promise.resolve(podsRestants.get(nom) ?? [])
      : Promise.reject(new Error('API Kubernetes : 503')),
};
const alertes: { message: string; champs: Record<string, unknown> }[] = [];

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
  await executerSuivante(
    b.pool,
    executantsNoeuds(g ?? undefined, (message, champs) => alertes.push({ message, champs })),
  );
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
  await b.viderDebit(); // plusieurs inscriptions depuis la même adresse : la limite de débit n'est pas l'objet de cet essai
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
  // Vivant : sans signal, le cycle de réconciliation suivant (lancé par un autre nœud de l'essai) le déclarerait injoignable.
  await signaler(b.pool, x(), r.corps['jetonAgent'] as string);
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
    // S4-1 : un nœud absent de la grappe ne peut pas être vidangé ; a4 y figure donc.
    etatGrappe = { ...sain(), noeuds: [...sain().noeuds, noeud('a4')] };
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

const actionsAudit = async (id: string): Promise<{ action: string; apres: Record<string, unknown> | null }[]> =>
  (
    await b.pool.query<{ action: string; apres: Record<string, unknown> | null }>(
      'SELECT action, apres FROM journal_audit WHERE ressource = $1 ORDER BY numero',
      [`noeud/${id}`],
    )
  ).rows;
/** Grappe de 3 serveurs de contrôle `nom`1..3 et deux agents, saine, sans réplique. */
const grappeDe = (p: string, extra: NoeudGrappe[] = []): EtatGrappe => ({
  noeuds: [noeud(`${p}1`, true), noeud(`${p}2`, true), noeud(`${p}3`, true), noeud(`${p}w`), ...extra],
  groupes: [{ famille: 'postgresql', groupe: 'pg', souhaitees: 3 }],
  repliques: [],
  totaux: LEGER,
});

describe('CLU-05, EXP-08 — relecture de sécurité T3-01 (S2-2, S3-1, S3-3, S3-4, S4-1)', () => {
  it('CLU-05 (S2-2) : le retrait d’un nœud en QUARANTAINE applique la garde de retrait — sous-quorum de répliques : refusé, le nœud reste en quarantaine', async () => {
    const id = await actif('qa1');
    await agir(id, 'mettre_en_quarantaine', null, { motif: 'doute' });
    expect(await etat(id)).toBe('QUARANTAINE');
    // qa1 porte une réplique ; l'autre réplique saine n'est qu'une : 1 < 2 exigées → retrait refusé.
    etatGrappe = {
      ...sain(),
      noeuds: [...sain().noeuds, noeud('qa1')],
      repliques: [rep('qa1'), rep('s1', false), rep('s2')],
    };
    const refus = await agir(id, 'retirer');
    expect(refus).toEqual({ etat: 'COMPENSEE', code: 'REMOVAL_REFUSED' });
    expect(await etat(id)).toBe('QUARANTAINE');
    // Quorum tenu après sortie : le retrait depuis la quarantaine reste possible.
    etatGrappe = {
      ...sain(),
      noeuds: [...sain().noeuds, noeud('qa1')],
      repliques: [rep('qa1'), rep('s1'), rep('s2')],
    };
    expect((await agir(id, 'retirer')).etat).toBe('REUSSIE');
    expect(await etat(id)).toBe('RETIRE');
  });

  it('CLU-05 (S2-2) : la quarantaine employée comme réponse d’urgence sur un nœud en charge laisse une alerte et un audit « sans passage par la vidange » ; elle reste possible', async () => {
    etatGrappe = { ...sain(), noeuds: [...sain().noeuds, noeud('qa2')], repliques: [rep('qa2'), rep('s1'), rep('s2')] };
    const id = await actif('qa2');
    alertes.length = 0;
    expect((await agir(id, 'mettre_en_quarantaine', garde, { motif: 'machine volée' })).etat).toBe('REUSSIE');
    expect(await etat(id)).toBe('QUARANTAINE');
    const a = (await actionsAudit(id)).find((l) => l.action === 'noeud.quarantaine_sans_vidange');
    expect(a, 'audit explicite').toBeDefined();
    expect(a?.apres).toMatchObject({ etatAvant: 'ACTIF', motif: 'machine volée' });
    expect(alertes.map((x) => x.message).join(' ')).toMatch(/sans passage par la vidange/);
    expect(alertes[0]?.champs).toMatchObject({ noeud: id });
  });

  it('CLU-05 (S2-2) : la quarantaine d’un nœud déjà vidangé (MAINTENANCE) n’est pas une urgence — ni alerte ni audit d’urgence', async () => {
    etatGrappe = { ...sain(), noeuds: [...sain().noeuds, noeud('qa3')] };
    const id = await actif('qa3');
    for (const e of ['cordonner', 'vidanger', 'terminer_vidange']) expect((await agir(id, e)).etat).toBe('REUSSIE');
    alertes.length = 0;
    expect((await agir(id, 'mettre_en_quarantaine', garde, { motif: 'fin de vie' })).etat).toBe('REUSSIE');
    expect((await actionsAudit(id)).map((l) => l.action)).not.toContain('noeud.quarantaine_sans_vidange');
    expect(alertes).toEqual([]);
  });

  it('EXP-08 (S3-1) : le retrait affirme QUE l’effacement n’est pas effectué (audit + liste), il n’est jamais simulé', async () => {
    etatGrappe = sain();
    const id = await actif('qa4');
    await agir(id, 'mettre_en_quarantaine', null, { motif: 'fin de vie' });
    expect((await agir(id, 'retirer')).etat).toBe('REUSSIE');
    const a = (await actionsAudit(id)).find((l) => l.action === 'noeud.effacement_non_effectue');
    expect(a?.apres).toMatchObject({ effacement: 'a_fournir_sur_materiel' });
    const liste = await listerNoeuds(b.pool);
    expect(liste.find((n) => n.id === id)).toMatchObject({ etat: 'RETIRE', effacement: 'a_fournir_sur_materiel' });
    expect(liste.find((n) => n.etat !== 'RETIRE')).toMatchObject({ effacement: null });
  });

  it('CLU-05 (S3-3) : deux vidanges successives qui violent ENSEMBLE le quorum etcd — la seconde est refusée (le nœud déjà en VIDANGE ou MAINTENANCE compte hors service)', async () => {
    etatGrappe = grappeDe('v'); // kubectl : tous les serveurs « prêts »
    const [v1, v2] = [await actif('v1'), await actif('v2')];
    for (const e of ['cordonner', 'vidanger']) expect(await agir(v1, e), e).toEqual({ etat: 'REUSSIE', code: null }); // 2 sains sur 3
    expect(await etat(v1)).toBe('VIDANGE');
    await agir(v2, 'cordonner');
    expect(await agir(v2, 'vidanger')).toEqual({ etat: 'COMPENSEE', code: 'DRAIN_REFUSED' });
    expect(await etat(v2)).toBe('CORDONNE');
    // Même refus quand la première vidange est terminée (MAINTENANCE).
    expect((await agir(v1, 'terminer_vidange')).etat).toBe('REUSSIE');
    expect(await etat(v1)).toBe('MAINTENANCE');
    expect((await agir(v2, 'vidanger')).code).toBe('DRAIN_REFUSED');
  });

  it('CLU-05 (S3-3) : terminer_vidange exige l’absence de pods sur le nœud ; sans lecture, refus par prudence', async () => {
    etatGrappe = grappeDe('p');
    const id = await actif('pw1');
    etatGrappe = { ...grappeDe('p'), noeuds: [...grappeDe('p').noeuds, noeud('pw1')] };
    for (const e of ['cordonner', 'vidanger']) expect((await agir(id, e)).etat).toBe('REUSSIE');
    podsRestants.set('pw1', ['blog/web-0']);
    expect(await agir(id, 'terminer_vidange')).toEqual({ etat: 'COMPENSEE', code: 'DRAIN_INCOMPLETE' });
    expect(await etat(id)).toBe('VIDANGE');
    podsRestants.delete('pw1');
    lecturesPossibles = false;
    try {
      expect((await agir(id, 'terminer_vidange')).code).toBe('CLUSTER_STATE_UNAVAILABLE');
    } finally {
      lecturesPossibles = true;
    }
    expect((await agir(id, 'terminer_vidange', null)).code).toBe('CLUSTER_STATE_UNAVAILABLE');
    expect(await etat(id)).toBe('VIDANGE');
    expect((await agir(id, 'terminer_vidange')).etat).toBe('REUSSIE');
    expect(await etat(id)).toBe('MAINTENANCE');
  });

  it('CLU-05 (S4-1) : un nœud absent de la grappe (nom d’hôte inconnu de kubectl) ne peut pas être vidangé — échec fermé', async () => {
    etatGrappe = sain();
    const id = await actif('fantome1');
    await agir(id, 'cordonner');
    expect(await agir(id, 'vidanger')).toEqual({ etat: 'COMPENSEE', code: 'DRAIN_REFUSED' });
    expect(await etat(id)).toBe('CORDONNE');
  });

  it('CLU-05 (S3-4) : retirer un serveur de contrôle est refusé tant que son membre etcd n’est pas retiré (étape manuelle)', async () => {
    etatGrappe = { ...grappeDe('e', [noeud('e4', true)]) }; // 4 serveurs : le minimum de 3 serait tenu
    const id = await actif('e4');
    for (const e of ['cordonner', 'vidanger', 'terminer_vidange']) expect((await agir(id, e)).etat).toBe('REUSSIE');
    expect(await agir(id, 'retirer')).toEqual({ etat: 'COMPENSEE', code: 'ETCD_MEMBER_REMOVAL_REQUIRED' });
    expect(await etat(id)).toBe('MAINTENANCE');
  });
});

/** Modifie un compte comme le ferait la production : nouvelle version de l'utilisateur et son événement (ADM-13). */
async function modifierCompte(sujet: string, evenement: string, colonnes = '', ensuite?: string): Promise<void> {
  await transaction(b.pool, async (c) => {
    const u = await c.query<{ id: string; version: string }>(
      `UPDATE utilisateurs SET ${colonnes}${colonnes === '' ? '' : ', '}version = version + 1
        WHERE sujet_oidc = $1 RETURNING id, version`,
      [sujet],
    );
    const id = u.rows[0]?.id ?? '';
    await enregistrerEvenement(c, {
      agregatType: 'utilisateur',
      agregatId: id,
      version: Number(u.rows[0]?.version),
      type: evenement,
      donnees: {},
      correlation: 'essai',
    });
    if (ensuite !== undefined) await c.query(ensuite, [id]);
  });
}

describe('ADM-06, ENG-10 — le demandeur est relu à l’exécution (S4-3)', () => {
  beforeAll(async () => {
    // CNT-01 : au moins deux super-administrateurs actifs doivent rester en base (déclencheur) pour en suspendre un.
    for (const sujet of ['ref-sa1', 'ref-sa2']) await provisionnerCompte(b.pool, sujet, ['super_administrateur']);
  });
  const demander = async (sujet: string, type: string, id: string): Promise<string> =>
    transaction(b.pool, (c) =>
      creerTache(c, x(), {
        organisationId: null,
        type,
        ressourceId: id,
        parametres: { demandeur: `oidc:${sujet}` },
      }),
    );
  const jouer = async (t: string): Promise<{ etat: string; code: string | null }> => {
    await executerSuivante(b.pool, executantsNoeuds(garde));
    const l = (
      await b.pool.query<{ etat: string; erreur_code: string | null }>(
        'SELECT etat, erreur_code FROM taches WHERE id = $1',
        [t],
      )
    ).rows[0];
    return { etat: l?.etat ?? '', code: l?.erreur_code ?? null };
  };

  it('ADM-06 : un compte suspendu entre la demande et l’exécution ne voit pas sa demande exécutée', async () => {
    etatGrappe = sain();
    const id = await actif('dm1');
    await provisionnerCompte(b.pool, 'dem-suspendu', ['super_administrateur']);
    const t = await demander('dem-suspendu', 'noeud.cordonner', id);
    await modifierCompte('dem-suspendu', 'utilisateur.suspendu', "etat = 'SUSPENDU'");
    expect(await jouer(t)).toEqual({ etat: 'COMPENSEE', code: 'REQUESTER_NOT_AUTHORIZED' });
    expect(await etat(id)).toBe('ACTIF');
  });

  it('ADM-06 : un rôle retiré (ou insuffisant) entre la demande et l’exécution refuse l’exécution', async () => {
    etatGrappe = sain();
    const id = await actif('dm2');
    await provisionnerCompte(b.pool, 'dem-retrograde', ['operateur']);
    await provisionnerCompte(b.pool, 'dem-sansdroit', ['auditeur']);
    const t1 = await demander('dem-retrograde', 'noeud.cordonner', id);
    await modifierCompte(
      'dem-retrograde',
      'utilisateur.role_retire',
      '',
      'UPDATE appartenances SET supprime_le = now() WHERE utilisateur_id = $1',
    );
    expect(await jouer(t1)).toEqual({ etat: 'COMPENSEE', code: 'REQUESTER_NOT_AUTHORIZED' });
    const t2 = await demander('dem-sansdroit', 'noeud.cordonner', id);
    expect(await jouer(t2)).toEqual({ etat: 'COMPENSEE', code: 'REQUESTER_NOT_AUTHORIZED' });
    expect(await etat(id)).toBe('ACTIF');
  });

  it('ADM-06 : un demandeur toujours habilité voit sa demande exécutée ; un opérateur ne retire pas (noeud.retirer)', async () => {
    etatGrappe = sain();
    const id = await actif('dm3');
    await provisionnerCompte(b.pool, 'dem-operateur', ['operateur']);
    const t = await demander('dem-operateur', 'noeud.cordonner', id);
    expect(await jouer(t)).toEqual({ etat: 'REUSSIE', code: null });
    expect(await etat(id)).toBe('CORDONNE');
    const r = await demander('dem-operateur', 'noeud.retirer', id);
    expect((await jouer(r)).code).toBe('REQUESTER_NOT_AUTHORIZED');
  });
});
