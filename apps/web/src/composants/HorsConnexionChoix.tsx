import { useId, type ReactElement } from 'react';
import { MODES, type ChoixSaisi, type Mode } from '../donnees/hors-connexion.js';
import { t, type Cle } from '../messages.js';

/**
 * Choix « le site s'ouvre-t-il sans Internet ? » (APP-17, CLI-30) : un interrupteur, un niveau, les pages et l'espace.
 * Désactivé par défaut. Le texte dit la conséquence : après une première visite en ligne, le site s'ouvre sans Internet.
 * L'îlot local (T4-08) n'est pas livré : proposé grisé, jamais simulé.
 */
export function HorsConnexionChoix(props: {
  readonly valeur: ChoixSaisi;
  readonly surChangement: (v: ChoixSaisi) => void;
  readonly desactive?: boolean;
}): ReactElement {
  const { valeur, surChangement } = props;
  const id = useId();
  const actif = valeur.mode !== 'desactive';
  return (
    <fieldset aria-describedby={`${id}-aide`}>
      <legend>{t('hc.titre')}</legend>
      <p>
        <label>
          <input
            type="checkbox"
            checked={actif}
            disabled={props.desactive}
            onChange={(e) => {
              surChangement({ ...valeur, mode: e.target.checked ? 'lecture' : 'desactive' });
            }}
          />{' '}
          {t('hc.interrupteur')}
        </label>
      </p>
      <p id={`${id}-aide`} className="discret">
        {t('hc.explication')}
      </p>
      {actif ? (
        <div className="champs">
          <label htmlFor={`${id}-niveau`}>
            {t('hc.niveau')}
            <select
              id={`${id}-niveau`}
              value={valeur.mode}
              disabled={props.desactive}
              onChange={(e) => {
                surChangement({ ...valeur, mode: e.target.value as Mode });
              }}
            >
              {MODES.filter((m) => m !== 'desactive').map((m) => (
                <option key={m} value={m} disabled={m === 'ilot_local'}>
                  {t(`hc.mode.${m}` as Cle)}
                </option>
              ))}
            </select>
          </label>
          <p className="discret">{t(`hc.mode.${valeur.mode}.aide` as Cle)}</p>
          <label htmlFor={`${id}-routes`}>
            {t('hc.routes')}
            <textarea
              id={`${id}-routes`}
              rows={3}
              spellCheck={false}
              value={valeur.routes}
              disabled={props.desactive}
              onChange={(e) => {
                surChangement({ ...valeur, routes: e.target.value });
              }}
            />
          </label>
          <label htmlFor={`${id}-quota`}>
            {t('hc.quota')}
            <input
              id={`${id}-quota`}
              type="number"
              min={1}
              max={1024}
              value={valeur.quotaMb}
              disabled={props.desactive}
              onChange={(e) => {
                surChangement({ ...valeur, quotaMb: e.target.value });
              }}
            />
          </label>
        </div>
      ) : null}
    </fieldset>
  );
}
