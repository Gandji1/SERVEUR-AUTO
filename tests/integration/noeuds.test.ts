/**
 * T1-06 — inscription, admission et quarantaine des nœuds (CLU-04, CLU-07, CLU-08, E-20), sur la vraie base et
 * les vraies routes de l'agent. La grappe est ici une porte en mémoire qui enregistre chaque appel ; l'adhésion
 * réelle à k3s est éprouvée par tests/grappe/grappe.test.ts.
 */
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { demarrerAgent, PERIODE_INVENTAIRE_MS, PERIODE_SIGNAL_MS } from '../../apps/api/src/outils/agent-noeud.js';
import {
  creerJetonInscription,
  executantsNoeuds,
  reconcilierNoeuds,
  type PorteGrappe,
} from '../../apps/api/src/domaine/noeuds.js';
import { creerTache, executerSuivante } from '../../apps/api/src/domaine/taches.js';
import { transaction } from '../../apps/api/src/donnees/base.js';
import { banc, requete, type Banc } from './api-base.js';

const x = () => ({ auteur: 'essai:admin', correlation: randomBytes(8).toString('hex') });
const ek = (): string => randomBytes(32).toString('hex');

/** Porte de grappe en mémoire : jetons émis, nœuds présents, teintes, retraits. */
function grappeMemoire() {
  const jetons = new Map<string, string>();
  const noeuds = new Map<string, { pret: boolean; noeudId?: string; teinte: boolean }>();
  const retires: string[] = [];
  const panne = { active: false };
  /** CLU-08 : liste de révocation telle que la grappe la porte, et l'historique des écritures. */
  const revoquees = new Map<string, string>();
  const ecrituresRevocation: string[][] = [];
  const porte: PorteGrappe = {
    creerJetonAmorcage(noeudId) {
      const j = `K10${'a'.repeat(64)}::${randomBytes(3).toString('hex')}.${randomBytes(8).toString('hex')}`;
      jetons.set(noeudId, j);
      return Promise.resolve(j);
    },
    supprimerJetonAmorcage(noeudId) {
      jetons.delete(noeudId);
      return Promise.resolve();
    },
    etatNoeud(nom) {
      const n = noeuds.get(nom);
      return Promise.resolve(
        n === undefined
          ? { present: false, pret: false }
          : { present: true, pret: n.pret, ...(n.noeudId !== undefined ? { noeudId: n.noeudId } : {}) },
      );
    },
    leverTeinte(nom) {
      const n = noeuds.get(nom);
      if (n) n.teinte = false;
      return Promise.resolve();
    },
    listerNoeudsGrappe() {
      return Promise.resolve(
        [...noeuds].map(([nom, n]) => ({
          nom,
          serveur: false,
          ...(n.noeudId !== undefined ? { noeudId: n.noeudId } : {}),
        })),
      );
    },
    retirerNoeud(nom) {
      if (panne.active) return Promise.reject(new Error('API Kubernetes : 503'));
      retires.push(nom);
      noeuds.delete(nom);
      return Promise.resolve();
    },
    revoquerIdentites(liste) {
      // La grappe reçoit la liste ENTIÈRE : elle la remplace, elle ne la complète pas.
      revoquees.clear();
      for (const r of liste) revoquees.set(r.nom, r.motif);
      ecrituresRevocation.push([...revoquees.keys()].sort());
      return Promise.resolve();
    },
  };
  return { porte, jetons, noeuds, retires, panne, revoquees, ecrituresRevocation };
}

let b: Banc;
const g = grappeMemoire();
beforeAll(async () => {
  b = await banc({ config: { grappe: g.porte } });
}, 120_000);
afterAll(async () => {
  await b.fermer();
}, 60_000);

const jetonInscription = (region = 'mere', roles = ['wrk']) =>
  transaction(b.pool, (c) => creerJetonInscription(c, x(), region, roles));
const inscrire = (jeton: string, empreinteEk: string, nomHote: string) =>
  requete(b.serveur, 'POST', '/api/v1/agent/inscription', { corps: { jeton, empreinteEk, nomHote } });
const etat = async (id: string): Promise<string> =>
  (await b.pool.query<{ etat: string }>('SELECT etat FROM noeuds WHERE id = $1', [id])).rows[0]?.etat ?? '';
/** Action d'administration : tâche 202 puis exécution (comme l'exécutant du plan de contrôle). */
async function agir(id: string, evenement: string, parametres: Record<string, unknown> = {}): Promise<string> {
  const t = await transaction(b.pool, (c) =>
    creerTache(c, x(), { organisationId: null, type: `noeud.${evenement}`, ressourceId: id, parametres }),
  );
  await executerSuivante(b.pool, executantsNoeuds());
  return (await b.pool.query<{ etat: string }>('SELECT etat FROM taches WHERE id = $1', [t])).rows[0]?.etat ?? '';
}
/** Machine inscrite et approuvée, prête à adhérer. */
async function approuve(nom: string): Promise<{ id: string; agent: string; ek: string }> {
  const j = await jetonInscription();
  const e = ek();
  const r = await inscrire(j.jeton, e, nom);
  expect(r.statut).toBe(201);
  expect(await agir(j.noeudId, 'approuver', { empreinteComparee: e })).toBe('REUSSIE');
  return { id: j.noeudId, agent: r.corps['jetonAgent'] as string, ek: e };
}

describe('CLU-04 et E-20 — une machine non approuvée ne reçoit ni charge ni secret', () => {
  it('CLU-04 : jeton valide → inscrite (INSCRIT) ; le même jeton rejoué est refusé, sans indice', async () => {
    await b.viderDebit();
    const j = await jetonInscription();
    expect(j.jeton).toMatch(/^nod_ins_[A-Za-z0-9_-]{43}$/);
    const r = await inscrire(j.jeton, ek(), 'poly-1');
    expect(r.statut).toBe(201);
    expect(r.corps['noeudId']).toBe(j.noeudId);
    expect(r.corps['jetonAgent']).toMatch(/^nod_[A-Za-z0-9_-]{43}$/);
    expect(await etat(j.noeudId)).toBe('INSCRIT');
    const rejoue = await inscrire(j.jeton, ek(), 'intrus');
    expect(rejoue.statut).toBe(401);
    expect(rejoue.corps['code']).toBe('ENROLLMENT_REFUSED');
    // Le jeton n'est jamais conservé en clair, l'identité non plus (ADM-12).
    const brut = await b.proprietaire.query(
      "SELECT 1 FROM noeuds n, jetons_inscription j WHERE n.inscription_ref = j.id AND j.jeton_empreinte = convert_to($1, 'UTF8')",
      [j.jeton],
    );
    expect(brut.rowCount).toBe(0);
  });

  it('CLU-04 : jeton expiré ou inconnu → refus identique, audité avec sa cause réelle', async () => {
    await b.viderDebit();
    const j = await jetonInscription();
    await transaction(b.proprietaire, async (c) => {
      await c.query(
        "UPDATE jetons_inscription SET expire_le = now() - interval '1 second', version = version + 1 WHERE id = (SELECT inscription_ref FROM noeuds WHERE id = $1)",
        [j.noeudId],
      );
      await c.query(
        "INSERT INTO evenements_sortants (agregat_type, agregat_id, sequence, type, donnees, correlation) SELECT 'jeton', inscription_ref, 2, 'jeton.expire', '{}', 'essai' FROM noeuds WHERE id = $1",
        [j.noeudId],
      );
    });
    const expire = await inscrire(j.jeton, ek(), 'poly-2');
    const inconnu = await inscrire(`nod_ins_${randomBytes(32).toString('base64url')}`, ek(), 'poly-3');
    expect([expire.statut, inconnu.statut]).toEqual([401, 401]);
    expect(expire.corps['detail']).toBe(inconnu.corps['detail']);
    const audit = await b.pool.query<{ apres: { motif: string } }>(
      "SELECT apres FROM journal_audit WHERE action = 'noeud.inscription_refusee' AND apres->>'nomHote' IN ('poly-2', 'poly-3')",
    );
    const motifs = audit.rows.map((r) => r.apres.motif);
    expect(motifs).toContain('jeton inconnu');
    expect(motifs.some((m) => / expiré$/.test(m))).toBe(true);
    expect(await etat(j.noeudId)).toBe('EN_ATTENTE');
  });

  it('CLU-04 : deux inscriptions simultanées avec le même jeton — une seule réussit', async () => {
    await b.viderDebit();
    const j = await jetonInscription();
    const r = await Promise.all([inscrire(j.jeton, ek(), 'poly-4'), inscrire(j.jeton, ek(), 'poly-5')]);
    expect(r.map((x) => x.statut).sort()).toEqual([201, 401]);
  });

  it('CLU-04 : inscrite mais non approuvée → adhésion refusée, aucun jeton d’amorçage émis', async () => {
    await b.viderDebit();
    const j = await jetonInscription();
    const r = await inscrire(j.jeton, ek(), 'poly-6');
    const a = await requete(b.serveur, 'POST', '/api/v1/agent/adhesion', {
      jeton: r.corps['jetonAgent'] as string,
      corps: {},
    });
    expect(a.statut).toBe(403);
    expect(g.jetons.has(j.noeudId)).toBe(false);
    // Sans identité, ou avec une identité forgée : 401.
    expect((await requete(b.serveur, 'POST', '/api/v1/agent/adhesion', { corps: {} })).statut).toBe(401);
    const forge = `nod_${randomBytes(32).toString('base64url')}`;
    expect((await requete(b.serveur, 'POST', '/api/v1/agent/adhesion', { jeton: forge, corps: {} })).statut).toBe(401);
  });

  it('E-20 : l’approbation exige l’empreinte TPM présentée à l’inscription (jeton d’un autre nœud démasqué)', async () => {
    await b.viderDebit();
    const j = await jetonInscription();
    await inscrire(j.jeton, ek(), 'poly-7');
    expect(await agir(j.noeudId, 'approuver', { empreinteComparee: ek() })).not.toBe('REUSSIE');
    expect(await etat(j.noeudId)).toBe('INSCRIT');
  });

  it('CLU-04 et E-20 : approuvée → le jeton d’amorçage est remis UNE fois, avec la teinte de non-admission', async () => {
    await b.viderDebit();
    const n = await approuve('poly-8');
    expect(await etat(n.id)).toBe('ADMISSION');
    const a = await requete(b.serveur, 'POST', '/api/v1/agent/adhesion', { jeton: n.agent, corps: {} });
    expect(a.statut).toBe(201);
    expect(a.corps['jeton']).toBe(g.jetons.get(n.id));
    expect(a.corps['teinte']).toBe('souverain.internal/non-admis=true:NoExecute');
    expect(a.corps['etiquette']).toBe(`souverain.internal/noeud=${n.id}`);
    const encore = await requete(b.serveur, 'POST', '/api/v1/agent/adhesion', { jeton: n.agent, corps: {} });
    expect(encore.statut).toBe(403);
    // Admission : le nœud a rejoint sous son étiquette et il est prêt → teinte levée, jeton supprimé, ACTIF.
    g.noeuds.set('poly-8', { pret: true, noeudId: n.id, teinte: true });
    await reconcilierNoeuds(b.pool, g.porte);
    expect(await etat(n.id)).toBe('ACTIF');
    expect(g.noeuds.get('poly-8')?.teinte).toBe(false);
    expect(g.jetons.has(n.id)).toBe(false);
  });

  it('E-20 : une machine qui se présente sous le nom d’un nœud avec une autre étiquette est mise en quarantaine', async () => {
    await b.viderDebit();
    const n = await approuve('poly-9');
    await requete(b.serveur, 'POST', '/api/v1/agent/adhesion', { jeton: n.agent, corps: {} });
    g.noeuds.set('poly-9', { pret: true, noeudId: 'usurpateur', teinte: true });
    await reconcilierNoeuds(b.pool, g.porte);
    expect(await etat(n.id)).toBe('QUARANTAINE');
    expect(g.retires).toContain('poly-9');
  });
});

describe('E-20 — usage unique du jeton d’amorçage, défense en profondeur', () => {
  it('E-20 : un nœud qui rejoint avec un jeton rejoué (autre nom, ou identité non approuvée) est retiré aussitôt', async () => {
    await b.viderDebit();
    const n = await approuve('poly-13');
    await requete(b.serveur, 'POST', '/api/v1/agent/adhesion', { jeton: n.agent, corps: {} });
    g.noeuds.set('poly-13', { pret: true, noeudId: n.id, teinte: true });
    // Une autre machine a rejoué le même jeton : même étiquette, autre nom.
    g.noeuds.set('clone', { pret: true, noeudId: n.id, teinte: true });
    g.noeuds.set('sans-dossier', { pret: true, noeudId: 'inconnu', teinte: true });
    await reconcilierNoeuds(b.pool, g.porte);
    expect(g.retires).toEqual(expect.arrayContaining(['clone', 'sans-dossier']));
    expect(g.retires).not.toContain('poly-13');
    expect(await etat(n.id)).toBe('ACTIF');
  });
});

describe('CLU-07 et CLU-08 — signal de vie, injoignable, quarantaine', () => {
  async function actif(nom: string): Promise<{ id: string; agent: string }> {
    const n = await approuve(nom);
    await requete(b.serveur, 'POST', '/api/v1/agent/adhesion', { jeton: n.agent, corps: {} });
    g.noeuds.set(nom, { pret: true, noeudId: n.id, teinte: true });
    await reconcilierNoeuds(b.pool, g.porte);
    expect(await etat(n.id)).toBe('ACTIF');
    return n;
  }
  const vieillir = (id: string, intervalle: string) =>
    b.proprietaire.query(
      `UPDATE signaux_noeuds SET dernier_signal = now() - interval '${intervalle}' WHERE noeud_id = $1`,
      [id],
    );

  it('CLU-07 : signal de vie et inventaire enregistrés ; sans signal depuis 60 s → injoignable ; le retour cordonne', async () => {
    await b.viderDebit();
    const n = await actif('poly-10');
    const s = await requete(b.serveur, 'POST', '/api/v1/agent/signal', {
      jeton: n.agent,
      corps: { inventaire: { cpu: 16, memoireGo: 128, disques: 2 } },
    });
    expect(s.statut).toBe(200);
    const o = await b.pool.query<{ inventaire: { cpu: number } }>(
      'SELECT inventaire FROM signaux_noeuds WHERE noeud_id = $1',
      [n.id],
    );
    expect(o.rows[0]?.inventaire.cpu).toBe(16);
    await reconcilierNoeuds(b.pool, g.porte);
    expect(await etat(n.id)).toBe('ACTIF');
    await vieillir(n.id, '61 seconds');
    await reconcilierNoeuds(b.pool, g.porte);
    expect(await etat(n.id)).toBe('INJOIGNABLE');
    await requete(b.serveur, 'POST', '/api/v1/agent/signal', { jeton: n.agent, corps: {} });
    expect(await etat(n.id)).toBe('CORDONNE');
  });

  it('E-20 : une coupure de 30 min ne révoque rien ; 7 jours injoignable → quarantaine, identité révoquée, secrets à renouveler', async () => {
    await b.viderDebit();
    const n = await actif('poly-11');
    await requete(b.serveur, 'POST', '/api/v1/agent/signal', { jeton: n.agent, corps: {} });
    await vieillir(n.id, '30 minutes');
    await reconcilierNoeuds(b.pool, g.porte);
    await reconcilierNoeuds(b.pool, g.porte);
    expect(await etat(n.id)).toBe('INJOIGNABLE');
    expect(g.retires).not.toContain('poly-11');
    await vieillir(n.id, '7 days 1 minute');
    await reconcilierNoeuds(b.pool, g.porte);
    expect(await etat(n.id)).toBe('QUARANTAINE');
    expect(g.retires).toContain('poly-11');
    const r = await b.pool.query<{ renouvellement_requis: boolean; identite_revoquee_le: Date | null }>(
      'SELECT renouvellement_requis, identite_revoquee_le FROM noeuds WHERE id = $1',
      [n.id],
    );
    expect(r.rows[0]?.renouvellement_requis).toBe(true);
    expect(r.rows[0]?.identite_revoquee_le).not.toBeNull();
    expect((await requete(b.serveur, 'POST', '/api/v1/agent/signal', { jeton: n.agent, corps: {} })).statut).toBe(401);
  });

  it('CLU-08 : quarantaine décidée par un humain — révocation immédiate, retrait de la grappe ; réinstallation = nouveau jeton', async () => {
    await b.viderDebit();
    const n = await actif('poly-12');
    expect(await agir(n.id, 'mettre_en_quarantaine', { motif: 'machine volée' })).toBe('REUSSIE');
    expect(await etat(n.id)).toBe('QUARANTAINE');
    await reconcilierNoeuds(b.pool, g.porte);
    expect(g.retires).toContain('poly-12');
    expect((await requete(b.serveur, 'POST', '/api/v1/agent/signal', { jeton: n.agent, corps: {} })).statut).toBe(401);
    expect(await agir(n.id, 'reinstaller')).toBe('REUSSIE');
    expect(await etat(n.id)).toBe('EN_ATTENTE');
    // L'ancien jeton d'inscription, consommé, ne permet pas de revenir : il faut un nouveau jeton et une approbation.
    const ancien = await b.pool.query(
      'SELECT consomme_le FROM jetons_inscription j JOIN noeuds n ON n.inscription_ref = j.id WHERE n.id = $1',
      [n.id],
    );
    expect((ancien.rows[0] as { consomme_le: Date | null }).consomme_le).not.toBeNull();
  });

  it('CLU-08 : l’identité d’un nœud en quarantaine est imposée à la grappe, retirée à la réhabilitation, et la liste n’est réécrite qu’au changement', async () => {
    await b.viderDebit();
    const n = await actif('poly-21');
    // Sans signal de vie, le cycle suivant le déclarerait injoignable puis en quarantaine : l'essai porte sur
    // la révocation, pas sur la perte de signal.
    await requete(b.serveur, 'POST', '/api/v1/agent/signal', { jeton: n.agent, corps: {} });
    await reconcilierNoeuds(b.pool, g.porte);
    expect(g.revoquees.has('poly-21'), 'un nœud actif n’est pas révoqué').toBe(false);

    expect(await agir(n.id, 'mettre_en_quarantaine', { motif: 'machine volée' })).toBe('REUSSIE');
    await reconcilierNoeuds(b.pool, g.porte);
    expect(g.revoquees.get('poly-21')).toBe('quarantaine');

    // La liste est REMPLACÉE, jamais complétée : chaque écriture porte toute la liste, donc une
    // réhabilitation suffit à rendre l’identité de nouveau admissible.
    const derniere = g.ecrituresRevocation.at(-1) ?? [];
    expect(derniere).toContain('poly-21');
    expect(await agir(n.id, 'reinstaller')).toBe('REUSSIE');
    await reconcilierNoeuds(b.pool, g.porte);
    expect(g.revoquees.has('poly-21'), 'réhabilité, le nœud reste révoqué').toBe(false);

    // Idempotence (INV-07) : deux cycles sans changement imposent exactement la même liste. Que la grappe
    // n’écrive pas quand la liste est déjà bonne est contrôlé sur la grappe réelle (tests/grappe).
    await reconcilierNoeuds(b.pool, g.porte);
    const [avantDernier, dernierCycle] = g.ecrituresRevocation.slice(-2);
    expect(dernierCycle).toEqual(avantDernier);
  });

  it('INV-05 : l’état désiré vit dans la base ; une dérive de la grappe est corrigée au cycle suivant, et la base n’est jamais alignée sur la grappe', async () => {
    await b.viderDebit();
    const n = await actif('poly-22');
    await requete(b.serveur, 'POST', '/api/v1/agent/signal', { jeton: n.agent, corps: {} });
    expect(await agir(n.id, 'mettre_en_quarantaine', { motif: 'machine volée' })).toBe('REUSSIE');
    await reconcilierNoeuds(b.pool, g.porte);
    expect(g.revoquees.get('poly-22')).toBe('quarantaine');

    // Dérive : quelqu'un vide la liste dans la grappe et y pose une identité que la base ne connaît pas.
    g.revoquees.clear();
    g.revoquees.set('pose-a-la-main', 'hors base');
    // Dérive d'une cible que le réconciliateur LIT, et non seulement écrit : un nœud inconnu de la base
    // apparaît dans la grappe. Attendu : la grappe est corrigée (nœud retiré), la base ne bouge pas.
    g.noeuds.set('intrus-inv05', { pret: true, teinte: false });
    // Toutes les colonnes sont comparées : un réconciliateur qui recopierait un champ observé dans la
    // grappe vers la base ferait de la grappe la source de vérité sur ce champ (constat de la vérification
    // du 2026-12-02 : trois colonnes sur quatorze étaient comparées).
    const avant = await b.pool.query<Record<string, unknown>>('SELECT * FROM noeuds ORDER BY id');

    await reconcilierNoeuds(b.pool, g.porte);

    // L'état réel est ramené à l'état désiré : la grappe est dérivée, elle ne décide pas.
    expect(g.revoquees.get('poly-22'), 'la dérive n’a pas été corrigée').toBe('quarantaine');
    expect(g.revoquees.has('pose-a-la-main'), 'la grappe a imposé une identité absente de la base').toBe(false);
    // Et la réconciliation ne remonte jamais dans l'autre sens : la base n'a pas bougé d'une ligne.
    expect(g.retires, 'le nœud inconnu de la base n’a pas été retiré').toContain('intrus-inv05');
    const apres = await b.pool.query<Record<string, unknown>>('SELECT * FROM noeuds ORDER BY id');
    expect(apres.rows).toEqual(avant.rows);
  });
});

describe('T1-06 — corrections de la vérification indépendante', () => {
  it('CLU-04 : un nœud SANS étiquette ni teinte (jeton rejoué sans arguments) est retiré ; un serveur ne l’est pas', async () => {
    g.noeuds.set('sauvage', { pret: true, teinte: false });
    const avant = g.retires.length;
    await reconcilierNoeuds(b.pool, g.porte);
    expect(g.retires.slice(avant)).toContain('sauvage');
    const audit = await b.pool.query(
      "SELECT 1 FROM journal_audit WHERE action = 'noeud.intrus_retire' AND apres->>'nom' = 'sauvage'",
    );
    expect(audit.rowCount).toBe(1);
  });

  it('CLU-08 : API Kubernetes en panne — la quarantaine révoque quand même ; le retrait est fait au rétablissement', async () => {
    await b.viderDebit();
    const n = await approuve('poly-14');
    await requete(b.serveur, 'POST', '/api/v1/agent/adhesion', { jeton: n.agent, corps: {} });
    g.noeuds.set('poly-14', { pret: true, noeudId: n.id, teinte: true });
    await reconcilierNoeuds(b.pool, g.porte);
    g.panne.active = true;
    try {
      expect(await agir(n.id, 'mettre_en_quarantaine', { motif: 'vol' })).toBe('REUSSIE');
      expect((await requete(b.serveur, 'POST', '/api/v1/agent/signal', { jeton: n.agent, corps: {} })).statut).toBe(
        401,
      );
      await expect(reconcilierNoeuds(b.pool, g.porte)).rejects.toThrow(/503/);
      expect(g.retires).not.toContain('poly-14');
    } finally {
      g.panne.active = false;
    }
    await reconcilierNoeuds(b.pool, g.porte);
    expect(g.retires).toContain('poly-14');
  });

  it('E-20 : un nœud qui a rejoint mais n’est pas prêt reste en admission, teinté', async () => {
    await b.viderDebit();
    const n = await approuve('poly-15');
    await requete(b.serveur, 'POST', '/api/v1/agent/adhesion', { jeton: n.agent, corps: {} });
    g.noeuds.set('poly-15', { pret: false, noeudId: n.id, teinte: true });
    await reconcilierNoeuds(b.pool, g.porte);
    expect(await etat(n.id)).toBe('ADMISSION');
    expect(g.noeuds.get('poly-15')?.teinte).toBe(true);
    expect(g.jetons.has(n.id)).toBe(true);
  });

  it('E-20 : signal de sécurité — empreinte TPM changée → quarantaine immédiate, identité révoquée', async () => {
    await b.viderDebit();
    const n = await approuve('poly-16');
    const ok = await requete(b.serveur, 'POST', '/api/v1/agent/signal', {
      jeton: n.agent,
      corps: { empreinteEk: n.ek },
    });
    expect(ok.corps['etat']).toBe('ADMISSION');
    const change = await requete(b.serveur, 'POST', '/api/v1/agent/signal', {
      jeton: n.agent,
      corps: { empreinteEk: ek() },
    });
    expect(change.corps['etat']).toBe('QUARANTAINE');
    expect(await etat(n.id)).toBe('QUARANTAINE');
    expect((await requete(b.serveur, 'POST', '/api/v1/agent/signal', { jeton: n.agent, corps: {} })).statut).toBe(401);
  });

  it('CLU-07 : inventaire de plus de 2 h signalé périmé ; deux réconciliateurs simultanés ne se gênent pas', async () => {
    await b.viderDebit();
    const n = await approuve('poly-17');
    await requete(b.serveur, 'POST', '/api/v1/agent/adhesion', { jeton: n.agent, corps: {} });
    g.noeuds.set('poly-17', { pret: true, noeudId: n.id, teinte: true });
    await reconcilierNoeuds(b.pool, g.porte);
    await requete(b.serveur, 'POST', '/api/v1/agent/signal', { jeton: n.agent, corps: { inventaire: { cpu: 8 } } });
    expect((await reconcilierNoeuds(b.pool, g.porte)).inventairesPerimes).not.toContain(n.id);
    await b.proprietaire.query(
      "UPDATE signaux_noeuds SET inventaire_le = now() - interval '2 hours 1 minute' WHERE noeud_id = $1",
      [n.id],
    );
    const [r1, r2] = await Promise.all([reconcilierNoeuds(b.pool, g.porte), reconcilierNoeuds(b.pool, g.porte)]);
    expect([...r1.inventairesPerimes, ...r2.inventairesPerimes]).toContain(n.id);
  });

  it('CLU-07 : l’agent signale toutes les 10 s, joint l’inventaire au premier signal puis chaque heure, s’arrête si révoqué', async () => {
    await b.viderDebit();
    const n = await approuve('poly-18');
    const envois: { t: number; inventaire: boolean }[] = [];
    let t = 0;
    // Transport : la vraie route, par injection Fastify ; horloge et minuteries simulées.
    const envoyer = (async (_url: string, init: { body: string; headers: Record<string, string> }) => {
      const corps = JSON.parse(init.body) as Record<string, unknown>;
      envois.push({ t, inventaire: corps['inventaire'] !== undefined });
      await b.viderDebit(); // le débit réel (horloge de Valkey) est éprouvé ailleurs ; ici, la cadence
      const r = await requete(b.serveur, 'POST', '/api/v1/agent/signal', {
        jeton: init.headers['authorization']?.replace('Bearer ', '') ?? '',
        corps,
      });
      return { status: r.statut, ok: r.statut < 300 };
    }) as unknown as typeof fetch;
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    try {
      const a = demarrerAgent({
        api: 'http://plan-de-controle',
        identite: n.agent,
        empreinteEk: () => n.ek,
        inventaire: () => ({ cpu: 4 }),
        envoyer,
        maintenant: () => t,
      });
      await a.enCours();
      for (let i = 0; i < 400; i++) {
        t += PERIODE_SIGNAL_MS;
        await vi.advanceTimersByTimeAsync(PERIODE_SIGNAL_MS);
        await a.enCours();
      }
      // 1 signal immédiat + 400 battements : un toutes les 10 s.
      expect(envois.length).toBe(401);
      // Inventaire au premier signal, puis à t = 1 h (et pas entre les deux).
      expect(envois.filter((e) => e.inventaire).map((e) => e.t)).toEqual([0, PERIODE_INVENTAIRE_MS]);
      // Révocation : l'agent s'arrête.
      await agir(n.id, 'mettre_en_quarantaine', { motif: 'essai' });
      t += PERIODE_SIGNAL_MS;
      await vi.advanceTimersByTimeAsync(PERIODE_SIGNAL_MS);
      await a.enCours();
      expect(await a.arrete).toBe('revoque');
      const apres = envois.length;
      await vi.advanceTimersByTimeAsync(10 * PERIODE_SIGNAL_MS);
      expect(envois.length).toBe(apres);
    } finally {
      vi.useRealTimers();
    }
  });
});
