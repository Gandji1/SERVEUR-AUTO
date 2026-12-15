/**
 * T2-14 — essai décisif sur la mini-grappe de pré-production de trois machines (infra/preprod/preprod.sh ; à l'essai
 * une grappe k3d SÉPARÉE, jamais la grappe partagée ni une production — ENG-10) : un changement réel et inoffensif
 * (paramètre de l'application d'exemple) y est appliqué, puis le RETOUR ARRIÈRE est exécuté et l'état initial constaté
 * identique par MESURE (EXP-05, TST-39) ; ensuite seulement la règle des changements (EXP-06) ouvre ou ferme l'accès à
 * la production : refus sans preuve, refus d'auto-approbation, refus pendant le gel. Rien n'est appliqué en production.
 * À lancer avec SOUVERAIN_PREPROD=<nom>-preprod (défaut souverain-preprod), sous `flock /tmp/grappe.lock`.
 */
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  approuverChangement,
  declarerGel,
  declencherChangement,
  demanderChangement,
  empreinteChangement,
  enregistrerPassagePreproduction,
  evaluerChangement,
  ouvrirEssaiPreproduction,
  verifierJournalChangements,
} from '../../apps/api/src/domaine/changements.js';
import { ErreurMetier } from '../../apps/api/src/domaine/erreurs.js';
import { transaction } from '../../apps/api/src/donnees/base.js';
import {
  constaterVersions,
  empreinteVersions,
  essayerChangement,
  kubectlPreproduction,
  lireVersionsLock,
  versionsProduction,
  type MesuresEssai,
} from '../../apps/api/src/outils/preproduction.js';
import { baseDeTest } from '../integration/base.js';
import { INCONNU, provisionnerCompte } from '../integration/comptes-plateforme.js';

const R = new URL('../../', import.meta.url).pathname;
const GRAPPE = process.env['SOUVERAIN_PREPROD'] ?? 'souverain-preprod';
const lire = (f: string): string => readFileSync(`${R}${f}`, 'utf8');
const REFERENCE = lire('infra/preprod/exemple/reference.yaml');
const CHANGEMENT = lire('infra/preprod/exemple/changement-delai.yaml');
const LOCK = lireVersionsLock(lire('versions.lock'));
const ESSAI = {
  grappe: GRAPPE,
  espace: 'exemple-changement',
  deploiement: 'exemple',
  variable: 'DELAI_S',
  reference: REFERENCE,
  changement: CHANGEMENT,
  lock: LOCK,
} as const;

const ctx = (auteur: string) => ({ auteur, correlation: randomBytes(8).toString('hex') });
const AGENT = 'jeton:agent-claude';
const DEMANDEUR = 'oidc:demandeur-1';
const ALICE = 'oidc:alice';
const BOB = 'oidc:bob';
const HEURE = 3_600_000;
const code = async (p: Promise<unknown>): Promise<string> => {
  try {
    await p;
  } catch (e) {
    return e instanceof ErreurMetier
      ? e.code
      : `SQL:${(e as { constraint?: string }).constraint ?? (e as Error).message}`;
  }
  return 'AUCUNE_ERREUR';
};

const kubectl = kubectlPreproduction(GRAPPE);
let b: Awaited<ReturnType<typeof baseDeTest>>;
let mesures: MesuresEssai;

/** Comptes super-administrateurs réels (EXP-06, ENG-10) : l'approbation désigne un compte, la base lit son rôle (0046). */
const COMPTES = new Map<string, string>();
async function provisionnerApprobateurs(base: {
  pool: Parameters<typeof provisionnerCompte>[0];
  nom: string;
}): Promise<void> {
  for (const s of ['alice', 'bob'])
    COMPTES.set(`${base.nom}:${s}`, await provisionnerCompte(base.pool, s, ['super_administrateur']));
}
const approbateur = (base: { nom: string }, auteur: string) => ({
  approbateurId: COMPTES.get(`${base.nom}:${auteur.replace(/^oidc:/, '')}`) ?? INCONNU,
});

beforeAll(async () => {
  execFileSync(`${R}infra/preprod/preprod.sh`, ['creer'], {
    stdio: 'ignore',
    timeout: 600_000,
    env: { ...process.env, SOUVERAIN_PREPROD: GRAPPE },
  });
  b = await baseDeTest();
  await provisionnerApprobateurs(b);
}, 700_000);

afterAll(async () => {
  // Nettoyage : l'espace d'essai est retiré ; la grappe de pré-production reste (la détruit infra/preprod/preprod.sh detruire).
  try {
    kubectl(['delete', 'namespace', ESSAI.espace, '--ignore-not-found', '--wait=false']);
  } catch {
    /* grappe absente */
  }
  await b.fermer();
});

async function changementPret(empreinte: string, jusqua: 'essai' | 'evaluee' | 'preprod'): Promise<string> {
  const id = await transaction(b.pool, (c) =>
    demanderChangement(c, ctx(DEMANDEUR), {
      titre: 'Délai de l’application d’exemple',
      description: 'Passe DELAI_S de 30 à 45.',
      cible: 'parametre',
      empreinte,
    }),
  );
  const m = Date.now();
  await transaction(b.pool, (c) =>
    evaluerChangement(c, ctx(DEMANDEUR), id, {
      risque: 'faible',
      evaluation: 'Paramètre d’une application d’exemple sans état.',
      planRetourArriere: 'Réappliquer infra/preprod/exemple/reference.yaml puis constater l’état initial.',
      fenetre: { debut: new Date(m - HEURE), fin: new Date(m + HEURE) },
    }),
  );
  if (jusqua === 'evaluee') return id;
  await transaction(b.pool, (c) => ouvrirEssaiPreproduction(c, ctx(AGENT), id));
  if (jusqua === 'essai') return id;
  await transaction(b.pool, (c) => enregistrerPassagePreproduction(c, ctx(AGENT), id, mesures));
  return id;
}

describe('EXP-05 — la pré-production reproduit la production', () => {
  it('EXP-05 : trois machines prêtes, grappe distincte de la grappe d’essai partagée, mêmes versions que la production', () => {
    expect(GRAPPE).not.toBe('souverain-grappe-essai');
    const c = constaterVersions(kubectl, ESSAI.espace);
    expect(c.noeuds).toBe(3);
    expect(c.noeudsPrets).toBe(3);
    expect(c.versions.k3s).toBe(LOCK['k3s']?.version);
    const noms = execFileSync('docker', ['ps', '--format', '{{.Names}}'], { encoding: 'utf8' })
      .split('\n')
      .filter((n) => n.startsWith(`k3d-${GRAPPE}-server-`));
    expect(noms.sort()).toEqual([0, 1, 2].map((i) => `k3d-${GRAPPE}-server-${String(i)}`));
    const prod = versionsProduction(LOCK, REFERENCE);
    expect(prod.k3s).toBe(c.versions.k3s);
  });
});

describe('TST-39 — changement puis retour arrière en pré-production, puis règle des changements', () => {
  it('TST-39 : le changement est appliqué (le pod voit 45), le retour arrière exécuté, l’état initial constaté IDENTIQUE par mesure', () => {
    mesures = essayerChangement(kubectl, ESSAI);
    expect(mesures.valeurs).toEqual({ initiale: '30', changee: '45', retour: '30' });
    expect(mesures.etatApresChangement).not.toBe(mesures.etatInitial);
    expect(mesures.etatApresRetour).toBe(mesures.etatInitial);
    expect(mesures.noeuds).toBe(3);
    expect(mesures.noeudsPrets).toBe(3);
    expect(mesures.versionsPreprod).toBe(mesures.versionsProduction);
    expect(mesures.versionsProduction).toBe(empreinteVersions(versionsProduction(LOCK, REFERENCE)));
  }, 600_000);

  it('TST-39 : un retour arrière FAUTIF (paramètre resté à 31) est détecté par la mesure et la base refuse la preuve', async () => {
    const fautif = essayerChangement(kubectl, {
      ...ESSAI,
      retourArriere: REFERENCE.replace("value: '30'", "value: '31'"),
    });
    expect(fautif.valeurs).toEqual({ initiale: '30', changee: '45', retour: '31' });
    expect(fautif.etatApresRetour).not.toBe(fautif.etatInitial);
    const id = await changementPret(empreinteChangement(CHANGEMENT), 'essai');
    expect(await code(transaction(b.pool, (c) => enregistrerPassagePreproduction(c, ctx(AGENT), id, fautif)))).toBe(
      'CHANGE_ROLLBACK_NOT_IDENTICAL',
    );
    // Rétablit la référence dans la grappe pour la suite.
    kubectl(['apply', '-f', '-'], REFERENCE);
  }, 600_000);

  it('EXP-06 : la preuve mesurée ouvre la porte ; refus d’accès à la production sans preuve, auto-approbation refusée, refus pendant le gel', async () => {
    const empreinte = empreinteChangement(CHANGEMENT);
    // 1. Sans preuve : ni approbation ni production.
    const sansPreuve = await changementPret(empreinteChangement(`${CHANGEMENT}# autre`), 'essai');
    expect(
      await code(transaction(b.pool, (c) => approuverChangement(c, ctx(ALICE), sansPreuve, approbateur(b, ALICE)))),
    ).toBe('CHANGE_TRANSITION_FORBIDDEN');
    expect(await code(transaction(b.pool, (c) => declencherChangement(c, ctx(BOB), sansPreuve)))).toBe(
      'CHANGE_PREPRODUCTION_REQUIRED',
    );
    expect(
      (await b.pool.query<{ etat: string }>('SELECT etat FROM changements WHERE id = $1', [sansPreuve])).rows[0]?.etat,
    ).toBe('ESSAI_PREPROD');

    // 2. Avec la preuve mesurée liée à l'empreinte du changement.
    const id = await changementPret(empreinte, 'preprod');
    expect(
      (await b.pool.query<{ etat: string }>('SELECT etat FROM changements WHERE id = $1', [id])).rows[0]?.etat,
    ).toBe('PREPROD_REUSSIE');
    const preuve = await b.pool.query<{
      empreinte_changement: string;
      etat_initial: string;
      etat_apres_retour: string;
      grappe: string;
    }>(
      'SELECT empreinte_changement, etat_initial, etat_apres_retour, grappe FROM preuves_preproduction WHERE changement_id = $1',
      [id],
    );
    expect(preuve.rows[0]).toEqual({
      empreinte_changement: empreinte,
      etat_initial: mesures.etatInitial,
      etat_apres_retour: mesures.etatInitial,
      grappe: GRAPPE,
    });

    // 3. Auto-approbation refusée ; approbation par une autre personne ; un agent ne déclenche pas.
    expect(
      await code(transaction(b.pool, (c) => approuverChangement(c, ctx(DEMANDEUR), id, approbateur(b, DEMANDEUR)))),
    ).toBe('CHANGE_SELF_APPROVAL');
    expect(await code(transaction(b.pool, (c) => approuverChangement(c, ctx(AGENT), id, approbateur(b, AGENT))))).toBe(
      'CHANGE_APPROVER_NOT_HUMAN',
    );
    expect(
      await transaction(b.pool, (c) => approuverChangement(c, ctx(ALICE), id, approbateur(b, ALICE))),
    ).toMatchObject({
      etat: 'APPROUVEE',
    });
    expect(await code(transaction(b.pool, (c) => declencherChangement(c, ctx(AGENT), id)))).toBe(
      'CHANGE_TRIGGER_NOT_HUMAN',
    );

    // 4. Gel déclaré : le changement non urgent est refusé, la preuve et l'approbation n'y font rien.
    const maintenant = Date.now();
    await transaction(b.pool, (c) =>
      declarerGel(
        c,
        ctx(ALICE),
        { debut: new Date(maintenant - 60_000), fin: new Date(maintenant + 86_400_000) },
        'gel de fin d’année',
      ),
    );
    expect(await code(transaction(b.pool, (c) => declencherChangement(c, ctx(BOB), id)))).toBe('CHANGE_FREEZE');
    expect(
      (await b.pool.query<{ etat: string }>('SELECT etat FROM changements WHERE id = $1', [id])).rows[0]?.etat,
    ).toBe('APPROUVEE');
    expect(await verifierJournalChangements(b.pool)).toBeNull();
  });

  it('EXP-06 : hors gel, le même changement prouvé et approuvé est déclenché par un humain (enregistrement seulement, rien n’est appliqué)', async () => {
    // Base séparée : le gel du test précédent est définitif dans la sienne.
    const libre = await baseDeTest();
    await provisionnerApprobateurs(libre);
    try {
      const empreinte = empreinteChangement(CHANGEMENT);
      const id = await transaction(libre.pool, (c) =>
        demanderChangement(c, ctx(DEMANDEUR), {
          titre: 'Délai de l’application d’exemple',
          description: 'Passe DELAI_S de 30 à 45.',
          cible: 'parametre',
          empreinte,
        }),
      );
      const m = Date.now();
      await transaction(libre.pool, (c) =>
        evaluerChangement(c, ctx(DEMANDEUR), id, {
          risque: 'faible',
          evaluation: 'Paramètre sans état.',
          planRetourArriere: 'Réappliquer la référence puis constater l’état initial.',
          fenetre: { debut: new Date(m - HEURE), fin: new Date(m + HEURE) },
        }),
      );
      await transaction(libre.pool, (c) => ouvrirEssaiPreproduction(c, ctx(AGENT), id));
      await transaction(libre.pool, (c) => enregistrerPassagePreproduction(c, ctx(AGENT), id, mesures));
      await transaction(libre.pool, (c) => approuverChangement(c, ctx(ALICE), id, approbateur(libre, ALICE)));
      expect(await transaction(libre.pool, (c) => declencherChangement(c, ctx(BOB), id))).toBe('EN_PRODUCTION');
      expect(await verifierJournalChangements(libre.pool)).toBeNull();
    } finally {
      await libre.fermer();
    }
  });
});
