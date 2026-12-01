import { t } from '../messages.js';
import { useCallback, useEffect, useState, type ReactElement } from 'react';
import { Confirmation } from '../composants/Confirmation.js';
import { Etat } from '../composants/Etat.js';
import {
  identifiantPropose,
  RefusSaisie,
  transitionsClient,
  type Client,
  type EtatClient,
  type Source,
} from '../donnees/source.js';

const ACTION_ETAT: Readonly<Record<EtatClient, string>> = {
  ACTIVE: 'organisation.reactiver',
  SUSPENDUE: 'organisation.suspendre',
  SUPPRIMEE: 'organisation.supprimer',
};
const date = (iso: string): string =>
  new Date(iso).toLocaleDateString(t('app.locale'), { day: 'numeric', month: 'short', year: 'numeric' });

/** Super-administrateur : créer un client (organisation), le suspendre, le réactiver ou le supprimer (ADM-08). */
export function Clients(props: {
  readonly source: Source;
  readonly surJournal: (m: string) => void;
  /** Droit d'une action de la table (contracts/droits.yaml) pour le rôle courant. */
  readonly peut?: (action: string) => boolean;
}): ReactElement {
  const peut = props.peut ?? ((): boolean => true);
  const [clients, setClients] = useState<Client[] | undefined>();
  const [occupe, setOccupe] = useState(false);
  const [echec, setEchec] = useState<string | undefined>();
  const { source, surJournal } = props;
  const relire = useCallback(async (): Promise<void> => {
    setClients(await source.clients());
  }, [source]);
  useEffect(() => {
    relire().catch((e: unknown) => {
      setEchec(e instanceof Error ? e.message : t('commun.lecture_impossible'));
    });
  }, [relire]);
  const [nom, setNom] = useState('');
  const [identifiant, setIdentifiant] = useState('');
  const [libre, setLibre] = useState(false);
  const [erreur, setErreur] = useState<{ champ: string; message: string } | undefined>();
  const [aSupprimer, setASupprimer] = useState<Client | undefined>();
  const ident = libre ? identifiant : identifiantPropose(nom);

  const creer = async (): Promise<void> => {
    setOccupe(true);
    try {
      const c = await source.creerClient(nom, ident);
      await relire();
      setNom('');
      setIdentifiant('');
      setLibre(false);
      setErreur(undefined);
      surJournal(t('journal.client_cree', { nom: c.nom, identifiant: c.identifiant }));
    } catch (e) {
      if (e instanceof RefusSaisie) setErreur({ champ: e.champ, message: e.message });
      else setErreur({ champ: '', message: e instanceof Error ? e.message : t('commun.creation_impossible') });
    } finally {
      setOccupe(false);
    }
  };
  const changer = async (c: Client, vers: EtatClient): Promise<void> => {
    setOccupe(true);
    setEchec(undefined);
    try {
      await source.changerEtatClient(c.id, vers);
      surJournal(t('journal.etat_client', { action: t(`client_action.${vers}`), nom: c.nom, etat: t(`etat.${vers}`) }));
    } catch (e) {
      setEchec(e instanceof Error ? e.message : t('commun.action_impossible'));
    } finally {
      await relire().catch(() => undefined);
      setOccupe(false);
    }
  };

  if (!peut('organisation.lire'))
    return (
      <>
        <h1>{t('clients.clients')}</h1>
        <p className="discret" role="note">
          {t('clients.votre_role_ne_donne_pas_acces_a_la_liste')}
        </p>
      </>
    );
  return (
    <>
      <h1>{t('clients.clients')}</h1>
      {peut('organisation.creer') ? null : (
        <p className="discret" role="note">
          {t('clients.lecture_seule_votre_role_ne_permet_pas_d')}
        </p>
      )}
      {peut('organisation.creer') ? (
        <form
          className="formulaire"
          onSubmit={(e) => {
            e.preventDefault();
            void creer();
          }}
          aria-describedby="aide-client"
        >
          <h2>{t('clients.nouveau_client')}</h2>
          <p id="aide-client" className="discret">
            {t('clients.une_organisation_cliente_ses_application')}
          </p>
          <div className="champs">
            <label htmlFor="client-nom">
              {t('clients.nom')}
              <input
                id="client-nom"
                value={nom}
                onChange={(e) => {
                  setNom(e.target.value);
                }}
                placeholder={t('clients.ex_cooperative_des_pecheurs')}
                aria-invalid={erreur?.champ === 'nom'}
                required
              />
            </label>
            <label htmlFor="client-identifiant">
              {t('clients.identifiant')}
              <input
                id="client-identifiant"
                value={ident}
                onChange={(e) => {
                  setLibre(true);
                  setIdentifiant(e.target.value);
                }}
                aria-invalid={erreur?.champ === 'identifiant'}
                spellCheck={false}
                required
              />
            </label>
            <button type="submit" className="principal" disabled={occupe}>
              {t('clients.creer_le_client')}
            </button>
          </div>
          {erreur !== undefined ? (
            <p className="erreur" role="alert">
              {erreur.message}
            </p>
          ) : null}
        </form>
      ) : null}

      {echec !== undefined ? (
        <p className="erreur" role="alert">
          {echec}
        </p>
      ) : null}
      {clients === undefined ? (
        <p className="discret" role="status">
          {t('clients.chargement_des_clients')}
        </p>
      ) : null}
      <div
        className="tableau-defilant"
        role="region"
        aria-label={t('clients.liste_des_clients')}
        aria-busy={occupe || clients === undefined}
        tabIndex={0}
      >
        <table>
          <thead>
            <tr>
              <th scope="col">{t('clients.nom')}</th>
              <th scope="col">{t('clients.identifiant')}</th>
              <th scope="col">{t('clients.cree_le')}</th>
              <th scope="col">{t('clients.etat')}</th>
              <th scope="col">{t('clients.actions')}</th>
            </tr>
          </thead>
          <tbody>
            {(clients ?? []).map((c) => (
              <tr key={c.id}>
                <th scope="row">{c.nom}</th>
                <td>
                  <code>{c.identifiant}</code>
                </td>
                <td>{date(c.creeLe)}</td>
                <td>
                  <Etat valeur={c.etat} />
                </td>
                <td>
                  <div className="actions" role="group" aria-label={t('clients.actions_de', { nom: c.nom })}>
                    {transitionsClient(c.etat)
                      .filter((v) => peut(ACTION_ETAT[v]))
                      .map((v) => (
                        <button
                          key={v}
                          type="button"
                          className={v === 'SUPPRIMEE' ? 'danger' : ''}
                          disabled={occupe}
                          onClick={() => {
                            if (v === 'SUPPRIMEE') setASupprimer(c);
                            else void changer(c, v);
                          }}
                        >
                          {t(`client_action.${v}`)}
                        </button>
                      ))}
                    {transitionsClient(c.etat).filter((v) => peut(ACTION_ETAT[v])).length === 0 ? (
                      <span className="discret">{t('clients.aucune_action')}</span>
                    ) : null}
                  </div>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <Confirmation
        nom={aSupprimer?.identifiant ?? ''}
        action={t('clients.supprimer_le_client')}
        ouvert={aSupprimer !== undefined}
        surAnnulation={() => {
          setASupprimer(undefined);
        }}
        surConfirmation={() => {
          if (aSupprimer) void changer(aSupprimer, 'SUPPRIMEE');
          setASupprimer(undefined);
        }}
      />
    </>
  );
}
