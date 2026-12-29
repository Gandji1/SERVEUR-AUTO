import { useState, type ReactElement, type ReactNode } from 'react';
import { ClientApi, messageErreur } from '../donnees/api.js';
import type { Organisation } from '../donnees/types-api.js';
import { t } from '../messages.js';
import { Alerte, Note } from './Lecture.js';

export interface AccesLocataire {
  readonly api: ClientApi;
  readonly organisation: Organisation;
}

/**
 * Accès d'un locataire par jeton d'API (API-05) : les routes d'application, de consommation et de jetons du contrat ne
 * servent que ces jetons. Le jeton est tenu EN MÉMOIRE de la page (jamais stocké ni journalisé) et n'est envoyé qu'à la
 * même origine. Les sessions du realm « locataires » ne sont pas construites (D32) : écart signalé à l'écran.
 */
export function PorteJeton(props: {
  readonly acces: AccesLocataire | undefined;
  readonly surAcces: (a: AccesLocataire | undefined) => void;
  readonly enfants: (a: AccesLocataire) => ReactNode;
  readonly titre: ReactNode;
}): ReactElement {
  const [jeton, setJeton] = useState('');
  const [organisationId, setOrganisationId] = useState('');
  const [echec, setEchec] = useState<string | undefined>();
  const [occupe, setOccupe] = useState(false);
  if (props.acces !== undefined)
    return (
      <>
        <p className="discret">
          {t('acces.connecte_comme', { nom: props.acces.organisation.nom })}{' '}
          <button
            type="button"
            onClick={() => {
              props.surAcces(undefined);
            }}
          >
            {t('acces.oublier')}
          </button>
        </p>
        {props.enfants(props.acces)}
      </>
    );
  const ouvrir = async (): Promise<void> => {
    setOccupe(true);
    setEchec(undefined);
    try {
      const api = new ClientApi({ jeton });
      const organisation = await api.lire<Organisation>(`/organizations/${encodeURIComponent(organisationId.trim())}`);
      setJeton('');
      props.surAcces({ api, organisation });
    } catch (e) {
      setEchec(messageErreur(e, t('commun.lecture_impossible')));
    } finally {
      setOccupe(false);
    }
  };
  return (
    <>
      {props.titre}
      <form
        className="formulaire"
        onSubmit={(e) => {
          e.preventDefault();
          void ouvrir();
        }}
      >
        <h2>{t('acces.titre')}</h2>
        <Note cle="acces.aide" />
        <div className="champs">
          <label htmlFor="acces-org">
            {t('acces.organisation')}
            <input
              id="acces-org"
              value={organisationId}
              onChange={(e) => {
                setOrganisationId(e.target.value);
              }}
              spellCheck={false}
              autoComplete="off"
              required
            />
          </label>
          <label htmlFor="acces-jeton">
            {t('acces.jeton')}
            <input
              id="acces-jeton"
              type="password"
              value={jeton}
              onChange={(e) => {
                setJeton(e.target.value);
              }}
              spellCheck={false}
              autoComplete="off"
              required
            />
          </label>
          <button type="submit" className="principal" disabled={occupe}>
            {t('acces.ouvrir')}
          </button>
        </div>
        <Alerte message={echec} />
      </form>
    </>
  );
}
