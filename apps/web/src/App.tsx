import { useEffect, useState, type ReactElement } from 'react';
import { MACHINES } from '../../../contracts/src/machines.js';
import { APPLICATIONS, DEMONSTRATION, DOMAINES, NOEUDS } from './donnees/apercu.js';
import { SourceApi } from './donnees/source-api.js';
import { SourceDemonstration, type CapaciteRegionVue, type Source } from './donnees/source.js';
import { Clients } from './ecrans/Clients.js';
import { Extensions } from './ecrans/Extensions.js';
import { useTempsReel } from './donnees/temps-reel.js';
import { Liste } from './ecrans/Liste.js';
import { Sessions } from './ecrans/Sessions.js';
import { Tableau } from './ecrans/Tableau.js';
import {
  LIBELLES_ROLE,
  memoriserRole,
  permis,
  roleMemorise,
  ROLES_PLATEFORME,
  type RolePlateforme,
} from './donnees/droits.js';
import { t, type Cle } from './messages.js';

const ECRANS: readonly { readonly id: string; readonly cle: Cle }[] = [
  { id: 'tableau', cle: 'nav.tableau' },
  { id: 'clients', cle: 'nav.clients' },
  { id: 'extensions', cle: 'nav.extensions' },
  { id: 'applications', cle: 'nav.applications' },
  { id: 'domaines', cle: 'nav.domaines' },
  { id: 'infrastructure', cle: 'nav.infrastructure' },
  { id: 'sessions', cle: 'nav.sessions' },
];

function ecranCourant(): string {
  const h = window.location.hash.replace(/^#\/?/, '');
  return ECRANS.some((e) => e.id === h) ? h : 'tableau';
}

// T1-10 : le panneau parle au plan de contrôle. La démonstration n'existe que dans une construction explicite
// (« vite build --mode demonstration ») : vite.config.ts refuse de l'inclure dans une construction de production.
const source: Source = DEMONSTRATION ? new SourceDemonstration() : new SourceApi();

export function App(): ReactElement {
  const [ecran, setEcran] = useState(ecranCourant);
  const [journal, setJournal] = useState<string[]>([]);
  // Démonstration : rôle simulé, droits de la vraie table. Hors démonstration, le serveur décide.
  const [role, setRole] = useState<RolePlateforme>(() => (DEMONSTRATION ? roleMemorise() : 'super_administrateur'));
  const peut = DEMONSTRATION ? (action: string): boolean => permis(role, action) : undefined;
  // ADM-10 : flux de la plateforme sur la même origine (témoin de session) ; fictif en démonstration.
  const flux = useTempsReel(
    DEMONSTRATION
      ? undefined
      : `${window.location.protocol === 'https:' ? 'wss' : 'ws'}://${window.location.host}/api/v1/events`,
  );
  const [nbClients, setNbClients] = useState<number | undefined>();
  const [montantes, setMontantes] = useState<CapaciteRegionVue[] | undefined>();
  useEffect(() => {
    if (ecran !== 'tableau' || source.capaciteMontante === undefined) return;
    source.capaciteMontante().then(setMontantes, () => {
      setMontantes(undefined);
    });
  }, [ecran, source]);
  useEffect(() => {
    if (ecran !== 'tableau') return;
    source.clients().then(
      (l) => {
        setNbClients(l.filter((c) => c.etat !== 'SUPPRIMEE').length);
      },
      () => {
        setNbClients(undefined);
      },
    );
  }, [ecran]);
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
      <a
        className="evitement"
        href="#contenu"
        onClick={(e) => {
          // Le routage passe par l'ancre : l'évitement déplace le focus sans changer d'écran.
          e.preventDefault();
          document.getElementById('contenu')?.focus();
        }}
      >
        {t('app.evitement')}
      </a>
      {DEMONSTRATION ? (
        <p className="bandeau-demo" role="note">
          {t('app.demo')}
        </p>
      ) : null}
      <header className="entete">
        <span className="marque">{t('app.souverainnet')}</span>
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
        {DEMONSTRATION ? (
          <label className="role-demo">
            {t('app.role_simule')}
            <select
              value={role}
              onChange={(e) => {
                const r = ROLES_PLATEFORME.find((x) => x === e.target.value) ?? 'super_administrateur';
                setRole(r);
                memoriserRole(r);
              }}
            >
              {ROLES_PLATEFORME.map((r) => (
                <option key={r} value={r}>
                  {LIBELLES_ROLE[r]}
                </option>
              ))}
            </select>
          </label>
        ) : null}
        {source.deconnecter !== undefined ? (
          <button
            type="button"
            className="deconnexion"
            onClick={() => {
              void source.deconnecter?.();
            }}
          >
            {t('app.deconnexion')}
          </button>
        ) : null}
      </header>
      <main id="contenu" tabIndex={-1}>
        {journal.length > 0 ? (
          <div className="journal" role="status">
            {journal[0]}
          </div>
        ) : null}
        {ecran === 'tableau' ? (
          <Tableau
            flux={[...journal, ...flux]}
            clients={nbClients}
            demonstration={DEMONSTRATION}
            montantes={montantes}
          />
        ) : null}
        {ecran === 'clients' ? <Clients source={source} surJournal={noter} {...(peut ? { peut } : {})} /> : null}
        {ecran === 'extensions' ? <Extensions source={source} surJournal={noter} {...(peut ? { peut } : {})} /> : null}
        {ecran === 'sessions' ? <Sessions source={source} surJournal={noter} /> : null}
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
              {
                titre: 'colonne.memoire',
                valeur: (n) => t('unite.go_sur', { utilise: String(n.memoireUtiliseeGo), total: String(n.memoireGo) }),
              },
            ]}
            surJournal={noter}
          />
        ) : null}
      </main>
    </>
  );
}
