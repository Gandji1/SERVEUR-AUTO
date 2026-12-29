import { useState, type ReactElement } from 'react';
import { Confirmation } from '../composants/Confirmation.js';
import { Etat } from '../composants/Etat.js';
import { Alerte, date, Note, TableDonnees, useLecture } from '../composants/Lecture.js';
import { enregistrerFichier } from '../composants/Telechargement.js';
import { messageErreur, type ClientApi } from '../donnees/api.js';
import type { Peut } from '../donnees/droits-ecrans.js';
import type { Application, Sauvegarde } from '../donnees/types-api.js';
import { t, tSi } from '../messages.js';

interface ResultatRestauration {
  readonly restaures: string[];
  readonly ignores?: string[];
  readonly conforme?: boolean;
  readonly verifications?: { readonly element: string; readonly conforme: boolean; readonly detail: string }[];
}
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

/**
 * Sauvegardes (TDR §11.2, BAK-02 à BAK-06) : catalogue, restauration (complète, par éléments, vers l'origine ou un espace isolé),
 * téléchargement CHIFFRÉ, suppression selon la rétention, preuves de test. Planification et lancement manuel n'ont pas de
 * route : non livrés. Le serveur juge le droit (`sauvegarde.restaurer`, `sauvegarde.telecharger`).
 */
export function Sauvegardes(props: {
  readonly api: ClientApi;
  readonly surJournal: (m: string) => void;
  readonly peut?: Peut;
  /** Applications proposées (portail) ; absentes : l'identifiant de l'application est saisi (console de la plateforme). */
  readonly applications?: readonly Application[];
}): ReactElement {
  const { api, surJournal } = props;
  const peut = props.peut ?? ((): boolean => true);
  const [appId, setAppId] = useState('');
  const [courante, setCourante] = useState<string | undefined>();
  const liste = useLecture(
    () =>
      courante === undefined ? Promise.resolve(undefined) : api.tout<Sauvegarde>(`/applications/${courante}/backups`),
    courante,
  );
  const [echec, setEchec] = useState<string | undefined>();
  const [occupe, setOccupe] = useState(false);
  const [aRestaurer, setARestaurer] = useState<Sauvegarde | undefined>();
  const [aSupprimer, setASupprimer] = useState<Sauvegarde | undefined>();
  const [resultat, setResultat] = useState<ResultatRestauration | undefined>();
  const [portee, setPortee] = useState<'application' | 'elements'>('application');
  const [choix, setChoix] = useState<string[]>([]);
  const [lieu, setLieu] = useState<'origine' | 'isole'>('isole');
  const [espace, setEspace] = useState('');
  const [aConfirmer, setAConfirmer] = useState(false);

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
  const ouvrir = (id: string): void => {
    // Même application : la liste est relue (de nouvelles sauvegardes ont pu aboutir).
    if (id === courante) void liste.recharger();
    setCourante(id);
    setResultat(undefined);
    setARestaurer(undefined);
  };
  const restaurer = (s: Sauvegarde): Promise<void> =>
    executer(async () => {
      const cible = lieu === 'origine' ? { lieu } : { lieu, espace };
      const r = await api.ecrire<ResultatRestauration>(
        `/applications/${courante ?? ''}/backups/${s.id}/actions/restaurer`,
        {
          cible,
          ...(portee === 'application' ? { application: true } : { elements: choix }),
        },
      );
      setResultat(r);
      setARestaurer(undefined);
      surJournal(t('sauvegardes.journal_restauree', { debut: date(s.debut) }));
    });
  const supprimer = (s: Sauvegarde): Promise<void> =>
    executer(async () => {
      await api.ecrire(`/applications/${courante ?? ''}/backups/${s.id}/actions/supprimer`, {});
      surJournal(t('sauvegardes.journal_supprimee', { debut: date(s.debut) }));
      await liste.recharger();
    });
  const telecharger = (s: Sauvegarde, element: string): Promise<void> =>
    executer(async () => {
      const r = await api.octets(
        `/applications/${courante ?? ''}/backups/${s.id}/elements/${encodeURIComponent(element)}/download`,
      );
      enregistrerFichier(`${element}.age`, r.octets);
      surJournal(t('sauvegardes.journal_telechargee', { element, somme: r.sha256 ?? t('commun.tiret') }));
    });

  return (
    <>
      <h1>{t('nav.sauvegardes')}</h1>
      <Alerte message={echec ?? liste.erreur} />
      <form
        className="formulaire"
        onSubmit={(e) => {
          e.preventDefault();
          ouvrir(appId.trim());
        }}
      >
        <div className="champs">
          {props.applications !== undefined ? (
            <label htmlFor="sau-app">
              {t('sauvegardes.application')}
              <select
                id="sau-app"
                value={appId}
                onChange={(e) => {
                  setAppId(e.target.value);
                }}
                required
              >
                <option value="">{t('commun.choisir')}</option>
                {props.applications.map((a) => (
                  <option key={a.id} value={a.id}>
                    {a.nom}
                  </option>
                ))}
              </select>
            </label>
          ) : (
            <label htmlFor="sau-app">
              {t('sauvegardes.application_id')}
              <input
                id="sau-app"
                value={appId}
                onChange={(e) => {
                  setAppId(e.target.value);
                }}
                spellCheck={false}
                autoComplete="off"
                required
              />
            </label>
          )}
          <button type="submit" className="principal" disabled={!UUID.test(appId.trim())}>
            {t('sauvegardes.afficher')}
          </button>
        </div>
      </form>
      <Note cle="sauvegardes.non_livre" />
      {courante === undefined ? null : (
        <TableDonnees<Sauvegarde>
          nom="sauvegardes.liste"
          lignes={liste.valeur}
          cle={(s) => s.id}
          occupe={occupe}
          vide="sauvegardes.aucune"
          colonnes={[
            { titre: 'sauvegardes.debut', entete: true, cellule: (s) => date(s.debut) },
            { titre: 'sauvegardes.declencheur', cellule: (s) => tSi(`declencheur.${s.declencheur}`) ?? s.declencheur },
            { titre: 'colonne.etat', cellule: (s) => <Etat valeur={s.etat} /> },
            { titre: 'sauvegardes.retention', cellule: (s) => date(s.retentionJusquA) },
            {
              titre: 'sauvegardes.preuve',
              cellule: (s) => (s.validee ? t('sauvegardes.validee') : t('sauvegardes.jamais_restauree')),
            },
            {
              titre: 'sauvegardes.elements',
              cellule: (s) => (s.elements ?? []).map((e) => e.nom).join(', ') || t('commun.tiret'),
            },
            {
              titre: 'actions.titre',
              cellule: (s) => (
                <div
                  className="actions"
                  role="group"
                  aria-label={t('sauvegardes.actions_de', { debut: date(s.debut) })}
                >
                  {peut('sauvegarde.restaurer') && s.etat === 'REUSSIE' ? (
                    <button
                      type="button"
                      disabled={occupe}
                      onClick={() => {
                        setARestaurer(s);
                        setChoix([]);
                        setResultat(undefined);
                      }}
                    >
                      {t('sauvegardes.restaurer')}
                    </button>
                  ) : null}
                  {peut('sauvegarde.telecharger') && s.etat === 'REUSSIE'
                    ? (s.elements ?? []).map((e) => (
                        <button key={e.nom} type="button" disabled={occupe} onClick={() => void telecharger(s, e.nom)}>
                          {t('sauvegardes.telecharger', { element: e.nom })}
                        </button>
                      ))
                    : null}
                  {peut('sauvegarde.restaurer') && s.etat === 'REUSSIE' ? (
                    <button
                      type="button"
                      className="danger"
                      disabled={occupe}
                      onClick={() => {
                        setASupprimer(s);
                      }}
                    >
                      {t('sauvegardes.supprimer')}
                    </button>
                  ) : null}
                </div>
              ),
            },
          ]}
        />
      )}
      {aRestaurer !== undefined ? (
        <section aria-labelledby="sau-rest">
          <h2 id="sau-rest">{t('sauvegardes.restaurer_titre', { debut: date(aRestaurer.debut) })}</h2>
          <form
            className="formulaire"
            onSubmit={(e) => {
              e.preventDefault();
              if (lieu === 'origine') setAConfirmer(true);
              else void restaurer(aRestaurer);
            }}
          >
            <fieldset>
              <legend>{t('sauvegardes.portee')}</legend>
              <label>
                <input
                  type="radio"
                  name="portee"
                  checked={portee === 'application'}
                  onChange={() => {
                    setPortee('application');
                  }}
                />
                {t('sauvegardes.portee_application')}
              </label>
              <label>
                <input
                  type="radio"
                  name="portee"
                  checked={portee === 'elements'}
                  onChange={() => {
                    setPortee('elements');
                  }}
                />
                {t('sauvegardes.portee_elements')}
              </label>
              {portee === 'elements'
                ? (aRestaurer.elements ?? []).map((e) => (
                    <label key={e.nom}>
                      <input
                        type="checkbox"
                        checked={choix.includes(e.nom)}
                        onChange={(ev) => {
                          setChoix((c) => (ev.target.checked ? [...c, e.nom] : c.filter((x) => x !== e.nom)));
                        }}
                      />
                      {e.nom}
                    </label>
                  ))
                : null}
            </fieldset>
            <fieldset>
              <legend>{t('sauvegardes.cible')}</legend>
              <label>
                <input
                  type="radio"
                  name="cible"
                  checked={lieu === 'isole'}
                  onChange={() => {
                    setLieu('isole');
                  }}
                />
                {t('sauvegardes.cible_isole')}
              </label>
              <label>
                <input
                  type="radio"
                  name="cible"
                  checked={lieu === 'origine'}
                  onChange={() => {
                    setLieu('origine');
                  }}
                />
                {t('sauvegardes.cible_origine')}
              </label>
              {lieu === 'isole' ? (
                <label htmlFor="sau-espace">
                  {t('sauvegardes.espace')}
                  <input
                    id="sau-espace"
                    value={espace}
                    onChange={(e) => {
                      setEspace(e.target.value);
                    }}
                    spellCheck={false}
                    pattern="[a-z0-9_]{1,30}"
                    required
                  />
                </label>
              ) : null}
            </fieldset>
            <div className="boutons">
              <button
                type="button"
                onClick={() => {
                  setARestaurer(undefined);
                }}
              >
                {t('confirmation.annuler')}
              </button>
              <button
                type="submit"
                className="principal"
                disabled={occupe || (portee === 'elements' && choix.length === 0)}
              >
                {t('sauvegardes.lancer_restauration')}
              </button>
            </div>
          </form>
        </section>
      ) : null}
      {resultat !== undefined ? (
        <section aria-labelledby="sau-res" role="status">
          <h2 id="sau-res">{t('sauvegardes.resultat')}</h2>
          <p>{t('sauvegardes.restaures', { elements: resultat.restaures.join(', ') })}</p>
          <p className={resultat.conforme === false ? 'erreur' : ''}>
            {resultat.conforme === undefined
              ? t('sauvegardes.controle_absent')
              : resultat.conforme
                ? t('sauvegardes.conforme')
                : t('sauvegardes.ecart')}
          </p>
          <ul>
            {(resultat.verifications ?? []).map((v) => (
              <li key={v.element}>
                {t(v.conforme ? 'sauvegardes.verif_ok' : 'sauvegardes.verif_ecart', {
                  element: v.element,
                  detail: v.detail,
                })}
              </li>
            ))}
          </ul>
        </section>
      ) : null}
      <Confirmation
        nom={t('sauvegardes.mot_confirmation')}
        action={t('sauvegardes.cible_origine')}
        message={t('sauvegardes.confirmer_origine')}
        ouvert={aConfirmer}
        surAnnulation={() => {
          setAConfirmer(false);
        }}
        surConfirmation={() => {
          setAConfirmer(false);
          if (aRestaurer !== undefined) void restaurer(aRestaurer);
        }}
      />
      <Confirmation
        nom={t('sauvegardes.mot_confirmation')}
        action={t('sauvegardes.supprimer')}
        message={t('sauvegardes.confirmer_suppression')}
        ouvert={aSupprimer !== undefined}
        surAnnulation={() => {
          setASupprimer(undefined);
        }}
        surConfirmation={() => {
          const s = aSupprimer;
          setASupprimer(undefined);
          if (s !== undefined) void supprimer(s);
        }}
      />
      {peut('sauvegarde.restaurer') ? <ExercicePerteDeSite api={api} surJournal={surJournal} /> : null}
    </>
  );
}

/** BAK-06, TST-22 : consigne le résultat d'un exercice de perte de site fait sur machines vierges (hors de l'API). */
export function ExercicePerteDeSite(props: {
  readonly api: ClientApi;
  readonly surJournal: (m: string) => void;
}): ReactElement {
  const [site, setSite] = useState('');
  const [debut, setDebut] = useState('');
  const [fin, setFin] = useState('');
  const [rto, setRto] = useState('');
  const [preuve, setPreuve] = useState('');
  const [reussi, setReussi] = useState(false);
  const [echec, setEchec] = useState<string | undefined>();
  const [etat, setEtat] = useState<string | undefined>();
  const envoyer = async (): Promise<void> => {
    setEchec(undefined);
    setEtat(undefined);
    try {
      const r = await props.api.ecrire<{ id: string; etat: string }>('/exercices/perte-de-site', {
        site,
        debut: new Date(debut).toISOString(),
        fin: new Date(fin).toISOString(),
        rtoSecondes: Number(rto),
        preuve,
        reussi,
      });
      setEtat(r.etat);
      props.surJournal(t('sauvegardes.journal_exercice', { site, etat: tSi(`etat.${r.etat}`) ?? r.etat }));
    } catch (e) {
      setEchec(messageErreur(e, t('commun.creation_impossible')));
    }
  };
  return (
    <section aria-labelledby="sau-ex">
      <h2 id="sau-ex">{t('sauvegardes.exercice')}</h2>
      <Note cle="sauvegardes.exercice_aide" />
      <form
        className="formulaire"
        onSubmit={(e) => {
          e.preventDefault();
          void envoyer();
        }}
      >
        <div className="champs">
          <label htmlFor="ex-site">
            {t('sauvegardes.ex_site')}
            <input
              id="ex-site"
              value={site}
              onChange={(e) => {
                setSite(e.target.value);
              }}
              spellCheck={false}
              required
            />
          </label>
          <label htmlFor="ex-debut">
            {t('sauvegardes.ex_debut')}
            <input
              id="ex-debut"
              type="datetime-local"
              value={debut}
              onChange={(e) => {
                setDebut(e.target.value);
              }}
              required
            />
          </label>
          <label htmlFor="ex-fin">
            {t('sauvegardes.ex_fin')}
            <input
              id="ex-fin"
              type="datetime-local"
              value={fin}
              onChange={(e) => {
                setFin(e.target.value);
              }}
              required
            />
          </label>
          <label htmlFor="ex-rto">
            {t('sauvegardes.ex_rto')}
            <input
              id="ex-rto"
              type="number"
              min={1}
              value={rto}
              onChange={(e) => {
                setRto(e.target.value);
              }}
              required
            />
          </label>
          <label htmlFor="ex-preuve">
            {t('sauvegardes.ex_preuve')}
            <input
              id="ex-preuve"
              value={preuve}
              onChange={(e) => {
                setPreuve(e.target.value);
              }}
              spellCheck={false}
              required
            />
          </label>
          <label htmlFor="ex-reussi">
            <input
              id="ex-reussi"
              type="checkbox"
              checked={reussi}
              onChange={(e) => {
                setReussi(e.target.checked);
              }}
            />
            {t('sauvegardes.ex_reussi')}
          </label>
          <button type="submit" className="principal">
            {t('sauvegardes.ex_enregistrer')}
          </button>
        </div>
      </form>
      <Alerte message={echec} />
      {etat !== undefined ? (
        <p role="status">{t('sauvegardes.ex_resultat', { etat: tSi(`etat.${etat}`) ?? etat })}</p>
      ) : null}
    </section>
  );
}
