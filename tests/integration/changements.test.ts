/**
 * T2-14 — gestion des changements (EXP-06) et porte de la pré-production (EXP-05, TST-39) sur la vraie base :
 * la règle est éprouvée par le code (erreurs à code stable) ET par la base (écritures SQL directes refusées).
 * L'essai sur la mini-grappe de pré-production est dans tests/grappe/preproduction.test.ts.
 */
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { autoriser } from '../../contracts/src/droits.js';
import { appliquer, evenementsPermis, MACHINES } from '../../contracts/src/machines.js';
import {
  annulerChangement,
  approbationsRequises,
  approuverChangement,
  conclureChangement,
  controlerApprobation,
  controlerDeclenchement,
  declarerGel,
  declencherChangement,
  demanderChangement,
  echouerEssaiPreproduction,
  empreinteChangement,
  enregistrerPassagePreproduction,
  evaluerChangement,
  ouvrirEssaiPreproduction,
  refuserChangement,
  verifierJournalChangements,
  type DonneesDeclenchement,
  type PassagePreproduction,
  type Risque,
} from '../../apps/api/src/domaine/changements.js';
import { ErreurMetier } from '../../apps/api/src/domaine/erreurs.js';
import { transaction } from '../../apps/api/src/donnees/base.js';
import { baseDeTest } from './base.js';
import { INCONNU, provisionnerCompte } from './comptes-plateforme.js';

const H = (c: string): string => `sha256:${c.repeat(64)}`;
const ctx = (auteur: string) => ({ auteur, correlation: randomBytes(8).toString('hex') });
const AGENT = 'jeton:agent-claude';
const DEMANDEUR = 'oidc:demandeur-1';
const ALICE = 'oidc:alice';
const BOB = 'oidc:bob';
const HEURE = 3_600_000;

const PASSAGE: PassagePreproduction = {
  grappe: 'c2-preprod',
  noeuds: 3,
  noeudsPrets: 3,
  versionsProduction: H('a'),
  versionsPreprod: H('a'),
  etatInitial: H('1'),
  etatApresChangement: H('2'),
  etatApresRetour: H('1'),
};

async function code(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (e) {
    if (e instanceof ErreurMetier) return e.code;
    const { constraint } = e as { constraint?: string };
    return constraint ?? `SQL:${(e as Error).message}`;
  }
  return 'AUCUNE_ERREUR';
}

type Banc = Awaited<ReturnType<typeof baseDeTest>>;

/** Comptes super-administrateurs réels (alice, bob) : l'approbation désigne un compte, la base lit son rôle (0046). */
const COMPTES = new Map<string, string>();
async function provisionnerApprobateurs(b: Banc): Promise<void> {
  const sa = ['super_administrateur'];
  for (const [s, roles] of [
    ['alice', sa],
    ['bob', sa],
    ['demandeur-1', sa],
    ['retire-1', sa],
    ['operateur-1', ['operateur']],
  ] as const)
    COMPTES.set(`${b.nom}:${s}`, await provisionnerCompte(b.pool, s, roles));
  // Comptes qui ne peuvent pas approuver : autre realm, suspendu, compte de secours (SEC-07).
  for (const [s, realm, etat] of [
    ['locataire-1', 'locataires', 'ACTIF'],
    ['suspendu-1', 'plateforme', 'SUSPENDU'],
    ['secours', 'plateforme', 'ACTIF'],
  ] as const) {
    const sujet = s === 'secours' ? 'secours:compte-de-secours' : s;
    const id = await provisionnerCompte(b.pool, sujet, realm === 'plateforme' ? ['super_administrateur'] : [], {
      realm,
      etat,
    });
    COMPTES.set(`${b.nom}:${s}`, id);
  }
}
const approbateur = (b: Banc, auteur: string, renforcee = false) => ({
  approbateurId: COMPTES.get(`${b.nom}:${auteur.replace(/^oidc:/i, '').toLowerCase()}`) ?? INCONNU,
  renforcee,
});

interface Options {
  readonly urgent?: boolean;
  readonly risque?: Risque;
  readonly empreinte?: string;
  readonly jusqua?: 'evaluee' | 'essai' | 'preprod' | 'approuvee';
  readonly demandeur?: string;
  readonly fenetre?: { debut: Date; fin: Date };
}

/** Amène un changement jusqu'à l'étape voulue par le chemin nominal. */
async function preparer(b: Banc, o: Options = {}): Promise<string> {
  const demandeur = o.demandeur ?? DEMANDEUR;
  const id = await transaction(b.pool, (c) =>
    demanderChangement(c, ctx(demandeur), {
      titre: 'Mise à jour du paramètre de délai',
      description: 'Passe le délai de l’application d’exemple de 30 à 45 secondes.',
      cible: 'parametre',
      empreinte: o.empreinte ?? empreinteChangement({ delai: 45, alea: randomBytes(4).toString('hex') }),
      ...(o.urgent === true
        ? { urgent: true, justificationUrgence: 'Correctif d’une alerte de sécurité en cours.' }
        : {}),
    }),
  );
  const maintenant = Date.now();
  const fenetre = o.fenetre ?? { debut: new Date(maintenant - HEURE), fin: new Date(maintenant + HEURE) };
  await transaction(b.pool, (c) =>
    evaluerChangement(c, ctx(demandeur), id, {
      risque: o.risque ?? 'faible',
      evaluation: 'Paramètre sans état ; reprise automatique.',
      planRetourArriere: 'Réappliquer le manifeste de référence puis constater l’état initial.',
      fenetre,
    }),
  );
  if (o.jusqua === 'evaluee') return id;
  await transaction(b.pool, (c) => ouvrirEssaiPreproduction(c, ctx(AGENT), id));
  if (o.jusqua === 'essai') return id;
  await transaction(b.pool, (c) => enregistrerPassagePreproduction(c, ctx(AGENT), id, PASSAGE));
  if (o.jusqua === 'preprod') return id;
  await transaction(b.pool, (c) =>
    approuverChangement(
      c,
      ctx(ALICE),
      id,
      approbateur(b, ALICE, approbationsRequises(o.urgent === true, o.risque ?? 'faible') === 2),
    ),
  );
  if (approbationsRequises(o.urgent === true, o.risque ?? 'faible') === 2)
    await transaction(b.pool, (c) => approuverChangement(c, ctx(BOB), id, approbateur(b, BOB, true)));
  return id;
}

const etatDe = async (b: Banc, id: string): Promise<string> =>
  (await b.pool.query<{ etat: string }>('SELECT etat FROM changements WHERE id = $1', [id])).rows[0]?.etat ?? '';

describe('EXP-06 — machine à états des changements (contracts/machines/changement.json)', () => {
  it('EXP-06 : la production n’est atteignable que par ouvrir_essai, reussir_essai, approuver puis declencher', () => {
    const m = MACHINES.changement;
    let etat = m.initial;
    for (const e of ['evaluer', 'ouvrir_essai', 'reussir_essai', 'approuver', 'declencher', 'terminer']) {
      const r = appliquer(m, etat, e);
      expect(r.ok, `${etat} / ${e}`).toBe(true);
      if (r.ok) etat = r.etat;
    }
    expect(etat).toBe('APPLIQUEE');
    // Aucun raccourci : ni depuis la demande, ni depuis l'évaluation, ni depuis l'essai, ni depuis la pré-production réussie.
    for (const [de, e] of [
      ['DEMANDEE', 'declencher'],
      ['EVALUEE', 'declencher'],
      ['ESSAI_PREPROD', 'declencher'],
      ['PREPROD_REUSSIE', 'declencher'],
      ['EVALUEE', 'approuver'],
      ['ESSAI_PREPROD', 'approuver'],
      ['EVALUEE', 'reussir_essai'],
      ['APPLIQUEE', 'revenir'],
    ] as const)
      expect(appliquer(m, de, e).ok, `${de} / ${e}`).toBe(false);
    const versProduction = m.transitions.filter(
      (t) => m.etats[t.vers]?.['production'] === true && m.etats[t.de[0] ?? '']?.['production'] !== true,
    );
    expect(versProduction.map((t) => `${t.de.join('|')}/${t.evenement}`)).toEqual(['APPROUVEE/declencher']);
    expect(evenementsPermis(m, 'APPROUVEE')).toEqual(['annuler', 'declencher']);
  });

  it('EXP-06 : les droits sont portés par contracts/droits.yaml ; l’approbation exige un super-administrateur distinct', () => {
    const sa = { role: 'super_administrateur', organisationId: null } as const;
    const op = { role: 'operateur', organisationId: null } as const;
    expect(autoriser([sa], 'changement.approuver', { organisationId: null })).toEqual({
      permis: true,
      role: 'super_administrateur',
      conditions: ['approbation_distincte'],
    });
    expect(autoriser([sa], 'changement.approuver_renforce', { organisationId: null })).toMatchObject({
      permis: true,
      conditions: ['double_approbation'],
    });
    for (const a of ['changement.approuver', 'changement.declencher', 'gel.declarer'])
      expect(autoriser([op], a, { organisationId: null }).permis, a).toBe(false);
    expect(autoriser([op], 'changement.demander', { organisationId: null }).permis).toBe(true);
    expect(
      autoriser([{ role: 'proprietaire', organisationId: 'x' }], 'changement.demander', { organisationId: 'x' }).permis,
    ).toBe(false);
  });
});

describe('EXP-06 — règles pures du déclenchement', () => {
  const base: DonneesDeclenchement = {
    urgent: false,
    risque: 'faible',
    demandeur: DEMANDEUR,
    empreinte: H('3'),
    fenetre: { debut: new Date(1000), fin: new Date(5000) },
    empreintesProuvees: [H('3')],
    approbateurs: [ALICE],
    gels: [],
    declencheur: BOB,
    maintenant: new Date(2000),
  };
  it('EXP-06 : autorisé seulement quand tout est réuni ; chaque manque a son motif', () => {
    expect(controlerDeclenchement(base)).toEqual([]);
    expect(controlerDeclenchement({ ...base, empreintesProuvees: [H('4')] })).toEqual(['PREUVE_PREPRODUCTION_ABSENTE']);
    expect(controlerDeclenchement({ ...base, approbateurs: [] })).toEqual(['APPROBATION_INSUFFISANTE']);
    expect(controlerDeclenchement({ ...base, approbateurs: [DEMANDEUR] })).toEqual(['APPROBATION_INSUFFISANTE']);
    expect(controlerDeclenchement({ ...base, approbateurs: [AGENT] })).toEqual(['APPROBATION_INSUFFISANTE']);
    expect(controlerDeclenchement({ ...base, maintenant: new Date(6000) })).toEqual(['HORS_FENETRE']);
    expect(controlerDeclenchement({ ...base, fenetre: null })).toEqual(['HORS_FENETRE']);
    expect(controlerDeclenchement({ ...base, gels: [{ debut: new Date(0), fin: new Date(3000) }] })).toEqual([
      'PERIODE_DE_GEL',
    ]);
    expect(controlerDeclenchement({ ...base, declencheur: AGENT })).toEqual(['DECLENCHEUR_NON_HUMAIN']);
    // Urgence : le gel ne bloque plus, mais il faut deux approbateurs distincts.
    const urgent = { ...base, urgent: true, gels: [{ debut: new Date(0), fin: new Date(3000) }] };
    expect(controlerDeclenchement(urgent)).toEqual(['APPROBATION_INSUFFISANTE']);
    expect(controlerDeclenchement({ ...urgent, approbateurs: [ALICE, BOB] })).toEqual([]);
    expect(controlerDeclenchement({ ...urgent, approbateurs: [ALICE, ' OIDC:Alice '] })).toEqual([
      'APPROBATION_INSUFFISANTE',
    ]);
  });

  it('ENG-10 : le demandeur ne s’approuve pas, même à la casse et aux espaces près ; un jeton ou un agent n’approuve pas', () => {
    expect(controlerApprobation('oidc:Zoe', 'oidc:zoe')).toBe('AUTO_APPROBATION');
    expect(controlerApprobation('oidc:zoe', 'oidc:zoe')).toBe('AUTO_APPROBATION');
    expect(controlerApprobation('oidc:zoe', 'jeton:abc')).toBe('APPROBATEUR_NON_HUMAIN');
    expect(controlerApprobation('oidc:zoe', 'agent:abc')).toBe('APPROBATEUR_NON_HUMAIN');
    expect(controlerApprobation('oidc:zoe', 'systeme:taches')).toBe('APPROBATEUR_NON_HUMAIN');
    expect(controlerApprobation('oidc:zoe', 'oidc:')).toBe('APPROBATEUR_NON_HUMAIN');
    expect(controlerApprobation('jeton:abc', 'oidc:zoe')).toBeNull();
  });
});

describe('EXP-05, EXP-06, ENG-10 — porte de la production sur la vraie base', () => {
  let b: Banc;
  beforeAll(async () => {
    b = await baseDeTest();
    await provisionnerApprobateurs(b);
  });
  afterAll(async () => {
    await b.fermer();
  });

  it('EXP-06 : parcours nominal jusqu’à la production, tracé au journal chaîné et à l’audit (OBS-12)', async () => {
    const id = await preparer(b);
    expect(await etatDe(b, id)).toBe('APPROUVEE');
    expect(await transaction(b.pool, (c) => declencherChangement(c, ctx(BOB), id))).toBe('EN_PRODUCTION');
    expect(await transaction(b.pool, (c) => conclureChangement(c, ctx(BOB), id, 'terminer'))).toBe('APPLIQUEE');
    const j = await b.pool.query<{ action: string; etat_apres: string | null; auteur: string }>(
      'SELECT action, etat_apres, auteur FROM journal_changements WHERE changement_id = $1 ORDER BY rang',
      [id],
    );
    expect(j.rows.map((l) => l.action)).toEqual([
      'demande',
      'evaluer',
      'ouvrir_essai',
      'preuve_preproduction',
      'reussir_essai',
      'approbation',
      'approuver',
      'declencher',
      'terminer',
    ]);
    expect(j.rows.at(-1)).toMatchObject({ etat_apres: 'APPLIQUEE', auteur: BOB });
    const audit = await b.pool.query<{ action: string }>(
      'SELECT action FROM journal_audit WHERE ressource = $1 ORDER BY numero',
      [`changement/${id}`],
    );
    expect(audit.rows.map((l) => l.action)).toContain('changement.declencher');
    expect(await verifierJournalChangements(b.pool)).toBeNull();
    const l = await b.pool.query<{ declenche_par: string }>('SELECT declenche_par FROM changements WHERE id = $1', [
      id,
    ]);
    expect(l.rows[0]?.declenche_par).toBe(BOB);
  });

  it('EXP-06 : un plan de retour arrière est obligatoire pour évaluer (code et base)', async () => {
    const id = await transaction(b.pool, (c) =>
      demanderChangement(c, ctx(DEMANDEUR), {
        titre: 'Sans plan',
        description: 'Changement sans plan de retour arrière.',
        cible: 'manifeste',
        empreinte: H('5'),
      }),
    );
    const eval_ = (plan: string) =>
      transaction(b.pool, (c) =>
        evaluerChangement(c, ctx(DEMANDEUR), id, {
          risque: 'faible',
          evaluation: 'Risque faible.',
          planRetourArriere: plan,
          fenetre: { debut: new Date(), fin: new Date(Date.now() + HEURE) },
        }),
      );
    expect(await code(eval_(''))).toBe('CHANGE_ROLLBACK_PLAN_REQUIRED');
    expect(await code(eval_('   court '))).toBe('CHANGE_ROLLBACK_PLAN_REQUIRED');
    // Écriture directe : la base refuse aussi une évaluation sans plan.
    expect(
      await code(
        b.pool.query(
          "UPDATE changements SET etat = 'EVALUEE', risque = 'faible', evaluation = 'ok ok', fenetre_debut = now(), fenetre_fin = now() + interval '1 hour' WHERE id = $1",
          [id],
        ),
      ),
    ).toBe('changements_evalue');
    expect(await etatDe(b, id)).toBe('DEMANDEE');
    // Fenêtre vide ou de plus de sept jours : refusée.
    const m = Date.now();
    expect(
      await code(
        transaction(b.pool, (c) =>
          evaluerChangement(c, ctx(DEMANDEUR), id, {
            risque: 'faible',
            evaluation: 'ok ok',
            planRetourArriere: 'réappliquer la référence',
            fenetre: { debut: new Date(m), fin: new Date(m + 8 * 86_400_000) },
          }),
        ),
      ),
    ).toBe('CHANGE_WINDOW_INVALID');
    expect(
      await code(
        transaction(b.pool, (c) =>
          evaluerChangement(c, ctx(DEMANDEUR), id, {
            risque: 'faible',
            evaluation: 'ok ok',
            planRetourArriere: 'réappliquer la référence',
            fenetre: { debut: new Date(m), fin: new Date(m) },
          }),
        ),
      ),
    ).toBe('CHANGE_WINDOW_INVALID');
  });

  it('ENG-10 : l’auto-approbation est refusée par le code et par la base ; ni jeton, ni agent n’approuve', async () => {
    const id = await preparer(b, { jusqua: 'preprod' });
    expect(
      await code(
        transaction(b.pool, (c) => approuverChangement(c, ctx(DEMANDEUR), id, approbateur(b, DEMANDEUR, false))),
      ),
    ).toBe('CHANGE_SELF_APPROVAL');
    expect(
      await code(
        transaction(b.pool, (c) =>
          approuverChangement(
            c,
            ctx(' OIDC:Demandeur-1'.trim().toLowerCase()),
            id,
            approbateur(b, ' OIDC:Demandeur-1'.trim().toLowerCase(), false),
          ),
        ),
      ),
    ).toBe('CHANGE_SELF_APPROVAL');
    expect(
      await code(transaction(b.pool, (c) => approuverChangement(c, ctx(AGENT), id, approbateur(b, AGENT, false)))),
    ).toBe('CHANGE_APPROVER_NOT_HUMAN');
    expect(
      await code(
        transaction(b.pool, (c) =>
          approuverChangement(c, ctx('agent:claude'), id, approbateur(b, 'agent:claude', false)),
        ),
      ),
    ).toBe('CHANGE_APPROVER_NOT_HUMAN');
    // Écritures SQL directes : l'appelant ne fournit que le compte ; la base lit le sujet et le rôle ACTUEL (0046).
    const inserer = (compte: string) =>
      b.pool.query('INSERT INTO approbations_changement (changement_id, approbateur_id) VALUES ($1, $2)', [
        id,
        COMPTES.get(`${b.nom}:${compte}`) ?? INCONNU,
      ]);
    // Le demandeur, super-administrateur réel, ne s'approuve pas : l'identité est celle lue en base, pas un texte.
    expect(await code(inserer('demandeur-1'))).toBe('approbations_changement_distincte');
    // Rôle insuffisant, compte d'un autre realm, compte suspendu, compte de secours, compte inconnu : refusés.
    expect(await code(inserer('operateur-1'))).toBe('approbations_changement_role');
    expect(await code(inserer('locataire-1'))).toBe('approbations_changement_compte');
    expect(await code(inserer('suspendu-1'))).toBe('approbations_changement_compte');
    expect(await code(inserer('secours'))).toBe('approbations_changement_compte');
    expect(await code(inserer('inconnu'))).toBe('approbations_changement_compte');
    // Un rôle retiré ensuite ne vaut plus : le rôle est relu à chaque approbation.
    const admin = await b.proprietaire.connect();
    try {
      await admin.query('SET session_replication_role = replica'); // l'administrateur retire le rôle (hors ADM-13)
      await admin.query(
        "UPDATE appartenances SET supprime_le = now() WHERE utilisateur_id = $1 AND role = 'super_administrateur'",
        [COMPTES.get(`${b.nom}:retire-1`)],
      );
    } finally {
      await admin.query('SET session_replication_role = origin');
      admin.release();
    }
    expect(await code(inserer('retire-1'))).toBe('approbations_changement_role');
    // Le texte « oidc:<sujet> » et le rôle ne se fournissent plus : privilège refusé au rôle applicatif.
    for (const col of ['approuve_par', 'role_approbateur'])
      expect(
        await code(
          b.pool.query(
            `INSERT INTO approbations_changement (changement_id, approbateur_id, ${col}) VALUES ($1, $2, $3)`,
            [id, COMPTES.get(`${b.nom}:alice`), col === 'approuve_par' ? 'oidc:alice' : 'super_administrateur'],
          ),
        ),
      ).toMatch(/permission denied/);
    expect((await b.pool.query('SELECT 1 FROM approbations_changement WHERE changement_id = $1', [id])).rowCount).toBe(
      0,
    );
    expect(await etatDe(b, id)).toBe('PREPROD_REUSSIE');
    // Passer l'état à APPROUVEE sans approbation : refusé.
    expect(await code(b.pool.query("UPDATE changements SET etat = 'APPROUVEE' WHERE id = $1", [id]))).toBe(
      'changements_approbation',
    );
  });

  it('EXP-06 : approbation renforcée — l’urgence et les risques élevé ou critique exigent deux approbateurs distincts', async () => {
    for (const o of [{ urgent: true }, { risque: 'eleve' as const }, { risque: 'critique' as const }]) {
      const id = await preparer(b, { ...o, jusqua: 'preprod' });
      const r1 = await transaction(b.pool, (c) => approuverChangement(c, ctx(ALICE), id, approbateur(b, ALICE, true)));
      expect(r1).toMatchObject({ approbations: 1, requises: 2, etat: 'PREPROD_REUSSIE' });
      expect(
        await code(transaction(b.pool, (c) => approuverChangement(c, ctx(ALICE), id, approbateur(b, ALICE, true)))),
      ).toBe('CHANGE_ALREADY_APPROVED');
      expect(
        await code(
          transaction(b.pool, (c) => approuverChangement(c, ctx('oidc:ALICE'), id, approbateur(b, 'oidc:ALICE', true))),
        ),
      ).toBe('CHANGE_ALREADY_APPROVED');
      expect(await code(b.pool.query("UPDATE changements SET etat = 'APPROUVEE' WHERE id = $1", [id]))).toBe(
        'changements_approbation',
      );
      const r2 = await transaction(b.pool, (c) => approuverChangement(c, ctx(BOB), id, approbateur(b, BOB, true)));
      expect(r2).toMatchObject({ approbations: 2, requises: 2, etat: 'APPROUVEE' });
    }
    const simple = await preparer(b, { risque: 'moyen', jusqua: 'preprod' });
    expect(
      await transaction(b.pool, (c) => approuverChangement(c, ctx(ALICE), simple, approbateur(b, ALICE, false))),
    ).toMatchObject({
      requises: 1,
      etat: 'APPROUVEE',
    });
  });

  it('EXP-06 : une urgence se justifie à la demande (code et base) et la demande est immuable', async () => {
    const demande = (d: object) =>
      transaction(b.pool, (c) =>
        demanderChangement(c, ctx(DEMANDEUR), {
          titre: 'Urgence',
          description: 'Correctif urgent.',
          cible: 'application',
          empreinte: H('6'),
          ...d,
        }),
      );
    expect(await code(demande({ urgent: true }))).toBe('CHANGE_URGENCY_UNJUSTIFIED');
    expect(await code(demande({ urgent: true, justificationUrgence: 'court' }))).toBe('CHANGE_URGENCY_UNJUSTIFIED');
    expect(await code(demande({ justificationUrgence: 'Justification sans urgence déclarée.' }))).toBe(
      'CHANGE_URGENCY_UNJUSTIFIED',
    );
    expect(
      await code(
        b.pool.query(
          "INSERT INTO changements (titre, description, cible, empreinte, demandeur, urgent) VALUES ('urgence', 'sans motif', 'parametre', $1, 'jeton:x', true)",
          [H('6')],
        ),
      ),
    ).toBe('changements_urgence_justifiee');
    const id = await preparer(b, { jusqua: 'evaluee' });
    for (const col of [
      "empreinte = 'sha256:" + '7'.repeat(64) + "'",
      "demandeur = 'oidc:autre'",
      'urgent = true',
      "titre = 'autre titre'",
    ])
      expect(await code(b.pool.query(`UPDATE changements SET ${col} WHERE id = $1`, [id])), col).toMatch(
        /permission denied|SQL:EXP-06 : la demande est immuable|changements_urgence_justifiee/,
      );
    expect(await code(b.proprietaire.query('UPDATE changements SET empreinte = $2 WHERE id = $1', [id, H('7')]))).toBe(
      'SQL:EXP-06 : la demande est immuable',
    );
    expect(await code(b.proprietaire.query("UPDATE changements SET risque = 'critique' WHERE id = $1", [id]))).toBe(
      "SQL:EXP-06 : l'évaluation est figée une fois posée",
    );
  });

  it('EXP-05 : sans preuve de passage en pré-production liée à l’empreinte, la production est refusée (code et base)', async () => {
    // Chemin normal : l'essai n'a pas abouti, le changement ne peut ni être approuvé ni déclenché.
    const enEssai = await preparer(b, { jusqua: 'essai' });
    expect(
      await code(transaction(b.pool, (c) => approuverChangement(c, ctx(ALICE), enEssai, approbateur(b, ALICE, false)))),
    ).toBe('CHANGE_TRANSITION_FORBIDDEN');
    expect(await code(transaction(b.pool, (c) => declencherChangement(c, ctx(BOB), enEssai)))).toBe(
      'CHANGE_PREPRODUCTION_REQUIRED',
    );
    expect(await code(b.pool.query("UPDATE changements SET etat = 'PREPROD_REUSSIE' WHERE id = $1", [enEssai]))).toBe(
      'changements_preuve',
    );
    expect(
      await code(
        b.pool.query(
          "UPDATE changements SET etat = 'EN_PRODUCTION', declenche_par = 'oidc:bob', declenche_le = now() WHERE id = $1",
          [enEssai],
        ),
      ),
    ).toMatch(/changements_approbation|changements_preuve|production/);
    expect(await etatDe(b, enEssai)).toBe('ESSAI_PREPROD');
    // Essai d'un AUTRE contenu : la preuve ne vaut pas pour ce changement.
    const autre = await preparer(b, { jusqua: 'essai' });
    expect(
      await code(
        b.pool.query(
          `INSERT INTO preuves_preproduction (changement_id, empreinte_changement, grappe, noeuds, noeuds_prets, versions_production, versions_preprod,
             etat_initial, etat_apres_changement, etat_apres_retour, executee_par)
           VALUES ($1, $2, 'c2-preprod', 3, 3, $3, $3, $4, $5, $4, 'x')`,
          [autre, H('9'), H('a'), H('1'), H('2')],
        ),
      ),
    ).toBe('preuves_preproduction_empreinte');
    // Preuve d'un changement non soumis à l'essai (DEMANDEE) refusée.
    const demandee = await transaction(b.pool, (c) =>
      demanderChangement(c, ctx(DEMANDEUR), {
        titre: 'Nu ici',
        description: 'Sans essai.',
        cible: 'parametre',
        empreinte: H('8'),
      }),
    );
    expect(
      await code(transaction(b.pool, (c) => enregistrerPassagePreproduction(c, ctx(AGENT), demandee, PASSAGE))),
    ).toBe('CHANGE_TRANSITION_FORBIDDEN');
    // État forgé (propriétaire, gardes levées puis rétablies) : PREPROD_REUSSIE sans aucune preuve. Approuvé ensuite par
    // des humains distincts, le changement ne passe pas en production : le code et la base exigent la preuve.
    const forge = await preparer(b, { jusqua: 'essai' });
    await b.proprietaire.query('ALTER TABLE changements DISABLE TRIGGER changements_garde');
    await b.proprietaire.query('ALTER TABLE changements DISABLE TRIGGER changements_etat_journalise');
    try {
      await b.proprietaire.query("UPDATE changements SET etat = 'PREPROD_REUSSIE' WHERE id = $1", [forge]);
    } finally {
      await b.proprietaire.query('ALTER TABLE changements ENABLE TRIGGER changements_garde');
      await b.proprietaire.query('ALTER TABLE changements ENABLE TRIGGER changements_etat_journalise');
    }
    expect(
      await transaction(b.pool, (c) => approuverChangement(c, ctx(ALICE), forge, approbateur(b, ALICE, false))),
    ).toMatchObject({
      etat: 'APPROUVEE',
    });
    expect(await code(transaction(b.pool, (c) => declencherChangement(c, ctx(BOB), forge)))).toBe(
      'CHANGE_PREPRODUCTION_REQUIRED',
    );
    expect(
      await code(
        b.pool.query(
          "UPDATE changements SET etat = 'EN_PRODUCTION', declenche_par = 'oidc:bob', declenche_le = now() WHERE id = $1",
          [forge],
        ),
      ),
    ).toBe('changements_preuve');
    expect(await etatDe(b, forge)).toBe('APPROUVEE');
  });

  it('EXP-05 : la preuve ne vaut que mesurée — retour arrière identique, changement visible, mêmes versions, trois machines prêtes, grappe de pré-production', async () => {
    const essai = async (p: Partial<PassagePreproduction>): Promise<string> => {
      const id = await preparer(b, { jusqua: 'essai' });
      return code(transaction(b.pool, (c) => enregistrerPassagePreproduction(c, ctx(AGENT), id, { ...PASSAGE, ...p })));
    };
    expect(await essai({})).toBe('AUCUNE_ERREUR');
    expect(await essai({ etatApresRetour: H('3') })).toBe('CHANGE_ROLLBACK_NOT_IDENTICAL');
    expect(await essai({ etatApresChangement: H('1') })).toBe('CHANGE_NO_EFFECT');
    expect(await essai({ versionsPreprod: H('b') })).toBe('CHANGE_VERSIONS_DIFFER');
    expect(await essai({ noeudsPrets: 2 })).toBe('CHANGE_PREPRODUCTION_INCOMPLETE');
    expect(await essai({ noeuds: 2, noeudsPrets: 2 })).toBe('preuves_preproduction_noeuds_check');
    // ENG-10 : jamais la grappe d'essai partagée ni une grappe qui ne soit pas de pré-production.
    expect(await essai({ grappe: 'souverain-grappe-essai' })).toBe('CHANGE_PREPRODUCTION_CLUSTER_INVALID');
    expect(await essai({ grappe: 'production' })).toBe('CHANGE_PREPRODUCTION_CLUSTER_INVALID');
    expect(await essai({ grappe: 'prod-1' })).toBe('CHANGE_PREPRODUCTION_CLUSTER_INVALID');
  });

  it('EXP-05 : un essai échoué ramène le changement à l’évaluation, sans preuve ni production', async () => {
    const id = await preparer(b, { jusqua: 'essai' });
    expect(
      await transaction(b.pool, (c) => echouerEssaiPreproduction(c, ctx(AGENT), id, 'retour arrière non identique')),
    ).toBe('EVALUEE');
    expect(
      await code(transaction(b.pool, (c) => approuverChangement(c, ctx(ALICE), id, approbateur(b, ALICE, false)))),
    ).toBe('CHANGE_TRANSITION_FORBIDDEN');
    expect(await transaction(b.pool, (c) => annulerChangement(c, ctx(DEMANDEUR), id, 'abandon'))).toBe('ANNULEE');
    expect(await code(transaction(b.pool, (c) => ouvrirEssaiPreproduction(c, ctx(AGENT), id)))).toBe(
      'CHANGE_TRANSITION_FORBIDDEN',
    );
    expect(await code(b.proprietaire.query("UPDATE changements SET etat = 'EVALUEE' WHERE id = $1", [id]))).toBe(
      'SQL:EXP-06 : état terminal (ANNULEE)',
    );
  });

  it('EXP-06 : refus d’un changement par un super-administrateur distinct du demandeur ; le demandeur ne se refuse pas lui-même', async () => {
    const id = await preparer(b, { jusqua: 'preprod' });
    expect(await code(transaction(b.pool, (c) => refuserChangement(c, ctx(DEMANDEUR), id, 'x')))).toBe(
      'CHANGE_SELF_APPROVAL',
    );
    expect(await code(transaction(b.pool, (c) => refuserChangement(c, ctx(AGENT), id, 'x')))).toBe(
      'CHANGE_APPROVER_NOT_HUMAN',
    );
    expect(await transaction(b.pool, (c) => refuserChangement(c, ctx(ALICE), id, 'risque jugé trop élevé'))).toBe(
      'REFUSEE',
    );
  });

  it('EXP-06 : hors de la fenêtre déclarée, pas de déclenchement (avant comme après)', async () => {
    const m = Date.now();
    const avant = await preparer(b, { fenetre: { debut: new Date(m + 2 * HEURE), fin: new Date(m + 3 * HEURE) } });
    expect(await code(transaction(b.pool, (c) => declencherChangement(c, ctx(BOB), avant)))).toBe(
      'CHANGE_OUTSIDE_WINDOW',
    );
    expect(
      await code(
        b.pool.query(
          "UPDATE changements SET etat = 'EN_PRODUCTION', declenche_par = 'oidc:bob', declenche_le = now() WHERE id = $1",
          [avant],
        ),
      ),
    ).toBe('changements_fenetre');
    const apres = await preparer(b, { fenetre: { debut: new Date(m - 3 * HEURE), fin: new Date(m - 2 * HEURE) } });
    expect(await code(transaction(b.pool, (c) => declencherChangement(c, ctx(BOB), apres)))).toBe(
      'CHANGE_OUTSIDE_WINDOW',
    );
  });

  it('ENG-10 : seul un humain déclenche ou conclut ; la base refuse un déclencheur non humain', async () => {
    const id = await preparer(b);
    expect(await code(transaction(b.pool, (c) => declencherChangement(c, ctx(AGENT), id)))).toBe(
      'CHANGE_TRIGGER_NOT_HUMAN',
    );
    expect(
      await code(
        b.pool.query(
          "UPDATE changements SET etat = 'EN_PRODUCTION', declenche_par = 'jeton:agent-claude', declenche_le = now() WHERE id = $1",
          [id],
        ),
      ),
    ).toBe('changements_declenche_par_humain');
    expect(await etatDe(b, id)).toBe('APPROUVEE');
    await transaction(b.pool, (c) => declencherChangement(c, ctx(BOB), id));
    expect(await code(transaction(b.pool, (c) => conclureChangement(c, ctx(AGENT), id, 'revenir')))).toBe(
      'CHANGE_TRIGGER_NOT_HUMAN',
    );
    expect(
      await transaction(b.pool, (c) => conclureChangement(c, ctx(BOB), id, 'revenir', 'régression constatée')),
    ).toBe('RETOURNEE');
  });

  it('EXP-06 : journal en ajout seul, chaîné ; toute altération est détectée ; un état sans trace est refusé à la validation', async () => {
    expect(await verifierJournalChangements(b.pool)).toBeNull();
    const n = (await b.pool.query<{ n: number }>('SELECT count(*)::int AS n FROM journal_changements')).rows[0]?.n ?? 0;
    expect(n).toBeGreaterThan(10);
    for (const q of [
      "UPDATE journal_changements SET auteur = 'x' WHERE rang = 1",
      'DELETE FROM journal_changements WHERE rang = 1',
      'TRUNCATE journal_changements',
    ]) {
      expect(await code(b.pool.query(q)), q).toMatch(/permission denied/);
      expect(await code(b.proprietaire.query(q)), q).toBe('SQL:EXP-06 : le journal des changements est en ajout seul');
    }
    for (const t of ['preuves_preproduction', 'approbations_changement'])
      expect(await code(b.proprietaire.query(`DELETE FROM ${t}`)), t).toBe(
        'SQL:EXP-06 : le journal des changements est en ajout seul',
      );
    // Rang et empreintes sont calculés par la base : ceux de l'appelant ne comptent pas (colonnes non accordées).
    expect(
      await code(
        b.pool.query(
          "INSERT INTO journal_changements (rang, ressource, auteur, action) VALUES (999, 'gel/00000000-0000-0000-0000-000000000000', 'x', 'essai_rang')",
        ),
      ),
    ).toMatch(/permission denied/);
    // Altération par le propriétaire, protections levées : la vérification indépendante la voit, qu'elle porte sur
    // une colonne (« contenu ») ou sur le contenu scellé (« chaine »), puis la chaîne redevient valide une fois rétablie.
    const original = await b.proprietaire.query<{ auteur: string; contenu_scelle: string }>(
      'SELECT auteur, contenu_scelle FROM journal_changements WHERE rang = 2',
    );
    const { auteur, contenu_scelle: scelle } = original.rows[0] ?? { auteur: '', contenu_scelle: '' };
    const ecrire = async (sql: string, p: unknown[]): Promise<void> => {
      await b.proprietaire.query('ALTER TABLE journal_changements DISABLE TRIGGER journal_changements_ajout_seul');
      try {
        await b.proprietaire.query(sql, p);
      } finally {
        await b.proprietaire.query('ALTER TABLE journal_changements ENABLE TRIGGER journal_changements_ajout_seul');
      }
    };
    await ecrire('UPDATE journal_changements SET auteur = $1 WHERE rang = 2', ['oidc:intrus']);
    expect(await verifierJournalChangements(b.pool)).toEqual({ rang: 2, motif: 'contenu' });
    await ecrire('UPDATE journal_changements SET auteur = $1 WHERE rang = 2', [auteur]);
    expect(await verifierJournalChangements(b.pool)).toBeNull();
    await ecrire('UPDATE journal_changements SET contenu_scelle = $1 WHERE rang = 2', [
      scelle.replace('"auteur"', '"auteur "'),
    ]);
    expect(await verifierJournalChangements(b.pool)).toEqual({ rang: 2, motif: 'chaine' });
    await ecrire('UPDATE journal_changements SET contenu_scelle = $1 WHERE rang = 2', [scelle]);
    expect(await verifierJournalChangements(b.pool)).toBeNull();
    // Un état modifié sans trace au journal dans la même transaction : refusé au COMMIT.
    const id = await preparer(b, { jusqua: 'evaluee' });
    expect(
      await code(
        transaction(b.pool, (c) => c.query("UPDATE changements SET etat = 'ESSAI_PREPROD' WHERE id = $1", [id])),
      ),
    ).toBe('changements_journalise');
    expect(
      await code(
        transaction(b.pool, (c) =>
          c.query(
            "INSERT INTO changements (titre, description, cible, empreinte, demandeur) VALUES ('sans trace', 'sans trace', 'parametre', $1, 'jeton:x')",
            [H('c')],
          ),
        ),
      ),
    ).toBe('changements_journalise');
    expect(await etatDe(b, id)).toBe('EVALUEE');
  });

  it('EXP-06 : écritures concurrentes — le journal reste chaîné sans trou ni fourche', async () => {
    await Promise.all(
      Array.from({ length: 8 }, () =>
        transaction(
          b.pool,
          (c) =>
            demanderChangement(c, ctx(DEMANDEUR), {
              titre: 'Concurrent',
              description: 'Demande concurrente.',
              cible: 'parametre',
              empreinte: empreinteChangement(randomBytes(8).toString('hex')),
            }),
          30,
        ),
      ),
    );
    expect(await verifierJournalChangements(b.pool)).toBeNull();
    const r = await b.pool.query<{ n: number; max: number }>(
      'SELECT count(*)::int AS n, max(rang)::int AS max FROM journal_changements',
    );
    expect(r.rows[0]?.n).toBe(r.rows[0]?.max);
  });
});

describe('EXP-06 — période de gel', () => {
  let b: Banc;
  beforeAll(async () => {
    b = await baseDeTest();
    await provisionnerApprobateurs(b);
  });
  afterAll(async () => {
    await b.fermer();
  });

  it('EXP-06 : aucun changement non urgent pendant un gel ; urgent sous approbation renforcée, tracé ; hors gel, rien ne change', async () => {
    const maintenant = Date.now();
    // Un gel passé ou futur ne bloque rien.
    await transaction(b.pool, (c) =>
      declarerGel(
        c,
        ctx(ALICE),
        { debut: new Date(maintenant - 3 * 86_400_000), fin: new Date(maintenant - 2 * 86_400_000) },
        'gel de fin d’année passé',
      ),
    );
    const libre = await preparer(b);
    expect(await transaction(b.pool, (c) => declencherChangement(c, ctx(BOB), libre))).toBe('EN_PRODUCTION');

    // Deux changements prêts (approuvés, dans leur fenêtre), puis le gel est déclaré.
    const ordinaire = await preparer(b);
    const urgent = await preparer(b, { urgent: true });
    expect(
      await code(
        transaction(b.pool, (c) =>
          declarerGel(
            c,
            ctx(AGENT),
            { debut: new Date(maintenant), fin: new Date(maintenant + 86_400_000) },
            'gel par un agent',
          ),
        ),
      ),
    ).toBe('FREEZE_DECLARER_NOT_HUMAN');
    expect(
      await code(
        b.pool.query(
          "INSERT INTO gels_changements (debut, fin, motif, declare_par) VALUES (now(), now() + interval '1 day', 'gel', 'jeton:x')",
        ),
      ),
    ).toBe('gels_changements_declare_par_check');
    const gel = await transaction(b.pool, (c) =>
      declarerGel(
        c,
        ctx(ALICE),
        { debut: new Date(maintenant - 60_000), fin: new Date(maintenant + 86_400_000) },
        'gel de fin d’année',
      ),
    );
    expect(gel).toMatch(/^[0-9a-f-]{36}$/);

    expect(await code(transaction(b.pool, (c) => declencherChangement(c, ctx(BOB), ordinaire)))).toBe('CHANGE_FREEZE');
    expect(
      await code(
        b.pool.query(
          "UPDATE changements SET etat = 'EN_PRODUCTION', declenche_par = 'oidc:bob', declenche_le = now() WHERE id = $1",
          [ordinaire],
        ),
      ),
    ).toBe('changements_gel');
    expect(await etatDe(b, ordinaire)).toBe('APPROUVEE');

    // Un changement non urgent dont la fenêtre chevauche le gel n'est même pas évaluable.
    const nouveau = await transaction(b.pool, (c) =>
      demanderChangement(c, ctx(DEMANDEUR), {
        titre: 'Pendant le gel',
        description: 'Doit être refusé.',
        cible: 'parametre',
        empreinte: H('d'),
      }),
    );
    expect(
      await code(
        transaction(b.pool, (c) =>
          evaluerChangement(c, ctx(DEMANDEUR), nouveau, {
            risque: 'faible',
            evaluation: 'ok ok',
            planRetourArriere: 'réappliquer la référence',
            fenetre: { debut: new Date(maintenant), fin: new Date(maintenant + HEURE) },
          }),
        ),
      ),
    ).toBe('CHANGE_FREEZE');
    // Écriture directe : la base refuse aussi la fenêtre dans le gel.
    expect(
      await code(
        b.pool.query(
          "UPDATE changements SET etat = 'EVALUEE', risque = 'faible', evaluation = 'ok ok', plan_retour_arriere = 'réappliquer la référence', fenetre_debut = now(), fenetre_fin = now() + interval '1 hour' WHERE id = $1",
          [nouveau],
        ),
      ),
    ).toBe('changements_gel');
    // Une fenêtre après la fin du gel est acceptée.
    await transaction(b.pool, (c) =>
      evaluerChangement(c, ctx(DEMANDEUR), nouveau, {
        risque: 'faible',
        evaluation: 'ok ok',
        planRetourArriere: 'réappliquer la référence',
        fenetre: { debut: new Date(maintenant + 2 * 86_400_000), fin: new Date(maintenant + 2 * 86_400_000 + HEURE) },
      }),
    );

    // Urgent : passe pendant le gel (deux approbateurs déjà réunis), et la trace le dit.
    expect(await transaction(b.pool, (c) => declencherChangement(c, ctx(BOB), urgent))).toBe('EN_PRODUCTION');
    const j = await b.pool.query<{ details: { urgent_pendant_gel: boolean } }>(
      "SELECT details FROM journal_changements WHERE changement_id = $1 AND action = 'declencher'",
      [urgent],
    );
    expect(j.rows[0]?.details.urgent_pendant_gel).toBe(true);
    // Urgent mais une seule approbation : refusé même en gel.
    const mono = await preparer(b, { urgent: true, jusqua: 'preprod' });
    await transaction(b.pool, (c) => approuverChangement(c, ctx(ALICE), mono, approbateur(b, ALICE, true)));
    expect(await code(transaction(b.pool, (c) => declencherChangement(c, ctx(BOB), mono)))).toBe(
      'CHANGE_APPROVAL_REQUIRED',
    );

    // Un gel ne se modifie ni ne se lève.
    expect(await code(b.pool.query('UPDATE gels_changements SET fin = now() WHERE id = $1', [gel]))).toMatch(
      /permission denied/,
    );
    expect(await code(b.proprietaire.query('UPDATE gels_changements SET fin = now() WHERE id = $1', [gel]))).toBe(
      'SQL:EXP-06 : le journal des changements est en ajout seul',
    );
    expect(
      await code(
        b.pool.query(
          "INSERT INTO gels_changements (debut, fin, motif, declare_par) VALUES (now(), now() + interval '200 days', 'trop long', 'oidc:alice')",
        ),
      ),
    ).toBe('gels_changements_periode');
    expect(await verifierJournalChangements(b.pool)).toBeNull();
  });
});

describe('EXP-06 — approbation par un compte réel, voie renforcée, ancre du journal', () => {
  let b: Banc;
  beforeAll(async () => {
    b = await baseDeTest();
    await provisionnerApprobateurs(b);
  });
  afterAll(async () => {
    await b.fermer();
  });

  it('EXP-06 : un changement à deux approbateurs refuse la voie simple (aucune approbation enregistrée) ; le compte doit être celui de la session', async () => {
    const id = await preparer(b, { urgent: true, jusqua: 'preprod' });
    expect(
      await code(transaction(b.pool, (c) => approuverChangement(c, ctx(ALICE), id, approbateur(b, ALICE, false)))),
    ).toBe('CHANGE_ENHANCED_APPROVAL_REQUIRED');
    // Le compte désigné n'est pas celui de l'auteur de la requête : refusé (et annulé avec la transaction).
    expect(
      await code(transaction(b.pool, (c) => approuverChangement(c, ctx(ALICE), id, approbateur(b, BOB, true)))),
    ).toBe('CHANGE_APPROVER_MISMATCH');
    expect(
      await code(transaction(b.pool, (c) => approuverChangement(c, ctx(ALICE), id, approbateur(b, 'inconnu', true)))),
    ).toBe('CHANGE_APPROVER_NOT_HUMAN');
    expect((await b.pool.query('SELECT 1 FROM approbations_changement WHERE changement_id = $1', [id])).rowCount).toBe(
      0,
    );
    // L'approbation enregistrée porte le sujet lu en base, pas un texte de l'appelant.
    await transaction(b.pool, (c) => approuverChangement(c, ctx(ALICE), id, approbateur(b, ALICE, true)));
    const l = await b.pool.query<{ approuve_par: string; role_approbateur: string }>(
      'SELECT approuve_par, role_approbateur FROM approbations_changement WHERE changement_id = $1',
      [id],
    );
    expect(l.rows).toEqual([{ approuve_par: ALICE, role_approbateur: 'super_administrateur' }]);
  });

  it('EXP-06 : la suppression de la dernière ligne du journal des changements est vue par l’ancre du journal d’audit', async () => {
    const id = await preparer(b, { jusqua: 'evaluee' });
    expect(await verifierJournalChangements(b.pool)).toBeNull();
    const dernier = (
      await b.pool.query<{ rang: string; action: string }>(
        'SELECT rang, action FROM journal_changements WHERE changement_id = $1 ORDER BY rang DESC LIMIT 1',
        [id],
      )
    ).rows[0];
    expect(dernier?.action).toBe('evaluer');
    // Le propriétaire de la base, déclencheurs levés, retire la dernière ligne : aucune entrée suivante ne la
    // référence, la chaîne seule reste valide.
    const admin = await b.proprietaire.connect();
    try {
      await admin.query('SET session_replication_role = replica');
      await admin.query('DELETE FROM journal_changements WHERE rang = $1', [dernier?.rang]);
    } finally {
      await admin.query('SET session_replication_role = origin');
      admin.release();
    }
    // « chaine » ou « contenu » signaleraient une rupture de la chaîne : seule l'ancre voit la troncature.
    expect(await verifierJournalChangements(b.pool)).toEqual({ rang: Number(dernier?.rang), motif: 'ancre' });
  });

  it('EXP-06 : une ligne remplacée au même rang (chaîne recalculée) est vue par l’ancre', async () => {
    const b2 = await baseDeTest();
    try {
      await provisionnerApprobateurs(b2);
      const id = await preparer(b2, { jusqua: 'evaluee' });
      const admin = await b2.proprietaire.connect();
      try {
        await admin.query('SET session_replication_role = replica');
        const d = await admin.query<{ rang: string; contenu_scelle: string; empreinte_precedente: Buffer }>(
          'SELECT rang, contenu_scelle, empreinte_precedente FROM journal_changements WHERE changement_id = $1 ORDER BY rang DESC LIMIT 1',
          [id],
        );
        const l = d.rows[0];
        const contenu = JSON.stringify({ ...JSON.parse(l?.contenu_scelle ?? '{}'), auteur: 'oidc:intrus' });
        // Réécriture complète et cohérente de la dernière ligne : contenu, colonnes et empreinte recalculés.
        await admin.query(
          `UPDATE journal_changements SET auteur = 'oidc:intrus', contenu_scelle = $2,
                  empreinte = sha256(empreinte_precedente || convert_to($2, 'UTF8')) WHERE rang = $1`,
          [l?.rang, contenu],
        );
      } finally {
        await admin.query('SET session_replication_role = origin');
        admin.release();
      }
      // La chaîne est valide (dernière ligne) ; l'ancre contredit l'empreinte consignée à l'audit.
      expect(await verifierJournalChangements(b2.pool)).toMatchObject({ motif: 'ancre' });
    } finally {
      await b2.fermer();
    }
  });
});
