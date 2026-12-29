import { useState, type ReactElement } from 'react';
import { Confirmation } from '../composants/Confirmation.js';
import { Etat } from '../composants/Etat.js';
import { Alerte, date, Note, TableDonnees, useLecture } from '../composants/Lecture.js';
import { messageErreur, type ClientApi } from '../donnees/api.js';
import type { Peut } from '../donnees/droits-ecrans.js';
import type { EntreeJournalSortie, RegleSortie, ServiceTransverse, VueService } from '../donnees/types-api.js';
import { t, tSi } from '../messages.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const SHA = /^[0-9a-f]{64}$/;

/**
 * Services de l'écosystème (TDR §11.2, SVC-11 à SVC-13) : catalogue et état de chaque service dans la région servie,
 * enregistrement, rapport d'essais, activation (permise après essais réussis), approbation des sorties contrôlées.
 * Les quotas de SMS et d'appels n'ont pas de route : non livrés. `bridge` reste refusé tant que le MOA n'a pas fourni D33.
 */
export function Services(props: {
  readonly api: ClientApi;
  readonly surJournal: (m: string) => void;
  readonly peut?: Peut;
}): ReactElement {
  const { api, surJournal } = props;
  const peut = props.peut ?? ((): boolean => true);
  const services = useLecture(() => api.tout<VueService>('/services'));
  const [echec, setEchec] = useState<string | undefined>();
  const [occupe, setOccupe] = useState(false);
  const [saisie, setSaisie] = useState<{ code: string; mode: 'enregistrer' | 'essais' } | undefined>();
  const [application, setApplication] = useState('');
  const [resultat, setResultat] = useState<'REUSSI' | 'ECHEC'>('REUSSI');
  const [couverts, setCouverts] = useState('');
  const [reference, setReference] = useState('');
  const [empreinte, setEmpreinte] = useState('');
  const gerer = peut('region.gerer');

  const executer = async (travail: () => Promise<void>): Promise<void> => {
    setOccupe(true);
    setEchec(undefined);
    try {
      await travail();
    } catch (e) {
      setEchec(messageErreur(e, t('commun.action_impossible')));
    } finally {
      await services.recharger();
      setOccupe(false);
    }
  };
  const activer = (v: VueService, action: 'activer' | 'desactiver'): Promise<void> =>
    executer(async () => {
      await api.ecrire<ServiceTransverse>(`/services/${v.code}/actions/${action}`, {});
      surJournal(
        t('services.journal_action', {
          action: t(action === 'activer' ? 'machine.activer' : 'machine.desactiver'),
          service: v.titre,
        }),
      );
    });
  const valider = (): Promise<void> =>
    executer(async () => {
      if (saisie === undefined) return;
      if (saisie.mode === 'enregistrer')
        await api.ecrire('/services', { code: saisie.code, applicationId: application.trim() });
      else
        await api.ecrire(`/services/${saisie.code}/tests`, {
          resultat,
          couverts: couverts.split(/[\s,]+/).filter((c) => c !== ''),
          reference,
          empreinte,
        });
      surJournal(t('services.journal_saisie', { service: saisie.code }));
      setSaisie(undefined);
    });

  return (
    <>
      <h1>{t('nav.services')}</h1>
      <Alerte message={echec ?? services.erreur} />
      <Note cle="services.non_livre" />
      <TableDonnees<VueService>
        nom="services.liste"
        lignes={services.valeur}
        cle={(v) => v.code}
        occupe={occupe}
        colonnes={[
          { titre: 'services.service', entete: true, cellule: (v) => v.titre },
          { titre: 'services.region', cellule: (v) => v.service?.region ?? t('commun.tiret') },
          { titre: 'colonne.etat', cellule: (v) => <Etat valeur={v.etat} /> },
          {
            titre: 'services.essais',
            cellule: (v) =>
              v.service?.resultatTests === undefined
                ? t('services.essais_aucun')
                : (tSi(`etat.${v.service.resultatTests}`) ?? v.service.resultatTests),
          },
          { titre: 'services.requis', cellule: (v) => v.essaisRequis.join(', ') },
          {
            titre: 'actions.titre',
            cellule: (v) =>
              gerer ? (
                <div className="actions" role="group" aria-label={t('services.actions_de', { service: v.titre })}>
                  {v.etat === 'NON_ENREGISTRE' ? (
                    <button
                      type="button"
                      disabled={occupe}
                      onClick={() => {
                        setSaisie({ code: v.code, mode: 'enregistrer' });
                      }}
                    >
                      {t('services.enregistrer')}
                    </button>
                  ) : (
                    <button
                      type="button"
                      disabled={occupe}
                      onClick={() => {
                        setSaisie({ code: v.code, mode: 'essais' });
                      }}
                    >
                      {t('services.rapport')}
                    </button>
                  )}
                  {v.etat === 'INACTIF' ? (
                    <button type="button" disabled={occupe} onClick={() => void activer(v, 'activer')}>
                      {t('machine.activer')}
                    </button>
                  ) : null}
                  {v.etat === 'ACTIF' ? (
                    <button type="button" disabled={occupe} onClick={() => void activer(v, 'desactiver')}>
                      {t('machine.desactiver')}
                    </button>
                  ) : null}
                </div>
              ) : (
                <span className="discret">{t('actions.aucune')}</span>
              ),
          },
        ]}
      />
      {saisie !== undefined ? (
        <form
          className="formulaire"
          onSubmit={(e) => {
            e.preventDefault();
            void valider();
          }}
        >
          <h2>
            {saisie.mode === 'enregistrer'
              ? t('services.enregistrer_titre', { service: saisie.code })
              : t('services.rapport_titre', { service: saisie.code })}
          </h2>
          <div className="champs">
            {saisie.mode === 'enregistrer' ? (
              <label htmlFor="svc-app">
                {t('services.application_id')}
                <input
                  id="svc-app"
                  value={application}
                  onChange={(e) => {
                    setApplication(e.target.value);
                  }}
                  spellCheck={false}
                  required
                />
              </label>
            ) : (
              <>
                <label htmlFor="svc-res">
                  {t('services.resultat')}
                  <select
                    id="svc-res"
                    value={resultat}
                    onChange={(e) => {
                      setResultat(e.target.value === 'ECHEC' ? 'ECHEC' : 'REUSSI');
                    }}
                  >
                    <option value="REUSSI">{t('etat.REUSSI')}</option>
                    <option value="ECHEC">{t('etat.ECHEC')}</option>
                  </select>
                </label>
                <label htmlFor="svc-couverts">
                  {t('services.couverts')}
                  <input
                    id="svc-couverts"
                    value={couverts}
                    onChange={(e) => {
                      setCouverts(e.target.value);
                    }}
                    spellCheck={false}
                  />
                </label>
                <label htmlFor="svc-ref">
                  {t('services.reference')}
                  <input
                    id="svc-ref"
                    value={reference}
                    onChange={(e) => {
                      setReference(e.target.value);
                    }}
                    required
                  />
                </label>
                <label htmlFor="svc-emp">
                  {t('services.empreinte')}
                  <input
                    id="svc-emp"
                    value={empreinte}
                    onChange={(e) => {
                      setEmpreinte(e.target.value.trim().toLowerCase());
                    }}
                    spellCheck={false}
                    required
                  />
                </label>
              </>
            )}
            <button
              type="submit"
              className="principal"
              disabled={saisie.mode === 'enregistrer' ? !UUID.test(application.trim()) : !SHA.test(empreinte)}
            >
              {t('services.valider')}
            </button>
            <button
              type="button"
              onClick={() => {
                setSaisie(undefined);
              }}
            >
              {t('confirmation.annuler')}
            </button>
          </div>
        </form>
      ) : null}
      <Sorties api={api} surJournal={surJournal} peut={peut} />
    </>
  );
}

/** SVC-11 : demandes de sortie des applications vers l'extérieur — approuvées, refusées ou révoquées par un opérateur. */
export function Sorties(props: {
  readonly api: ClientApi;
  readonly surJournal: (m: string) => void;
  readonly peut: Peut;
}): ReactElement {
  const { api, surJournal, peut } = props;
  const regles = useLecture(() => api.tout<RegleSortie>('/egress/rules'));
  const journal = useLecture(() => api.tout<EntreeJournalSortie>('/egress/journal', 200));
  const [echec, setEchec] = useState<string | undefined>();
  const [decision, setDecision] = useState<{ regle: RegleSortie; action: 'approuver' | 'refuser' } | undefined>();
  const [aRevoquer, setARevoquer] = useState<RegleSortie | undefined>();
  const [motif, setMotif] = useState('');
  const [duree, setDuree] = useState('30');
  const [quotaReq, setQuotaReq] = useState('');
  const [quotaOctets, setQuotaOctets] = useState('');
  const decider = async (
    r: RegleSortie,
    action: 'approuver' | 'refuser' | 'revoquer',
    corps: Record<string, unknown>,
  ): Promise<void> => {
    setEchec(undefined);
    try {
      await api.ecrire(`/egress/rules/${r.id}/actions/${action}`, corps);
      surJournal(
        t('services.journal_sortie', { action: t(`sorties.action.${action}`), hote: `${r.hote}:${String(r.port)}` }),
      );
      setDecision(undefined);
      await Promise.all([regles.recharger(), journal.recharger()]);
    } catch (e) {
      setEchec(messageErreur(e, t('commun.action_impossible')));
    }
  };
  const approbateur = peut('sortie.approuver');
  return (
    <section aria-labelledby="svc-sorties">
      <h2 id="svc-sorties">{t('sorties.titre')}</h2>
      <Alerte message={echec ?? regles.erreur ?? journal.erreur} />
      <TableDonnees<RegleSortie>
        nom="sorties.regles"
        lignes={regles.valeur}
        cle={(r) => r.id}
        vide="sorties.aucune"
        colonnes={[
          { titre: 'sorties.destination', entete: true, cellule: (r) => `${r.hote}:${String(r.port)}` },
          { titre: 'sorties.motif', cellule: (r) => r.motif },
          { titre: 'colonne.etat', cellule: (r) => <Etat valeur={r.etat} /> },
          { titre: 'sorties.expire', cellule: (r) => date(r.expireLe) },
          {
            titre: 'sorties.quotas',
            cellule: (r) =>
              t('sorties.quotas_valeur', { requetes: String(r.quotaRequetesHeure), octets: String(r.quotaOctetsJour) }),
          },
          {
            titre: 'actions.titre',
            cellule: (r) => (
              <div className="actions" role="group" aria-label={t('sorties.actions_de', { hote: r.hote })}>
                {approbateur && r.etat === 'DEMANDEE' ? (
                  <>
                    <button
                      type="button"
                      onClick={() => {
                        setDecision({ regle: r, action: 'approuver' });
                        setMotif('');
                      }}
                    >
                      {t('sorties.action.approuver')}
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setDecision({ regle: r, action: 'refuser' });
                        setMotif('');
                      }}
                    >
                      {t('sorties.action.refuser')}
                    </button>
                  </>
                ) : null}
                {approbateur && r.etat === 'APPROUVEE' ? (
                  <button
                    type="button"
                    className="danger"
                    onClick={() => {
                      setARevoquer(r);
                    }}
                  >
                    {t('sorties.action.revoquer')}
                  </button>
                ) : null}
              </div>
            ),
          },
        ]}
      />
      {decision !== undefined ? (
        <form
          className="formulaire"
          onSubmit={(e) => {
            e.preventDefault();
            const corps: Record<string, unknown> = { ...(motif === '' ? {} : { motif }) };
            if (decision.action === 'approuver') {
              corps['dureeJours'] = Number(duree);
              if (quotaReq !== '') corps['quotaRequetesHeure'] = Number(quotaReq);
              if (quotaOctets !== '') corps['quotaOctetsJour'] = Number(quotaOctets);
            }
            void decider(decision.regle, decision.action, corps);
          }}
        >
          <h3>
            {t('sorties.decision', { action: t(`sorties.action.${decision.action}`), hote: decision.regle.hote })}
          </h3>
          <div className="champs">
            <label htmlFor="sor-motif">
              {t('sorties.motif')}
              <input
                id="sor-motif"
                value={motif}
                onChange={(e) => {
                  setMotif(e.target.value);
                }}
                required={decision.action === 'refuser'}
              />
            </label>
            {decision.action === 'approuver' ? (
              <>
                <label htmlFor="sor-duree">
                  {t('sorties.duree')}
                  <input
                    id="sor-duree"
                    type="number"
                    min={1}
                    max={365}
                    value={duree}
                    onChange={(e) => {
                      setDuree(e.target.value);
                    }}
                    required
                  />
                </label>
                <label htmlFor="sor-req">
                  {t('sorties.quota_requetes')}
                  <input
                    id="sor-req"
                    type="number"
                    min={1}
                    value={quotaReq}
                    onChange={(e) => {
                      setQuotaReq(e.target.value);
                    }}
                  />
                </label>
                <label htmlFor="sor-oct">
                  {t('sorties.quota_octets')}
                  <input
                    id="sor-oct"
                    type="number"
                    min={1}
                    value={quotaOctets}
                    onChange={(e) => {
                      setQuotaOctets(e.target.value);
                    }}
                  />
                </label>
              </>
            ) : null}
            <button type="submit" className="principal">
              {t('services.valider')}
            </button>
            <button
              type="button"
              onClick={() => {
                setDecision(undefined);
              }}
            >
              {t('confirmation.annuler')}
            </button>
          </div>
        </form>
      ) : null}
      <h3>{t('sorties.journal')}</h3>
      <TableDonnees<EntreeJournalSortie>
        nom="sorties.journal"
        lignes={journal.valeur}
        cle={(e) => e.id}
        vide="sorties.journal_vide"
        colonnes={[
          { titre: 'securite.date', entete: true, cellule: (e) => date(e.instant) },
          {
            titre: 'sorties.destination',
            cellule: (e) => `${e.hote}${e.port === undefined ? '' : `:${String(e.port)}`}`,
          },
          {
            titre: 'sorties.decision_col',
            cellule: (e) => t(e.decision === 'AUTORISEE' ? 'sorties.autorisee' : 'sorties.refusee'),
          },
          {
            titre: 'sorties.raison',
            cellule: (e) => (e.motif === undefined ? t('commun.tiret') : (tSi(`sorties.motif.${e.motif}`) ?? e.motif)),
          },
          {
            titre: 'sorties.volume',
            cellule: (e) =>
              t('sorties.volume_valeur', { envoyes: String(e.octetsEnvoyes), recus: String(e.octetsRecus) }),
          },
        ]}
      />
      <Confirmation
        nom={aRevoquer?.hote ?? ''}
        action={t('sorties.action.revoquer')}
        message={t('sorties.confirmer_revocation')}
        ouvert={aRevoquer !== undefined}
        surAnnulation={() => {
          setARevoquer(undefined);
        }}
        surConfirmation={() => {
          const r = aRevoquer;
          setARevoquer(undefined);
          if (r !== undefined) void decider(r, 'revoquer', {});
        }}
      />
    </section>
  );
}
