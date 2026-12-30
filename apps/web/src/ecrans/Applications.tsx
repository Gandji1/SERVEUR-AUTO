import { useState, type ReactElement } from 'react';
import { MACHINES } from '../../../../contracts/src/machines.js';
import { Actions } from '../composants/Actions.js';
import { Confirmation } from '../composants/Confirmation.js';
import { HorsConnexionChoix } from '../composants/HorsConnexionChoix.js';
import { Etat } from '../composants/Etat.js';
import { Alerte, Note, TableDonnees, useLecture } from '../composants/Lecture.js';
import { ErreurLocale, messageErreur, type ClientApi, type TacheAcceptee } from '../donnees/api.js';
import { CHOIX_DEFAUT, depuisApi, versCorps, type ChoixApi, type ChoixSaisi } from '../donnees/hors-connexion.js';
import { DROIT_APPLICATION, filtreActions, type Peut } from '../donnees/droits-ecrans.js';
import type { Application, DepotArchive, Organisation } from '../donnees/types-api.js';
import { t, tSi, type Cle } from '../messages.js';

/** Empreinte SHA-256 hexadécimale d'un fichier, calculée dans le navigateur (le contenu ne quitte pas la page avant le dépôt). */
export async function empreinteFichier(f: Blob): Promise<string> {
  const h = await crypto.subtle.digest('SHA-256', await f.arrayBuffer());
  return [...new Uint8Array(h)].map((o) => o.toString(16).padStart(2, '0')).join('');
}

/** Manifeste d'un site statique (APP-03, modèle « vitrine ») : tout vient de la saisie, rien n'est codé en dur ici. */
export function manifesteSiteStatique(o: {
  readonly nom: string;
  readonly organisation: string;
  readonly extension: string;
  readonly region: string;
  readonly sha256: string;
}): Record<string, unknown> {
  return {
    apiVersion: 'souverain/v1',
    kind: 'Application',
    metadata: { name: o.nom, organization: o.organisation },
    spec: {
      domain: `${o.nom}.${o.extension}`,
      template: 'vitrine',
      class: 'statique',
      region: o.region,
      source: { archive: { sha256: o.sha256 } },
      backup: { schedule: 'daily', retentionDays: 30 },
    },
  };
}

/**
 * Applications (TDR §11.2, APP-02, APP-03) : liste, actions de cycle de vie (machine « application »), publication d'un
 * site statique par archive ZIP. Les routes d'application ne servent que les jetons d'API de locataire (contrat) : cet écran
 * travaille donc pour UNE organisation, désignée par son jeton (portail). Versions, journaux, métriques et variables n'ont
 * aucune route : non livrés, et dits tels quels.
 */
export function Applications(props: {
  readonly api: ClientApi;
  readonly organisation: Organisation;
  readonly surJournal: (m: string) => void;
  readonly peut?: Peut;
  /** Dépôt d'archive : vers le stockage de la plateforme (autre origine) ; la console ne l'autorise pas (CSP), le portail oui. */
  readonly publication?: boolean;
}): ReactElement {
  const { api, organisation, surJournal } = props;
  const peut = props.peut ?? ((): boolean => true);
  const liste = useLecture(() => api.tout<Application>('/applications'));
  const [occupe, setOccupe] = useState(false);
  const [echec, setEchec] = useState<string | undefined>();
  const agir = async (a: Application, evenement: string): Promise<void> => {
    setOccupe(true);
    setEchec(undefined);
    try {
      await api.ecrireEtSuivre(
        `/applications/${a.id}/actions/${evenement}`,
        evenement === 'supprimer' ? { confirmationNom: a.nom } : {},
      );
      surJournal(t('applications.journal_action', { action: tSi(`machine.${evenement}`) ?? evenement, nom: a.nom }));
    } catch (e) {
      setEchec(messageErreur(e, t('commun.action_impossible')));
    } finally {
      await liste.recharger();
      setOccupe(false);
    }
  };
  return (
    <>
      <h1>{t('nav.applications')}</h1>
      <Alerte message={echec ?? liste.erreur} />
      <Note cle="applications.perimetre" parametres={{ client: organisation.nom }} />
      <TableDonnees<Application>
        nom="applications.liste"
        lignes={liste.valeur}
        cle={(a) => a.id}
        occupe={occupe}
        colonnes={[
          { titre: 'colonne.nom', entete: true, cellule: (a) => a.nom },
          { titre: 'colonne.classe', cellule: (a) => a.classe },
          { titre: 'colonne.region', cellule: (a) => a.region },
          { titre: 'applications.domaine', cellule: (a) => a.domaine ?? t('commun.tiret') },
          { titre: 'applications.version', cellule: (a) => a.versionDesiree ?? t('commun.tiret') },
          { titre: 'colonne.etat', cellule: (a) => <Etat valeur={a.etat} /> },
          {
            titre: 'actions.titre',
            cellule: (a) => (
              <Actions
                machine={MACHINES.application}
                etat={a.etat}
                nom={a.nom}
                occupe={occupe}
                filtre={filtreActions(DROIT_APPLICATION, peut)}
                surAction={(e) => void agir(a, e)}
              />
            ),
          },
        ]}
      />
      <Note cle="applications.non_livre" />
      {props.publication === false ? <Note cle="applications.publication_portail" /> : null}
      {peut('application.deployer') ? (
        <HorsConnexionApplication api={api} applications={liste.valeur ?? []} surJournal={surJournal} />
      ) : null}
      {props.publication !== false && peut('application.deployer') ? (
        <PublicationArchive
          api={api}
          organisation={organisation}
          sites={(liste.valeur ?? []).filter((a) => a.classe === 'statique')}
          surJournal={surJournal}
          surPublie={liste.recharger}
        />
      ) : null}
    </>
  );
}

/**
 * Hors connexion Internet d'une application existante (APP-17, CLI-30) : affiche le choix lu dans le manifeste, le modifie
 * après confirmation ; le serveur le traduit en `spec.offline`, le valide et le journalise (ADM-06).
 */
export function HorsConnexionApplication(props: {
  readonly api: ClientApi;
  readonly applications: readonly Application[];
  readonly surJournal: (m: string) => void;
}): ReactElement {
  const { api, surJournal } = props;
  const [appId, setAppId] = useState('');
  const [actuel, setActuel] = useState<ChoixApi | undefined>();
  const [saisie, setSaisie] = useState<ChoixSaisi>(CHOIX_DEFAUT);
  const [confirmer, setConfirmer] = useState(false);
  const [echec, setEchec] = useState<string | undefined>();
  const [occupe, setOccupe] = useState(false);
  const app = props.applications.find((a) => a.id === appId);
  const choisir = (id: string): void => {
    setAppId(id);
    setActuel(undefined);
    setSaisie(CHOIX_DEFAUT);
    setEchec(undefined);
    if (id === '') return;
    api.lire<ChoixApi>(`/applications/${id}/hors-connexion`).then(
      (c) => {
        setActuel(c);
        setSaisie(depuisApi(c));
      },
      (e: unknown) => {
        setEchec(messageErreur(e, t('commun.lecture_impossible')));
      },
    );
  };
  const enregistrer = async (): Promise<void> => {
    setConfirmer(false);
    setOccupe(true);
    setEchec(undefined);
    try {
      const c = await api.remplacer<ChoixApi>(`/applications/${appId}/hors-connexion`, versCorps(saisie));
      setActuel(c);
      setSaisie(depuisApi(c));
      surJournal(t('hc.console.journal', { nom: app?.nom ?? appId, mode: t(`hc.mode.${c.mode}` as Cle) }));
    } catch (e) {
      setEchec(messageErreur(e, t('commun.action_impossible')));
    } finally {
      setOccupe(false);
    }
  };
  return (
    <section aria-labelledby="hc-titre">
      <h2 id="hc-titre">{t('hc.console.titre')}</h2>
      <p className="discret">{t('hc.console.aide')}</p>
      <Alerte message={echec} />
      <p>
        <label htmlFor="hc-application">
          {t('hc.console.application')}{' '}
          <select
            id="hc-application"
            value={appId}
            onChange={(e) => {
              choisir(e.target.value);
            }}
          >
            <option value="">{t('hc.console.choisir')}</option>
            {props.applications.map((a) => (
              <option key={a.id} value={a.id}>
                {a.nom}
              </option>
            ))}
          </select>
        </label>
      </p>
      {actuel !== undefined ? (
        <>
          <p role="status">{t('hc.console.actuel', { mode: t(`hc.mode.${actuel.mode}` as Cle) })}</p>
          <HorsConnexionChoix valeur={saisie} surChangement={setSaisie} desactive={occupe} />
          <p>
            <button
              type="button"
              className="principal"
              disabled={occupe}
              onClick={() => {
                setConfirmer(true);
              }}
            >
              {t('hc.console.enregistrer')}
            </button>
          </p>
          <Confirmation
            titre={t('hc.console.confirmation.titre')}
            action={t('hc.console.action')}
            message={t('hc.console.confirmation', {
              nom: app?.nom ?? appId,
              mode: t(`hc.mode.${saisie.mode}` as Cle),
            })}
            ouvert={confirmer}
            surConfirmation={() => void enregistrer()}
            surAnnulation={() => {
              setConfirmer(false);
            }}
          />
        </>
      ) : null}
    </section>
  );
}

type Etape = 'choix' | 'depose' | 'verifie' | 'publie';

/** Publication d'un site statique par archive : demande d'URL → dépôt en quarantaine → contrôle → publication (APP-03, SEC-13). */
export function PublicationArchive(props: {
  readonly api: ClientApi;
  readonly organisation: Organisation;
  readonly sites: readonly Application[];
  readonly surJournal: (m: string) => void;
  readonly surPublie: () => Promise<void>;
}): ReactElement {
  const { api, organisation, surJournal } = props;
  const [fichier, setFichier] = useState<File | undefined>();
  const [depot, setDepot] = useState<DepotArchive | undefined>();
  const [etape, setEtape] = useState<Etape>('choix');
  const [echec, setEchec] = useState<string | undefined>();
  const [occupe, setOccupe] = useState(false);
  const [cible, setCible] = useState('');
  const [nom, setNom] = useState('');
  const [extension, setExtension] = useState('');
  const [region, setRegion] = useState('');

  const executer = async (travail: () => Promise<void>): Promise<void> => {
    setOccupe(true);
    setEchec(undefined);
    try {
      await travail();
    } catch (e) {
      setEchec(messageErreur(e, t('commun.action_impossible')));
    } finally {
      setOccupe(false);
    }
  };
  const deposer = (): Promise<void> =>
    executer(async () => {
      if (fichier === undefined) return;
      const sha256 = await empreinteFichier(fichier);
      const d = await api.ecrire<DepotArchive>('/applications/archives', {
        organisationId: organisation.id,
        sha256,
        taille: fichier.size,
      });
      if (d.url === undefined) throw new ErreurLocale(t('applications.url_absente'));
      // Dépôt direct sur le stockage de la plateforme (URL présignée, quarantaine) : la taille et le type sont signés.
      const r = await fetch(d.url, { method: 'PUT', headers: { 'content-type': 'application/zip' }, body: fichier });
      if (!r.ok) throw new ErreurLocale(t('applications.depot_refuse', { statut: String(r.status) }));
      setDepot(d);
      setEtape('depose');
    });
  const verifier = (): Promise<void> =>
    executer(async () => {
      if (depot === undefined) return;
      const v = await api.ecrire<DepotArchive>(`/applications/archives/${depot.id}/actions/verifier`, {});
      setDepot(v);
      setEtape('verifie');
    });
  const publier = (): Promise<void> =>
    executer(async () => {
      if (depot === undefined) return;
      const source = { archive: { sha256: depot.sha256 } };
      let tache: TacheAcceptee;
      if (cible !== '')
        tache = await api.ecrire<TacheAcceptee>(`/applications/${cible}/actions/mettre_a_jour`, { source });
      else
        tache = await api.ecrire<TacheAcceptee>('/applications', {
          organisationId: organisation.id,
          manifeste: manifesteSiteStatique({
            nom,
            organisation: organisation.identifiant,
            extension,
            region,
            sha256: depot.sha256,
          }),
        });
      await api.suivreTache(tache.tacheId);
      surJournal(
        t('applications.journal_publie', {
          nom: cible === '' ? nom : (props.sites.find((s) => s.id === cible)?.nom ?? cible),
        }),
      );
      setEtape('publie');
      await props.surPublie();
    });

  return (
    <section aria-labelledby="pub-titre">
      <h2 id="pub-titre">{t('applications.publier')}</h2>
      <Note cle="applications.publier_aide" />
      <Alerte message={echec} />
      <ol className="etapes">
        <li>
          <label htmlFor="pub-fichier">
            {t('applications.archive')}
            <input
              id="pub-fichier"
              type="file"
              accept=".zip"
              onChange={(e) => {
                setFichier(e.target.files?.[0]);
                setEtape('choix');
                setDepot(undefined);
              }}
            />
          </label>
          <button
            type="button"
            disabled={occupe || fichier === undefined || etape !== 'choix'}
            onClick={() => void deposer()}
          >
            {t('applications.deposer')}
          </button>
        </li>
        <li>
          <button type="button" disabled={occupe || etape !== 'depose'} onClick={() => void verifier()}>
            {t('applications.verifier')}
          </button>
          {depot?.inventaire !== undefined ? (
            <span role="status">
              {t('applications.inventaire', {
                fichiers: String(depot.inventaire.fichiers),
                octets: String(depot.inventaire.octets),
              })}
            </span>
          ) : null}
        </li>
        <li>
          <div className="champs">
            <label htmlFor="pub-cible">
              {t('applications.cible')}
              <select
                id="pub-cible"
                value={cible}
                onChange={(e) => {
                  setCible(e.target.value);
                }}
              >
                <option value="">{t('applications.nouveau_site')}</option>
                {props.sites.map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.nom}
                  </option>
                ))}
              </select>
            </label>
            {cible === '' ? (
              <>
                <label htmlFor="pub-nom">
                  {t('applications.nom_site')}
                  <input
                    id="pub-nom"
                    value={nom}
                    onChange={(e) => {
                      setNom(e.target.value);
                    }}
                    spellCheck={false}
                  />
                </label>
                <label htmlFor="pub-ext">
                  {t('domaines.extension')}
                  <input
                    id="pub-ext"
                    value={extension}
                    onChange={(e) => {
                      setExtension(e.target.value);
                    }}
                    spellCheck={false}
                  />
                </label>
                <label htmlFor="pub-region">
                  {t('colonne.region')}
                  <input
                    id="pub-region"
                    value={region}
                    onChange={(e) => {
                      setRegion(e.target.value);
                    }}
                    spellCheck={false}
                  />
                </label>
              </>
            ) : null}
            <button
              type="button"
              className="principal"
              disabled={
                occupe || etape !== 'verifie' || (cible === '' && (nom === '' || extension === '' || region === ''))
              }
              onClick={() => void publier()}
            >
              {t('applications.publier_bouton')}
            </button>
          </div>
        </li>
      </ol>
      {etape === 'publie' ? <p role="status">{t('applications.publie')}</p> : null}
    </section>
  );
}
