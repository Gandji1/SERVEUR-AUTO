import { useEffect, useState, type ReactElement } from 'react';
import { MACHINES } from '../../../contracts/src/machines.js';
import { APPLICATIONS, CLIENTS, DOMAINES, NOEUDS } from './donnees/demonstration.js';
import { useTempsReel } from './donnees/temps-reel.js';
import { Liste } from './ecrans/Liste.js';
import { Tableau } from './ecrans/Tableau.js';
import { t, type Cle } from './messages.js';

const ECRANS: readonly { readonly id: string; readonly cle: Cle }[] = [
  { id: 'tableau', cle: 'nav.tableau' },
  { id: 'clients', cle: 'nav.clients' },
  { id: 'applications', cle: 'nav.applications' },
  { id: 'domaines', cle: 'nav.domaines' },
  { id: 'infrastructure', cle: 'nav.infrastructure' },
];

function ecranCourant(): string {
  const h = window.location.hash.replace(/^#\/?/, '');
  return ECRANS.some((e) => e.id === h) ? h : 'tableau';
}

export function App(): ReactElement {
  const [ecran, setEcran] = useState(ecranCourant);
  const [journal, setJournal] = useState<string[]>([]);
  const flux = useTempsReel(undefined);
  useEffect(() => {
    const suivre = (): void => {
      setEcran(ecranCourant());
      document.getElementById('contenu')?.focus();
    };
    window.addEventListener('hashchange', suivre);
    return () => {
      window.removeEventListener('hashchange', suivre);
    };
  }, []);
  const noter = (m: string): void => {
    setJournal((j) => [m, ...j].slice(0, 5));
  };
  return (
    <>
      <a className="evitement" href="#contenu">
        {t('app.evitement')}
      </a>
      <p className="bandeau-demo" role="note">
        {t('app.demo')}
      </p>
      <header className="entete">
        <span className="marque">SouverainNet</span>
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
        {journal.length > 0 ? (
          <div className="journal" role="status">
            {journal[0]}
          </div>
        ) : null}
        {ecran === 'tableau' ? <Tableau flux={[...journal, ...flux]} /> : null}
        {ecran === 'clients' ? (
          <>
            <h1>{t('nav.clients')}</h1>
            <ul className="liste">
              {CLIENTS.map((c) => (
                <li key={c}>{c}</li>
              ))}
            </ul>
          </>
        ) : null}
        {ecran === 'applications' ? (
          <Liste
            titre="nav.applications"
            machine={MACHINES.application}
            lignes={APPLICATIONS}
            colonnes={[
              { titre: 'colonne.client', valeur: (a) => a.client },
              { titre: 'colonne.classe', valeur: (a) => a.classe },
              { titre: 'colonne.region', valeur: (a) => a.region },
            ]}
            surJournal={noter}
          />
        ) : null}
        {ecran === 'domaines' ? (
          <Liste
            titre="nav.domaines"
            machine={MACHINES.nom}
            lignes={DOMAINES}
            colonnes={[
              { titre: 'colonne.client', valeur: (d) => d.client },
              { titre: 'colonne.echeance', valeur: (d) => d.echeance },
            ]}
            surJournal={noter}
          />
        ) : null}
        {ecran === 'infrastructure' ? (
          <Liste
            titre="nav.infrastructure"
            machine={MACHINES.noeud}
            lignes={NOEUDS}
            colonnes={[
              { titre: 'colonne.roles', valeur: (n) => n.roles },
              { titre: 'colonne.memoire', valeur: (n) => `${String(n.memoireUtiliseeGo)} / ${String(n.memoireGo)} Go` },
            ]}
            surJournal={noter}
          />
        ) : null}
      </main>
    </>
  );
}
