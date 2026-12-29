import { useState, type ReactElement } from 'react';
import { Etat } from '../composants/Etat.js';
import { Alerte, date, Note, TableDonnees, useLecture } from '../composants/Lecture.js';
import { enregistrerFichier } from '../composants/Telechargement.js';
import { messageErreur, type ClientApi } from '../donnees/api.js';
import type { Peut } from '../donnees/droits-ecrans.js';
import type { Organisation } from '../donnees/types-api.js';
import { t, tSi } from '../messages.js';

interface ResumeFacture {
  readonly id: string;
  readonly organisationId: string;
  readonly numero: string;
  readonly devise: string;
  readonly totalTtc: number;
  readonly solde: number;
  readonly echeanceLe: string;
  readonly emiseLe: string;
}
interface DetailFacture extends ResumeFacture {
  readonly decimales: number;
  readonly statut: string;
  readonly totalHt: number;
  readonly totalTaxes: number;
  readonly paye: number;
  readonly credite: number;
  readonly lignes: readonly { readonly libelle?: string; readonly montantHt?: number }[];
  readonly paiements: readonly {
    id: string;
    montant: number;
    mode: string;
    reference: string;
    recuLe: string;
    annulee?: unknown;
  }[];
  readonly avoirs: readonly { id: string; numero: string; motif: string; totalTtc: number }[];
}
interface Plan {
  readonly id: string;
  readonly classe: string;
  readonly version: number;
  readonly libelle: string;
  readonly effetLe: string;
}
interface Relance {
  readonly id: string;
  readonly factureId: string;
  readonly etape: string;
  readonly dueLe: string;
  readonly effet: string;
}
const MODES = ['virement', 'paiement_mobile', 'especes', 'autre'] as const;
const MOIS = /^\d{4}-(0[1-9]|1[0-2])$/;

/** Montant en plus petite unité de la devise, rendu avec ses décimales (jamais d'arrondi flottant sur l'entier). */
export function montant(valeur: number, decimales: number, devise: string): string {
  const signe = valeur < 0 ? '-' : '';
  const abs = Math.abs(valeur)
    .toString()
    .padStart(decimales + 1, '0');
  const entier = decimales === 0 ? abs : abs.slice(0, -decimales);
  const frac = decimales === 0 ? '' : `,${abs.slice(-decimales)}`;
  return t('facturation.montant', { valeur: `${signe}${entier}${frac}`, devise });
}

/**
 * Facturation (TDR §11.2, FIN-01 à FIN-06) : factures numérotées sans trou, avoirs, paiements manuels, relances, plans
 * tarifaires et export comptable. Branchée sur les routes /billing de T5-06 (h36) : tant qu'elles ne sont pas fusionnées au
 * contrat, l'écran s'appuie sur leur code et le dit (non vérifié contre le contrat). Paiement en ligne : désactivé (FIN-04).
 * Les montants sont ceux du serveur ; l'écran ne calcule jamais une taxe.
 */
export function Facturation(props: {
  readonly api: ClientApi;
  readonly surJournal: (m: string) => void;
  readonly peut?: Peut;
}): ReactElement {
  const { api, surJournal } = props;
  const peut = props.peut ?? ((): boolean => true);
  const gerer = peut('facturation.gerer');
  const factures = useLecture(() => api.tout<ResumeFacture>('/billing/invoices'));
  const plans = useLecture(() => api.lire<{ elements: Plan[] }>('/billing/plans').then((r) => r.elements));
  const relances = useLecture(() => api.lire<{ elements: Relance[] }>('/billing/reminders').then((r) => r.elements));
  const clients = useLecture(() => api.tout<Organisation>('/organizations'));
  const [echec, setEchec] = useState<string | undefined>();
  const [detail, setDetail] = useState<DetailFacture | undefined>();
  const [mois, setMois] = useState('');
  const [org, setOrg] = useState('');
  const [paiement, setPaiement] = useState({ montant: '', mode: 'virement', reference: '', recuLe: '' });
  const [avoir, setAvoir] = useState({ motif: '' });
  const [du, setDu] = useState('');
  const [au, setAu] = useState('');

  const executer = async (travail: () => Promise<void>, ok: string): Promise<void> => {
    setEchec(undefined);
    try {
      await travail();
      surJournal(ok);
      await Promise.all([factures.recharger(), relances.recharger()]);
    } catch (e) {
      setEchec(messageErreur(e, t('commun.action_impossible')));
    }
  };
  const ouvrir = async (id: string): Promise<void> => {
    try {
      setDetail(await api.lire<DetailFacture>(`/billing/invoices/${id}`));
    } catch (e) {
      setEchec(messageErreur(e, t('commun.lecture_impossible')));
    }
  };
  return (
    <>
      <h1>{t('nav.facturation')}</h1>
      <Alerte message={echec ?? factures.erreur} />
      <Note cle="facturation.perimetre" />
      {gerer ? (
        <section aria-labelledby="fac-emettre">
          <h2 id="fac-emettre">{t('facturation.emettre')}</h2>
          <div className="champs">
            <label htmlFor="fac-mois">
              {t('facturation.mois')}
              <input
                id="fac-mois"
                value={mois}
                onChange={(e) => {
                  setMois(e.target.value);
                }}
                placeholder={t('facturation.mois_exemple')}
                spellCheck={false}
              />
            </label>
            <label htmlFor="fac-org">
              {t('domaines.client')}
              <select
                id="fac-org"
                value={org}
                onChange={(e) => {
                  setOrg(e.target.value);
                }}
              >
                <option value="">{t('commun.choisir')}</option>
                {(clients.valeur ?? []).map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.nom}
                  </option>
                ))}
              </select>
            </label>
            <button
              type="button"
              className="principal"
              disabled={!MOIS.test(mois) || org === ''}
              onClick={() =>
                void executer(
                  async () => {
                    await api.ecrire('/billing/invoices', { mois, organisationId: org });
                  },
                  t('facturation.journal_emise', { mois }),
                )
              }
            >
              {t('facturation.emettre_client')}
            </button>
            <button
              type="button"
              disabled={!MOIS.test(mois)}
              onClick={() =>
                void executer(
                  async () => {
                    await api.ecrire('/billing/invoices/actions/emit-month', { mois });
                  },
                  t('facturation.journal_mois', { mois }),
                )
              }
            >
              {t('facturation.emettre_mois')}
            </button>
          </div>
        </section>
      ) : (
        <Note cle="commun.lecture_seule" />
      )}
      <TableDonnees<ResumeFacture>
        nom="facturation.factures"
        lignes={factures.valeur}
        cle={(f) => f.id}
        vide="facturation.aucune"
        colonnes={[
          { titre: 'facturation.numero', entete: true, cellule: (f) => f.numero },
          {
            titre: 'domaines.client',
            cellule: (f) => (clients.valeur ?? []).find((c) => c.id === f.organisationId)?.nom ?? f.organisationId,
          },
          {
            titre: 'facturation.total',
            cellule: (f) => t('facturation.montant', { valeur: String(f.totalTtc), devise: f.devise }),
          },
          {
            titre: 'facturation.solde',
            cellule: (f) => t('facturation.montant', { valeur: String(f.solde), devise: f.devise }),
          },
          { titre: 'colonne.echeance', cellule: (f) => date(f.echeanceLe) },
          {
            titre: 'actions.titre',
            cellule: (f) => (
              <button type="button" onClick={() => void ouvrir(f.id)}>
                {t('facturation.ouvrir', { numero: f.numero })}
              </button>
            ),
          },
        ]}
      />
      {detail !== undefined ? (
        <section aria-labelledby="fac-detail">
          <h2 id="fac-detail">{t('facturation.detail', { numero: detail.numero })}</h2>
          <p>
            <Etat valeur={detail.statut} />{' '}
            {t('facturation.totaux', {
              ht: montant(detail.totalHt, detail.decimales, detail.devise),
              taxes: montant(detail.totalTaxes, detail.decimales, detail.devise),
              ttc: montant(detail.totalTtc, detail.decimales, detail.devise),
              solde: montant(detail.solde, detail.decimales, detail.devise),
            })}
          </p>
          <TableDonnees<DetailFacture['paiements'][number]>
            nom="facturation.paiements"
            lignes={detail.paiements}
            cle={(p) => p.id}
            vide="facturation.aucun_paiement"
            colonnes={[
              { titre: 'facturation.recu_le', entete: true, cellule: (p) => p.recuLe },
              { titre: 'facturation.mode', cellule: (p) => tSi(`paiement.${p.mode}`) ?? p.mode },
              { titre: 'facturation.reference', cellule: (p) => p.reference },
              { titre: 'facturation.montant_col', cellule: (p) => montant(p.montant, detail.decimales, detail.devise) },
              {
                titre: 'colonne.etat',
                cellule: (p) =>
                  p.annulee === undefined ? t('facturation.paiement_valide') : t('facturation.paiement_annule'),
              },
            ]}
          />
          {gerer ? (
            <>
              <form
                className="formulaire"
                onSubmit={(e) => {
                  e.preventDefault();
                  void executer(
                    async () => {
                      await api.ecrire(`/billing/invoices/${detail.id}/payments`, {
                        montant: Number(paiement.montant),
                        mode: paiement.mode,
                        reference: paiement.reference,
                        recuLe: paiement.recuLe,
                      });
                      await ouvrir(detail.id);
                    },
                    t('facturation.journal_paiement', { numero: detail.numero }),
                  );
                }}
              >
                <h3>{t('facturation.paiement')}</h3>
                <div className="champs">
                  <label htmlFor="pai-montant">
                    {t('facturation.montant_unite')}
                    <input
                      id="pai-montant"
                      type="number"
                      min={1}
                      step={1}
                      value={paiement.montant}
                      onChange={(e) => {
                        setPaiement({ ...paiement, montant: e.target.value });
                      }}
                      required
                    />
                  </label>
                  <label htmlFor="pai-mode">
                    {t('facturation.mode')}
                    <select
                      id="pai-mode"
                      value={paiement.mode}
                      onChange={(e) => {
                        setPaiement({ ...paiement, mode: e.target.value });
                      }}
                    >
                      {MODES.map((m) => (
                        <option key={m} value={m}>
                          {t(`paiement.${m}`)}
                        </option>
                      ))}
                    </select>
                  </label>
                  <label htmlFor="pai-ref">
                    {t('facturation.reference')}
                    <input
                      id="pai-ref"
                      value={paiement.reference}
                      onChange={(e) => {
                        setPaiement({ ...paiement, reference: e.target.value });
                      }}
                      required
                      maxLength={120}
                    />
                  </label>
                  <label htmlFor="pai-date">
                    {t('facturation.recu_le')}
                    <input
                      id="pai-date"
                      type="date"
                      value={paiement.recuLe}
                      onChange={(e) => {
                        setPaiement({ ...paiement, recuLe: e.target.value });
                      }}
                      required
                    />
                  </label>
                  <button type="submit" className="principal">
                    {t('facturation.enregistrer_paiement')}
                  </button>
                </div>
              </form>
              <form
                className="formulaire"
                onSubmit={(e) => {
                  e.preventDefault();
                  void executer(
                    async () => {
                      await api.ecrire(`/billing/invoices/${detail.id}/credit-notes`, {
                        motif: avoir.motif,
                        total: true,
                      });
                      setAvoir({ motif: '' });
                      await ouvrir(detail.id);
                    },
                    t('facturation.journal_avoir', { numero: detail.numero }),
                  );
                }}
              >
                <h3>{t('facturation.avoir')}</h3>
                <Note cle="facturation.avoir_aide" />
                <div className="champs">
                  <label htmlFor="avo-motif">
                    {t('sorties.motif')}
                    <input
                      id="avo-motif"
                      value={avoir.motif}
                      onChange={(e) => {
                        setAvoir({ motif: e.target.value });
                      }}
                      required
                      maxLength={500}
                    />
                  </label>
                  <button type="submit" className="danger">
                    {t('facturation.emettre_avoir')}
                  </button>
                </div>
              </form>
            </>
          ) : null}
        </section>
      ) : null}
      <h2>{t('facturation.plans')}</h2>
      <TableDonnees<Plan>
        nom="facturation.plans"
        lignes={plans.valeur}
        cle={(p) => p.id}
        vide="facturation.aucun_plan"
        colonnes={[
          { titre: 'colonne.classe', entete: true, cellule: (p) => p.classe },
          { titre: 'facturation.libelle', cellule: (p) => p.libelle },
          { titre: 'facturation.version', cellule: (p) => String(p.version) },
          { titre: 'facturation.effet', cellule: (p) => date(p.effetLe) },
        ]}
      />
      <h2>{t('facturation.relances')}</h2>
      {gerer ? (
        <button
          type="button"
          onClick={() =>
            void executer(async () => {
              await api.ecrire('/billing/reminders/actions/run', {});
            }, t('facturation.journal_relances'))
          }
        >
          {t('facturation.lancer_relances')}
        </button>
      ) : null}
      <TableDonnees<Relance>
        nom="facturation.relances"
        lignes={relances.valeur}
        cle={(r) => r.id}
        vide="facturation.aucune_relance"
        colonnes={[
          {
            titre: 'facturation.facture',
            entete: true,
            cellule: (r) => (factures.valeur ?? []).find((f) => f.id === r.factureId)?.numero ?? r.factureId,
          },
          { titre: 'facturation.etape', cellule: (r) => tSi(`relance.${r.etape}`) ?? r.etape },
          { titre: 'colonne.echeance', cellule: (r) => date(r.dueLe) },
          { titre: 'facturation.effet_relance', cellule: (r) => tSi(`relance.${r.effet}`) ?? r.effet },
        ]}
      />
      <h2>{t('facturation.export')}</h2>
      <form
        className="formulaire"
        onSubmit={(e) => {
          e.preventDefault();
          void executer(async () => {
            enregistrerFichier(
              'export-comptable.csv',
              await api.texte(`/billing/exports/accounting?du=${du}&au=${au}`),
              'text/csv',
            );
          }, t('facturation.journal_export'));
        }}
      >
        <div className="champs">
          <label htmlFor="exp-du">
            {t('donnees.depuis')}
            <input
              id="exp-du"
              type="date"
              value={du}
              onChange={(e) => {
                setDu(e.target.value);
              }}
              required
            />
          </label>
          <label htmlFor="exp-au">
            {t('donnees.jusqua')}
            <input
              id="exp-au"
              type="date"
              value={au}
              onChange={(e) => {
                setAu(e.target.value);
              }}
              required
            />
          </label>
          <button type="submit">{t('facturation.exporter')}</button>
        </div>
      </form>
      <Note cle="facturation.non_livre" />
    </>
  );
}
