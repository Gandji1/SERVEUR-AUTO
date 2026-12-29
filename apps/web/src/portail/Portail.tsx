import { useEffect, useState, type ReactElement } from 'react';
import { PorteJeton, type AccesLocataire } from '../composants/PorteJeton.js';
import { Alerte } from '../composants/Lecture.js';
import { messageErreur } from '../donnees/api.js';
import type { Application } from '../donnees/types-api.js';
import { Applications } from '../ecrans/Applications.js';
import { DepotCode } from '../ecrans/DepotCode.js';
import { Donnees } from '../ecrans/Donnees.js';
import { Sauvegardes } from '../ecrans/Sauvegardes.js';
import { t, type Cle } from '../messages.js';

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

/**
 * Portail locataire (TDR §11, SEC-01, D32) : l'organisation gère ses propres applications, ses sauvegardes et sa consommation
 * avec un jeton d'API (API-05) — les routes du contrat qui servent le locataire. La connexion par comptes du realm
 * « locataires » (sessions, second facteur) n'est pas construite : écart signalé, non vérifié. Aucune donnée de plateforme.
 */
export function Portail(): ReactElement {
  const [ecran, setEcran] = useState(courant);
  const [acces, setAcces] = useState<AccesLocataire | undefined>();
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
      </header>
      <main id="contenu" tabIndex={-1}>
        {journal !== undefined ? (
          <div className="journal" role="status">
            {journal}
          </div>
        ) : null}
        <PorteJeton
          acces={acces}
          surAcces={setAcces}
          titre={<h1>{t('portail.titre')}</h1>}
          enfants={(a) => <Ecran ecran={ecran} acces={a} surJournal={setJournal} />}
        />
      </main>
    </>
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
