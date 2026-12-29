import { useState, type ReactElement } from 'react';
import { evenementsPermis, type DefinitionMachine } from '../../../../contracts/src/machines.js';
import { t, tSi } from '../messages.js';
import { Confirmation } from './Confirmation.js';

const DESTRUCTIVES = new Set([
  'supprimer',
  'supprimer_pour_abus',
  'retirer',
  'mettre_en_quarantaine',
  'purger',
  'rejeter',
  'clore_revue',
]);
const AUTOMATIQUES = new Set([
  'terminer',
  'echouer',
  'degrader',
  'retablir',
  'perdre_signal',
  'retrouver_signal',
  'approcher_echeance',
  'echoir',
  'fin_grace',
  'fin_retention',
  'fin_quarantaine',
  'fin_blocage',
  'expirer_reservation',
  'expirer_transfert',
  'reussir_admission',
  'echouer_admission',
  'terminer_vidange',
  'inscrire',
  'admettre',
  'provisionner',
  'demarrer_tache',
]);

function libelle(evenement: string): string {
  return tSi(`machine.${evenement}`) ?? evenement;
}

/** Les actions proposées sont exactement les événements permis par la machine à états du contrat. */
export function Actions(props: {
  readonly machine: DefinitionMachine;
  readonly etat: string;
  readonly nom: string;
  readonly surAction: (evenement: string) => void;
  /** Ne garde que les événements que la route sert ET que le rôle autorise (le serveur décide en dernier). */
  readonly filtre?: (evenement: string) => boolean;
  readonly occupe?: boolean;
}): ReactElement {
  const [enAttente, setEnAttente] = useState<string | undefined>();
  const permis = evenementsPermis(props.machine, props.etat).filter(
    (e) => !AUTOMATIQUES.has(e) && (props.filtre?.(e) ?? true),
  );
  if (permis.length === 0) return <span className="discret">{t('actions.aucune')}</span>;
  return (
    <div className="actions" role="group" aria-label={t('actions.titre_de', { nom: props.nom })}>
      {permis.map((e) => (
        <button
          key={e}
          type="button"
          className={DESTRUCTIVES.has(e) ? 'danger' : ''}
          disabled={props.occupe === true}
          onClick={() => {
            if (DESTRUCTIVES.has(e)) setEnAttente(e);
            else props.surAction(e);
          }}
        >
          {libelle(e)}
        </button>
      ))}
      <Confirmation
        nom={props.nom}
        action={libelle(enAttente ?? '')}
        ouvert={enAttente !== undefined}
        surAnnulation={() => {
          setEnAttente(undefined);
        }}
        surConfirmation={() => {
          if (enAttente) props.surAction(enAttente);
          setEnAttente(undefined);
        }}
      />
    </div>
  );
}
