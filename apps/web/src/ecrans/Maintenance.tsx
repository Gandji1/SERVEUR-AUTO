import { useState, type ReactElement } from 'react';
import { MACHINES, evenementsPermis } from '../../../../contracts/src/machines.js';
import { ConfirmationMotif, type OperationEnAttente } from '../composants/ConfirmationMotif.js';
import { Etat } from '../composants/Etat.js';
import { Alerte, date, Note, TableDonnees, useLecture } from '../composants/Lecture.js';
import { enregistrerFichier } from '../composants/Telechargement.js';
import { messageErreur, type ClientApi } from '../donnees/api.js';
import type { Peut } from '../donnees/droits-ecrans.js';
import { PROCEDURES } from '../donnees/runbooks.js';
import type {
  AlerteMaintenance,
  Changement,
  PropositionPoste,
  ServicesRedemarrables,
  TableauMaintenance,
} from '../donnees/types-api.js';
import { t, tSi } from '../messages.js';
import { FenetresMaintenance, PostesAmelioration } from './MaintenanceGestion.js';

/** Événements de nœud proposés ici : isoler, vidanger, remettre en service (mêmes routes que l'écran Infrastructure). */
const EVENEMENTS_NOEUD = ['cordonner', 'decordonner', 'vidanger', 'annuler'] as const;
const TERMINAUX = new Set(['TERMINE', 'ANNULE', 'REFUSE', 'REVENU', 'ECHOUE', 'APPLIQUE', 'CLOS']);

const resume = (m: Readonly<Record<string, number>>, vide: string): string =>
  Object.keys(m).length === 0
    ? vide
    : Object.entries(m)
        .map(([k, n]) => t('maint.resume_entree', { etat: tSi(`etat.${k}`) ?? k, nombre: String(n) }))
        .join(', ');

/**
 * Maintenance (back-office) : l'état de la plateforme sur un seul écran, les opérations guidées (chacune exige son droit,
 * un motif et une confirmation explicite, et laisse une trace au journal d'audit scellé), le paquet de diagnostic sans
 * secret, le journal des changements et les procédures par situation. Aucune donnée n'est inventée : tout vient de
 * `GET /maintenance/tableau` et des routes citées. Rien de ce qui est affiché ne s'applique seul en production (ENG-10).
 */
export function Maintenance(props: {
  readonly api: ClientApi;
  readonly surJournal: (m: string) => void;
  readonly peut?: Peut;
}): ReactElement {
  const { api, surJournal } = props;
  const peut = props.peut ?? ((): boolean => true);
  const tableau = useLecture(() => api.lire<TableauMaintenance>('/maintenance/tableau'));
  const services = useLecture(() => api.lire<ServicesRedemarrables>('/maintenance/services'));
  const changements = useLecture(() => api.tout<Changement>('/changes'));
  const propositions = useLecture(() => api.lire<{ elements: PropositionPoste[] }>('/maintenance/propositions'));
  const [echec, setEchec] = useState<string | undefined>();
  const [occupe, setOccupe] = useState(false);
  const [attente, setAttente] = useState<OperationEnAttente | undefined>();
  const [fichier, setFichier] = useState<{ nom: string; empreinte: string } | undefined>();
  const [garderAdresses, setGarderAdresses] = useState(false);
  const [type, setType] = useState('');
  const [max, setMax] = useState('10');
  const v = tableau.valeur;
  const agirMaintenance = peut('noeud.maintenance');

  const recharger = async (): Promise<void> => {
    await Promise.all([tableau.recharger(), services.recharger(), changements.recharger(), propositions.recharger()]);
  };
  /** Prépare une opération : rien ne part tant que le motif et la confirmation ne sont pas donnés. */
  const demander = (action: string, appel: (motif: string) => Promise<string>): void => {
    setAttente({
      action,
      executer: async (motif) => {
        setOccupe(true);
        setEchec(undefined);
        try {
          surJournal(await appel(motif));
          setAttente(undefined);
        } catch (e) {
          setEchec(messageErreur(e, t('commun.action_impossible')));
        } finally {
          await recharger();
          setOccupe(false);
        }
      },
    });
  };
  const confirmer = (motif: string): { confirmer: true; motif: string } => ({ confirmer: true, motif });

  const telecharger = async (): Promise<void> => {
    setOccupe(true);
    setEchec(undefined);
    try {
      const r = await api.texteEtEntete(
        `/maintenance/diagnostic?adressesPrivees=${garderAdresses ? 'conserver' : 'masquer'}`,
        'x-diagnostic-empreinte',
      );
      const nom = `diagnostic-${new Date().toISOString().replaceAll(/[:.]/g, '-')}.json`;
      enregistrerFichier(nom, r.texte, 'application/json');
      setFichier({ nom, empreinte: r.entete ?? t('commun.tiret') });
    } catch (e) {
      setEchec(messageErreur(e, t('commun.action_impossible')));
    } finally {
      setOccupe(false);
    }
  };

  const enCours = (changements.valeur ?? []).filter((c) => !TERMINAUX.has(c.etat));

  return (
    <>
      <h1>{t('nav.maintenance')}</h1>
      <Alerte message={echec ?? tableau.erreur} />
      {!agirMaintenance ? <Note cle="maint.lecture_seule" /> : null}
      {attente !== undefined ? (
        <ConfirmationMotif
          operation={attente}
          occupe={occupe}
          surAnnulation={() => {
            setAttente(undefined);
          }}
        />
      ) : null}

      <section aria-labelledby="mt-apercu">
        <h2 id="mt-apercu">{t('maint.apercu')}</h2>
        <p>
          {v !== undefined ? (
            <span className="discret">{t('maint.apercu_genere', { date: date(v.genereLe) })} </span>
          ) : null}
          <button
            type="button"
            disabled={occupe}
            onClick={() => {
              void recharger();
            }}
          >
            {t('maint.recharger')}
          </button>
        </p>
        {v !== undefined ? (
          <dl className="synthese">
            <dt>{t('maint.versions')}</dt>
            <dd>
              {t(v.versions.commit === undefined ? 'maint.versions_detail' : 'maint.versions_detail_commit', {
                api: v.versions.api ?? t('maint.version_inconnue'),
                panneau: v.versions.panneau ?? t('maint.version_inconnue'),
                commit: v.versions.commit ?? '',
              })}
            </dd>
            <dt>{t('maint.noeuds')}</dt>
            <dd>
              {t('maint.noeuds_total', {
                total: String(v.noeuds.total),
                detail: resume(v.noeuds.parEtat, t('commun.tiret')),
              })}
            </dd>
            <dt>{t('maint.taches')}</dt>
            <dd>{resume(v.taches.parEtat, t('maint.taches_aucune'))}</dd>
            <dt>{t('maint.constructions')}</dt>
            <dd>
              {t('maint.constructions_detail', {
                total: String(v.constructions.total),
                recentes: String(v.constructions.dernieres24h),
                derniere: date(v.constructions.derniere),
              })}
            </dd>
            <dt>{t('maint.pont')}</dt>
            <dd>
              {t('maint.pont_detail', {
                file: resume(v.pontCourriel.file, t('maint.pont_file_vide')),
                arrets: String(v.pontCourriel.arretsEnVigueur),
              })}
            </dd>
            <dt>{t('maint.alertes_ouvertes')}</dt>
            <dd>{t('maint.alertes_nb', { nombre: String(v.alertes.length) })}</dd>
            <dt>{t('maint.sauvegarde')}</dt>
            <dd>
              {v.sauvegardes.derniere === null
                ? t('maint.sauvegarde_aucune')
                : t('maint.sauvegarde_detail', {
                    sujet: v.sauvegardes.derniere.sujet,
                    fin: date(v.sauvegardes.derniere.fin),
                    echecs: String(v.sauvegardes.echecsSurSeptJours),
                  })}
            </dd>
            <dt>{t('maint.restauration')}</dt>
            <dd>
              {v.sauvegardes.dernierEssaiRestauration === null
                ? t('maint.restauration_aucun')
                : t('maint.restauration_detail', {
                    type: v.sauvegardes.dernierEssaiRestauration.type,
                    periode: v.sauvegardes.dernierEssaiRestauration.periode,
                    etat:
                      tSi(`etat.${v.sauvegardes.dernierEssaiRestauration.etat}`) ??
                      v.sauvegardes.dernierEssaiRestauration.etat,
                    fin: date(v.sauvegardes.dernierEssaiRestauration.fin),
                  })}
            </dd>
            <dt>{t('maint.fenetres_en_cours')}</dt>
            <dd>
              {v.fenetres.length === 0
                ? t('maint.fenetres_aucune')
                : v.fenetres
                    .map((f) => t('maint.fenetre_resume', { titre: f.titre, etat: t(`maint.fenetre_etat.${f.etat}`) }))
                    .join(', ')}
            </dd>
          </dl>
        ) : null}
      </section>

      <section aria-labelledby="mt-alertes">
        <h2 id="mt-alertes">{t('maint.alertes')}</h2>
        <TableDonnees<AlerteMaintenance>
          nom="maint.alertes"
          lignes={v?.alertes}
          cle={(a) => `${a.source}/${a.code}`}
          vide="maint.alertes_aucune"
          occupe={occupe}
          colonnes={[
            { titre: 'maint.alerte_source', entete: true, cellule: (a) => a.source },
            { titre: 'maint.alerte_niveau', cellule: (a) => t(`maint.niveau.${a.niveau}`) },
            { titre: 'maint.alerte_code', cellule: (a) => a.code },
            { titre: 'maint.alerte_depuis', cellule: (a) => date(a.depuis) },
            {
              titre: 'actions.titre',
              cellule: (a) => {
                const region = a.source === 'disjoncteur' ? a.code.split(':')[1] : undefined;
                return region !== undefined && peut('disjoncteur.lever') ? (
                  <button
                    type="button"
                    disabled={occupe}
                    onClick={() => {
                      demander(t('maint.action.rearmer', { cible: region }), async (motif) => {
                        await api.ecrire('/remediations/disjoncteur/actions/rearmer', { ...confirmer(motif), region });
                        return t('maint.journal.rearme', { cible: region });
                      });
                    }}
                  >
                    {t('maint.disjoncteur_rearmer')}
                  </button>
                ) : (
                  <span className="discret">{t('commun.tiret')}</span>
                );
              },
            },
          ]}
        />
      </section>

      <section aria-labelledby="mt-noeuds">
        <h2 id="mt-noeuds">{t('maint.noeuds_actions')}</h2>
        <Note cle="maint.noeuds_actions_aide" />
        <TableDonnees<NonNullable<TableauMaintenance['noeuds']>['liste'][number]>
          nom="maint.noeuds_actions"
          lignes={v?.noeuds.liste}
          cle={(n) => n.id}
          vide="infrastructure.aucun_noeud"
          occupe={occupe}
          colonnes={[
            { titre: 'maint.noeud', entete: true, cellule: (n) => n.nomHote ?? n.id },
            { titre: 'colonne.region', cellule: (n) => n.region },
            { titre: 'colonne.roles', cellule: (n) => n.roles.join(', ') },
            { titre: 'colonne.etat', cellule: (n) => <Etat valeur={n.etat} /> },
            {
              titre: 'actions.titre',
              cellule: (n) => {
                const permis = evenementsPermis(MACHINES.noeud, n.etat).filter((e) =>
                  (EVENEMENTS_NOEUD as readonly string[]).includes(e),
                );
                if (!agirMaintenance || permis.length === 0)
                  return <span className="discret">{t('maint.noeud_aucune_action')}</span>;
                const nom = n.nomHote ?? n.id;
                return (
                  <div className="actions" role="group" aria-label={t('actions.titre_de', { nom })}>
                    {permis.map((e) => (
                      <button
                        key={e}
                        type="button"
                        disabled={occupe}
                        onClick={() => {
                          const evenement = tSi(`machine.${e}`) ?? e;
                          demander(t('maint.action.noeud', { evenement, cible: nom }), async () => {
                            await api.ecrireEtSuivre(`/nodes/${n.id}/actions/${e}`, {});
                            return t('maint.journal.noeud', { cible: nom, evenement });
                          });
                        }}
                      >
                        {tSi(`machine.${e}`) ?? e}
                      </button>
                    ))}
                  </div>
                );
              },
            },
          ]}
        />
      </section>

      <section aria-labelledby="mt-taches">
        <h2 id="mt-taches">{t('maint.taches_bloquees')}</h2>
        <Note cle="maint.taches_bloquees_aide" parametres={{ minutes: String(v?.taches.seuilBlocageMinutes ?? 15) }} />
        <TableDonnees<NonNullable<TableauMaintenance['taches']>['bloquees'][number]>
          nom="maint.taches_bloquees"
          lignes={v?.taches.bloquees}
          cle={(x) => x.id}
          vide="maint.taches_aucune_bloquee"
          occupe={occupe}
          colonnes={[
            { titre: 'maint.tache_type', entete: true, cellule: (x) => x.type },
            { titre: 'colonne.etat', cellule: (x) => <Etat valeur={x.etat} /> },
            { titre: 'maint.tache_tentatives', cellule: (x) => String(x.tentatives) },
            { titre: 'maint.tache_erreur', cellule: (x) => x.erreurCode ?? t('commun.tiret') },
            { titre: 'maint.tache_maj', cellule: (x) => date(x.majLe) },
            {
              titre: 'actions.titre',
              cellule: (x) =>
                agirMaintenance && x.etat === 'ECHOUEE' ? (
                  <button
                    type="button"
                    disabled={occupe}
                    onClick={() => {
                      demander(t('maint.action.relancer', { cible: x.type }), async (motif) => {
                        await api.ecrire(`/maintenance/taches/${x.id}/actions/relancer`, confirmer(motif));
                        return t('maint.journal.relancee', { cible: x.type });
                      });
                    }}
                  >
                    {t('maint.tache_relancer')}
                  </button>
                ) : (
                  <span className="discret">{t('commun.tiret')}</span>
                ),
            },
          ]}
        />
        {agirMaintenance ? (
          <form
            className="formulaire"
            onSubmit={(e) => {
              e.preventDefault();
              const n = Number(max);
              demander(t('maint.action.reprendre'), async (motif) => {
                const r = await api.ecrire<{ reprises: string[] }>('/maintenance/files/actions/reprendre', {
                  ...confirmer(motif),
                  ...(type.trim() !== '' ? { type: type.trim() } : {}),
                  max: n,
                });
                return t('maint.journal.reprise', { nombre: String(r.reprises.length) });
              });
            }}
          >
            <h3>{t('maint.file_reprendre')}</h3>
            <div className="champs">
              <label htmlFor="mt-file-type">
                {t('maint.file_type')}
                <input
                  id="mt-file-type"
                  value={type}
                  spellCheck={false}
                  onChange={(e) => {
                    setType(e.target.value);
                  }}
                />
              </label>
              <label htmlFor="mt-file-max">
                {t('maint.file_max')}
                <input
                  id="mt-file-max"
                  type="number"
                  min={1}
                  max={50}
                  value={max}
                  onChange={(e) => {
                    setMax(e.target.value);
                  }}
                />
              </label>
              <button type="submit" disabled={occupe || !(Number(max) >= 1 && Number(max) <= 50)}>
                {t('maint.file_reprendre')}
              </button>
            </div>
          </form>
        ) : null}
      </section>

      <section aria-labelledby="mt-services">
        <h2 id="mt-services">{t('maint.services')}</h2>
        {services.valeur?.configure === false ? (
          <Note cle="maint.services_non_configure" />
        ) : (
          <Note cle="maint.services_aide" />
        )}
        <TableDonnees<{ nom: string; description: string }>
          nom="maint.services"
          lignes={services.valeur?.elements as { nom: string; description: string }[] | undefined}
          cle={(s) => s.nom}
          vide="maint.services_aucun"
          occupe={occupe}
          colonnes={[
            { titre: 'maint.service', entete: true, cellule: (s) => s.nom },
            { titre: 'maint.service_description', cellule: (s) => s.description },
            {
              titre: 'actions.titre',
              cellule: (s) =>
                agirMaintenance ? (
                  <button
                    type="button"
                    disabled={occupe}
                    onClick={() => {
                      demander(t('maint.action.redemarrer', { cible: s.nom }), async (motif) => {
                        await api.ecrire(
                          `/maintenance/services/${encodeURIComponent(s.nom)}/actions/redemarrer`,
                          confirmer(motif),
                        );
                        return t('maint.journal.redemarre', { cible: s.nom });
                      });
                    }}
                  >
                    {t('maint.service_redemarrer')}
                  </button>
                ) : (
                  <span className="discret">{t('commun.tiret')}</span>
                ),
            },
          ]}
        />
      </section>

      <section aria-labelledby="mt-certificats">
        <h2 id="mt-certificats">{t('maint.certificats')}</h2>
        <TableDonnees<NonNullable<TableauMaintenance['certificats']>['proches'][number]>
          nom="maint.certificats"
          lignes={v?.certificats.proches}
          cle={(c) => `${c.role}/${c.sujet}/${c.finValidite}`}
          vide="maint.certificats_aucun"
          colonnes={[
            { titre: 'colonne.roles', entete: true, cellule: (c) => c.role },
            { titre: 'maint.alerte_code', cellule: (c) => c.sujet },
            { titre: 'maint.fenetre_fin', cellule: (c) => date(c.finValidite) },
            {
              titre: 'maint.alerte_depuis',
              cellule: (c) => t('maint.certificats_jours', { jours: String(c.joursRestants) }),
            },
          ]}
        />
        {v !== undefined && v.certificats.proches.length === 0 ? (
          <Note cle="maint.certificats_aucun" parametres={{ jours: String(v.certificats.horizonJours) }} />
        ) : null}
        <h3>{t('maint.quotas')}</h3>
        <TableDonnees<{ cle: string; valeur: number }>
          nom="maint.quotas"
          lignes={v?.quotas as { cle: string; valeur: number }[] | undefined}
          cle={(k) => k.cle}
          vide="maint.quotas_aucun"
          colonnes={[
            { titre: 'maint.alerte_code', entete: true, cellule: (k) => k.cle },
            { titre: 'maint.alerte_niveau', cellule: (k) => String(k.valeur) },
          ]}
        />
      </section>

      <FenetresMaintenance
        api={api}
        peut={peut}
        surJournal={surJournal}
        demander={demander}
        occupe={occupe}
        surChangement={recharger}
      />

      <section aria-labelledby="mt-diag">
        <h2 id="mt-diag">{t('maint.diagnostic')}</h2>
        <Note cle="maint.diagnostic_aide" />
        {peut('audit.exporter') ? (
          <>
            <label>
              <input
                type="checkbox"
                checked={!garderAdresses}
                onChange={(e) => {
                  setGarderAdresses(!e.target.checked);
                }}
              />
              {t('maint.diagnostic_adresses')}
            </label>{' '}
            <button
              type="button"
              className="principal"
              disabled={occupe}
              onClick={() => {
                void telecharger();
              }}
            >
              {t('maint.diagnostic_telecharger')}
            </button>
          </>
        ) : (
          <Note cle="maint.diagnostic_droit" />
        )}
        {fichier !== undefined ? (
          <p role="status">{t('maint.diagnostic_pret', { nom: fichier.nom, empreinte: fichier.empreinte })}</p>
        ) : null}
      </section>

      <section aria-labelledby="mt-chg">
        <h2 id="mt-chg">{t('maint.changements')}</h2>
        <Note cle="maint.changements_aide" />
        <p>
          <a href="#/autonomie">{t('maint.changements_ouvrir')}</a>
        </p>
        <TableDonnees<Changement>
          nom="maint.changements"
          lignes={changements.valeur === undefined ? undefined : enCours}
          cle={(c) => c.id}
          vide="maint.changements_aucun"
          colonnes={[
            { titre: 'maint.changement_titre', entete: true, cellule: (c) => c.titre },
            { titre: 'maint.changement_cible', cellule: (c) => c.cible },
            { titre: 'maint.changement_demandeur', cellule: (c) => c.demandeur },
            { titre: 'colonne.etat', cellule: (c) => <Etat valeur={c.etat} /> },
            { titre: 'maint.fenetre_debut', cellule: (c) => date(c.creeLe) },
          ]}
        />
        <h3>{t('maint.propositions')}</h3>
        <Note cle="maint.propositions_aide" />
        <TableDonnees<PropositionPoste>
          nom="maint.propositions"
          lignes={propositions.valeur?.elements}
          cle={(p) => p.id}
          vide="maint.propositions_aucune"
          colonnes={[
            { titre: 'maint.changement_titre', entete: true, cellule: (p) => p.titre },
            { titre: 'maint.proposition_origine', cellule: (p) => t(`maint.proposition_origine.${p.origine}`) },
            { titre: 'colonne.etat', cellule: (p) => <Etat valeur={p.etat} /> },
            { titre: 'maint.proposition_empreinte', cellule: (p) => p.diagnosticEmpreinte ?? t('commun.tiret') },
            { titre: 'maint.fenetre_debut', cellule: (p) => date(p.creeLe) },
          ]}
        />
      </section>

      {peut('poste_amelioration.gerer') ? (
        <PostesAmelioration
          api={api}
          surJournal={surJournal}
          demander={demander}
          occupe={occupe}
          surChangement={recharger}
        />
      ) : null}

      <section aria-labelledby="mt-proc">
        <h2 id="mt-proc">{t('maint.procedures')}</h2>
        <Note cle="maint.procedures_aide" />
        <ul className="procedures">
          {PROCEDURES.map((p) => (
            <li key={p.id}>
              <h3>{t(p.situation)}</h3>
              <p>
                {t('maint.procedure_document')} : <code>{p.document}</code>
              </p>
              <p>{t('maint.procedure_verifier')} :</p>
              <ul>
                {p.verifications.map((c) => (
                  <li key={c}>{t(c)}</li>
                ))}
              </ul>
            </li>
          ))}
        </ul>
      </section>
    </>
  );
}
