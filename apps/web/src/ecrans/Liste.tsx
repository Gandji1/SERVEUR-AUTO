import { useState, type ReactElement } from 'react';
import { appliquer, type DefinitionMachine } from '../../../../contracts/src/machines.js';
import { Actions } from '../composants/Actions.js';
import { Etat } from '../composants/Etat.js';
import { t, tSi, type Cle } from '../messages.js';

export interface Colonne<L> {
  readonly titre: Cle;
  readonly valeur: (l: L) => string;
}

/**
 * Liste générique d'objets d'une machine à états : les transitions sont appliquées par le moteur du contrat
 * (aucune transition interdite ne peut être déclenchée depuis l'interface).
 */
export function Liste<L extends { readonly id: string; readonly nom: string; readonly etat: string }>(props: {
  readonly titre: Cle;
  readonly machine: DefinitionMachine;
  readonly lignes: readonly L[];
  readonly colonnes: readonly Colonne<L>[];
  readonly surJournal: (m: string) => void;
}): ReactElement {
  const [lignes, setLignes] = useState(props.lignes);
  return (
    <>
      <h1>{t(props.titre)}</h1>
      <div className="tableau-defilant" role="region" aria-label={t(props.titre)} tabIndex={0}>
        <table>
          <thead>
            <tr>
              <th scope="col">{t('colonne.nom')}</th>
              {props.colonnes.map((c) => (
                <th scope="col" key={c.titre}>
                  {t(c.titre)}
                </th>
              ))}
              <th scope="col">{t('colonne.etat')}</th>
              <th scope="col">{t('actions.titre')}</th>
            </tr>
          </thead>
          <tbody>
            {lignes.map((l) => (
              <tr key={l.id}>
                <th scope="row">{l.nom}</th>
                {props.colonnes.map((c) => (
                  <td key={c.titre}>{c.valeur(l)}</td>
                ))}
                <td>
                  <Etat valeur={l.etat} />
                </td>
                <td>
                  <Actions
                    machine={props.machine}
                    etat={l.etat}
                    nom={l.nom}
                    surAction={(evenement) => {
                      const r = appliquer(props.machine, l.etat, evenement);
                      if (!r.ok) return;
                      setLignes((xs) => xs.map((x) => (x.id === l.id ? { ...x, etat: r.etat } : x)));
                      props.surJournal(
                        t('etat.envoye', {
                          action: tSi(`machine.${evenement}`) ?? evenement,
                          nom: l.nom,
                          etat: tSi(`etat.${r.etat}`) ?? r.etat,
                        }),
                      );
                    }}
                  />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </>
  );
}
