import { useEffect, useMemo, useState, type ReactElement } from 'react';
import { PorteJeton, type AccesLocataire } from '../composants/PorteJeton.js';
import { Alerte, Note } from '../composants/Lecture.js';
import { ClientApi, messageErreur } from '../donnees/api.js';
import type { Application, Organisation } from '../donnees/types-api.js';
import { Applications } from '../ecrans/Applications.js';
import { DepotCode } from '../ecrans/DepotCode.js';
import { Donnees } from '../ecrans/Donnees.js';
import { Sauvegardes } from '../ecrans/Sauvegardes.js';
import { t, tSi, type Cle } from '../messages.js';

const ECRANS: readonly { readonly id: string; readonly cle: Cle }[] = [
  { id: 'applications', cle: 'nav.applications' },
  { id: 'sauvegardes', cle: 'nav.sauvegardes' },
  { id: 'donnees', cle: 'nav.donnees' },
  { id: 'depot', cle: 'nav.depot' },
];

const courant = (): string => {
  const h = window.location.hash.replace(/^#\/?/, '');
  return ECRANS.some((e) => e.id === h) ? h : 'applications';
};

/** Réponse de GET /moi (D32) : l'organisation du client connecté par compte. */
interface Moi {
  readonly organisation: Organisation;
  readonly portees: readonly string[];
}

interface LigneTarif {
  readonly ressource: string;
  readonly unite: string;
  readonly prix: string;
}
interface TarifClasse {
  readonly classe: string;
  readonly enVigueur: boolean;
  readonly libelle?: string;
  readonly gratuit?: boolean;
  readonly lignes?: readonly LigneTarif[];
}
interface Tarifs {
  readonly devise: string | null;
  readonly classes: readonly TarifClasse[];
}

/** Lecture brute d'une route qui peut répondre 401 sans rediriger (le visiteur n'est pas encore connecté). */
async function lireBrut(chemin: string): Promise<{ statut: number; corps: unknown }> {
  const r = await fetch(`/api/v1${chemin}`, {
    headers: { accept: 'application/json' },
    credentials: 'same-origin',
    cache: 'no-store',
  });
  const corps: unknown = r.ok ? await r.json() : undefined;
  return { statut: r.status, corps };
}

/** Code d'erreur rendu par l'API au retour de la connexion (`?erreur=…`), puis retiré de l'adresse. */
function erreurDeConnexion(): string | undefined {
  const code = new URLSearchParams(window.location.search).get('erreur');
  if (code === null || !/^[A-Z_]{3,60}$/.test(code)) return undefined;
  return tSi(`portail.erreur.${code}`) ?? t('portail.erreur.inconnue', { code });
}

/** Retire `?erreur=…` de l'adresse affichée : le message reste à l'écran, un rechargement ne le rejoue pas. */
function nettoyerAdresse(): void {
  const propre = new URL(window.location.href);
  if (!propre.searchParams.has('erreur')) return;
  propre.searchParams.delete('erreur');
  window.history.replaceState(null, '', propre.pathname + propre.search + propre.hash);
}

/**
 * Portail des clients (TDR §11, SEC-01, D32) : un visiteur crée son compte (inscription ouverte, sans validation) ou se connecte
 * par le realm « locataires », puis gère SES applications, sauvegardes et données ; il voit les tarifs en vigueur avant et après.
 * Le jeton d'API (API-05) reste offert pour l'automatisation. Aucune donnée de plateforme.
 */
export function Portail(): ReactElement {
  const [ecran, setEcran] = useState(courant);
  const [acces, setAcces] = useState<AccesLocataire | undefined>();
  const [session, setSession] = useState<Moi | 'anonyme' | undefined>();
  const [echecConnexion] = useState(erreurDeConnexion);
  const [journal, setJournal] = useState<string | undefined>();
  useEffect(() => {
    const suivre = (): void => {
      setEcran(courant());
      document.getElementById('contenu')?.focus();
    };
    window.addEventListener('hashchange', suivre);
    return () => {
      window.removeEventListener('hashchange', suivre);
    };
  }, []);
  useEffect(nettoyerAdresse, []);
  useEffect(() => {
    lireBrut('/moi').then(
      (r) => {
        setSession(r.statut === 200 && r.corps !== undefined ? (r.corps as Moi) : 'anonyme');
      },
      () => {
        setSession('anonyme');
      },
    );
  }, []);
  // Une seule instance du client tant que la session est la même : les écrans se rechargent sur son changement.
  const parSession: AccesLocataire | undefined = useMemo(
    () =>
      session !== undefined && session !== 'anonyme'
        ? { api: new ClientApi(), organisation: session.organisation }
        : undefined,
    [session],
  );
  return (
    <>
      <a
        className="evitement"
        href="#contenu"
        onClick={(e) => {
          e.preventDefault();
          document.getElementById('contenu')?.focus();
        }}
      >
        {t('app.evitement')}
      </a>
      <header className="entete">
        <span className="marque">{t('portail.marque')}</span>
        {parSession !== undefined || acces !== undefined ? (
          <nav aria-label={t('nav.principale')}>
            <ul>
              {ECRANS.map((e) => (
                <li key={e.id}>
                  <a href={`#/${e.id}`} aria-current={ecran === e.id ? 'page' : undefined}>
                    {t(e.cle)}
                  </a>
                </li>
              ))}
            </ul>
          </nav>
        ) : null}
      </header>
      <main id="contenu" tabIndex={-1}>
        {journal !== undefined ? (
          <div className="journal" role="status">
            {journal}
          </div>
        ) : null}
        {parSession !== undefined ? (
          <Connecte acces={parSession} ecran={ecran} surJournal={setJournal} />
        ) : (
          <>
            {acces === undefined ? (
              <Accueil echec={echecConnexion} chargement={session === undefined} />
            ) : (
              <h1>{t('portail.titre')}</h1>
            )}
            <PorteJeton
              acces={acces}
              surAcces={setAcces}
              titre={
                <>
                  <h2>{t('portail.jeton.titre')}</h2>
                  <Note cle="portail.jeton.aide" />
                </>
              }
              enfants={(a) => (
                <>
                  <Tarifs />
                  <Ecran ecran={ecran} acces={a} surJournal={setJournal} />
                </>
              )}
            />
          </>
        )}
      </main>
    </>
  );
}

/** Visiteur non connecté : invitation à créer son compte ou à se connecter, et les tarifs qui lui seront appliqués. */
function Accueil(props: { readonly echec: string | undefined; readonly chargement: boolean }): ReactElement {
  return (
    <>
      <h1>{t('inscription.titre')}</h1>
      <Alerte message={props.echec} />
      <p>{t('inscription.intro')}</p>
      {props.chargement ? (
        <p className="discret" role="status">
          {t('portail.chargement')}
        </p>
      ) : (
        <p>
          <button
            type="button"
            className="principal"
            onClick={() => {
              window.location.assign('/api/v1/connexion');
            }}
          >
            {t('inscription.bouton')}
          </button>
        </p>
      )}
      <Note cle="inscription.aide" />
      <Note cle="inscription.courriel" />
      <Tarifs />
    </>
  );
}

/** Client connecté par compte : son organisation, ses plafonds, les tarifs, puis les écrans habituels. */
function Connecte(props: {
  readonly acces: AccesLocataire;
  readonly ecran: string;
  readonly surJournal: (m: string) => void;
}): ReactElement {
  const { api } = props.acces;
  const [organisation, setOrganisation] = useState(props.acces.organisation);
  const [nom, setNom] = useState(props.acces.organisation.nom);
  const [echec, setEchec] = useState<string | undefined>();
  const [occupe, setOccupe] = useState(false);
  const q = organisation.quotas ?? {};
  const renommer = async (): Promise<void> => {
    setOccupe(true);
    setEchec(undefined);
    try {
      const r = await api.ecrire<{ nom: string }>(`/organizations/${organisation.id}/actions/renommer`, { nom });
      setOrganisation({ ...organisation, nom: r.nom });
      props.surJournal(t('compte.renomme'));
    } catch (e) {
      setEchec(messageErreur(e, t('commun.lecture_impossible')));
    } finally {
      setOccupe(false);
    }
  };
  const deconnecter = async (): Promise<void> => {
    try {
      const r = await api.ecrire<{ finSession: string }>('/portail/deconnexion');
      window.location.assign(r.finSession);
    } catch {
      setEchec(t('compte.deconnexion.impossible'));
    }
  };
  return (
    <>
      <h1>{t('portail.titre')}</h1>
      <p>{t('compte.organisation', { nom: organisation.nom, identifiant: organisation.identifiant })}</p>
      <p className="discret">
        {t('compte.plafonds', {
          applications: String(q['applications'] ?? 0),
          disque: String(q['disqueOctets'] ?? 0),
          deploiements: String(q['deploiementsHeure'] ?? 0),
        })}
      </p>
      <form
        className="formulaire"
        onSubmit={(e) => {
          e.preventDefault();
          void renommer();
        }}
      >
        <div className="champs">
          <label htmlFor="compte-nom">
            {t('compte.nom')}
            <input
              id="compte-nom"
              value={nom}
              onChange={(e) => {
                setNom(e.target.value);
              }}
              minLength={2}
              maxLength={200}
              required
            />
          </label>
          <button type="submit" disabled={occupe}>
            {t('compte.enregistrer')}
          </button>
        </div>
      </form>
      <Alerte message={echec} />
      <p>
        <button
          type="button"
          onClick={() => {
            void deconnecter();
          }}
        >
          {t('compte.deconnexion')}
        </button>
      </p>
      <Tarifs />
      <Ecran ecran={props.ecran} acces={{ api, organisation }} surJournal={props.surJournal} />
    </>
  );
}

/** FIN-01 : tarifs en vigueur lus en direct (route publique, lecture seule) ; une classe sans plan est dite telle. */
function Tarifs(): ReactElement {
  const [tarifs, setTarifs] = useState<Tarifs | 'illisible' | undefined>();
  useEffect(() => {
    lireBrut('/tarifs').then(
      (r) => {
        setTarifs(r.corps === undefined ? 'illisible' : (r.corps as Tarifs));
      },
      () => {
        setTarifs('illisible');
      },
    );
  }, []);
  if (tarifs === undefined) return <></>;
  if (tarifs === 'illisible')
    return (
      <section aria-labelledby="tarifs-titre">
        <h2 id="tarifs-titre">{t('tarifs.titre')}</h2>
        <p className="discret">{t('tarifs.illisible')}</p>
      </section>
    );
  const devise = tarifs.devise ?? '';
  return (
    <section aria-labelledby="tarifs-titre">
      <h2 id="tarifs-titre">{t('tarifs.titre')}</h2>
      <Note cle="tarifs.intro" />
      <p className="discret">
        {tarifs.devise === null ? t('tarifs.devise.absente') : t('tarifs.devise', { devise: tarifs.devise })}
      </p>
      <ul>
        {tarifs.classes.map((c) => (
          <li key={c.classe}>
            <strong>{t('tarifs.classe', { classe: c.classe })}</strong>
            {' — '}
            {c.enVigueur ? t('tarifs.en_vigueur', { libelle: c.libelle ?? '' }) : t('tarifs.aucun')}
            {c.enVigueur && c.gratuit === true ? <p className="discret">{t('tarifs.gratuit')}</p> : null}
            {c.enVigueur && c.gratuit !== true && tarifs.devise !== null ? (
              <ul>
                {(c.lignes ?? []).map((l) => (
                  <li key={l.ressource}>
                    {t('tarifs.ligne', {
                      ressource: tSi(`tarifs.ressource.${l.ressource}`) ?? l.ressource,
                      prix: l.prix,
                      devise,
                      unite: tSi(`tarifs.unite.${l.unite}`) ?? l.unite,
                    })}
                  </li>
                ))}
              </ul>
            ) : null}
          </li>
        ))}
      </ul>
    </section>
  );
}

function Ecran(props: {
  readonly ecran: string;
  readonly acces: AccesLocataire;
  readonly surJournal: (m: string) => void;
}): ReactElement {
  const { api, organisation } = props.acces;
  const [apps, setApps] = useState<Application[] | undefined>();
  const [echec, setEchec] = useState<string | undefined>();
  useEffect(() => {
    api.tout<Application>('/applications').then(setApps, (e: unknown) => {
      setEchec(messageErreur(e, t('commun.lecture_impossible')));
    });
  }, [api]);
  return (
    <>
      <Alerte message={echec} />
      {props.ecran === 'applications' ? (
        <Applications api={api} organisation={organisation} surJournal={props.surJournal} />
      ) : null}
      {props.ecran === 'sauvegardes' ? (
        <Sauvegardes api={api} surJournal={props.surJournal} {...(apps ? { applications: apps } : {})} />
      ) : null}
      {props.ecran === 'depot' ? (
        <DepotCode api={api} organisationId={organisation.id} applications={apps ?? []} surJournal={props.surJournal} />
      ) : null}
      {props.ecran === 'donnees' ? <Donnees api={api} organisation={organisation} /> : null}
    </>
  );
}
