import {
  appliquer,
  MACHINES,
  validerManifeste,
  type Erreur,
  type Manifeste,
  type Quotas,
} from '@souverainnet/contracts';
import type pg from 'pg';
import { auditer } from '../donnees/audit.js';
import { transaction, type Client } from '../donnees/base.js';
import { enregistrerEvenement } from '../donnees/evenements.js';
import { verifierChaine, type ChaineConstruction, type PreuveChaine } from './construction.js';
import {
  attendrePret,
  compteDe,
  espaceDe,
  identifiantTechnique,
  NOM_CHARGE,
  objetsCharge,
  objetsEspace,
  type OptionsCharge,
  type PorteDonnees,
  type PorteEspaces,
} from './deploiement.js';
import { ErreurMetier } from './erreurs.js';
import { attribuer, changerNom, reserver } from './noms.js';
import type { Contexte } from './organisations.js';
import { analyserSource } from './source-deploiement.js';
import { creerTache, type Executant } from './taches.js';

/**
 * T2-11 — moteur de déploiement (APP-01, APP-02, APP-03, APP-05, APP-06). Tranche verticale : création,
 * mise à jour progressive avec retour arrière automatique, actions de cycle de vie, sur la grappe de la région.
 * L'état d'une application suit contracts/machines/application.json (INV-05).
 */
export interface Moteur {
  readonly pool: pg.Pool;
  readonly grappe: PorteEspaces;
  readonly chaine: ChaineConstruction;
  /** Hôte du registre interne, tel que les pods le nomment (APP-03, SEC-11). */
  readonly registreInterne: string;
  readonly quotas: Quotas;
  /** Texte du modèle d'espace de locataire (infra/platform/admission/espace-locataire.yaml). */
  readonly modeleEspace: string;
  readonly options?: OptionsCharge;
  /** Délai d'attente d'une version prête, en ms (APP-01 : accessible en moins de 5 minutes). */
  readonly delaiPretMs?: number;
  readonly donnees?: PorteDonnees;
  readonly maintenant?: () => Date;
}

export const TACHE_CREATION = 'application.creer';
export const TACHE_MISE_A_JOUR = 'application.mettre_a_jour';
export const TACHE_ACTION = 'application.agir';
export const RETENTION_JOURS = 30;
const DELAI_PRET_DEFAUT_MS = 240_000;

interface LigneApp {
  id: string;
  organisation_id: string;
  nom_id: string;
  identifiant_technique: string;
  nom: string;
  domaine: string;
  classe: string;
  etat: string;
  manifeste: Manifeste;
  version: string;
  maj_le: Date;
}

const lireApp = async (q: Pick<pg.Pool, 'query'>, id: string): Promise<LigneApp> => {
  const r = await q.query<LigneApp>('SELECT * FROM applications WHERE id = $1', [id]);
  const l = r.rows[0];
  if (l === undefined) throw new ErreurMetier('APPLICATION_NOT_FOUND', 404, 'application introuvable');
  return l;
};

/** Transition de la machine « application » sous verrou de ligne : version, événement et audit (ADM-13). */
export async function changerEtatApplication(
  c: Client,
  x: Contexte,
  id: string,
  evenement: string,
  manifeste?: Manifeste,
): Promise<string> {
  const a = await c.query<LigneApp>('SELECT * FROM applications WHERE id = $1 FOR UPDATE', [id]);
  const l = a.rows[0];
  if (l === undefined) throw new ErreurMetier('APPLICATION_NOT_FOUND', 404, 'application introuvable');
  const r = appliquer(MACHINES.application, l.etat, evenement);
  if (!r.ok) throw new ErreurMetier('TRANSITION_FORBIDDEN', 409, r.detail);
  const u = await c.query<{ version: string }>(
    `UPDATE applications SET etat = $2, version = version + 1, maj_le = now(),
            manifeste = coalesce($3::jsonb, manifeste) WHERE id = $1 RETURNING version`,
    [id, r.etat, manifeste === undefined ? null : JSON.stringify(manifeste)],
  );
  await enregistrerEvenement(c, {
    agregatType: 'application',
    agregatId: id,
    version: Number(u.rows[0]?.version),
    type: `application.${r.etat.toLowerCase()}`,
    donnees: { avant: l.etat, apres: r.etat, evenement },
    correlation: x.correlation,
    organisationId: l.organisation_id,
  });
  await auditer(c, {
    auteur: x.auteur,
    action: `application.${evenement}`,
    ressource: `application/${id}`,
    avant: { etat: l.etat },
    apres: { etat: r.etat },
  });
  return r.etat;
}

const parametresTache = (x: Contexte, p: Record<string, unknown>): Record<string, unknown> => ({
  ...p,
  demandeur: x.auteur,
  correlation: x.correlation,
});

// ── Demandes (partie synchrone : tout ce qui se détecte avant la mise en file, E-22 §3) ────────────────────

export async function demanderCreation(
  c: Client,
  x: Contexte,
  m: Pick<Moteur, 'quotas' | 'registreInterne'>,
  organisationId: string,
  document: unknown,
): Promise<{ applicationId: string; tacheId: string }> {
  const erreurs: Erreur[] = validerManifeste(document, { quotas: m.quotas, registreInterne: m.registreInterne });
  if (erreurs.length > 0)
    throw new ErreurMetier(
      'MANIFEST_INVALID',
      422,
      'APP-04 : manifeste refusé',
      erreurs.map((e) => ({ chemin: e.chemin, code: e.code, message: e.message })),
    );
  const man = document as Manifeste;
  // ADM-08 : un locataire suspendu ne crée rien (les applications qu'il a déjà restent intactes).
  const org = await c.query<{ etat: string }>('SELECT etat FROM organisations WHERE id = $1 AND supprime_le IS NULL', [
    organisationId,
  ]);
  if (org.rows[0]?.etat !== 'ACTIVE')
    throw new ErreurMetier('ORGANIZATION_SUSPENDED', 403, 'ADM-08 : organisation suspendue ou inconnue');
  const source = analyserSource(man.spec['source'], m.registreInterne);
  if (source.type === 'archive' || man.spec.class === 'statique')
    throw new ErreurMetier(
      'STATIC_SERVING_NOT_DELIVERED',
      501,
      'APP-03 : le service d’un site statique mutualisé n’est pas livré (non vérifié) ; l’archive peut seulement être validée',
    );
  const [etiquette, ...reste] = man.spec.domain.split('.');
  const extension = reste.join('.');
  if (etiquette !== man.metadata.name)
    throw new ErreurMetier('DOMAIN_NAME_MISMATCH', 422, 'le nom complet commence par le nom de l’application (§10.1)');
  const ext = await c.query<{ id: string }>("SELECT id FROM extensions WHERE nom = $1 AND etat = 'ACTIVE'", [
    extension,
  ]);
  const extensionId = ext.rows[0]?.id;
  if (extensionId === undefined) throw new ErreurMetier('EXTENSION_UNKNOWN', 422, `extension inconnue : ${extension}`);
  // Disponibilité du nom : conflit synchrone (409), avant toute mise en file ; la réservation tranche (DNS-06).
  const nom = await reserver(c, x, etiquette, extensionId);
  const id = identifiantTechnique(man.metadata.name);
  const ins = await c.query<{ id: string }>(
    `INSERT INTO applications (organisation_id, nom_id, identifiant_technique, nom, domaine, classe, manifeste)
       VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id`,
    [organisationId, nom.id, id, man.metadata.name, man.spec.domain, man.spec.class, JSON.stringify(man)],
  );
  const applicationId = ins.rows[0]?.id;
  if (applicationId === undefined) throw new Error('application non créée');
  await enregistrerEvenement(c, {
    agregatType: 'application',
    agregatId: applicationId,
    version: 1,
    type: 'application.brouillon',
    donnees: { nom: man.metadata.name, domaine: man.spec.domain },
    correlation: x.correlation,
    organisationId,
  });
  await changerEtatApplication(c, x, applicationId, 'provisionner');
  await c.query(
    `INSERT INTO deploiements (application_id, numero, source, image, empreinte_image)
       VALUES ($1, 1, $2, $3, $4)`,
    [applicationId, JSON.stringify({ image: source.reference }), source.reference, source.empreinte],
  );
  // La tâche porte le NOM comme ressource : la garde « aucune_tache_active » du registre protège la réservation.
  const tacheId = await creerTache(c, x, {
    organisationId,
    type: TACHE_CREATION,
    ressourceId: nom.id,
    parametres: parametresTache(x, { applicationId }),
  });
  return { applicationId, tacheId };
}

export interface DemandeMiseAJour {
  /** Désigne la nouvelle image : `{ image: "<registre>/<dépôt>@sha256:…" }`. */
  readonly source: unknown;
  /** Migration de base : étape explicite, précédée d'une sauvegarde ; doit rester compatible avec la version antérieure. */
  readonly migration?: { readonly id: string; readonly compatiblePrecedente: boolean };
}

export async function demanderMiseAJour(
  c: Client,
  x: Contexte,
  m: Pick<Moteur, 'registreInterne'>,
  applicationId: string,
  d: DemandeMiseAJour,
): Promise<{ tacheId: string }> {
  const app = await lireApp(c, applicationId);
  const source = analyserSource(d.source, m.registreInterne);
  if (source.type !== 'image') throw new ErreurMetier('SOURCE_INVALID', 422, 'mise à jour : une image est attendue');
  if (
    d.migration !== undefined &&
    (!/^[A-Za-z0-9._-]{1,200}$/.test(d.migration.id) || !d.migration.compatiblePrecedente)
  )
    throw new ErreurMetier(
      'MIGRATION_INCOMPATIBLE',
      422,
      'APP-06 : une migration doit rester compatible avec la version antérieure',
    );
  // La transition est faite ICI : deux mises à jour simultanées ne passent pas toutes les deux (409).
  await changerEtatApplication(c, x, applicationId, 'mettre_a_jour');
  const n = await c.query<{ n: number }>(
    'SELECT coalesce(max(numero), 0) + 1 AS n FROM deploiements WHERE application_id = $1',
    [app.id],
  );
  const numero = Number(n.rows[0]?.n);
  await c.query(
    `INSERT INTO deploiements (application_id, numero, source, image, empreinte_image) VALUES ($1, $2, $3, $4, $5)`,
    [app.id, numero, JSON.stringify({ image: source.reference }), source.reference, source.empreinte],
  );
  const tacheId = await creerTache(c, x, {
    organisationId: app.organisation_id,
    type: TACHE_MISE_A_JOUR,
    ressourceId: app.id,
    parametres: parametresTache(x, {
      applicationId,
      numero,
      ...(d.migration !== undefined ? { migration: d.migration } : {}),
    }),
  });
  return { tacheId };
}

export type ActionApplication = 'arreter' | 'demarrer' | 'redemarrer' | 'activer' | 'desactiver' | 'supprimer';

export async function demanderAction(
  c: Client,
  x: Contexte,
  applicationId: string,
  action: ActionApplication,
  nomSaisi?: string,
): Promise<{ tacheId: string }> {
  const app = await lireApp(c, applicationId);
  // Refus synchrone d'une action que la machine n'admet pas, et de la suppression sans saisie du nom (APP-02).
  const r = appliquer(MACHINES.application, app.etat, action);
  if (!r.ok) throw new ErreurMetier('TRANSITION_FORBIDDEN', 409, r.detail);
  if (action === 'supprimer' && nomSaisi !== app.nom)
    throw new ErreurMetier(
      'NAME_CONFIRMATION_REQUIRED',
      422,
      'APP-02 : la suppression exige la saisie du nom de l’application',
    );
  const tacheId = await creerTache(c, x, {
    organisationId: app.organisation_id,
    type: TACHE_ACTION,
    ressourceId: app.id,
    parametres: parametresTache(x, { applicationId, action, ...(nomSaisi !== undefined ? { nomSaisi } : {}) }),
  });
  return { tacheId };
}

// ── Journal d'intention des ressources (APP-01) ───────────────────────────────────────────────────────────

/** Inscrit AVANT création, hors de la transaction de la tâche : l'inscription survit à l'annulation de celle-ci. */
async function inscrire(pool: pg.Pool, applicationId: string, type: string, reference: string): Promise<void> {
  await pool.query(
    `INSERT INTO ressources_application (application_id, type, reference) VALUES ($1, $2, $3)
     ON CONFLICT (application_id, type, reference) DO UPDATE SET retire_le = NULL`,
    [applicationId, type, reference],
  );
}

export interface RessourceInscrite {
  readonly type: string;
  readonly reference: string;
  readonly retire: boolean;
}
export async function ressourcesInscrites(pool: pg.Pool, applicationId: string): Promise<RessourceInscrite[]> {
  const r = await pool.query<{ type: string; reference: string; retire_le: Date | null }>(
    'SELECT type, reference, retire_le FROM ressources_application WHERE application_id = $1 ORDER BY cree_le, id',
    [applicationId],
  );
  return r.rows.map((l) => ({ type: l.type, reference: l.reference, retire: l.retire_le !== null }));
}

// ── Noms servis par une application (alimente `heberges` du service de résolution, DNS-15) ──────────────

export async function nomsHebergesParApplication(pool: pg.Pool): Promise<Set<string>> {
  const r = await pool.query<{ nom_complet: string }>('SELECT nom_complet FROM routes_application WHERE actif');
  return new Set(r.rows.map((l) => l.nom_complet));
}

// ── Exécutants ────────────────────────────────────────────────────────────────────────────────────────────

const texte = (v: unknown): string => (typeof v === 'string' ? v : '');

async function preuveDeploiement(pool: pg.Pool, applicationId: string, numero: number, p: PreuveChaine): Promise<void> {
  await pool.query(
    'UPDATE deploiements SET sbom_sha256 = $3, analyse_vulnerabilites = $4, cle_signature = $5, maj_le = now() WHERE application_id = $1 AND numero = $2',
    [applicationId, numero, p.sbomSha256, JSON.stringify(p.analyse), p.signature.cle],
  );
}

export function executantsApplications(m: Moteur): Readonly<Record<string, Executant>> {
  const delai = m.delaiPretMs ?? DELAI_PRET_DEFAUT_MS;
  const opt = m.options ?? {};
  const pret = async (id: string, image: string): Promise<boolean> =>
    (await attendrePret(m.grappe, id, image, delai)) === 'pret';

  const creer: Executant = {
    async executer(c, x, _t, p) {
      const app = await lireApp(m.pool, texte(p['applicationId']));
      const id = app.identifiant_technique;
      const src = analyserSource(app.manifeste.spec['source'], m.registreInterne);
      if (src.type !== 'image') throw new ErreurMetier('SOURCE_INVALID', 422, 'source non image');
      // APP-05 : signature, SBOM, analyse — avant toute ressource ; une image refusée ne laisse rien derrière elle.
      const preuve = await verifierChaine(m.chaine, src.depot, src.empreinte);
      await preuveDeploiement(m.pool, app.id, 1, preuve);
      const ns = espaceDe(id);
      // Chaque ressource est inscrite AVANT d'être créée.
      await inscrire(m.pool, app.id, 'espace', ns);
      await m.grappe.appliquer(objetsEspace(m.modeleEspace, id));
      await inscrire(m.pool, app.id, 'deploiement', `${ns}/${NOM_CHARGE}`);
      await inscrire(m.pool, app.id, 'service', `${ns}/${NOM_CHARGE}`);
      await m.grappe.appliquer(objetsCharge(id, app.manifeste, src.reference, opt));
      if (!(await pret(id, src.reference)))
        throw new ErreurMetier(
          'DEPLOYMENT_NOT_READY',
          504,
          'APP-01 : la sonde de disponibilité n’a pas réussi dans le délai',
        );
      // Routes : nom complet et sous-domaines vers le service de l'espace. Aucune configuration de passerelle ici.
      const port = app.manifeste.spec.port ?? 0;
      const noms = [
        app.domaine,
        ...((app.manifeste.spec['subdomains'] as string[] | undefined) ?? []).map((s) => `${s}.${app.domaine}`),
      ];
      for (const n of noms)
        await c.query(
          `INSERT INTO routes_application (application_id, nom_complet, espace, service, port, actif)
             VALUES ($1, $2, $3, $4, $5, true)
           ON CONFLICT (nom_complet) DO UPDATE SET espace = $3, service = $4, port = $5, actif = true, maj_le = now()
             WHERE routes_application.application_id = $1`,
          [app.id, n, ns, NOM_CHARGE, port],
        );
      await c.query("UPDATE deploiements SET etat = 'ACTIF', maj_le = now() WHERE application_id = $1 AND numero = 1", [
        app.id,
      ]);
      await attribuer(c, x, app.nom_id, app.organisation_id);
      await changerEtatApplication(c, x, app.id, 'terminer');
    },
    async compenser(c, x, _t, p) {
      const app = await lireApp(m.pool, texte(p['applicationId']));
      const r = await m.pool.query<{ type: string; reference: string }>(
        'SELECT type, reference FROM ressources_application WHERE application_id = $1 AND retire_le IS NULL ORDER BY cree_le DESC, id DESC',
        [app.id],
      );
      for (const l of r.rows) {
        if (l.type === 'espace') await m.grappe.supprimerEspace(l.reference);
        else {
          const [espace = '', nom = ''] = l.reference.split('/');
          await m.grappe.supprimer(l.type === 'service' ? 'Service' : 'Deployment', espace, nom);
        }
        await m.pool.query(
          'UPDATE ressources_application SET retire_le = now() WHERE application_id = $1 AND type = $2 AND reference = $3',
          [app.id, l.type, l.reference],
        );
      }
      await c.query('DELETE FROM routes_application WHERE application_id = $1', [app.id]);
      await c.query(
        "UPDATE deploiements SET etat = 'ECHEC', maj_le = now() WHERE application_id = $1 AND etat = 'PREPARE'",
        [app.id],
      );
      const nom = await c.query<{ etat: string }>('SELECT etat FROM noms WHERE id = $1', [app.nom_id]);
      if (nom.rows[0]?.etat === 'RESERVE') await changerNom(c, x, app.nom_id, 'liberer');
      if (app.etat === 'PROVISIONNEMENT') await changerEtatApplication(c, x, app.id, 'echouer');
    },
  };

  const miseAJour: Executant = {
    async executer(c, x, _t, p) {
      const app = await lireApp(m.pool, texte(p['applicationId']));
      const numero = Number(p['numero']);
      const d = (
        await m.pool.query<{
          image: string;
          empreinte_image: string;
          sauvegarde_id: string | null;
          migration_jouee: string | null;
        }>(
          'SELECT image, empreinte_image, sauvegarde_id, migration_jouee FROM deploiements WHERE application_id = $1 AND numero = $2',
          [app.id, numero],
        )
      ).rows[0];
      if (d === undefined) throw new ErreurMetier('DEPLOYMENT_NOT_FOUND', 404, 'version introuvable');
      const src = analyserSource({ image: d.image }, m.registreInterne);
      if (src.type !== 'image') throw new ErreurMetier('SOURCE_INVALID', 422, 'source non image');
      const preuve = await verifierChaine(m.chaine, src.depot, src.empreinte);
      await preuveDeploiement(m.pool, app.id, numero, preuve);
      const migration = p['migration'] as { id: string; compatiblePrecedente: boolean } | undefined;
      if (migration !== undefined) {
        if (m.donnees === undefined)
          throw new ErreurMetier(
            'DATA_SERVICE_ABSENT',
            422,
            'APP-06 : sans service de sauvegarde, aucune migration n’est jouée',
          );
        // APP-06 : la sauvegarde PRÉCÈDE la migration ; si elle échoue, la migration n'est jamais jouée.
        if (d.sauvegarde_id === null) {
          const s = await m.donnees.sauvegarder(app.identifiant_technique);
          await m.pool.query(
            'UPDATE deploiements SET sauvegarde_id = $3, maj_le = now() WHERE application_id = $1 AND numero = $2',
            [app.id, numero, s.id],
          );
        }
        if (d.migration_jouee === null) {
          await m.donnees.migrer(app.identifiant_technique, migration.id);
          await m.pool.query(
            'UPDATE deploiements SET migration_jouee = $3, maj_le = now() WHERE application_id = $1 AND numero = $2',
            [app.id, numero, migration.id],
          );
        }
      }
      await m.grappe.appliquer(objetsCharge(app.identifiant_technique, app.manifeste, src.reference, opt));
      // Non-reprise (422) : une version qui n'est pas prête ne le deviendra pas en la rejouant ; le retour arrière suit.
      if (!(await pret(app.identifiant_technique, src.reference)))
        throw new ErreurMetier(
          'UPDATE_NOT_READY',
          422,
          'APP-06 : la nouvelle version échoue à la sonde de disponibilité',
        );
      const nouveau = {
        ...app.manifeste,
        spec: { ...app.manifeste.spec, source: { image: src.reference } },
      } as Manifeste;
      await c.query(
        "UPDATE deploiements SET etat = 'REMPLACE', maj_le = now() WHERE application_id = $1 AND etat = 'ACTIF'",
        [app.id],
      );
      await c.query(
        "UPDATE deploiements SET etat = 'ACTIF', maj_le = now() WHERE application_id = $1 AND numero = $2",
        [app.id, numero],
      );
      await changerEtatApplication(c, x, app.id, 'terminer', nouveau);
    },
    async compenser(c, x, _t, p) {
      const app = await lireApp(m.pool, texte(p['applicationId']));
      const numero = Number(p['numero']);
      // APP-06 : retour arrière automatique, vers la version qui était en service.
      if (app.etat === 'MISE_A_JOUR') await transaction(m.pool, (t) => changerEtatApplication(t, x, app.id, 'echouer'));
      try {
        const prec = (
          await m.pool.query<{ image: string }>(
            "SELECT image FROM deploiements WHERE application_id = $1 AND etat = 'ACTIF'",
            [app.id],
          )
        ).rows[0];
        if (prec === undefined)
          throw new ErreurMetier('NO_PREVIOUS_VERSION', 500, 'aucune version précédente en service');
        await m.grappe.appliquer(objetsCharge(app.identifiant_technique, app.manifeste, prec.image, opt));
        if (!(await pret(app.identifiant_technique, prec.image)))
          throw new ErreurMetier('ROLLBACK_NOT_READY', 500, 'la version précédente n’est pas redevenue disponible');
      } catch (e) {
        await transaction(m.pool, (t) => changerEtatApplication(t, x, app.id, 'echouer'));
        throw e;
      }
      await c.query(
        "UPDATE deploiements SET etat = 'ECHEC', maj_le = now() WHERE application_id = $1 AND numero = $2",
        [app.id, numero],
      );
      await changerEtatApplication(c, x, app.id, 'terminer');
    },
  };

  const agir: Executant = {
    async executer(c, x, _t, p) {
      const app = await lireApp(m.pool, texte(p['applicationId']));
      const action = texte(p['action']) as ActionApplication;
      const id = app.identifiant_technique;
      const image = analyserSource(app.manifeste.spec['source'], m.registreInterne);
      if (image.type !== 'image') throw new ErreurMetier('SOURCE_INVALID', 422, 'source non image');
      const ref = image.reference;
      const route = (actif: boolean): Promise<unknown> =>
        c.query('UPDATE routes_application SET actif = $2, maj_le = now() WHERE application_id = $1', [app.id, actif]);
      if (action === 'arreter') {
        await m.grappe.appliquer(objetsCharge(id, app.manifeste, ref, { ...opt, instances: 0 }));
      } else if (action === 'demarrer') {
        await m.grappe.appliquer(objetsCharge(id, app.manifeste, ref, opt));
        if (!(await pret(id, ref)))
          throw new ErreurMetier('DEPLOYMENT_NOT_READY', 504, 'démarrage : sonde non réussie');
      } else if (action === 'redemarrer') {
        await m.grappe.appliquer(
          objetsCharge(id, app.manifeste, ref, {
            ...opt,
            redemarrage: String((m.maintenant?.() ?? new Date()).getTime()),
          }),
        );
        if (!(await pret(id, ref)))
          throw new ErreurMetier('DEPLOYMENT_NOT_READY', 504, 'redémarrage : sonde non réussie');
      } else if (action === 'desactiver') await route(false);
      else if (action === 'activer') await route(true);
      else {
        // APP-02 : saisie du nom (déjà exigée à la demande, revérifiée), sauvegarde finale AVANT toute suppression.
        if (p['nomSaisi'] !== app.nom) throw new ErreurMetier('NAME_CONFIRMATION_REQUIRED', 422, 'nom non saisi');
        if (m.donnees === undefined)
          throw new ErreurMetier('DATA_SERVICE_ABSENT', 422, 'APP-02 : sans sauvegarde finale, rien n’est supprimé');
        await m.donnees.sauvegardeFinale(id);
        await m.grappe.appliquer(objetsCharge(id, app.manifeste, ref, { ...opt, instances: 0 }));
        await route(false);
        await changerEtatApplication(c, x, app.id, 'supprimer');
        await changerEtatApplication(c, x, app.id, 'terminer');
        await changerNom(c, x, app.nom_id, 'supprimer');
        return;
      }
      await changerEtatApplication(c, x, app.id, action === 'redemarrer' ? 'redemarrer' : action);
    },
  };

  return { [TACHE_CREATION]: creer, [TACHE_MISE_A_JOUR]: miseAJour, [TACHE_ACTION]: agir };
}

/**
 * APP-02 : fin de la rétention de 30 jours — l'espace (données comprises) est détruit, puis l'application passe à
 * SUPPRIMEE. Refusée avant l'échéance (garde « retention_echue » de la machine).
 */
export async function purgerApplication(m: Moteur, x: Contexte, applicationId: string): Promise<void> {
  const app = await lireApp(m.pool, applicationId);
  const maintenant = m.maintenant?.() ?? new Date();
  if (app.etat !== 'RETENTION') throw new ErreurMetier('TRANSITION_FORBIDDEN', 409, 'application hors rétention');
  if (maintenant.getTime() < app.maj_le.getTime() + RETENTION_JOURS * 86_400_000)
    throw new ErreurMetier('GUARD_REFUSED', 409, 'transition refusée par la garde « retention_echue »');
  await m.grappe.supprimerEspace(espaceDe(app.identifiant_technique));
  await m.pool.query(
    'UPDATE ressources_application SET retire_le = now() WHERE application_id = $1 AND retire_le IS NULL',
    [app.id],
  );
  await transaction(m.pool, (c) => changerEtatApplication(c, x, app.id, 'purger'));
}

export { compteDe };
