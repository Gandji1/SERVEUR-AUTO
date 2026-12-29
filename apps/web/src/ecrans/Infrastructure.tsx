import { useState, type ReactElement } from 'react';
import { MACHINES } from '../../../../contracts/src/machines.js';
import { Actions } from '../composants/Actions.js';
import { Etat } from '../composants/Etat.js';
import { Alerte, date, Note, TableDonnees, useLecture } from '../composants/Lecture.js';
import { messageErreur, type ClientApi } from '../donnees/api.js';
import { DROIT_NOEUD, filtreActions, type Peut } from '../donnees/droits-ecrans.js';
import type { CapaciteRegion, Noeud } from '../donnees/types-api.js';
import { t, tSi } from '../messages.js';

const ROLES = ['ctl', 'wrk', 'sto', 'db', 'gw'] as const;
const EMPREINTE = /^[0-9a-f]{64}$/;

/**
 * Infrastructure (TDR §11.2) : nœuds et leur machine à états (inscription, approbation par comparaison d'empreinte TPM
 * lue SUR la machine, maintenance, retrait), jetons d'inscription (usage unique, 1 h), capacité montante mesurée.
 * Régions, énergie et capacité mémoire n'ont pas de route : non livrés. L'effacement d'un nœud retiré n'est jamais affirmé.
 */
export function Infrastructure(props: {
  readonly api: ClientApi;
  readonly surJournal: (m: string) => void;
  readonly peut?: Peut;
}): ReactElement {
  const { api, surJournal } = props;
  const peut = props.peut ?? ((): boolean => true);
  const noeuds = useLecture(() => api.tout<Noeud>('/nodes'));
  const capacites = useLecture(() =>
    api.lire<{ elements: CapaciteRegion[] }>('/uplink-capacity').then((r) => r.elements),
  );
  const [occupe, setOccupe] = useState(false);
  const [echec, setEchec] = useState<string | undefined>();
  const [aApprouver, setAApprouver] = useState<Noeud | undefined>();
  const [empreinte, setEmpreinte] = useState('');
  const [region, setRegion] = useState('');
  const [roles, setRoles] = useState<string[]>([]);
  const [jeton, setJeton] = useState<{ jeton: string; expireLe: string } | undefined>();

  const executer = async (travail: () => Promise<void>): Promise<void> => {
    setOccupe(true);
    setEchec(undefined);
    try {
      await travail();
    } catch (e) {
      setEchec(messageErreur(e, t('commun.action_impossible')));
    } finally {
      await noeuds.recharger();
      setOccupe(false);
    }
  };
  const agir = (n: Noeud, evenement: string, corps: Record<string, unknown> = {}): Promise<void> =>
    executer(async () => {
      await api.ecrireEtSuivre(`/nodes/${n.id}/actions/${evenement}`, corps);
      surJournal(
        t('infrastructure.journal_action', {
          action: tSi(`machine.${evenement}`) ?? evenement,
          noeud: n.nomHote ?? n.id,
        }),
      );
    });
  const creerJeton = (): Promise<void> =>
    executer(async () => {
      setJeton(await api.ecrire<{ jeton: string; expireLe: string }>('/nodes/enrollment-tokens', { region, roles }));
      surJournal(t('infrastructure.journal_jeton', { region }));
    });

  return (
    <>
      <h1>{t('nav.infrastructure')}</h1>
      <Alerte message={echec ?? noeuds.erreur} />
      <Note cle="infrastructure.non_livre" />
      <TableDonnees<Noeud>
        nom="infrastructure.noeuds"
        lignes={noeuds.valeur}
        cle={(n) => n.id}
        occupe={occupe}
        vide="infrastructure.aucun_noeud"
        colonnes={[
          { titre: 'infrastructure.noeud', entete: true, cellule: (n) => n.nomHote ?? n.id },
          { titre: 'colonne.region', cellule: (n) => n.region },
          { titre: 'colonne.roles', cellule: (n) => n.roles.join(', ') },
          { titre: 'colonne.etat', cellule: (n) => <Etat valeur={n.etat} /> },
          { titre: 'infrastructure.dernier_signal', cellule: (n) => date(n.dernierSignal) },
          {
            titre: 'infrastructure.remarques',
            cellule: (n) => (
              <>
                {n.secretsARenouveler ? <span>{t('infrastructure.secrets_a_renouveler')} </span> : null}
                {n.effacement !== null ? <span>{t('infrastructure.effacement_a_fournir')}</span> : null}
              </>
            ),
          },
          {
            titre: 'actions.titre',
            cellule: (n) => (
              <Actions
                machine={MACHINES.noeud}
                etat={n.etat}
                nom={n.nomHote ?? n.id}
                occupe={occupe}
                filtre={filtreActions(DROIT_NOEUD, peut)}
                surAction={(e) => {
                  if (e === 'approuver') {
                    setAApprouver(n);
                    setEmpreinte('');
                  } else void agir(n, e);
                }}
              />
            ),
          },
        ]}
      />
      {aApprouver !== undefined ? (
        <form
          className="formulaire"
          onSubmit={(e) => {
            e.preventDefault();
            const n = aApprouver;
            setAApprouver(undefined);
            void agir(n, 'approuver', { empreinteComparee: empreinte });
          }}
        >
          <h2>{t('infrastructure.approuver', { noeud: aApprouver.nomHote ?? aApprouver.id })}</h2>
          <Note cle="infrastructure.approuver_aide" />
          <div className="champs">
            <label htmlFor="inf-empreinte">
              {t('infrastructure.empreinte')}
              <input
                id="inf-empreinte"
                value={empreinte}
                onChange={(e) => {
                  setEmpreinte(e.target.value.trim().toLowerCase());
                }}
                spellCheck={false}
                autoComplete="off"
                required
              />
            </label>
            <button type="submit" className="principal" disabled={!EMPREINTE.test(empreinte)}>
              {t('infrastructure.approuver_bouton')}
            </button>
            <button
              type="button"
              onClick={() => {
                setAApprouver(undefined);
              }}
            >
              {t('confirmation.annuler')}
            </button>
          </div>
        </form>
      ) : null}
      {peut('jeton_noeud.creer') ? (
        <section aria-labelledby="inf-jeton">
          <h2 id="inf-jeton">{t('infrastructure.jeton')}</h2>
          <Note cle="infrastructure.jeton_aide" />
          <form
            className="formulaire"
            onSubmit={(e) => {
              e.preventDefault();
              void creerJeton();
            }}
          >
            <div className="champs">
              <label htmlFor="inf-region">
                {t('colonne.region')}
                <input
                  id="inf-region"
                  value={region}
                  onChange={(e) => {
                    setRegion(e.target.value);
                  }}
                  spellCheck={false}
                  required
                />
              </label>
              <fieldset>
                <legend>{t('colonne.roles')}</legend>
                {ROLES.map((r) => (
                  <label key={r}>
                    <input
                      type="checkbox"
                      checked={roles.includes(r)}
                      onChange={(ev) => {
                        setRoles((x) => (ev.target.checked ? [...x, r] : x.filter((y) => y !== r)));
                      }}
                    />
                    {t(`infrastructure.role.${r}`)}
                  </label>
                ))}
              </fieldset>
              <button type="submit" className="principal" disabled={occupe || roles.length === 0}>
                {t('infrastructure.jeton_creer')}
              </button>
            </div>
          </form>
          {jeton !== undefined ? (
            <p role="status">
              {t('infrastructure.jeton_montre', { expire: date(jeton.expireLe) })} <code>{jeton.jeton}</code>
            </p>
          ) : null}
        </section>
      ) : null}
      <h2>{t('infrastructure.capacite_montante')}</h2>
      <TableDonnees<CapaciteRegion>
        nom="infrastructure.capacite_montante"
        lignes={capacites.valeur}
        cle={(c) => c.region}
        vide="infrastructure.non_mesure"
        colonnes={[
          { titre: 'colonne.region', entete: true, cellule: (c) => c.region },
          { titre: 'infrastructure.total', cellule: (c) => t('unite.mbps', { valeur: String(c.totalMbps) }) },
          {
            titre: 'infrastructure.apres_perte',
            cellule: (c) => t('unite.mbps', { valeur: String(c.apresPerteMbps) }),
          },
          { titre: 'infrastructure.liaisons', cellule: (c) => String(c.liaisons.length) },
          { titre: 'infrastructure.mesure_le', cellule: (c) => date(c.mesureLe) },
        ]}
      />
    </>
  );
}
