import { t } from '../messages.js';
import { useCallback, useEffect, useState, type ReactElement } from 'react';
import { Confirmation } from '../composants/Confirmation.js';
import type { SessionOuverte, Source } from '../donnees/source.js';

const quand = (iso: string): string =>
  new Date(iso).toLocaleString(t('app.locale'), { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });

/** ADM-05 : sessions ouvertes du compte — la courante est signalée ; toute autre peut être révoquée. */
export function Sessions(props: { readonly source: Source; readonly surJournal: (m: string) => void }): ReactElement {
  const { source, surJournal } = props;
  const [sessions, setSessions] = useState<SessionOuverte[] | undefined>();
  const [erreur, setErreur] = useState<string | undefined>();
  const [aRevoquer, setARevoquer] = useState<string | undefined>();
  const revoquer = (id: string): void => {
    setARevoquer(undefined);
    void (async () => {
      try {
        await source.revoquerSession?.(id);
        surJournal(t('sessions.revoquee'));
        await relire();
      } catch (e) {
        setErreur(e instanceof Error ? e.message : t('sessions.revocation_impossible'));
      }
    })();
  };
  const relire = useCallback(async (): Promise<void> => {
    if (source.sessions === undefined) return;
    setSessions(await source.sessions());
  }, [source]);
  useEffect(() => {
    relire().catch((e: unknown) => {
      setErreur(e instanceof Error ? e.message : t('commun.lecture_impossible'));
    });
  }, [relire]);
  if (source.sessions === undefined)
    return (
      <>
        <h1>{t('sessions.mes_sessions')}</h1>
        <p className="discret">{t('sessions.les_sessions_n_existent_qu_avec_le_plan_')}</p>
      </>
    );
  return (
    <>
      <h1>{t('sessions.mes_sessions')}</h1>
      <p className="discret">{t('sessions.une_session_se_ferme_apres_15_minutes_d_')}</p>
      {erreur !== undefined ? (
        <p className="erreur" role="alert">
          {erreur}
        </p>
      ) : null}
      <div className="tableau-defilant" role="region" aria-label={t('sessions.sessions_ouvertes')} tabIndex={0}>
        <table>
          <thead>
            <tr>
              <th scope="col">{t('sessions.ouverte_le')}</th>
              <th scope="col">{t('sessions.derniere_activite')}</th>
              <th scope="col">{t('sessions.adresse')}</th>
              <th scope="col">{t('sessions.navigateur')}</th>
              <th scope="col">{t('sessions.actions')}</th>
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
                    <span className="discret">{t('sessions.cette_session')}</span>
                  ) : (
                    <button
                      type="button"
                      className="danger"
                      onClick={() => {
                        setARevoquer(s.id);
                      }}
                    >
                      {t('sessions.revoquer')}
                    </button>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <Confirmation
        action={t('sessions.revoquer_confirmer')}
        message={t('sessions.confirmer_revocation')}
        ouvert={aRevoquer !== undefined}
        surConfirmation={() => {
          if (aRevoquer !== undefined) revoquer(aRevoquer);
        }}
        surAnnulation={() => {
          setARevoquer(undefined);
        }}
      />
    </>
  );
}
