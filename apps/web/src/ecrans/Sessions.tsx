import { useCallback, useEffect, useState, type ReactElement } from 'react';
import type { SessionOuverte, Source } from '../donnees/source.js';

const quand = (iso: string): string =>
  new Date(iso).toLocaleString('fr-FR', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });

/** ADM-05 : sessions ouvertes du compte — la courante est signalée ; toute autre peut être révoquée. */
export function Sessions(props: { readonly source: Source; readonly surJournal: (m: string) => void }): ReactElement {
  const { source, surJournal } = props;
  const [sessions, setSessions] = useState<SessionOuverte[] | undefined>();
  const [erreur, setErreur] = useState<string | undefined>();
  const relire = useCallback(async (): Promise<void> => {
    if (source.sessions === undefined) return;
    setSessions(await source.sessions());
  }, [source]);
  useEffect(() => {
    relire().catch((e: unknown) => {
      setErreur(e instanceof Error ? e.message : 'Lecture impossible.');
    });
  }, [relire]);
  if (source.sessions === undefined)
    return (
      <>
        <h1>Mes sessions</h1>
        <p className="discret">Les sessions n’existent qu’avec le plan de contrôle (hors démonstration).</p>
      </>
    );
  return (
    <>
      <h1>Mes sessions</h1>
      <p className="discret">
        Une session se ferme après 15 minutes d’inactivité et au plus tard 12 heures après la connexion.
      </p>
      {erreur !== undefined ? (
        <p className="erreur" role="alert">
          {erreur}
        </p>
      ) : null}
      <div className="tableau-defilant" role="region" aria-label="Sessions ouvertes" tabIndex={0}>
        <table>
          <thead>
            <tr>
              <th scope="col">Ouverte le</th>
              <th scope="col">Dernière activité</th>
              <th scope="col">Adresse</th>
              <th scope="col">Navigateur</th>
              <th scope="col">Actions</th>
            </tr>
          </thead>
          <tbody>
            {(sessions ?? []).map((s) => (
              <tr key={s.id}>
                <th scope="row">{quand(s.creeLe)}</th>
                <td>{quand(s.derniereActivite)}</td>
                <td>{s.adresse ?? '—'}</td>
                <td>{s.agent ?? '—'}</td>
                <td>
                  {s.courante ? (
                    <span className="discret">Cette session</span>
                  ) : (
                    <button
                      type="button"
                      className="danger"
                      onClick={() => {
                        void (async () => {
                          try {
                            await source.revoquerSession?.(s.id);
                            surJournal('Session révoquée');
                            await relire();
                          } catch (e) {
                            setErreur(e instanceof Error ? e.message : 'Révocation impossible.');
                          }
                        })();
                      }}
                    >
                      Révoquer
                    </button>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </>
  );
}
