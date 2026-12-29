import { useCallback, useEffect, useRef, useState, type ReactElement, type ReactNode } from 'react';
import { messageErreur } from '../donnees/api.js';
import { t, type Cle } from '../messages.js';

/** Lecture asynchrone d'un écran : valeur, erreur rendue en français, rechargement explicite. */
export function useLecture<T>(
  charger: () => Promise<T>,
  /** Clé de la lecture : elle est refaite quand elle change (identifiant choisi à l'écran). */
  cleLecture?: string,
): {
  readonly valeur: T | undefined;
  readonly erreur: string | undefined;
  readonly recharger: () => Promise<void>;
} {
  const [valeur, setValeur] = useState<T | undefined>();
  const [erreur, setErreur] = useState<string | undefined>();
  const courant = useRef(charger);
  courant.current = charger;
  const recharger = useCallback(async (): Promise<void> => {
    try {
      setValeur(await courant.current());
      setErreur(undefined);
    } catch (e) {
      setErreur(messageErreur(e, t('commun.lecture_impossible')));
    }
  }, []);
  useEffect(() => {
    void recharger();
  }, [recharger, cleLecture]);
  return { valeur, erreur, recharger };
}

/** Message d'erreur annoncé aux lecteurs d'écran (role=alert). */
export function Alerte(props: { readonly message: string | undefined }): ReactElement | null {
  return props.message === undefined ? null : (
    <p className="erreur" role="alert">
      {props.message}
    </p>
  );
}

export function Chargement(props: { readonly cle?: Cle }): ReactElement {
  return (
    <p className="discret" role="status">
      {t(props.cle ?? 'commun.chargement')}
    </p>
  );
}

export interface ColonneDonnees<L> {
  readonly titre: Cle;
  readonly cellule: (l: L) => ReactNode;
  /** Première colonne : en-tête de ligne. */
  readonly entete?: boolean;
}

/** Tableau accessible (région défilante au clavier, en-têtes de colonne et de ligne). */
export function TableDonnees<L>(props: {
  readonly nom: Cle;
  readonly lignes: readonly L[] | undefined;
  readonly cle: (l: L) => string;
  readonly colonnes: readonly ColonneDonnees<L>[];
  readonly vide?: Cle;
  readonly occupe?: boolean;
}): ReactElement {
  return (
    <>
      {props.lignes === undefined ? <Chargement /> : null}
      <div
        className="tableau-defilant"
        role="region"
        aria-label={t(props.nom)}
        aria-busy={props.occupe === true}
        tabIndex={0}
      >
        <table>
          <thead>
            <tr>
              {props.colonnes.map((c) => (
                <th scope="col" key={c.titre}>
                  {t(c.titre)}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {(props.lignes ?? []).map((l) => (
              <tr key={props.cle(l)}>
                {props.colonnes.map((c) =>
                  c.entete === true ? (
                    <th scope="row" key={c.titre}>
                      {c.cellule(l)}
                    </th>
                  ) : (
                    <td key={c.titre}>{c.cellule(l)}</td>
                  ),
                )}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {props.lignes?.length === 0 ? <p className="discret">{t(props.vide ?? 'commun.aucun_element')}</p> : null}
    </>
  );
}

/** Note de périmètre : ce que l'écran ne fait pas encore faute de route, dite telle quelle (aucune donnée inventée). */
export function Note(props: {
  readonly cle: Cle;
  readonly parametres?: Readonly<Record<string, string>>;
}): ReactElement {
  return (
    <p className="discret" role="note">
      {t(props.cle, props.parametres)}
    </p>
  );
}

export const date = (iso: string | null | undefined): string =>
  iso === null || iso === undefined
    ? t('commun.tiret')
    : new Date(iso).toLocaleString(t('app.locale'), {
        day: 'numeric',
        month: 'short',
        year: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
      });
