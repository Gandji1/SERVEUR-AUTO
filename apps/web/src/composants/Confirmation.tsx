import { useEffect, useId, useRef, useState, type ReactElement } from 'react';
import { t } from '../messages.js';

/**
 * ADM-07 et APP-02 : confirmation explicite d'une action destructive — le nom exact doit être saisi.
 * Boîte de dialogue modale native (focus piégé, Échap pour annuler).
 */
export function Confirmation(props: {
  /** Nom exact à saisir ; absent pour une action réversible côté compte (révocation d'une session). */
  readonly nom?: string;
  readonly action: string;
  readonly message?: string;
  /** Titre de la boîte quand l'action n'est pas destructive (par défaut : « Action destructive »). */
  readonly titre?: string;
  readonly ouvert: boolean;
  readonly surConfirmation: () => void;
  readonly surAnnulation: () => void;
}): ReactElement {
  const boite = useRef<HTMLDialogElement>(null);
  const [saisie, setSaisie] = useState('');
  const id = useId();
  useEffect(() => {
    const d = boite.current;
    if (props.ouvert && d && !d.open) {
      setSaisie('');
      d.showModal();
    }
    if (!props.ouvert && d?.open) d.close();
  }, [props.ouvert]);
  return (
    <dialog ref={boite} className="confirmation" aria-labelledby={`${id}-titre`} onCancel={props.surAnnulation}>
      <h2 id={`${id}-titre`}>
        {props.titre ?? t('confirmation.titre')} : {props.action}
      </h2>
      <p>{props.message ?? t('confirmation.irreversible')}</p>
      {props.nom !== undefined ? (
        <>
          <label htmlFor={`${id}-nom`}>
            {t('confirmation.saisir')} <strong>{props.nom}</strong>
          </label>
          <input
            id={`${id}-nom`}
            autoComplete="off"
            spellCheck={false}
            value={saisie}
            onChange={(e) => {
              setSaisie(e.target.value);
            }}
          />
        </>
      ) : null}
      <div className="boutons">
        <button type="button" onClick={props.surAnnulation}>
          {t('confirmation.annuler')}
        </button>
        <button
          type="button"
          className="danger"
          disabled={props.nom !== undefined && saisie !== props.nom}
          onClick={props.surConfirmation}
        >
          {t('confirmation.valider')}
        </button>
      </div>
    </dialog>
  );
}
