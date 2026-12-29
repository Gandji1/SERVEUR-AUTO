import { useMemo, useState, type ReactElement } from 'react';
import { MACHINES } from '../../../../contracts/src/machines.js';
import { Actions } from '../composants/Actions.js';
import { Etat } from '../composants/Etat.js';
import { Alerte, date, Note, TableDonnees, useLecture } from '../composants/Lecture.js';
import { messageErreur, type ClientApi } from '../donnees/api.js';
import { DROIT_DOMAINE, filtreActions, type Peut } from '../donnees/droits-ecrans.js';
import type { Domaine, Enregistrement, Extension, Organisation } from '../donnees/types-api.js';
import { t, tSi } from '../messages.js';

const TYPES = ['A', 'AAAA', 'CNAME', 'MX', 'TXT'] as const;

/**
 * Domaines (TDR §11.2) : disponibilité, cycle de vie (machine « nom »), enregistrements. Les quatre événements de transfert
 * ne sont pas servis par l'API (501 ACTION_NOT_DELIVERED) : l'écran ne les propose pas et le dit.
 */
export function Domaines(props: {
  readonly api: ClientApi;
  readonly surJournal: (m: string) => void;
  readonly peut?: Peut;
}): ReactElement {
  const { api, surJournal } = props;
  const peut = props.peut ?? ((): boolean => true);
  const domaines = useLecture(() => api.tout<Domaine>('/domains'));
  const clients = useLecture(() => api.tout<Organisation>('/organizations'));
  const extensions = useLecture(() => api.tout<Extension>('/extensions'));
  const [echec, setEchec] = useState<string | undefined>();
  const [occupe, setOccupe] = useState(false);
  const [org, setOrg] = useState('');
  const [etiquette, setEtiquette] = useState('');
  const [ext, setExt] = useState('');
  const [verdict, setVerdict] = useState<string | undefined>();
  const [choisi, setChoisi] = useState<string | undefined>();
  const noms = useMemo(() => new Map((clients.valeur ?? []).map((c) => [c.id, c.nom])), [clients.valeur]);
  const lecture = peut('domaine.lire');
  const gerer = peut('domaine.gerer');

  const executer = async (travail: () => Promise<void>): Promise<void> => {
    setOccupe(true);
    setEchec(undefined);
    try {
      await travail();
    } catch (e) {
      setEchec(messageErreur(e, t('commun.action_impossible')));
    } finally {
      setOccupe(false);
    }
  };
  const verifier = (): Promise<void> =>
    executer(async () => {
      const r = await api.lire<{ disponible: boolean; motif?: string }>(
        `/domains/check?etiquette=${encodeURIComponent(etiquette)}&extension=${encodeURIComponent(ext)}`,
      );
      setVerdict(
        r.disponible
          ? t('domaines.disponible', { nom: `${etiquette}.${ext}` })
          : t('domaines.indisponible', {
              nom: `${etiquette}.${ext}`,
              motif: tSi(`domaines.motif.${r.motif ?? ''}`) ?? r.motif ?? '',
            }),
      );
    });
  const reserver = (): Promise<void> =>
    executer(async () => {
      const d = await api.ecrire<Domaine>('/domains', { organisationId: org, etiquette, extension: ext });
      surJournal(t('domaines.journal_reserve', { nom: `${d.etiquette}.${d.extension}` }));
      setEtiquette('');
      setVerdict(undefined);
      await domaines.recharger();
    });
  const agir = (d: Domaine, evenement: string): Promise<void> =>
    executer(async () => {
      const r = await api.ecrire<Domaine>(`/domains/${d.id}/actions/${evenement}`, {});
      surJournal(
        t('domaines.journal_action', {
          action: tSi(`machine.${evenement}`) ?? evenement,
          nom: `${d.etiquette}.${d.extension}`,
          etat: tSi(`etat.${r.etat}`) ?? r.etat,
        }),
      );
      await domaines.recharger();
    });

  if (!lecture)
    return (
      <>
        <h1>{t('nav.domaines')}</h1>
        <Note cle="commun.role_sans_acces" />
      </>
    );
  return (
    <>
      <h1>{t('nav.domaines')}</h1>
      <Alerte message={echec ?? domaines.erreur} />
      {gerer ? (
        <form
          className="formulaire"
          onSubmit={(e) => {
            e.preventDefault();
            void reserver();
          }}
        >
          <h2>{t('domaines.reserver')}</h2>
          <div className="champs">
            <label htmlFor="dom-client">
              {t('domaines.client')}
              <select
                id="dom-client"
                value={org}
                onChange={(e) => {
                  setOrg(e.target.value);
                }}
                required
              >
                <option value="">{t('commun.choisir')}</option>
                {(clients.valeur ?? []).map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.nom}
                  </option>
                ))}
              </select>
            </label>
            <label htmlFor="dom-etiquette">
              {t('domaines.etiquette')}
              <input
                id="dom-etiquette"
                value={etiquette}
                onChange={(e) => {
                  setEtiquette(e.target.value.toLowerCase());
                }}
                spellCheck={false}
                required
              />
            </label>
            <label htmlFor="dom-ext">
              {t('domaines.extension')}
              <select
                id="dom-ext"
                value={ext}
                onChange={(e) => {
                  setExt(e.target.value);
                }}
                required
              >
                <option value="">{t('commun.choisir')}</option>
                {(extensions.valeur ?? []).map((x) => (
                  <option key={x.id} value={x.nom}>
                    .{x.nom}
                  </option>
                ))}
              </select>
            </label>
            <button type="button" disabled={occupe || etiquette === '' || ext === ''} onClick={() => void verifier()}>
              {t('domaines.verifier')}
            </button>
            <button
              type="submit"
              className="principal"
              disabled={occupe || org === '' || etiquette === '' || ext === ''}
            >
              {t('domaines.reserver_bouton')}
            </button>
          </div>
          {verdict !== undefined ? <p role="status">{verdict}</p> : null}
        </form>
      ) : (
        <Note cle="commun.lecture_seule" />
      )}
      <Note cle="domaines.transferts_non_livres" />
      <TableDonnees<Domaine>
        nom="domaines.liste"
        lignes={domaines.valeur}
        cle={(d) => d.id}
        occupe={occupe}
        colonnes={[
          { titre: 'domaines.nom', entete: true, cellule: (d) => `${d.etiquette}.${d.extension}` },
          { titre: 'domaines.client', cellule: (d) => noms.get(d.organisationId) ?? d.organisationId },
          { titre: 'colonne.etat', cellule: (d) => <Etat valeur={d.etat} /> },
          { titre: 'colonne.echeance', cellule: (d) => date(d.echeance) },
          {
            titre: 'actions.titre',
            cellule: (d) => (
              <>
                <Actions
                  machine={MACHINES.nom}
                  etat={d.etat}
                  nom={`${d.etiquette}.${d.extension}`}
                  occupe={occupe}
                  filtre={filtreActions(DROIT_DOMAINE, peut)}
                  surAction={(e) => void agir(d, e)}
                />
                <button
                  type="button"
                  onClick={() => {
                    setChoisi(d.id);
                  }}
                  aria-pressed={choisi === d.id}
                >
                  {t('domaines.enregistrements')}
                </button>
              </>
            ),
          },
        ]}
      />
      {choisi !== undefined ? (
        <Enregistrements
          key={choisi}
          api={api}
          domaine={domaines.valeur?.find((d) => d.id === choisi)}
          peut={peut}
          surJournal={surJournal}
        />
      ) : null}
    </>
  );
}

/** Enregistrements d'un domaine (DNS-08, DNS-09) : le serveur refuse les adresses hors des plages du MOA et les CNAME interdits. */
export function Enregistrements(props: {
  readonly api: ClientApi;
  readonly domaine: Domaine | undefined;
  readonly peut: Peut;
  readonly surJournal: (m: string) => void;
}): ReactElement | null {
  const { api, domaine, surJournal } = props;
  const lignes = useLecture(
    () => (domaine === undefined ? Promise.resolve([]) : api.tout<Enregistrement>(`/domains/${domaine.id}/records`)),
    domaine?.id,
  );
  const [nom, setNom] = useState('@');
  const [type, setType] = useState<(typeof TYPES)[number]>('A');
  const [valeur, setValeur] = useState('');
  const [ttl, setTtl] = useState('300');
  const [priorite, setPriorite] = useState('10');
  const [echec, setEchec] = useState<string | undefined>();
  if (domaine === undefined) return null;
  const creer = async (): Promise<void> => {
    setEchec(undefined);
    try {
      await api.ecrire<Enregistrement>(`/domains/${domaine.id}/records`, {
        nom,
        type,
        valeur,
        ttl: Number(ttl),
        ...(type === 'MX' ? { priorite: Number(priorite) } : {}),
      });
      surJournal(t('domaines.journal_enregistrement', { nom: `${nom}.${domaine.etiquette}.${domaine.extension}` }));
      setValeur('');
      await lignes.recharger();
    } catch (e) {
      setEchec(messageErreur(e, t('commun.creation_impossible')));
    }
  };
  return (
    <section aria-labelledby="dom-enr">
      <h2 id="dom-enr">{t('domaines.enregistrements_de', { nom: `${domaine.etiquette}.${domaine.extension}` })}</h2>
      <Alerte message={echec ?? lignes.erreur} />
      {props.peut('domaine.gerer') ? (
        <form
          className="formulaire"
          onSubmit={(e) => {
            e.preventDefault();
            void creer();
          }}
        >
          <div className="champs">
            <label htmlFor="enr-nom">
              {t('domaines.enr_nom')}
              <input
                id="enr-nom"
                value={nom}
                onChange={(e) => {
                  setNom(e.target.value);
                }}
                required
              />
            </label>
            <label htmlFor="enr-type">
              {t('domaines.enr_type')}
              <select
                id="enr-type"
                value={type}
                onChange={(e) => {
                  setType(TYPES.find((x) => x === e.target.value) ?? 'A');
                }}
              >
                {TYPES.map((x) => (
                  <option key={x} value={x}>
                    {x}
                  </option>
                ))}
              </select>
            </label>
            <label htmlFor="enr-valeur">
              {t('domaines.enr_valeur')}
              <input
                id="enr-valeur"
                value={valeur}
                onChange={(e) => {
                  setValeur(e.target.value);
                }}
                spellCheck={false}
                required
              />
            </label>
            {type === 'MX' ? (
              <label htmlFor="enr-prio">
                {t('domaines.enr_priorite')}
                <input
                  id="enr-prio"
                  type="number"
                  min={0}
                  max={65535}
                  value={priorite}
                  onChange={(e) => {
                    setPriorite(e.target.value);
                  }}
                />
              </label>
            ) : null}
            <label htmlFor="enr-ttl">
              {t('domaines.enr_ttl')}
              <input
                id="enr-ttl"
                type="number"
                min={30}
                max={86400}
                value={ttl}
                onChange={(e) => {
                  setTtl(e.target.value);
                }}
                required
              />
            </label>
            <button type="submit" className="principal">
              {t('domaines.enr_creer')}
            </button>
          </div>
        </form>
      ) : null}
      <Note cle="domaines.enr_pas_de_modification" />
      <TableDonnees<Enregistrement>
        nom="domaines.enr_liste"
        lignes={lignes.valeur}
        cle={(l) => l.id}
        colonnes={[
          { titre: 'domaines.enr_nom', entete: true, cellule: (l) => l.nom },
          { titre: 'domaines.enr_type', cellule: (l) => l.type },
          { titre: 'domaines.enr_valeur', cellule: (l) => <code>{l.valeur}</code> },
          { titre: 'domaines.enr_ttl', cellule: (l) => String(l.ttl) },
          {
            titre: 'domaines.enr_etat',
            cellule: (l) => (l.desactiveLe === undefined ? t('domaines.enr_publie') : t('domaines.enr_retire')),
          },
        ]}
      />
    </section>
  );
}
