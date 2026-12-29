import { useId, useState, type ReactElement } from 'react';
import { t } from '../messages.js';

/** Opération de maintenance en attente de confirmation explicite. */
export interface OperationEnAttente {
  /** Libellé de l'opération, déjà traduit (« redémarrer le service x »). */
  readonly action: string;
  /** Exécute l'opération avec le motif saisi ; l'écran journalise et recharge. */
  readonly executer: (motif: string) => Promise<void>;
}

/**
 * Confirmation explicite d'une opération de maintenance (ENG-10, ADM-06) : un motif d'au moins 3 caractères ET une case à
 * cocher. Le serveur l'exige aussi (422 sans `confirmer: true`) ; ce formulaire ne fait que le rendre impossible à oublier.
 */
export function ConfirmationMotif(props: {
  readonly operation: OperationEnAttente;
  readonly occupe: boolean;
  readonly surAnnulation: () => void;
}): ReactElement {
  const id = useId();
  const [motif, setMotif] = useState('');
  const [accord, setAccord] = useState(false);
  const valide = accord && motif.trim().length >= 3;
  return (
    <form
      className="formulaire"
      aria-labelledby={`${id}-titre`}
      onSubmit={(e) => {
        e.preventDefault();
        if (valide) void props.operation.executer(motif.trim());
      }}
    >
      <h3 id={`${id}-titre`}>{t('maint.confirmer_titre', { action: props.operation.action })}</h3>
      <p className="discret">{t('maint.confirmer_aide')}</p>
      <div className="champs">
        <label htmlFor={`${id}-motif`}>
          {t('maint.confirmer_motif')}
          <input
            id={`${id}-motif`}
            value={motif}
            maxLength={500}
            autoComplete="off"
            required
            onChange={(e) => {
              setMotif(e.target.value);
            }}
          />
        </label>
        <label>
          <input
            type="checkbox"
            checked={accord}
            onChange={(e) => {
              setAccord(e.target.checked);
            }}
          />
          {t('maint.confirmer_case')}
        </label>
        <button type="submit" className="danger" disabled={!valide || props.occupe}>
          {t('maint.confirmer_valider')}
        </button>
        <button type="button" onClick={props.surAnnulation}>
          {t('maint.confirmer_annuler')}
        </button>
      </div>
    </form>
  );
}
