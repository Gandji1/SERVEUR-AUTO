import { useState, type ReactElement } from 'react';
import { MACHINES, evenementsPermis } from '../../../../contracts/src/machines.js';
import { Etat } from '../composants/Etat.js';
import { Alerte, date, Note, TableDonnees, useLecture } from '../composants/Lecture.js';
import { messageErreur, type ClientApi } from '../donnees/api.js';
import type { Peut } from '../donnees/droits-ecrans.js';
import type { ActionAutomatique, Changement } from '../donnees/types-api.js';
import { t, tSi } from '../messages.js';

const SHA = /^sha256:[0-9a-f]{64}$/;
/** Événements servis par POST /changes/{id}/actions/{evenement} et droit exigé (routes-changements.ts). */
export const DROIT_CHANGEMENT: Readonly<Record<string, string>> = {
  ouvrir_essai: 'changement.preproduction',
  echouer_essai: 'changement.preproduction',
  approuver: 'changement.approuver',
  refuser: 'changement.approuver',
  declencher: 'changement.declencher',
  terminer: 'changement.declencher',
  revenir: 'changement.declencher',
  annuler: 'changement.demander',
};
const AVEC_MOTIF = new Set(['echouer_essai', 'refuser', 'revenir', 'annuler']);

/** Série du disjoncteur : « remediation_disjoncteur_ouvert{ressource="x"} 1 » (exposition Prometheus, AUT-09). */
export function lireDisjoncteurs(texte: string): { region: string; ouvert: boolean }[] {
  return [...texte.matchAll(/^remediation_disjoncteur_ouvert\{ressource="([^"]*)"\}\s+(\d+)/gm)].map((m) => ({
    region: m[1] ?? '',
    ouvert: m[2] === '1',
  }));
}

/**
 * Autonomie (TDR §11.2, §19, §20.4, AUT-09, AUT-12, EXP-06) : actions automatiques journalisées, disjoncteur par région,
 * changements (demande, évaluation, essai en préproduction, approbation, déclenchement, retour) et gel. Aucun de ces
 * boutons n'applique quoi que ce soit en production : la décision et l'exécution restent humaines (ENG-10). Le réarmement du
 * disjoncteur, le lot de reconstruction et les détenteurs de parts n'ont pas de route : non livrés.
 */
const CHAMPS_PREUVE = [
  { nom: 'grappe', cle: 'autonomie.preuve_grappe', nombre: false },
  { nom: 'noeuds', cle: 'autonomie.preuve_noeuds', nombre: true },
  { nom: 'noeudsPrets', cle: 'autonomie.preuve_prets', nombre: true },
  { nom: 'versionsProduction', cle: 'autonomie.preuve_versions_prod', nombre: false },
  { nom: 'versionsPreprod', cle: 'autonomie.preuve_versions_preprod', nombre: false },
  { nom: 'etatInitial', cle: 'autonomie.preuve_initial', nombre: false },
  { nom: 'etatApresChangement', cle: 'autonomie.preuve_apres', nombre: false },
  { nom: 'etatApresRetour', cle: 'autonomie.preuve_retour', nombre: false },
] as const;

export function Autonomie(props: {
  readonly api: ClientApi;
  readonly surJournal: (m: string) => void;
  readonly peut?: Peut;
}): ReactElement {
  const { api, surJournal } = props;
  const peut = props.peut ?? ((): boolean => true);
  const actions = useLecture(() => api.tout<ActionAutomatique>('/remediations', 100));
  const disjoncteurs = useLecture(() => api.texte('/remediations/metrics').then(lireDisjoncteurs));
  const changements = useLecture(() => api.tout<Changement>('/changes'));
  const [echec, setEchec] = useState<string | undefined>();
  const [motifPour, setMotifPour] = useState<{ c: Changement; evenement: string } | undefined>();
  const [motif, setMotif] = useState('');
  const [nouveau, setNouveau] = useState({
    titre: '',
    description: '',
    cible: 'application',
    empreinte: '',
    urgent: false,
    justification: '',
  });
  const [evaluation, setEvaluation] = useState<Changement | undefined>();
  const [eval1, setEval1] = useState({ risque: 'faible', evaluation: '', plan: '', debut: '', fin: '' });
  const [gel, setGel] = useState({ debut: '', fin: '', motif: '' });
  const [preuvePour, setPreuvePour] = useState<Changement | undefined>();
  const [preuve, setPreuve] = useState({
    grappe: '',
    noeuds: '3',
    noeudsPrets: '3',
    versionsProduction: '',
    versionsPreprod: '',
    etatInitial: '',
    etatApresChangement: '',
    etatApresRetour: '',
  });

  const executer = async (travail: () => Promise<void>, ok: string): Promise<void> => {
    setEchec(undefined);
    try {
      await travail();
      surJournal(ok);
      await changements.recharger();
    } catch (e) {
      setEchec(messageErreur(e, t('commun.action_impossible')));
    }
  };
  const agir = (c: Changement, evenement: string, corps: Record<string, unknown> = {}): Promise<void> =>
    executer(
      async () => {
        const renforce = evenement === 'approuver' && (c.urgent || c.risque === 'eleve' || c.risque === 'critique');
        await api.ecrire(
          renforce ? `/changes/${c.id}/enhanced-approval` : `/changes/${c.id}/actions/${evenement}`,
          corps,
        );
        setMotifPour(undefined);
      },
      t('autonomie.journal_changement', { action: tSi(`machine.${evenement}`) ?? evenement, titre: c.titre }),
    );

  return (
    <>
      <h1>{t('nav.autonomie')}</h1>
      <Alerte message={echec ?? actions.erreur ?? changements.erreur} />
      <Note cle="autonomie.non_livre" />
      <section aria-labelledby="aut-disj">
        <h2 id="aut-disj">{t('autonomie.disjoncteur')}</h2>
        <TableDonnees<{ region: string; ouvert: boolean }>
          nom="autonomie.disjoncteur"
          lignes={disjoncteurs.valeur}
          cle={(d) => d.region}
          vide="autonomie.disjoncteur_aucun"
          colonnes={[
            { titre: 'colonne.region', entete: true, cellule: (d) => d.region },
            {
              titre: 'colonne.etat',
              cellule: (d) => (d.ouvert ? t('autonomie.disjoncteur_ouvert') : t('autonomie.disjoncteur_ferme')),
            },
          ]}
        />
      </section>
      <section aria-labelledby="aut-actions">
        <h2 id="aut-actions">{t('autonomie.actions')}</h2>
        <TableDonnees<ActionAutomatique>
          nom="autonomie.actions"
          lignes={actions.valeur}
          cle={(a) => a.id}
          vide="autonomie.actions_aucune"
          colonnes={[
            { titre: 'securite.date', entete: true, cellule: (a) => date(a.debut) },
            {
              titre: 'autonomie.famille',
              cellule: (a) =>
                t(a.famille === 'echelle' ? 'autonomie.famille_echelle' : 'autonomie.famille_remediation'),
            },
            { titre: 'securite.ressource', cellule: (a) => a.ressource },
            { titre: 'securite.action', cellule: (a) => <code>{a.action}</code> },
            { titre: 'autonomie.tentative', cellule: (a) => String(a.tentative) },
            { titre: 'autonomie.resultat', cellule: (a) => tSi(`resultat.${a.resultat}`) ?? a.resultat },
            { titre: 'securite.auteur', cellule: (a) => a.acteur },
          ]}
        />
      </section>
      <section aria-labelledby="aut-chg">
        <h2 id="aut-chg">{t('autonomie.changements')}</h2>
        <TableDonnees<Changement>
          nom="autonomie.changements"
          lignes={changements.valeur}
          cle={(c) => c.id}
          vide="autonomie.changements_aucun"
          colonnes={[
            { titre: 'autonomie.titre', entete: true, cellule: (c) => c.titre },
            { titre: 'autonomie.cible', cellule: (c) => c.cible },
            {
              titre: 'autonomie.risque',
              cellule: (c) =>
                c.risque === null || c.risque === undefined
                  ? t('commun.tiret')
                  : (tSi(`risque.${c.risque}`) ?? c.risque),
            },
            { titre: 'autonomie.urgent', cellule: (c) => t(c.urgent ? 'commun.oui' : 'commun.non') },
            { titre: 'colonne.etat', cellule: (c) => <Etat valeur={c.etat} /> },
            {
              titre: 'actions.titre',
              cellule: (c) => (
                <div className="actions" role="group" aria-label={t('actions.titre_de', { nom: c.titre })}>
                  {c.etat === 'DEMANDEE' && peut('changement.demander') ? (
                    <button
                      type="button"
                      onClick={() => {
                        setEvaluation(c);
                      }}
                    >
                      {t('machine.evaluer')}
                    </button>
                  ) : null}
                  {c.etat === 'ESSAI_PREPROD' && peut('changement.preproduction') ? (
                    <button
                      type="button"
                      onClick={() => {
                        setPreuvePour(c);
                      }}
                    >
                      {t('autonomie.preuve_joindre')}
                    </button>
                  ) : null}
                  {evenementsPermis(MACHINES.changement, c.etat)
                    .filter((e) => Object.hasOwn(DROIT_CHANGEMENT, e) && peut(DROIT_CHANGEMENT[e] ?? ''))
                    .map((e) => (
                      <button
                        key={e}
                        type="button"
                        onClick={() => {
                          if (AVEC_MOTIF.has(e)) {
                            setMotifPour({ c, evenement: e });
                            setMotif('');
                          } else void agir(c, e);
                        }}
                      >
                        {tSi(`machine.${e}`) ?? e}
                      </button>
                    ))}
                </div>
              ),
            },
          ]}
        />
        {preuvePour !== undefined ? (
          <form
            className="formulaire"
            onSubmit={(e) => {
              e.preventDefault();
              const c = preuvePour;
              void executer(
                async () => {
                  await api.ecrire(`/changes/${c.id}/preproduction-proof`, {
                    ...preuve,
                    noeuds: Number(preuve.noeuds),
                    noeudsPrets: Number(preuve.noeudsPrets),
                  });
                  setPreuvePour(undefined);
                },
                t('autonomie.journal_preuve', { titre: c.titre }),
              );
            }}
          >
            <h3>{t('autonomie.preuve_titre', { titre: preuvePour.titre })}</h3>
            <Note cle="autonomie.preuve_aide" />
            <div className="champs">
              {CHAMPS_PREUVE.map((k) => (
                <label key={k.nom} htmlFor={`pre-${k.nom}`}>
                  {t(k.cle)}
                  <input
                    id={`pre-${k.nom}`}
                    value={preuve[k.nom]}
                    onChange={(e) => {
                      setPreuve({ ...preuve, [k.nom]: e.target.value.trim() });
                    }}
                    spellCheck={false}
                    required
                    {...(k.nombre ? { type: 'number', min: 0, max: 100 } : {})}
                  />
                </label>
              ))}
              <button type="submit" className="principal">
                {t('autonomie.preuve_enregistrer')}
              </button>
              <button
                type="button"
                onClick={() => {
                  setPreuvePour(undefined);
                }}
              >
                {t('confirmation.annuler')}
              </button>
            </div>
          </form>
        ) : null}
        {motifPour !== undefined ? (
          <form
            className="formulaire"
            onSubmit={(e) => {
              e.preventDefault();
              void agir(motifPour.c, motifPour.evenement, { motif });
            }}
          >
            <h3>
              {t('autonomie.motif_pour', {
                action: tSi(`machine.${motifPour.evenement}`) ?? motifPour.evenement,
                titre: motifPour.c.titre,
              })}
            </h3>
            <div className="champs">
              <label htmlFor="aut-motif">
                {t('sorties.motif')}
                <input
                  id="aut-motif"
                  value={motif}
                  onChange={(e) => {
                    setMotif(e.target.value);
                  }}
                  required
                />
              </label>
              <button type="submit" className="principal">
                {t('services.valider')}
              </button>
              <button
                type="button"
                onClick={() => {
                  setMotifPour(undefined);
                }}
              >
                {t('confirmation.annuler')}
              </button>
            </div>
          </form>
        ) : null}
        {evaluation !== undefined ? (
          <form
            className="formulaire"
            onSubmit={(e) => {
              e.preventDefault();
              const c = evaluation;
              void executer(
                async () => {
                  await api.ecrire(`/changes/${c.id}/evaluation`, {
                    risque: eval1.risque,
                    evaluation: eval1.evaluation,
                    planRetourArriere: eval1.plan,
                    fenetre: { debut: new Date(eval1.debut).toISOString(), fin: new Date(eval1.fin).toISOString() },
                  });
                  setEvaluation(undefined);
                },
                t('autonomie.journal_evalue', { titre: c.titre }),
              );
            }}
          >
            <h3>{t('autonomie.evaluer', { titre: evaluation.titre })}</h3>
            <div className="champs">
              <label htmlFor="ev-risque">
                {t('autonomie.risque')}
                <select
                  id="ev-risque"
                  value={eval1.risque}
                  onChange={(e) => {
                    setEval1({ ...eval1, risque: e.target.value });
                  }}
                >
                  {['faible', 'moyen', 'eleve', 'critique'].map((r) => (
                    <option key={r} value={r}>
                      {tSi(`risque.${r}`) ?? r}
                    </option>
                  ))}
                </select>
              </label>
              <label htmlFor="ev-eval">
                {t('autonomie.evaluation')}
                <textarea
                  id="ev-eval"
                  value={eval1.evaluation}
                  onChange={(e) => {
                    setEval1({ ...eval1, evaluation: e.target.value });
                  }}
                  required
                  minLength={3}
                />
              </label>
              <label htmlFor="ev-plan">
                {t('autonomie.plan_retour')}
                <textarea
                  id="ev-plan"
                  value={eval1.plan}
                  onChange={(e) => {
                    setEval1({ ...eval1, plan: e.target.value });
                  }}
                  required
                  minLength={10}
                />
              </label>
              <label htmlFor="ev-debut">
                {t('autonomie.fenetre_debut')}
                <input
                  id="ev-debut"
                  type="datetime-local"
                  value={eval1.debut}
                  onChange={(e) => {
                    setEval1({ ...eval1, debut: e.target.value });
                  }}
                  required
                />
              </label>
              <label htmlFor="ev-fin">
                {t('autonomie.fenetre_fin')}
                <input
                  id="ev-fin"
                  type="datetime-local"
                  value={eval1.fin}
                  onChange={(e) => {
                    setEval1({ ...eval1, fin: e.target.value });
                  }}
                  required
                />
              </label>
              <button type="submit" className="principal">
                {t('services.valider')}
              </button>
              <button
                type="button"
                onClick={() => {
                  setEvaluation(undefined);
                }}
              >
                {t('confirmation.annuler')}
              </button>
            </div>
          </form>
        ) : null}
        {peut('changement.demander') ? (
          <form
            className="formulaire"
            onSubmit={(e) => {
              e.preventDefault();
              void executer(
                async () => {
                  await api.ecrire('/changes', {
                    titre: nouveau.titre,
                    description: nouveau.description,
                    cible: nouveau.cible,
                    empreinte: nouveau.empreinte,
                    ...(nouveau.urgent ? { urgent: true, justificationUrgence: nouveau.justification } : {}),
                  });
                  setNouveau({
                    ...nouveau,
                    titre: '',
                    description: '',
                    empreinte: '',
                    urgent: false,
                    justification: '',
                  });
                },
                t('autonomie.journal_demande', { titre: nouveau.titre }),
              );
            }}
          >
            <h3>{t('autonomie.demander')}</h3>
            <Note cle="autonomie.demander_aide" />
            <div className="champs">
              <label htmlFor="chg-titre">
                {t('autonomie.titre')}
                <input
                  id="chg-titre"
                  value={nouveau.titre}
                  onChange={(e) => {
                    setNouveau({ ...nouveau, titre: e.target.value });
                  }}
                  required
                  minLength={3}
                />
              </label>
              <label htmlFor="chg-desc">
                {t('autonomie.description')}
                <textarea
                  id="chg-desc"
                  value={nouveau.description}
                  onChange={(e) => {
                    setNouveau({ ...nouveau, description: e.target.value });
                  }}
                  required
                  minLength={3}
                />
              </label>
              <label htmlFor="chg-cible">
                {t('autonomie.cible')}
                <select
                  id="chg-cible"
                  value={nouveau.cible}
                  onChange={(e) => {
                    setNouveau({ ...nouveau, cible: e.target.value });
                  }}
                >
                  {['application', 'parametre', 'manifeste', 'infrastructure'].map((c) => (
                    <option key={c} value={c}>
                      {tSi(`cible.${c}`) ?? c}
                    </option>
                  ))}
                </select>
              </label>
              <label htmlFor="chg-emp">
                {t('autonomie.empreinte')}
                <input
                  id="chg-emp"
                  value={nouveau.empreinte}
                  onChange={(e) => {
                    setNouveau({ ...nouveau, empreinte: e.target.value.trim() });
                  }}
                  spellCheck={false}
                  required
                />
              </label>
              <label htmlFor="chg-urgent">
                <input
                  id="chg-urgent"
                  type="checkbox"
                  checked={nouveau.urgent}
                  onChange={(e) => {
                    setNouveau({ ...nouveau, urgent: e.target.checked });
                  }}
                />
                {t('autonomie.urgent')}
              </label>
              {nouveau.urgent ? (
                <label htmlFor="chg-just">
                  {t('autonomie.justification')}
                  <textarea
                    id="chg-just"
                    value={nouveau.justification}
                    onChange={(e) => {
                      setNouveau({ ...nouveau, justification: e.target.value });
                    }}
                    required
                    minLength={20}
                  />
                </label>
              ) : null}
              <button type="submit" className="principal" disabled={!SHA.test(nouveau.empreinte)}>
                {t('autonomie.demander_bouton')}
              </button>
            </div>
          </form>
        ) : null}
      </section>
      {peut('gel.declarer') ? (
        <section aria-labelledby="aut-gel">
          <h2 id="aut-gel">{t('autonomie.gel')}</h2>
          <Note cle="autonomie.gel_aide" />
          <form
            className="formulaire"
            onSubmit={(e) => {
              e.preventDefault();
              void executer(
                async () => {
                  await api.ecrire('/freezes', {
                    debut: new Date(gel.debut).toISOString(),
                    fin: new Date(gel.fin).toISOString(),
                    motif: gel.motif,
                  });
                },
                t('autonomie.journal_gel', { motif: gel.motif }),
              );
            }}
          >
            <div className="champs">
              <label htmlFor="gel-debut">
                {t('autonomie.fenetre_debut')}
                <input
                  id="gel-debut"
                  type="datetime-local"
                  value={gel.debut}
                  onChange={(e) => {
                    setGel({ ...gel, debut: e.target.value });
                  }}
                  required
                />
              </label>
              <label htmlFor="gel-fin">
                {t('autonomie.fenetre_fin')}
                <input
                  id="gel-fin"
                  type="datetime-local"
                  value={gel.fin}
                  onChange={(e) => {
                    setGel({ ...gel, fin: e.target.value });
                  }}
                  required
                />
              </label>
              <label htmlFor="gel-motif">
                {t('sorties.motif')}
                <input
                  id="gel-motif"
                  value={gel.motif}
                  onChange={(e) => {
                    setGel({ ...gel, motif: e.target.value });
                  }}
                  required
                  minLength={3}
                />
              </label>
              <button type="submit" className="principal">
                {t('autonomie.gel_declarer')}
              </button>
            </div>
          </form>
        </section>
      ) : null}
    </>
  );
}
