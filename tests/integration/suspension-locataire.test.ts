/**
 * T2-15 — ADM-08 : suspension d'un locataire SANS DESTRUCTION, sur la VRAIE base (migrations 0027, 0029, 0037).
 * Les effets sur la grappe (instances arrêtées, données intactes) sont jugés par tests/grappe/locataire-suspension.test.ts ;
 * ici, le registre : états, état d'avant consigné, rien de supprimé, page d'information pilotée par le registre.
 */
import { randomBytes } from 'node:crypto';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  changerEtatApplication,
  demanderAction,
  demanderCreation,
  demanderMiseAJour,
  type Moteur,
} from '../../apps/api/src/domaine/applications.js';
import {
  demarrerSuspensions,
  tourSuspensions,
  VERROU_SUSPENSIONS,
} from '../../apps/api/src/domaine/consommation-fond.js';
import type { ObjetKube, PorteEspaces } from '../../apps/api/src/domaine/deploiement.js';
import { changerEtatOrganisation, creerOrganisation, type Contexte } from '../../apps/api/src/domaine/organisations.js';
import {
  genererConfiguration,
  lireRegistrePasserelle,
  PAGE_SUSPENSION,
} from '../../apps/api/src/domaine/passerelles.js';
import {
  ETATS_SUSPENDABLES,
  reactiverApplications,
  reconcilierSuspensions,
  suspendreApplications,
} from '../../apps/api/src/domaine/suspension-locataire.js';
import { creerTache, executerSuivante } from '../../apps/api/src/domaine/taches.js';
import { transaction } from '../../apps/api/src/donnees/base.js';
import { enregistrerEvenement } from '../../apps/api/src/donnees/evenements.js';
import { executantsOrganisation } from '../../apps/api/src/http/serveur.js';
import type { Manifeste } from '../../contracts/src/manifeste.js';
import { INSTANCES_PAR_CLASSE } from '../../contracts/src/reservation.js';
import { baseDeTest } from './base.js';

let pool: pg.Pool;
let fermer: () => Promise<void>;
let extension = '';
const REG = 'registre-c3.interne:5000';
const ctx = (): Contexte => ({ auteur: 'essai:t215', correlation: randomBytes(8).toString('hex') });
const sfx = (): string => randomBytes(3).toString('hex');

beforeAll(async () => {
  ({ pool, fermer } = await baseDeTest());
  extension = `c3x${sfx()}`;
  await transaction(pool, async (c) => {
    const ident = `essai-${sfx()}`;
    const u = await c.query<{ id: string }>(
      "INSERT INTO utilisateurs (sujet_oidc, realm) VALUES ($1, 'plateforme') RETURNING id",
      [ident],
    );
    const uid = u.rows[0]?.id ?? '';
    await enregistrerEvenement(c, {
      agregatType: 'utilisateur',
      agregatId: uid,
      version: 1,
      type: 'utilisateur.cree',
      donnees: {},
      correlation: ident,
    });
    const e = await c.query<{ id: string }>('INSERT INTO extensions (nom, cree_par) VALUES ($1, $2) RETURNING id', [
      extension,
      uid,
    ]);
    await enregistrerEvenement(c, {
      agregatType: 'extension',
      agregatId: e.rows[0]?.id ?? '',
      version: 1,
      type: 'extension.creee',
      donnees: {},
      correlation: ident,
    });
  });
}, 120_000);
afterAll(async () => {
  await fermer();
});

// APP-03 : l'organisation du manifeste et le premier segment du dépôt sont l'identifiant de l'organisation.
const manifeste = (nom: string, ident: string): Manifeste =>
  ({
    apiVersion: 'souverain/v1',
    kind: 'Application',
    metadata: { name: nom, organization: ident },
    spec: {
      domain: `${nom}.${extension}`,
      template: 'web',
      class: 'bronze',
      region: 'mere',
      source: { image: `${REG}/${ident}/app@sha256:${'a'.repeat(64)}` },
      port: 8080,
      resources: { limits: { cpu: '100m', memory: '64Mi' } },
      health: { readiness: '/ok', liveness: '/ok' },
      subdomains: ['www'],
    },
  }) as unknown as Manifeste;
const quotas = { memoireOctets: 2 ** 40, processeurMillicoeurs: 10 ** 6, disqueOctets: 2 ** 50 };

/** Une organisation ; une application par état demandé, amenée à cet état par la machine (jamais par SQL direct). */
async function locataire(etats: string[]): Promise<{ org: string; apps: { id: string; nom: string; etat: string }[] }> {
  const ident = `org-c3-${sfx()}`;
  const org = await transaction(pool, (c) => creerOrganisation(c, ctx(), ident, 'org c3'));
  const apps: { id: string; nom: string; etat: string }[] = [];
  for (const etat of etats) {
    const nom = `c3a${sfx()}`;
    const id = await transaction(pool, async (c) => {
      const d = await demanderCreation(c, ctx(), { quotas, registreInterne: REG }, org, manifeste(nom, ident));
      await changerEtatApplication(c, ctx(), d.applicationId, 'terminer');
      await c.query(
        `INSERT INTO routes_application (application_id, nom_complet, espace, service, port, actif)
         SELECT id, domaine, 't-' || identifiant_technique, 'app', 8080, true FROM applications WHERE id = $1`,
        [d.applicationId],
      );
      for (const ev of etat === 'EN_SERVICE'
        ? []
        : etat === 'DEGRADEE'
          ? ['degrader']
          : etat === 'ARRETEE'
            ? ['arreter']
            : ['desactiver'])
        await changerEtatApplication(c, ctx(), d.applicationId, ev);
      return d.applicationId;
    });
    apps.push({ id, nom, etat });
  }
  return { org, apps };
}
const etatApp = async (id: string): Promise<string> =>
  (await pool.query<{ etat: string }>('SELECT etat FROM applications WHERE id = $1', [id])).rows[0]?.etat ?? '';
const etatOrg = async (id: string): Promise<string> =>
  (await pool.query<{ etat: string }>('SELECT etat FROM organisations WHERE id = $1', [id])).rows[0]?.etat ?? '';
const suspendre = (org: string, motif?: string): Promise<void> =>
  transaction(pool, async (c) => {
    await changerEtatOrganisation(c, ctx(), org, 'SUSPENDUE');
    await suspendreApplications(c, ctx(), org, motif);
  });
const reactiver = (org: string): Promise<void> =>
  transaction(pool, async (c) => {
    await changerEtatOrganisation(c, ctx(), org, 'ACTIVE');
    await reactiverApplications(c, ctx(), org);
  });
/** Empreinte de tout ce que la suspension ne doit pas toucher. */
async function inventaire(org: string): Promise<unknown> {
  const q = async (sql: string): Promise<unknown[]> => (await pool.query<Record<string, unknown>>(sql, [org])).rows;
  return {
    deploiements: await q(
      'SELECT d.numero, d.image, d.etat FROM deploiements d JOIN applications a ON a.id = d.application_id WHERE a.organisation_id = $1 ORDER BY a.id, d.numero',
    ),
    routes: await q(
      'SELECT r.nom_complet, r.espace, r.port, r.actif FROM routes_application r JOIN applications a ON a.id = r.application_id WHERE a.organisation_id = $1 ORDER BY 1',
    ),
    noms: await q(
      'SELECT n.etiquette, n.etat FROM noms n JOIN applications a ON a.nom_id = n.id WHERE a.organisation_id = $1 ORDER BY 1',
    ),
    manifestes: await q('SELECT manifeste FROM applications WHERE organisation_id = $1 ORDER BY id'),
  };
}

describe('ADM-08 — suspension sans destruction', () => {
  it('ADM-08 : suspendre met le locataire et ses applications à SUSPENDUE, consigne l’état d’avant, et ne supprime rien', async () => {
    const { org, apps } = await locataire(['EN_SERVICE', 'ARRETEE', 'DESACTIVEE', 'DEGRADEE']);
    const avant = await inventaire(org);
    await suspendre(org, 'impayé');
    expect(await etatOrg(org)).toBe('SUSPENDUE');
    for (const a of apps) expect(await etatApp(a.id), a.nom).toBe('SUSPENDUE');
    const consigne = await pool.query<{ application_id: string; etat_avant: string }>(
      `SELECT sa.application_id, sa.etat_avant FROM suspensions_application sa
         JOIN suspensions_locataire s ON s.id = sa.suspension_id WHERE s.organisation_id = $1`,
      [org],
    );
    expect(Object.fromEntries(consigne.rows.map((l) => [l.application_id, l.etat_avant]))).toEqual(
      Object.fromEntries(apps.map((a) => [a.id, a.etat])),
    );
    // Rien n'est détruit : versions déployées, routes (toujours actives : la passerelle sert la page), noms, manifestes.
    expect(await inventaire(org)).toEqual(avant);
  });

  it('ADM-08 : réactiver rétablit EXACTEMENT l’état d’avant de chaque application, et la suspension est close', async () => {
    const { org, apps } = await locataire(['EN_SERVICE', 'ARRETEE', 'DESACTIVEE', 'DEGRADEE']);
    const avant = await inventaire(org);
    await suspendre(org);
    await reactiver(org);
    expect(await etatOrg(org)).toBe('ACTIVE');
    for (const a of apps) expect(await etatApp(a.id), `${a.nom} (${a.etat})`).toBe(a.etat);
    expect(await inventaire(org)).toEqual(avant);
    const s = await pool.query(
      'SELECT 1 FROM suspensions_locataire WHERE organisation_id = $1 AND reactivee_le IS NULL',
      [org],
    );
    expect(s.rowCount).toBe(0);
    // Une seconde suspension est possible, avec sa propre ligne.
    await suspendre(org);
    expect((await pool.query('SELECT 1 FROM suspensions_locataire WHERE organisation_id = $1', [org])).rowCount).toBe(
      2,
    );
  });

  it('ADM-08 : un locataire suspendu ne crée rien ; une suspension ou une réactivation répétée est refusée (409)', async () => {
    const { org } = await locataire(['EN_SERVICE']);
    await suspendre(org);
    await expect(
      transaction(pool, (c) =>
        demanderCreation(c, ctx(), { quotas, registreInterne: REG }, org, manifeste(`c3b${sfx()}`, 'org-x')),
      ),
    ).rejects.toMatchObject({ code: 'ORGANIZATION_SUSPENDED' });
    await expect(transaction(pool, (c) => changerEtatOrganisation(c, ctx(), org, 'SUSPENDUE'))).rejects.toMatchObject({
      code: 'TRANSITION_FORBIDDEN',
    });
    await reactiver(org);
    await expect(transaction(pool, (c) => changerEtatOrganisation(c, ctx(), org, 'ACTIVE'))).rejects.toMatchObject({
      code: 'TRANSITION_FORBIDDEN',
    });
  });

  it('ADM-08 : les actions d’une application suspendue sont refusées, sauf la suppression qui suit APP-02 (nom saisi)', async () => {
    const { org, apps } = await locataire(['EN_SERVICE']);
    const a = apps[0];
    if (a === undefined) throw new Error('application absente');
    await suspendre(org);
    for (const action of ['arreter', 'demarrer', 'redemarrer', 'activer', 'desactiver'] as const)
      await expect(
        transaction(pool, (c) => demanderAction(c, ctx(), a.id, action)),
        action,
      ).rejects.toMatchObject({
        code: 'TRANSITION_FORBIDDEN',
      });
    await expect(
      transaction(pool, (c) => demanderAction(c, ctx(), a.id, 'supprimer', 'mauvais-nom')),
    ).rejects.toMatchObject({
      code: 'NAME_CONFIRMATION_REQUIRED',
    });
    const t = await transaction(pool, (c) => demanderAction(c, ctx(), a.id, 'supprimer', a.nom));
    expect(t.tacheId).toBeTruthy();
  });

  it('ADM-08 et APP-02 : l’organisation ne peut être supprimée tant qu’une application n’a pas suivi sa propre suppression', async () => {
    const { org } = await locataire(['EN_SERVICE']);
    await suspendre(org);
    await expect(transaction(pool, (c) => changerEtatOrganisation(c, ctx(), org, 'SUPPRIMEE'))).rejects.toMatchObject({
      code: 'ORGANIZATION_HAS_APPLICATIONS',
    });
    expect(await etatOrg(org)).toBe('SUSPENDUE');
    // Sans application, la suppression logique passe (SUSPENDUE → SUPPRIMEE).
    const vide = await transaction(pool, (c) => creerOrganisation(c, ctx(), `org-c3-${sfx()}`, 'vide'));
    await transaction(pool, (c) => changerEtatOrganisation(c, ctx(), vide, 'SUSPENDUE'));
    await transaction(pool, (c) => changerEtatOrganisation(c, ctx(), vide, 'SUPPRIMEE'));
    expect(await etatOrg(vide)).toBe('SUPPRIMEE');
  });

  it('ADM-08 : la tâche 202 « organisation.suspendre » suspend les applications dans la même transaction, « reactiver » les rétablit', async () => {
    const { org, apps } = await locataire(['EN_SERVICE', 'ARRETEE']);
    const x = ctx();
    // La file contient aussi les tâches de création des applications d'essai : un exécutant neutre les écarte.
    const executants = { ...executantsOrganisation, 'application.creer': { executer: () => Promise.resolve() } };
    const jouer = async (type: string): Promise<void> => {
      const id = await transaction(pool, (c) =>
        creerTache(c, x, { organisationId: null, type, ressourceId: org, parametres: { motif: 'essai' } }),
      );
      const etat = async (): Promise<string> =>
        (await pool.query<{ etat: string }>('SELECT etat FROM taches WHERE id = $1', [id])).rows[0]?.etat ?? '';
      while ((await etat()) === 'EN_FILE') await executerSuivante(pool, executants);
      expect(await etat()).toBe('REUSSIE');
    };
    await jouer('organisation.suspendre');
    expect(await etatOrg(org)).toBe('SUSPENDUE');
    for (const a of apps) expect(await etatApp(a.id)).toBe('SUSPENDUE');
    const m = await pool.query<{ motif: string }>(
      'SELECT motif FROM suspensions_locataire WHERE organisation_id = $1',
      [org],
    );
    expect(m.rows[0]?.motif).toBe('essai');
    await jouer('organisation.reactiver');
    expect(await etatOrg(org)).toBe('ACTIVE');
    for (const a of apps) expect(await etatApp(a.id)).toBe(a.etat);
  });

  it('ADM-08 : la suspension est atomique — une panne avant validation n’écrit ni état d’organisation, ni état d’application, ni suspension', async () => {
    const { org, apps } = await locataire(['EN_SERVICE', 'EN_SERVICE']);
    await expect(
      transaction(pool, async (c) => {
        await changerEtatOrganisation(c, ctx(), org, 'SUSPENDUE');
        await suspendreApplications(c, ctx(), org);
        throw new Error('panne avant validation');
      }),
    ).rejects.toThrow(/panne/);
    expect(await etatOrg(org)).toBe('ACTIVE');
    for (const a of apps) expect(await etatApp(a.id)).toBe('EN_SERVICE');
    expect((await pool.query('SELECT 1 FROM suspensions_locataire WHERE organisation_id = $1', [org])).rowCount).toBe(
      0,
    );
  });

  it('ADM-08 : la page d’information est pilotée par le REGISTRE — suspendue : page ; réactivée : route d’origine', async () => {
    const { org, apps } = await locataire(['EN_SERVICE']);
    const nom =
      (await pool.query<{ domaine: string }>('SELECT domaine FROM applications WHERE id = $1', [apps[0]?.id])).rows[0]
        ?.domaine ?? '';
    const region = `r${sfx()}`;
    await pool.query("INSERT INTO routes_passerelle (nom, region, amont) VALUES ($1, $2, '10.42.0.7:8080')", [
      nom,
      region,
    ]);
    const opt = {
      maintenant: new Date(),
      socketAdmin: '/run/passerelle/admin.sock',
      dossierJournal: '/var/log/passerelle',
      dossierDonnees: '/data',
      certificatsInternes: true,
    };
    const config = async (): Promise<string> => {
      const r = await lireRegistrePasserelle(pool, region);
      return genererConfiguration(r.routes, r.derogations, opt).caddyfile;
    };
    const avant = await config();
    expect(avant).toContain('reverse_proxy 10.42.0.7:8080');
    await suspendre(org);
    const pendant = await config();
    expect(pendant).toContain(PAGE_SUSPENSION);
    expect(pendant).not.toContain('reverse_proxy');
    await reactiver(org);
    expect(await config()).toBe(avant);
  });
});

/** Porte de grappe d'essai : enregistre les appels ; le déploiement est « prêt » dès qu'il est appliqué. */
function grappeEnregistreuse(): { porte: PorteEspaces; appels: string[]; replicas: Map<string, number> } {
  const appels: string[] = [];
  const replicas = new Map<string, number>();
  const images = new Map<string, string>();
  const porte: PorteEspaces = {
    appliquer: (objets: readonly ObjetKube[]) => {
      for (const o of objets) {
        appels.push(`appliquer ${o.kind}/${o.metadata.name}`);
        if (o.kind === 'Deployment') {
          const spec = o['spec'] as { replicas: number; template: { spec: { containers: { image: string }[] } } };
          replicas.set(o.metadata.namespace ?? '', spec.replicas);
          images.set(o.metadata.namespace ?? '', spec.template.spec.containers[0]?.image ?? '');
        }
      }
      return Promise.resolve();
    },
    adresseService: () => Promise.resolve('10.0.0.1'),
    supprimer: (k, e, n) => {
      appels.push(`supprimer ${k}/${e}/${n}`);
      return Promise.resolve();
    },
    supprimerEspace: (n) => {
      appels.push(`supprimerEspace ${n}`);
      return Promise.resolve();
    },
    espaceExiste: () => Promise.resolve(true),
    etatDeploiement: (espace) => {
      const n = replicas.get(espace) ?? 0;
      return Promise.resolve({
        generation: 1,
        generationObservee: 1,
        souhaitees: n,
        presentes: n,
        misesAJour: n,
        disponibles: n,
        delaiDepasse: false,
        image: images.get(espace) ?? '',
      });
    },
  };
  return { porte, appels, replicas };
}

describe('ADM-08 — convergence de la grappe vers le registre', () => {
  it('ADM-08 : arrêt = réplicas à 0 SANS suppression ; remise en service seulement pour ce qui tournait ; rejouable', async () => {
    const { org, apps } = await locataire(['EN_SERVICE', 'ARRETEE']);
    const g = grappeEnregistreuse();
    const m = {
      pool,
      grappe: g.porte,
      registreInterne: REG,
      options: { bancSansGvisor: true },
      delaiPretMs: 2000,
    } satisfies Pick<Moteur, 'pool' | 'grappe' | 'registreInterne' | 'options' | 'delaiPretMs'>;
    await suspendre(org);
    const b1 = await reconcilierSuspensions(m, ctx(), org);
    expect(b1).toMatchObject({ arretees: 2, redemarrees: 0 });
    expect([...g.replicas.values()]).toEqual([0, 0]);
    // La suspension ne détruit rien : aucun appel de suppression, ni de ressource ni d'espace (volumes, bases).
    expect(g.appels.filter((a) => a.startsWith('supprimer'))).toEqual([]);
    // Rejouer ne refait rien (INV-07).
    expect(await reconcilierSuspensions(m, ctx(), org)).toMatchObject({ arretees: 0, redemarrees: 0 });
    await reactiver(org);
    const b2 = await reconcilierSuspensions(m, ctx(), org);
    expect(b2.redemarrees).toBe(2);
    const espaceDe = async (id: string): Promise<string> =>
      `t-${(await pool.query<{ identifiant_technique: string }>('SELECT identifiant_technique FROM applications WHERE id = $1', [id])).rows[0]?.identifiant_technique ?? ''}`;
    expect(g.replicas.get(await espaceDe(apps[0]?.id ?? ''))).toBe(INSTANCES_PAR_CLASSE.bronze); // l'application en service reprend ses instances
    expect(g.replicas.get(await espaceDe(apps[1]?.id ?? ''))).toBe(0); // l'application arrêtée avant reste arrêtée
    expect(g.appels.filter((a) => a.startsWith('supprimer'))).toEqual([]);
  });

  it('ADM-08 : une application devenue suspendable après coup (fin d’une opération) est rattrapée', async () => {
    const { org, apps } = await locataire(['EN_SERVICE']);
    const a = apps[0];
    if (a === undefined) throw new Error('application absente');
    // Mise à jour en cours au moment de la suspension : la machine ne suspend pas MISE_A_JOUR.
    await transaction(pool, (c) => changerEtatApplication(c, ctx(), a.id, 'mettre_a_jour'));
    await suspendre(org);
    expect(await etatApp(a.id)).toBe('MISE_A_JOUR');
    await transaction(pool, (c) => changerEtatApplication(c, ctx(), a.id, 'terminer'));
    const g = grappeEnregistreuse();
    const m = { pool, grappe: g.porte, registreInterne: REG, options: { bancSansGvisor: true }, delaiPretMs: 2000 };
    const b = await reconcilierSuspensions(m, ctx(), org);
    expect(b).toMatchObject({ rattrapees: 1, arretees: 1 });
    expect(await etatApp(a.id)).toBe('SUSPENDUE');
    expect([...g.replicas.values()]).toEqual([0]);
  });

  it('ADM-08 : une panne de la grappe est relevée sans empêcher les autres applications, et reprise au tour suivant', async () => {
    const { org } = await locataire(['EN_SERVICE', 'EN_SERVICE']);
    const g = grappeEnregistreuse();
    let panne = true;
    const porte: PorteEspaces = {
      ...g.porte,
      appliquer: (o) =>
        panne && o[0]?.kind === 'Deployment' && g.appels.length % 2 === 0
          ? Promise.reject(new Error('grappe indisponible'))
          : g.porte.appliquer(o),
    };
    const m = { pool, grappe: porte, registreInterne: REG, options: { bancSansGvisor: true }, delaiPretMs: 2000 };
    await suspendre(org);
    await expect(reconcilierSuspensions(m, ctx(), org)).rejects.toThrow(/non convergée/);
    panne = false;
    const b = await reconcilierSuspensions(m, ctx(), org);
    expect(b.arretees).toBeGreaterThanOrEqual(1);
    expect((await reconcilierSuspensions(m, ctx(), org)).arretees).toBe(0);
    expect([...g.replicas.values()].every((n) => n === 0)).toBe(true);
  });

  it('ADM-08 : une application en MISE_A_JOUR est déjà hors d’accès (page d’information), puis arrêtée dès la fin de l’opération', async () => {
    const { org, apps } = await locataire(['EN_SERVICE']);
    const a = apps[0];
    if (a === undefined) throw new Error('application absente');
    const nom =
      (await pool.query<{ domaine: string }>('SELECT domaine FROM applications WHERE id = $1', [a.id])).rows[0]
        ?.domaine ?? '';
    const region = `r${sfx()}`;
    await pool.query("INSERT INTO routes_passerelle (nom, region, amont) VALUES ($1, $2, '10.42.0.9:8080')", [
      nom,
      region,
    ]);
    const suspendu = async (): Promise<boolean | undefined> =>
      (await lireRegistrePasserelle(pool, region)).routes.find((r) => r.nom === nom)?.suspendu;
    expect(await suspendu()).toBeFalsy();
    await transaction(pool, (c) => changerEtatApplication(c, ctx(), a.id, 'mettre_a_jour'));
    await suspendre(org);
    expect(await etatApp(a.id)).toBe('MISE_A_JOUR');
    // L'accès est coupé AVANT que l'opération s'achève : la page dépend de l'état de l'organisation.
    expect(await suspendu()).toBe(true);
    // L'opération s'achève pendant la suspension : l'application tourne jusqu'au tour suivant, qui l'arrête.
    await transaction(pool, (c) => changerEtatApplication(c, ctx(), a.id, 'terminer'));
    const g = grappeEnregistreuse();
    const m = { pool, grappe: g.porte, registreInterne: REG, options: { bancSansGvisor: true }, delaiPretMs: 2000 };
    expect(await reconcilierSuspensions(m, ctx(), org)).toMatchObject({ rattrapees: 1, arretees: 1 });
    expect([...g.replicas.values()]).toEqual([0]);
    // Après réactivation, rien n'est rattrapé : la suspension est close.
    await reactiver(org);
    expect(await suspendu()).toBeFalsy();
    expect(await reconcilierSuspensions(m, ctx(), org)).toMatchObject({ rattrapees: 0, arretees: 0 });
  });

  it('ADM-08 : PROVISIONNEMENT et ECHEC ne sont pas suspendus ; une application en échec ne peut être reprise tant que le locataire est suspendu', async () => {
    const ident = `org-c3-${sfx()}`;
    const org = await transaction(pool, (c) => creerOrganisation(c, ctx(), ident, 'org c3'));
    const creer = async (echouer: boolean): Promise<string> => {
      const nom = `c3a${sfx()}`;
      return transaction(pool, async (c) => {
        const d = await demanderCreation(c, ctx(), { quotas, registreInterne: REG }, org, manifeste(nom, ident));
        if (echouer) await changerEtatApplication(c, ctx(), d.applicationId, 'echouer');
        return d.applicationId;
      });
    };
    const enCours = await creer(false);
    const enEchec = await creer(true);
    const aSupprimer = await creer(true);
    expect([await etatApp(enCours), await etatApp(enEchec)]).toEqual(['PROVISIONNEMENT', 'ECHEC']);
    await suspendre(org);
    expect([await etatApp(enCours), await etatApp(enEchec)]).toEqual(['PROVISIONNEMENT', 'ECHEC']);
    expect(
      (
        await pool.query(
          'SELECT 1 FROM suspensions_application sa JOIN suspensions_locataire s ON s.id = sa.suspension_id WHERE s.organisation_id = $1',
          [org],
        )
      ).rowCount,
    ).toBe(0);
    // La reprise d’une application en échec remettrait le locataire suspendu en service : refusée.
    await expect(
      transaction(pool, (c) => changerEtatApplication(c, ctx(), enEchec, 'reprendre')),
    ).rejects.toMatchObject({ code: 'ORGANIZATION_SUSPENDED', statut: 403 });
    expect(await etatApp(enEchec)).toBe('ECHEC');
    // La suppression (APP-02, nom saisi) reste permise.
    const nomEchec =
      (await pool.query<{ nom: string }>('SELECT nom FROM applications WHERE id = $1', [aSupprimer])).rows[0]?.nom ??
      '';
    await expect(
      transaction(pool, (c) => demanderAction(c, ctx(), aSupprimer, 'supprimer', nomEchec)),
    ).resolves.toHaveProperty('tacheId');
    // Réactivation : les applications jamais suspendues ne sont pas touchées ; la reprise redevient possible.
    await reactiver(org);
    expect(await etatApp(enCours)).toBe('PROVISIONNEMENT');
    await transaction(pool, (c) => changerEtatApplication(c, ctx(), enEchec, 'reprendre'));
    expect(await etatApp(enEchec)).toBe('PROVISIONNEMENT');
  });

  it('ADM-08 : avant le rattrapage, une application dont l’opération vient de s’achever ne peut être ni redémarrée ni mise à jour dans un locataire suspendu', async () => {
    const { org, apps } = await locataire(['EN_SERVICE']);
    const a = apps[0]?.id ?? '';
    await transaction(pool, (c) => changerEtatApplication(c, ctx(), a, 'mettre_a_jour'));
    await suspendre(org);
    await transaction(pool, (c) => changerEtatApplication(c, ctx(), a, 'terminer'));
    expect(await etatApp(a)).toBe('EN_SERVICE'); // pas encore rattrapée
    const refus = { code: 'ORGANIZATION_SUSPENDED', statut: 403 };
    for (const action of ['redemarrer', 'desactiver', 'arreter'] as const)
      await expect(
        transaction(pool, (c) => demanderAction(c, ctx(), a, action)),
        action,
      ).rejects.toMatchObject(refus);
    await expect(
      transaction(pool, (c) =>
        demanderMiseAJour(c, ctx(), { registreInterne: REG }, a, {
          source: { image: `${REG}/x/app@sha256:${'c'.repeat(64)}` },
        }),
      ),
    ).rejects.toMatchObject(refus);
    expect(await etatApp(a)).toBe('EN_SERVICE');
    // Une fois rattrapée, l'application est SUSPENDUE : la machine refuse (409), la suppression reste affaire d'APP-02.
    const g = grappeEnregistreuse();
    await reconcilierSuspensions(
      { pool, grappe: g.porte, registreInterne: REG, options: { bancSansGvisor: true }, delaiPretMs: 2000 },
      ctx(),
      org,
    );
    await expect(transaction(pool, (c) => demanderAction(c, ctx(), a, 'redemarrer'))).rejects.toMatchObject({
      code: 'TRANSITION_FORBIDDEN',
      statut: 409,
    });
  });

  it('ADM-08 : seuls les états que la machine suspend sont consignés comme « état d’avant »', () => {
    expect([...ETATS_SUSPENDABLES]).toEqual(['EN_SERVICE', 'DEGRADEE', 'ARRETEE', 'DESACTIVEE']);
  });
});

describe('ADM-08 — convergence de fond (tâche démarrée par le point d’entrée)', () => {
  const moteurDe = (g: ReturnType<typeof grappeEnregistreuse>, porte: PorteEspaces = g.porte) => ({
    pool,
    grappe: porte,
    registreInterne: REG,
    options: { bancSansGvisor: true },
    delaiPretMs: 2000,
  });
  /** Réplicas de l'application dans la grappe d'essai (une tâche de fond converge TOUS les locataires suspendus). */
  const replicasDe = async (g: ReturnType<typeof grappeEnregistreuse>, appId: string): Promise<number | undefined> =>
    g.replicas.get(
      `t-${(await pool.query<{ identifiant_technique: string }>('SELECT identifiant_technique FROM applications WHERE id = $1', [appId])).rows[0]?.identifiant_technique ?? ''}`,
    );
  const attendre = async (condition: () => boolean, ms = 15_000): Promise<void> => {
    const fin = Date.now() + ms;
    while (Date.now() < fin) {
      if (condition()) return;
      await new Promise((r) => setTimeout(r, 50));
    }
    throw new Error('délai dépassé');
  };

  it('ADM-08 : un tour de fond arrête les instances d’un locataire suspendu (la suspension seule ne touche pas la grappe)', async () => {
    const { org, apps } = await locataire(['EN_SERVICE']);
    const id = apps[0]?.id ?? '';
    const g = grappeEnregistreuse();
    await suspendre(org);
    expect(await replicasDe(g, id)).toBeUndefined();
    const alertes: string[] = [];
    expect(await tourSuspensions(moteurDe(g), (m) => alertes.push(m))).toBe(true);
    expect(await replicasDe(g, id)).toBe(0);
    expect(alertes).toEqual([]);
  });

  it('ADM-08 : une panne de la grappe est ALERTÉE (jamais masquée) et le tour suivant converge', async () => {
    const { org, apps } = await locataire(['EN_SERVICE']);
    const id = apps[0]?.id ?? '';
    const g = grappeEnregistreuse();
    let panne = true;
    const porte: PorteEspaces = {
      ...g.porte,
      appliquer: (o) => (panne ? Promise.reject(new Error('grappe indisponible')) : g.porte.appliquer(o)),
    };
    await suspendre(org);
    const alertes: { message: string; champs: Record<string, unknown> }[] = [];
    const alerter = (message: string, champs: Record<string, unknown>): void => {
      alertes.push({ message, champs });
    };
    await tourSuspensions(moteurDe(g, porte), alerter);
    expect(alertes).toHaveLength(1);
    expect(alertes[0]?.message).toContain('ADM-08');
    expect(alertes[0]?.champs['echecs']).toBeGreaterThanOrEqual(1);
    // L'alerte ne porte aucun détail de la panne (pas de fuite d'adresse ni de message d'erreur de la grappe).
    expect(JSON.stringify(alertes[0]?.champs)).not.toContain('indisponible');
    panne = false;
    await tourSuspensions(moteurDe(g, porte), alerter);
    expect(alertes).toHaveLength(1);
    expect(await replicasDe(g, id)).toBe(0);
  });

  it('ADM-08 : un seul tour à la fois dans la plateforme — le verrou tenu par une autre instance fait sauter le tour', async () => {
    const { org, apps } = await locataire(['EN_SERVICE']);
    const id = apps[0]?.id ?? '';
    const g = grappeEnregistreuse();
    await suspendre(org);
    const autre = await pool.connect();
    try {
      await autre.query('SELECT pg_advisory_lock($1)', [VERROU_SUSPENSIONS]);
      expect(await tourSuspensions(moteurDe(g), () => undefined)).toBe(false);
      expect(g.appels).toEqual([]);
    } finally {
      await autre.query('SELECT pg_advisory_unlock($1)', [VERROU_SUSPENSIONS]);
      autre.release();
    }
    expect(await tourSuspensions(moteurDe(g), () => undefined)).toBe(true);
    expect(await replicasDe(g, id)).toBe(0);
  });

  it('ADM-08 : la minuterie converge d’elle-même, puis l’arrêt attend le tour en cours et ne laisse plus rien tourner', async () => {
    const { org, apps } = await locataire(['EN_SERVICE']);
    const id = apps[0]?.id ?? '';
    const g = grappeEnregistreuse();
    await suspendre(org);
    const arreter = demarrerSuspensions(moteurDe(g), () => undefined, 1000);
    await attendre(() => g.appels.length > 0);
    await arreter();
    expect(await replicasDe(g, id)).toBe(0);
    // Après l'arrêt, un nouveau locataire suspendu n'est plus rattrapé par cette minuterie.
    const autre = await locataire(['EN_SERVICE']);
    await suspendre(autre.org);
    const avant = g.appels.length;
    await new Promise((r) => setTimeout(r, 1500));
    expect(g.appels.length).toBe(avant);
    expect(await replicasDe(g, autre.apps[0]?.id ?? '')).toBeUndefined();
  });

  it('ADM-08 : un intervalle hors bornes est refusé au démarrage (échec fermé)', () => {
    const g = grappeEnregistreuse();
    expect(() => demarrerSuspensions(moteurDe(g), () => undefined, 10)).toThrow(/intervalle invalide/);
    expect(() => demarrerSuspensions(moteurDe(g), () => undefined, Number.NaN)).toThrow(/intervalle invalide/);
    expect(() => demarrerSuspensions(moteurDe(g), () => undefined, 90_000_000)).toThrow(/intervalle invalide/);
  });

  it('ADM-08 : le rattrapage ne suspend pas une application dont la suspension a été close entre-temps (course avec la réactivation)', async () => {
    const { org, apps } = await locataire(['EN_SERVICE']);
    const a = apps[0];
    if (a === undefined) throw new Error('application absente');
    await transaction(pool, (c) => changerEtatApplication(c, ctx(), a.id, 'mettre_a_jour'));
    await suspendre(org);
    await transaction(pool, (c) => changerEtatApplication(c, ctx(), a.id, 'terminer'));
    expect(await etatApp(a.id)).toBe('EN_SERVICE');
    // La réactivation est en cours (non validée) : le rattrapage lit encore une suspension ouverte.
    const c = await pool.connect();
    const g = grappeEnregistreuse();
    try {
      await c.query('BEGIN');
      await changerEtatOrganisation(c, ctx(), org, 'ACTIVE');
      await reactiverApplications(c, ctx(), org);
      const tour = reconcilierSuspensions(moteurDe(g), ctx(), org);
      await new Promise((r) => setTimeout(r, 500));
      await c.query('COMMIT');
      expect(await tour).toMatchObject({ rattrapees: 0, arretees: 0 });
    } finally {
      c.release();
    }
    expect(await etatOrg(org)).toBe('ACTIVE');
    expect(await etatApp(a.id)).toBe('EN_SERVICE');
    expect(g.replicas.size).toBe(0);
  });
});
