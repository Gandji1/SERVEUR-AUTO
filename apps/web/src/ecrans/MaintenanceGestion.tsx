import { useState, type ReactElement } from 'react';
import { Alerte, date, Note, TableDonnees, useLecture } from '../composants/Lecture.js';
import type { ClientApi } from '../donnees/api.js';
import type { Peut } from '../donnees/droits-ecrans.js';
import type { FenetreMaintenance, JetonPosteVue } from '../donnees/types-api.js';
import { t, tSi } from '../messages.js';

/** Demande d'une opération gardée (motif et confirmation explicite) : fournie par l'écran Maintenance. */
type Demander = (action: string, appel: (motif: string) => Promise<string>) => void;

interface Props {
  readonly api: ClientApi;
  readonly surJournal: (m: string) => void;
  readonly demander: Demander;
  readonly occupe: boolean;
  readonly surChangement: () => Promise<void>;
}

const local = (d: Date): string => {
  const p = (n: number): string => String(n).padStart(2, '0');
  return `${String(d.getFullYear())}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`;
};

/** Fenêtres de maintenance : planifier (page de maintenance par site, suspension des alertes) et annuler. */
export function FenetresMaintenance(props: Props & { readonly peut: Peut }): ReactElement {
  const { api, demander, occupe } = props;
  const fenetres = useLecture(() => api.lire<{ elements: FenetreMaintenance[] }>('/maintenance/fenetres'));
  const [f, setF] = useState(() => ({
    titre: '',
    debut: local(new Date(Date.now() + 3_600_000)),
    fin: local(new Date(Date.now() + 2 * 3_600_000)),
    page: true,
    alertes: true,
    sites: '',
  }));
  const peutAgir = props.peut('noeud.maintenance');
  const sites = f.sites
    .split('\n')
    .map((s) => s.trim())
    .filter((s) => s !== '');
  const valide =
    f.titre.trim().length >= 3 &&
    f.debut !== '' &&
    f.fin !== '' &&
    (f.page || f.alertes) &&
    (f.page || sites.length === 0);
  return (
    <section aria-labelledby="mt-fen">
      <h2 id="mt-fen">{t('maint.fenetres')}</h2>
      <Note cle="maint.fenetres_aide" />
      <Alerte message={fenetres.erreur} />
      <TableDonnees<FenetreMaintenance>
        nom="maint.fenetres"
        lignes={fenetres.valeur?.elements}
        cle={(x) => x.id}
        vide="maint.fenetres_aucune"
        occupe={occupe}
        colonnes={[
          { titre: 'maint.fenetre_titre', entete: true, cellule: (x) => x.titre },
          { titre: 'colonne.etat', cellule: (x) => t(`maint.fenetre_etat.${x.etat}`) },
          { titre: 'maint.fenetre_debut', cellule: (x) => date(x.debut) },
          { titre: 'maint.fenetre_fin', cellule: (x) => date(x.fin) },
          {
            titre: 'maint.fenetre_effets',
            cellule: (x) =>
              [
                x.pageMaintenance
                  ? t('maint.fenetre_effet_page_sites', {
                      sites: (x.sites?.length ?? 0) === 0 ? t('maint.fenetre_tous_sites') : (x.sites ?? []).join(', '),
                    })
                  : null,
                x.suspendreAlertes ? t('maint.fenetre_effet_alertes') : null,
              ]
                .filter((e) => e !== null)
                .join(' · '),
          },
          {
            titre: 'actions.titre',
            cellule: (x) =>
              peutAgir && (x.etat === 'PLANIFIEE' || x.etat === 'EN_COURS') ? (
                <button
                  type="button"
                  disabled={occupe}
                  onClick={() => {
                    demander(t('maint.action.annuler_fenetre', { cible: x.titre }), async (m) => {
                      await api.ecrire(`/maintenance/fenetres/${x.id}/actions/annuler`, { confirmer: true, motif: m });
                      await fenetres.recharger();
                      return t('maint.fenetre_annulee', { titre: x.titre });
                    });
                  }}
                >
                  {t('maint.fenetre_annuler')}
                </button>
              ) : (
                <span className="discret">{t('commun.tiret')}</span>
              ),
          },
        ]}
      />
      {peutAgir ? (
        <form
          className="formulaire"
          onSubmit={(e) => {
            e.preventDefault();
            demander(t('maint.action.planifier', { cible: f.titre.trim() }), async (m) => {
              await api.ecrire('/maintenance/fenetres', {
                titre: f.titre.trim(),
                motif: m,
                debut: new Date(f.debut).toISOString(),
                fin: new Date(f.fin).toISOString(),
                pageMaintenance: f.page,
                suspendreAlertes: f.alertes,
                ...(sites.length > 0 ? { sites } : {}),
                confirmer: true,
              });
              await fenetres.recharger();
              return t('maint.fenetre_creee', { titre: f.titre.trim() });
            });
          }}
        >
          <div className="champs">
            <label htmlFor="fen-titre">
              {t('maint.fenetre_titre')}
              <input
                id="fen-titre"
                value={f.titre}
                maxLength={200}
                onChange={(e) => {
                  setF({ ...f, titre: e.target.value });
                }}
                required
              />
            </label>
            <label htmlFor="fen-debut">
              {t('maint.fenetre_debut')}
              <input
                id="fen-debut"
                type="datetime-local"
                value={f.debut}
                onChange={(e) => {
                  setF({ ...f, debut: e.target.value });
                }}
                required
              />
            </label>
            <label htmlFor="fen-fin">
              {t('maint.fenetre_fin')}
              <input
                id="fen-fin"
                type="datetime-local"
                value={f.fin}
                onChange={(e) => {
                  setF({ ...f, fin: e.target.value });
                }}
                required
              />
            </label>
            <label>
              <input
                type="checkbox"
                checked={f.page}
                onChange={(e) => {
                  setF({ ...f, page: e.target.checked });
                }}
              />
              {t('maint.fenetre_page')}
            </label>
            <label>
              <input
                type="checkbox"
                checked={f.alertes}
                onChange={(e) => {
                  setF({ ...f, alertes: e.target.checked });
                }}
              />
              {t('maint.fenetre_alertes')}
            </label>
            <label htmlFor="fen-sites">
              {t('maint.fenetre_sites')}
              <textarea
                id="fen-sites"
                rows={3}
                value={f.sites}
                spellCheck={false}
                onChange={(e) => {
                  setF({ ...f, sites: e.target.value });
                }}
              />
            </label>
            <button type="submit" className="principal" disabled={occupe || !valide}>
              {t('maint.fenetre_planifier')}
            </button>
          </div>
        </form>
      ) : null}
    </section>
  );
}

const PORTEES = ['lire', 'proposer'] as const;

/** Jetons des postes d'amélioration : création (valeur montrée une seule fois) et révocation. */
export function PostesAmelioration(props: Props): ReactElement {
  const { api, demander, occupe } = props;
  const postes = useLecture(() => api.lire<{ elements: JetonPosteVue[] }>('/maintenance/postes'));
  const [nom, setNom] = useState('');
  const [portees, setPortees] = useState<string[]>(['lire', 'proposer']);
  const [duree, setDuree] = useState('24');
  const [montre, setMontre] = useState<{ nom: string; expireLe: string; jeton: string } | undefined>();
  const etat = (j: JetonPosteVue): string =>
    j.revoqueLe !== null
      ? t('maint.poste_etat_revoque')
      : new Date(j.expireLe).getTime() < Date.now()
        ? t('maint.poste_etat_expire')
        : t('maint.poste_etat_actif');
  const dureeNombre = Number(duree);
  const valide =
    nom.trim() !== '' && portees.length > 0 && Number.isInteger(dureeNombre) && dureeNombre >= 1 && dureeNombre <= 168;
  return (
    <section aria-labelledby="mt-postes">
      <h2 id="mt-postes">{t('maint.postes')}</h2>
      <Note cle="maint.postes_aide" />
      <Alerte message={postes.erreur} />
      <TableDonnees<JetonPosteVue>
        nom="maint.postes"
        lignes={postes.valeur?.elements}
        cle={(j) => j.id}
        vide="maint.poste_aucun"
        occupe={occupe}
        colonnes={[
          { titre: 'maint.poste_nom', entete: true, cellule: (j) => j.nom },
          {
            titre: 'maint.poste_portees',
            cellule: (j) => j.portees.map((p) => tSi(`maint.poste_portee.${p.slice(6)}`) ?? p).join(', '),
          },
          { titre: 'maint.poste_etat', cellule: etat },
          { titre: 'maint.poste_expire', cellule: (j) => date(j.expireLe) },
          { titre: 'maint.poste_dernier_usage', cellule: (j) => date(j.dernierUsage) },
          {
            titre: 'actions.titre',
            cellule: (j) =>
              j.revoqueLe === null ? (
                <button
                  type="button"
                  disabled={occupe}
                  onClick={() => {
                    demander(t('maint.action.poste_revoquer', { cible: j.nom }), async (m) => {
                      await api.ecrire(`/maintenance/postes/${j.id}/actions/revoquer`, { confirmer: true, motif: m });
                      await postes.recharger();
                      return t('maint.poste_revoque', { nom: j.nom });
                    });
                  }}
                >
                  {t('maint.poste_revoquer')}
                </button>
              ) : (
                <span className="discret">{t('commun.tiret')}</span>
              ),
          },
        ]}
      />
      <form
        className="formulaire"
        onSubmit={(e) => {
          e.preventDefault();
          demander(t('maint.action.poste_creer', { cible: nom.trim() }), async (m) => {
            const r = await api.ecrire<{ nom: string; expireLe: string; jeton: string }>('/maintenance/postes', {
              nom: nom.trim(),
              portees: portees.map((x) => `poste:${x}`),
              dureeHeures: dureeNombre,
              motif: m,
              confirmer: true,
            });
            setMontre(r);
            await postes.recharger();
            return t('maint.poste_cree', { nom: r.nom });
          });
        }}
      >
        <div className="champs">
          <label htmlFor="pst-nom">
            {t('maint.poste_nom')}
            <input
              id="pst-nom"
              value={nom}
              maxLength={100}
              onChange={(e) => {
                setNom(e.target.value);
              }}
              required
            />
          </label>
          <fieldset>
            <legend>{t('maint.poste_portees')}</legend>
            {PORTEES.map((p) => (
              <label key={p}>
                <input
                  type="checkbox"
                  checked={portees.includes(p)}
                  onChange={(e) => {
                    setPortees((x) => (e.target.checked ? [...x, p] : x.filter((y) => y !== p)));
                  }}
                />
                {t(`maint.poste_portee.${p}`)}
              </label>
            ))}
          </fieldset>
          <label htmlFor="pst-duree">
            {t('maint.poste_duree')}
            <input
              id="pst-duree"
              type="number"
              min={1}
              max={168}
              value={duree}
              onChange={(e) => {
                setDuree(e.target.value);
              }}
            />
          </label>
          <button type="submit" className="principal" disabled={occupe || !valide}>
            {t('maint.poste_creer')}
          </button>
        </div>
      </form>
      {montre !== undefined ? (
        <p role="status">
          {t('maint.poste_montre', { nom: montre.nom, expire: date(montre.expireLe) })} <code>{montre.jeton}</code>
        </p>
      ) : null}
    </section>
  );
}
