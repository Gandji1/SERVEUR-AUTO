/**
 * T3-01 — retrait, extension et mises à jour de nœuds : règles pures. CLU-05 (cordon, vidange, reconstruction
 * vérifiée des répliques, révocation, effacement ; vidange refusée si elle viole un quorum ou la réserve),
 * CLU-06 (mises à jour progressives, un domaine de panne à la fois, retour arrière, arrêt sur dégradation),
 * EXP-08 (fin de vie du matériel : inventaire et registre de propriété). Erratum E-27 pour la réserve.
 */
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import type { Totaux } from '../../contracts/src/capacite.js';
import {
  deroulerMiseAJour,
  ecrituresExigees,
  enregistrerFinDeVie,
  evaluerRetrait,
  evaluerSante,
  planifierMiseAJour,
  quorum,
  repliquesReconstruites,
  retirerNoeud,
  type EtatGrappe,
  type FamilleReplique,
  type NoeudGrappe,
  type PorteMaintenance,
  type Replique,
} from '../../contracts/src/maintenance-noeuds.js';

const GO = 2 ** 30;
const noeud = (nom: string, extra: Partial<NoeudGrappe> = {}): NoeudGrappe => ({
  nom,
  serveur: false,
  pret: true,
  planifiable: true,
  memoireUtileOctets: 100 * GO,
  cpuUtileMillicoeurs: 10_000,
  ...extra,
});
const LEGER: Totaux = { reserveMemoire: 10 * GO, reserveCpu: 1000, limiteMemoire: 10 * GO, limiteCpu: 1000 };
const rep = (famille: FamilleReplique, groupe: string, n: string | null, saine = true): Replique => ({
  famille,
  groupe,
  noeud: n,
  saine,
});
/** 3 serveurs + 3 agents ; PostgreSQL sur s1, s2, a1 ; chaque agent dans sa zone. */
type Modifiable = { -readonly [K in keyof EtatGrappe]: EtatGrappe[K] };
const base = (): Modifiable => ({
  noeuds: [
    noeud('s1', { serveur: true, domaine: 'z1' }),
    noeud('s2', { serveur: true, domaine: 'z1' }),
    noeud('s3', { serveur: true, domaine: 'z1' }),
    noeud('a1', { domaine: 'z2' }),
    noeud('a2', { domaine: 'z3' }),
    noeud('a3', { domaine: 'z4' }),
  ],
  groupes: [{ famille: 'postgresql', groupe: 'pg', souhaitees: 3 }],
  repliques: [rep('postgresql', 'pg', 's1'), rep('postgresql', 'pg', 's2'), rep('postgresql', 'pg', 'a1')],
  totaux: LEGER,
});
const codes = (e: EtatGrappe, n: string, mode: 'vidange' | 'retrait' = 'vidange'): string[] =>
  evaluerRetrait(e, n, mode).map((r) => r.code);

describe('CLU-05 — quorums', () => {
  it('CLU-05 : le quorum vaut ⌊n/2⌋ + 1 (TDR §7.1) et les écritures exigent un quorum par famille', () => {
    expect([1, 2, 3, 4, 5].map(quorum)).toEqual([1, 2, 2, 3, 3]);
    expect(ecrituresExigees('postgresql', 3)).toBe(2); // DAT-03 : primaire + une réplique synchrone
    expect(ecrituresExigees('garage', 3)).toBe(2); // DAT-09 : réplication 3, mode cohérent
    expect(ecrituresExigees('mariadb', 3)).toBe(2); // Galera : majorité
    expect(ecrituresExigees('valkey', 3)).toBe(1); // DAT-17 : cache reconstructible
  });
});

describe('CLU-05 — la vidange est refusée si elle viole un quorum', () => {
  it('CLU-05 : état sain — la vidange d’un agent ou d’un serveur est permise', () => {
    expect(codes(base(), 'a1')).toEqual([]);
    expect(codes(base(), 's3')).toEqual([]);
  });

  it('CLU-05 : etcd — un serveur déjà perdu, la vidange d’un autre serveur est refusée (2 sur 3 requis)', () => {
    const e = base();
    e.noeuds = e.noeuds.map((n) => (n.nom === 's1' ? { ...n, pret: false } : n));
    expect(codes(e, 's2')).toContain('QUORUM_ETCD');
    expect(codes(e, 'a2')).not.toContain('QUORUM_ETCD'); // un agent n'est pas membre d'etcd
  });

  it('CLU-05 : etcd — le retrait définitif ne laisse jamais moins de trois serveurs (TDR §7.1)', () => {
    expect(codes(base(), 's3', 'retrait')).toContain('MINIMUM_SERVEURS');
    const b = base();
    const cinq: EtatGrappe = {
      ...b,
      noeuds: [
        ...b.noeuds,
        noeud('s4', { serveur: true, domaine: 'z1' }),
        noeud('s5', { serveur: true, domaine: 'z1' }),
      ],
    };
    expect(codes(cinq, 's5', 'retrait')).not.toContain('MINIMUM_SERVEURS');
    // cinq serveurs dont deux perdus : en retirer un troisième laisse 2 sains sur 4 membres (quorum 3).
    const deux: EtatGrappe = {
      ...cinq,
      noeuds: cinq.noeuds.map((n) => (['s4', 's5'].includes(n.nom) ? { ...n, pret: false } : n)),
    };
    expect(codes(deux, 's3', 'retrait')).toContain('QUORUM_ETCD');
  });

  it('CLU-05 : PostgreSQL — une instance déjà perdue, la vidange du nœud d’une autre est refusée', () => {
    const e = base();
    e.repliques = [rep('postgresql', 'pg', 's1', false), rep('postgresql', 'pg', 's2'), rep('postgresql', 'pg', 'a1')];
    expect(codes(e, 'a1')).toContain('REPLIQUES_SOUS_QUORUM');
    expect(codes(e, 's1')).not.toContain('REPLIQUES_SOUS_QUORUM'); // le nœud ne porte qu'une réplique déjà perdue
  });

  it.each<FamilleReplique>(['postgresql', 'garage', 'mariadb'])(
    'CLU-05 : %s — deux répliques sur trois sont le minimum ; la perte d’une seconde est refusée',
    (famille) => {
      const e = base();
      e.groupes = [{ famille, groupe: 'g', souhaitees: 3 }];
      e.repliques = [rep(famille, 'g', 'a1'), rep(famille, 'g', 'a2'), rep(famille, 'g', 'a3', false)];
      expect(codes(e, 'a1')).toContain('REPLIQUES_SOUS_QUORUM');
      e.repliques = [rep(famille, 'g', 'a1'), rep(famille, 'g', 'a2'), rep(famille, 'g', 'a3')];
      expect(codes(e, 'a1')).toEqual([]);
    },
  );

  it('CLU-05 : Valkey (cache reconstructible) — une réplique saine suffit', () => {
    const e = base();
    e.groupes = [{ famille: 'valkey', groupe: 'cache', souhaitees: 3 }];
    e.repliques = [rep('valkey', 'cache', 'a1'), rep('valkey', 'cache', 'a2'), rep('valkey', 'cache', 'a3', false)];
    expect(codes(e, 'a1')).toEqual([]);
    e.repliques = [
      rep('valkey', 'cache', 'a1'),
      rep('valkey', 'cache', 'a2', false),
      rep('valkey', 'cache', 'a3', false),
    ];
    expect(codes(e, 'a1')).toContain('REPLIQUES_SOUS_QUORUM');
  });

  it('CLU-05 : retrait définitif — refusé si aucun autre nœud ne peut reconstruire la réplique', () => {
    const e = base();
    e.noeuds = e.noeuds.filter((n) => n.nom !== 'a2' && n.nom !== 'a3'); // s1, s2, s3, a1 : le 4e nœud ne reste pas libre
    e.repliques = [rep('postgresql', 'pg', 's1'), rep('postgresql', 'pg', 's2'), rep('postgresql', 'pg', 'a1')];
    expect(codes(e, 'a1', 'retrait')).not.toContain('REPLICAS_SANS_ACCUEIL'); // s3 est libre
    e.repliques = [rep('postgresql', 'pg', 's1'), rep('postgresql', 'pg', 's2'), rep('postgresql', 'pg', 's3')];
    e.noeuds = e.noeuds.filter((n) => n.nom !== 'a1');
    expect(codes(e, 's3', 'retrait')).toContain('REPLICAS_SANS_ACCUEIL');
  });

  it('CLU-05 : le nœud d’accueil doit satisfaire le sélecteur du groupe (placement par rôle)', () => {
    const e = base();
    e.groupes = [{ famille: 'postgresql', groupe: 'pg', souhaitees: 3, selecteurNoeuds: { role: 'sto' } }];
    e.noeuds = e.noeuds.map((n) => (['s1', 's2', 'a1'].includes(n.nom) ? { ...n, etiquettes: { role: 'sto' } } : n));
    expect(codes(e, 'a1', 'retrait')).toContain('REPLICAS_SANS_ACCUEIL'); // s3, a2, a3 n'ont pas le rôle
    e.noeuds = e.noeuds.map((n) => (n.nom === 'a3' ? { ...n, etiquettes: { role: 'sto' } } : n));
    expect(codes(e, 'a1', 'retrait')).not.toContain('REPLICAS_SANS_ACCUEIL');
  });

  it('CLU-05 : un nœud inconnu est refusé', () => {
    expect(codes(base(), 'fantome')).toEqual(['NOEUD_INCONNU']);
  });
});

describe('CLU-05 et E-27 — la vidange est refusée si elle viole la capacité de réserve', () => {
  it('CLU-05 : la capacité restante après perte du plus grand domaine doit rester positive', () => {
    const e = base();
    e.noeuds = [noeud('a1', { domaine: 'z2' }), noeud('a2', { domaine: 'z3' }), noeud('a3', { domaine: 'z4' })];
    e.repliques = [];
    e.groupes = [];
    // 3 nœuds de 100 Go : après vidange de a1 puis perte de a2, il reste 100 Go ; la réserve est de 90 Go.
    e.totaux = { ...LEGER, reserveMemoire: 90 * GO, limiteMemoire: 90 * GO };
    expect(codes(e, 'a1')).toEqual([]);
    e.totaux = { ...LEGER, reserveMemoire: 101 * GO, limiteMemoire: 101 * GO };
    expect(codes(e, 'a1')).toContain('RESERVE_INSUFFISANTE');
  });

  it('CLU-05 : la réserve se tient à l’unité près (propriété)', () => {
    fc.assert(
      fc.property(fc.integer({ min: 0, max: 200 }), (go) => {
        const e: EtatGrappe = {
          noeuds: [noeud('a1', { domaine: 'z2' }), noeud('a2', { domaine: 'z3' }), noeud('a3', { domaine: 'z4' })],
          groupes: [],
          repliques: [],
          totaux: { ...LEGER, reserveMemoire: go * GO, limiteMemoire: go * GO },
        };
        // Reste 2 nœuds (200 Go) ; perte du plus grand : 100 Go ; refus si la réserve dépasse 100 Go.
        expect(codes(e, 'a1').includes('RESERVE_INSUFFISANTE')).toBe(go > 100);
      }),
    );
  });
});

describe('CLU-05 — reconstruction vérifiée des répliques', () => {
  it('CLU-05 : les répliques sont reconstruites quand plus aucune ne reste sur le nœud et que chaque groupe est complet', () => {
    const e = base();
    expect(repliquesReconstruites(e, 'a1')).toBe(false);
    e.repliques = [rep('postgresql', 'pg', 's1'), rep('postgresql', 'pg', 's2'), rep('postgresql', 'pg', 'a2')];
    expect(repliquesReconstruites(e, 'a1')).toBe(true);
    e.repliques = [rep('postgresql', 'pg', 's1'), rep('postgresql', 'pg', 's2'), rep('postgresql', 'pg', 'a2', false)];
    expect(repliquesReconstruites(e, 'a1')).toBe(false); // présente mais pas encore saine
    e.repliques = [rep('postgresql', 'pg', 's1'), rep('postgresql', 'pg', 's2')];
    expect(repliquesReconstruites(e, 'a1')).toBe(false); // 2 sur 3 : pas reconstruite
  });
});

/** Porte de maintenance en mémoire : enregistre les appels et reproduit la reconstruction. */
function porteEnMemoire(
  etat: EtatGrappe,
  opt: { reconstruit?: boolean; echecMiseAJour?: string; santeApres?: (n: string) => string[] } = {},
): { porte: PorteMaintenance; appels: string[]; etat: EtatGrappe } {
  const appels: string[] = [];
  const courant = { etat };
  const porte: PorteMaintenance = {
    etat: () => Promise.resolve(courant.etat),
    cordonner: (n) => (appels.push(`cordonner ${n}`), Promise.resolve()),
    decordonner: (n) => (appels.push(`decordonner ${n}`), Promise.resolve()),
    vidanger: (n, mode) => {
      appels.push(`vidanger ${n}`);
      expect(['maintenance', 'retrait']).toContain(mode);
      if (opt.reconstruit !== false)
        courant.etat = {
          ...courant.etat,
          // Reconstruction : chaque réplique du nœud repart sur un nœud qui n'en porte aucune du même groupe.
          repliques: courant.etat.repliques.map((r) => {
            if (r.noeud !== n) return r;
            const occupes = courant.etat.repliques.filter((x) => x.groupe === r.groupe).map((x) => x.noeud);
            const libre = courant.etat.noeuds.find((x) => x.nom !== n && !occupes.includes(x.nom));
            return { ...r, noeud: libre?.nom ?? null };
          }),
        };
      return Promise.resolve();
    },
    appliquerMiseAJour: (n) => {
      appels.push(`maj ${n}`);
      if (opt.echecMiseAJour === n)
        courant.etat = {
          ...courant.etat,
          noeuds: courant.etat.noeuds.map((x) => (x.nom === n ? { ...x, pret: false } : x)),
        };
      return Promise.resolve();
    },
    retourArriere: (n) => {
      appels.push(`retour ${n}`);
      courant.etat = {
        ...courant.etat,
        noeuds: courant.etat.noeuds.map((x) => (x.nom === n ? { ...x, pret: true } : x)),
      };
      return Promise.resolve();
    },
    attendreStable: (n) => (appels.push(`attendreStable ${n}`), Promise.resolve()),
    revoquer: (n) => (appels.push(`revoquer ${n}`), Promise.resolve()),
    retirer: (n) => (appels.push(`retirer ${n}`), Promise.resolve()),
    effacer: (n) => (appels.push(`effacer ${n}`), Promise.resolve({ preuve: 'a_fournir_sur_materiel' as const })),
    ecrituresPerdues: () => Promise.resolve(0),
  };
  return { porte, appels, etat: courant.etat };
}

describe('CLU-05 — séquence de retrait : cordon, vidange, reconstruction, révocation, effacement', () => {
  it('CLU-05 : un retrait sûr suit l’ordre du TDR et rend la preuve d’effacement à fournir sur le matériel', async () => {
    const { porte, appels } = porteEnMemoire(base());
    const r = await retirerNoeud(porte, 'a1');
    expect(appels).toEqual(['cordonner a1', 'vidanger a1', 'revoquer a1', 'retirer a1', 'effacer a1']);
    expect(r).toMatchObject({ statut: 'retire', effacement: 'a_fournir_sur_materiel' });
  });

  it('CLU-05 : un retrait dangereux est refusé AVANT tout effet (aucun cordon, aucune vidange)', async () => {
    const e = base();
    e.noeuds = e.noeuds.map((n) => (n.nom === 's1' ? { ...n, pret: false } : n));
    const { porte, appels } = porteEnMemoire(e);
    const r = await retirerNoeud(porte, 's2');
    expect(r.statut).toBe('refuse');
    expect(r.refus?.map((x) => x.code)).toContain('QUORUM_ETCD');
    expect(appels).toEqual([]);
  });

  it('CLU-05 : sans reconstruction vérifiée des répliques, ni révocation ni effacement — le nœud reste cordonné', async () => {
    const { porte, appels } = porteEnMemoire(base(), { reconstruit: false });
    const r = await retirerNoeud(porte, 'a1', { delaiReconstructionMs: 5, intervalleMs: 1 });
    expect(r.statut).toBe('reconstruction_incomplete');
    expect(appels).toEqual(['cordonner a1', 'vidanger a1']);
  });
});

describe('CLU-06 — mises à jour progressives', () => {
  it('CLU-06 : le plan met à jour un domaine de panne à la fois, les serveurs de contrôle avant les agents (k3s), un nœud à la fois', () => {
    const e = base();
    const plan = planifierMiseAJour(e.noeuds);
    expect(plan.map((p) => p.noeud)).toEqual(['s1', 's2', 's3', 'a1', 'a2', 'a3']);
    // Les nœuds d'un même domaine se suivent : jamais deux domaines entremêlés.
    const vus: string[] = [];
    for (const p of plan) {
      if (vus.at(-1) !== p.domaine) {
        expect(vus).not.toContain(p.domaine);
        vus.push(p.domaine);
      }
    }
    // Dans le domaine des serveurs, un nœud à la fois, jamais deux serveurs en même temps (etcd).
    expect(new Set(plan.map((p) => p.noeud)).size).toBe(plan.length);
  });

  it('CLU-06 : une mise à jour saine s’applique à tous les nœuds, chacun cordonné, vidangé, mis à jour puis remis en service', async () => {
    const { porte, appels } = porteEnMemoire(base());
    const r = await deroulerMiseAJour(porte, 'v2');
    expect(r.motifs ?? []).toEqual([]);
    expect(r).toMatchObject({ statut: 'terminee', misAJour: 6 });
    expect(appels.filter((a) => a.startsWith('maj ')).length).toBe(6);
    // Chaque nœud : cordon → vidange → mise à jour → remise en service → attente de stabilité, sans croisement avec
    // un autre nœud : le nœud suivant n'est jamais touché avant que le précédent soit revenu stable (CLU-06).
    expect(appels.length).toBe(6 * 5);
    for (let i = 0; i < appels.length; i += 5) {
      const n = appels[i]?.split(' ')[1] ?? '';
      expect(appels.slice(i, i + 5)).toEqual([
        `cordonner ${n}`,
        `vidanger ${n}`,
        `maj ${n}`,
        `decordonner ${n}`,
        `attendreStable ${n}`,
      ]);
    }
  });

  it('CLU-06 : dégradation après un nœud — arrêt automatique, retour arrière du domaine en cours, aucun nœud suivant touché', async () => {
    const { porte, appels } = porteEnMemoire(base(), { echecMiseAJour: 's2' });
    const r = await deroulerMiseAJour(porte, 'v2');
    expect(r.statut).toBe('arretee');
    expect(r.motifs?.join(' ')).toMatch(/s2/);
    expect(appels).toContain('retour s2');
    expect(appels.filter((a) => a.startsWith('maj ')).map((a) => a.slice(4))).toEqual(['s1', 's2']);
    expect(r.retablis).toContain('s2');
  });

  it('CLU-06 : une garde de vidange refusée arrête la mise à jour sans rien toucher du nœud suivant', async () => {
    // La grappe est saine au départ ; un serveur tombe avant la première vidange : la garde refuse, rien n'est touché.
    const sain = base();
    const { porte, appels } = porteEnMemoire(sain);
    let appelsEtat = 0;
    porte.etat = () => {
      appelsEtat++;
      return Promise.resolve(
        appelsEtat < 2
          ? sain
          : { ...sain, noeuds: sain.noeuds.map((n) => (n.nom === 's3' ? { ...n, pret: false } : n)) },
      );
    };
    const r = await deroulerMiseAJour(porte, 'v2');
    expect(r.statut).toBe('arretee');
    expect(r.motifs?.join(' ')).toContain('QUORUM_ETCD');
    expect(appels).toEqual([]);
  });

  it('CLU-06 : une mise à jour peut être limitée à des nœuds nommés ; les autres ne sont jamais touchés', async () => {
    const { porte, appels } = porteEnMemoire(base());
    const r = await deroulerMiseAJour(porte, 'v2', { noeuds: ['a2', 'a3'] });
    expect(r).toMatchObject({ statut: 'terminee', misAJour: 2 });
    expect(appels.filter((a) => a.startsWith('maj ')).map((a) => a.slice(4))).toEqual(['a2', 'a3']);
    expect(appels.some((a) => /\b(s1|s2|s3|a1)\b/.test(a))).toBe(false);
    const inconnu = await deroulerMiseAJour(porteEnMemoire(base()).porte, 'v2', { noeuds: ['fantome'] });
    expect(inconnu).toMatchObject({ statut: 'arretee', misAJour: 0 });
    expect(inconnu.motifs?.join(' ')).toContain('fantome');
  });

  it('CLU-06 : une grappe déjà dégradée au départ n’est pas mise à jour', async () => {
    const e = base();
    e.noeuds = e.noeuds.map((n) => (n.nom === 's3' ? { ...n, pret: false } : n));
    const { porte, appels } = porteEnMemoire(e);
    const r = await deroulerMiseAJour(porte, 'v2');
    expect(r).toMatchObject({ statut: 'arretee', misAJour: 0 });
    expect(r.motifs?.join(' ')).toContain('s3');
    expect(appels).toEqual([]);
  });

  it('CLU-06 : une écriture confirmée perdue est une dégradation', async () => {
    const { porte } = porteEnMemoire(base());
    porte.ecrituresPerdues = () => Promise.resolve(1);
    const r = await deroulerMiseAJour(porte, 'v2');
    expect(r.statut).toBe('arretee');
    expect(r.motifs?.join(' ')).toMatch(/écriture/);
  });

  it('CLU-06 : la santé relève nœud absent et groupe de répliques incomplet', () => {
    expect(evaluerSante(base())).toEqual([]);
    const e = base();
    e.noeuds = e.noeuds.map((n) => (n.nom === 'a2' ? { ...n, pret: false } : n));
    e.repliques = [rep('postgresql', 'pg', 's1'), rep('postgresql', 'pg', 's2', false), rep('postgresql', 'pg', 'a1')];
    const m = evaluerSante(e).join(' ');
    expect(m).toContain('a2');
    expect(m).toContain('pg');
  });
});

describe('EXP-08 — fin de vie du matériel', () => {
  const inventaire = {
    version: 1,
    machines: [{ nom: 'poly-4', serie: 'SN4', proprietaire: 'MOA', site: 'mere-a' }],
    supports: [],
  };
  const f = {
    date: '2026-12-20',
    methode: 'effacement-cryptographique' as const,
    preuve: 'preuves/effacement/poly-4.md',
  };

  it('EXP-08 : la machine passe de l’inventaire au registre des machines retirées, avec sa preuve d’effacement', () => {
    const r = enregistrerFinDeVie(inventaire, 'poly-4', f);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.inventaire.machines).toEqual([]);
    expect(r.inventaire.retirees).toEqual([
      { nom: 'poly-4', serie: 'SN4', proprietaire: 'MOA', site: 'mere-a', retrait: f },
    ]);
    expect(inventaire.machines).toHaveLength(1); // l'entrée d'origine n'est pas modifiée
  });

  it('EXP-08 : sans preuve d’effacement, machine inconnue ou déjà retirée : refus', () => {
    expect(enregistrerFinDeVie(inventaire, 'poly-4', { ...f, preuve: '' })).toMatchObject({ ok: false });
    expect(enregistrerFinDeVie(inventaire, 'poly-9', f)).toMatchObject({ ok: false });
    const r = enregistrerFinDeVie(inventaire, 'poly-4', f);
    if (!r.ok) throw new Error('attendu');
    expect(enregistrerFinDeVie(r.inventaire, 'poly-4', f)).toMatchObject({ ok: false });
    expect(enregistrerFinDeVie(inventaire, 'poly-4', { ...f, methode: 'rien' as never })).toMatchObject({ ok: false });
  });
});
