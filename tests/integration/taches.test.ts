/**
 * T1-08 — API-04 : exécution des tâches selon la machine du contrat (reprises bornées, compensation, alerte
 * humaine) ; erreurs métier à code stable du domaine des organisations ; garde de sortie (E-14) sur les
 * adresses littérales.
 */
import { randomBytes } from 'node:crypto';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ErreurMetier } from '../../apps/api/src/domaine/erreurs.js';
import { changerEtatOrganisation, creerOrganisation, type Contexte } from '../../apps/api/src/domaine/organisations.js';
import {
  creerTache,
  executerSuivante,
  lireTache,
  REPRISES_MAX,
  transitionner,
  type Executant,
} from '../../apps/api/src/domaine/taches.js';
import { transaction } from '../../apps/api/src/donnees/base.js';
import { entetesDebit } from '../../apps/api/src/http/debit.js';
import { adresseAdmise, politiqueSortie, verifierCible } from '../../apps/api/src/http/sortie.js';
import { baseDeTest } from './base.js';

let pool: pg.Pool;
let fermer: () => Promise<void>;
let org: string;
beforeAll(async () => {
  ({ pool, fermer } = await baseDeTest());
  org = await transaction(pool, (c) => creerOrganisation(c, ctx(), 'taches-org', 'taches-org'));
}, 120_000);
afterAll(async () => fermer(), 60_000);

const ctx = (): Contexte => ({ auteur: 'essai:taches', correlation: randomBytes(16).toString('hex') });
const tache = (type: string): Promise<string> =>
  transaction(pool, (c) => creerTache(c, ctx(), { organisationId: org, type, parametres: { n: 1 } }));
const etats = async (id: string): Promise<string[]> =>
  (
    await pool.query<{ t: string }>(
      "SELECT type AS t FROM evenements_sortants WHERE agregat_type = 'tache' AND agregat_id = $1 ORDER BY sequence",
      [id],
    )
  ).rows.map((r) => r.t);

describe('API-04 — exécution des tâches (machine contracts/machines/tache.json)', () => {
  it('API-04 : panne passagère — reprise de l’étape, puis réussite ; chaque transition a son événement', async () => {
    const id = await tache('essai.passager');
    let appels = 0;
    const ex: Executant = {
      executer: async () => {
        appels++;
        if (appels < 3) throw new Error('panne passagère');
      },
    };
    expect(await executerSuivante(pool, { 'essai.passager': ex })).toBe(id);
    expect(appels).toBe(3);
    const t = await lireTache(pool, id, org);
    expect(t).toMatchObject({ etat: 'REUSSIE', tentatives: 2, erreurCode: 'INTERNAL' });
    expect(await etats(id)).toEqual([
      'tache.en_file',
      'tache.en_cours',
      'tache.en_cours',
      'tache.en_cours',
      'tache.reussie',
    ]);
  });

  it('API-04 : reprises épuisées — compensation puis COMPENSEE ; l’effet partiel est défait', async () => {
    const id = await tache('essai.epuise');
    let compense = 0;
    const ex: Executant = {
      executer: async () => {
        throw new Error('toujours en panne');
      },
      compenser: async () => {
        compense++;
      },
    };
    await executerSuivante(pool, { 'essai.epuise': ex });
    expect(await lireTache(pool, id, org)).toMatchObject({ etat: 'COMPENSEE', tentatives: REPRISES_MAX });
    expect(compense).toBe(1);
  });

  it('API-04 : une erreur métier (4xx) n’est pas reprise — compensation immédiate, code conservé', async () => {
    const id = await tache('essai.metier');
    let appels = 0;
    await executerSuivante(pool, {
      'essai.metier': {
        executer: async () => {
          appels++;
          throw new ErreurMetier('DOMAIN_TAKEN', 409, 'nom déjà pris');
        },
      },
    });
    expect(appels).toBe(1);
    expect(await lireTache(pool, id, org)).toMatchObject({
      etat: 'COMPENSEE',
      tentatives: 0,
      erreurCode: 'DOMAIN_TAKEN',
    });
  });

  it('API-04 : compensation en échec — ECHOUEE avec alerte humaine dans l’audit', async () => {
    const id = await tache('essai.alerte');
    await executerSuivante(pool, {
      'essai.alerte': {
        executer: async () => {
          throw new ErreurMetier('QUOTA_EXCEEDED', 422, 'quota');
        },
        compenser: async () => {
          throw new Error('compensation impossible');
        },
      },
    });
    expect((await lireTache(pool, id, org)).etat).toBe('ECHOUEE');
    const a = await pool.query("SELECT 1 FROM journal_audit WHERE action = 'tache.alerte_humaine' AND ressource = $1", [
      `tache/${id}`,
    ]);
    expect(a.rowCount).toBe(1);
  });

  it('API-04 : type sans exécutant — ECHOUEE ou COMPENSEE sans boucle ; file vide — rien', async () => {
    const id = await tache('essai.orphelin');
    await executerSuivante(pool, {});
    expect(['COMPENSEE', 'ECHOUEE']).toContain((await lireTache(pool, id, org)).etat);
    expect(await executerSuivante(pool, {})).toBeUndefined();
  });

  it('API-04 : transitions hors machine refusées (409), tâche inconnue 404, garde de reprise respectée', async () => {
    const id = await tache('essai.machine');
    await expect(transaction(pool, (c) => transitionner(c, ctx(), id, 'reussir'))).rejects.toMatchObject({
      code: 'TRANSITION_FORBIDDEN',
      statut: 409,
    });
    await expect(transaction(pool, (c) => transitionner(c, ctx(), id, 'inexistant'))).rejects.toMatchObject({
      code: 'TRANSITION_FORBIDDEN',
    });
    await transaction(pool, (c) => transitionner(c, ctx(), id, 'demarrer'));
    for (let i = 0; i < REPRISES_MAX; i++)
      await transaction(pool, (c) => transitionner(c, ctx(), id, 'reprendre_etape', 'X_ERR'));
    await expect(transaction(pool, (c) => transitionner(c, ctx(), id, 'reprendre_etape'))).rejects.toThrow(
      'plus de reprise possible',
    );
    await expect(
      transaction(pool, (c) => transitionner(c, ctx(), '0190a0b0-0000-7000-8000-000000000001', 'demarrer')),
    ).rejects.toMatchObject({ code: 'JOB_NOT_FOUND', statut: 404 });
    await expect(lireTache(pool, '0190a0b0-0000-7000-8000-000000000001', org)).rejects.toMatchObject({
      code: 'JOB_NOT_FOUND',
    });
    // L'annulation n'est permise qu'en file.
    const autre = await tache('essai.annulation');
    expect(await transaction(pool, (c) => transitionner(c, ctx(), autre, 'annuler'))).toBe('ANNULEE');
  });
});

describe('API-02 — erreurs métier à code stable (organisations)', () => {
  it('API-02 : identifiant déjà pris 409, organisation inconnue 404, transition interdite 409', async () => {
    await expect(transaction(pool, (c) => creerOrganisation(c, ctx(), 'taches-org', 'doublon'))).rejects.toMatchObject({
      code: 'ORGANIZATION_IDENTIFIER_TAKEN',
      statut: 409,
    });
    await expect(
      transaction(pool, (c) => changerEtatOrganisation(c, ctx(), '0190a0b0-0000-7000-8000-000000000001', 'SUSPENDUE')),
    ).rejects.toMatchObject({
      code: 'ORGANIZATION_NOT_FOUND',
      statut: 404,
    });
    const id = await transaction(pool, (c) =>
      creerOrganisation(c, { ...ctx(), adresse: '192.0.2.10' }, 'taches-fin', 'taches-fin'),
    );
    await transaction(pool, (c) => changerEtatOrganisation(c, { ...ctx(), adresse: '192.0.2.10' }, id, 'SUPPRIMEE'));
    await expect(transaction(pool, (c) => changerEtatOrganisation(c, ctx(), id, 'ACTIVE'))).rejects.toMatchObject({
      code: 'ORGANIZATION_NOT_FOUND',
    });
    const susp = await transaction(pool, (c) => creerOrganisation(c, ctx(), 'taches-susp', 'taches-susp'));
    await transaction(pool, (c) => changerEtatOrganisation(c, ctx(), susp, 'SUSPENDUE'));
    await expect(transaction(pool, (c) => changerEtatOrganisation(c, ctx(), susp, 'SUSPENDUE'))).rejects.toMatchObject({
      code: 'TRANSITION_FORBIDDEN',
      statut: 409,
    });
    const a = await pool.query<{ adresse: string }>(
      "SELECT host(adresse) AS adresse FROM journal_audit WHERE ressource = $1 AND action = 'organisation.supprimee'",
      [`organisation/${id}`],
    );
    expect(a.rows[0]?.adresse).toBe('192.0.2.10');
  });
});

describe('E-14 — garde de sortie, adresses littérales et configuration', () => {
  const p = politiqueSortie(['10.42.0.0/16', 'fd12:3456::/32']);
  it('E-14 : plages réservées, internes et projections IPv4 refusées ; adresses publiques admises', () => {
    for (const a of [
      '127.0.0.1',
      '10.0.0.1',
      '100.64.1.1',
      '169.254.169.254',
      '172.20.0.1',
      '192.168.1.1',
      '198.18.0.1',
      '224.0.0.1',
      '255.255.255.255',
      '::1',
      '::',
      '::ffff:127.0.0.1',
      '::ffff:7f00:1',
      '0:0:0:0:0:ffff:a00:1',
      '::ffff:10.0.0.1',
      '64:ff9b::808:808',
      '2002:c000:0204::1',
      '2001:db8::1',
      'fe80::1',
      'fc00::1',
      'ff02::1',
      'fd12:3456::1',
      'pas-une-ip',
    ])
      expect(adresseAdmise(a, p), a).toBe(false);
    for (const a of [
      '8.8.8.8',
      '1.1.1.1',
      '2a00:1450:4007:80e::200e',
      '93.184.215.14',
      '::ffff:8.8.8.8',
      '::ffff:808:808',
    ])
      expect(adresseAdmise(a, p), a).toBe(true);
  });

  it('E-14 : adresses littérales en URL — publique admise sans résolution, interne refusée ; nom à point final refusé', async () => {
    await expect(verifierCible('https://8.8.8.8/x', p)).resolves.toMatchObject({ adresse: '8.8.8.8', port: 443 });
    await expect(verifierCible('https://[2a00:1450:4007:80e::200e]:8443/x', p)).resolves.toMatchObject({ port: 8443 });
    await expect(verifierCible('https://10.42.1.1/x', p)).rejects.toMatchObject({
      code: 'EGRESS_ADDRESS_REFUSED',
      definitive: true,
    });
    await expect(verifierCible('https://exemple.bni./x', p)).rejects.toMatchObject({ code: 'EGRESS_URL_REFUSED' });
    await expect(verifierCible('pas une url', p)).rejects.toMatchObject({ code: 'EGRESS_URL_REFUSED' });
    await expect(verifierCible('https://vide.essai/x', p, () => Promise.resolve([]))).rejects.toMatchObject({
      code: 'EGRESS_RESOLUTION_FAILED',
      definitive: false,
    });
  });

  it('E-14 : une plage interne mal écrite arrête la configuration', () => {
    for (const mauvaise of ['10.0.0.0', '10.0.0.0/33', 'fd00::/129', 'exemple/8'])
      expect(() => politiqueSortie([mauvaise]), mauvaise).toThrow('plage interne invalide');
  });

  it('API-05 : en-têtes de débit — Retry-After seulement en cas de refus, jamais nul', () => {
    const pol = { nom: 'lecture', capacite: 100, parSeconde: 20 };
    expect(entetesDebit(pol, { permis: true, restant: 99, attenteMs: 0, degrade: false })).toEqual({
      'RateLimit-Policy': '"lecture";q=100;w=5',
      RateLimit: '"lecture";r=99;t=0',
    });
    expect(entetesDebit(pol, { permis: false, restant: 0, attenteMs: 40, degrade: false })['Retry-After']).toBe('1');
  });
});
