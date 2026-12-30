import { useEffect, useState, type ReactElement } from 'react';
import { MACHINES } from '../../../contracts/src/machines.js';
import { APPLICATIONS, DEMONSTRATION, DOMAINES, NOEUDS } from './donnees/apercu.js';
import { SourceApi } from './donnees/source-api.js';
import { SourceDemonstration, type CapaciteRegionVue, type Source } from './donnees/source.js';
import { ClientApi } from './donnees/api.js';
import { PorteJeton, type AccesLocataire } from './composants/PorteJeton.js';
import { Applications } from './ecrans/Applications.js';
import { Autonomie } from './ecrans/Autonomie.js';
import { Clients } from './ecrans/Clients.js';
import { Donnees } from './ecrans/Donnees.js';
import { Domaines } from './ecrans/Domaines.js';
import { Facturation } from './ecrans/Facturation.js';
import { Infrastructure } from './ecrans/Infrastructure.js';
import { Maintenance } from './ecrans/Maintenance.js';
import { AccesClients, SupportAbus } from './ecrans/Perimetre.js';
import { Sauvegardes } from './ecrans/Sauvegardes.js';
import { Reglages } from './ecrans/Reglages.js';
import { Securite } from './ecrans/Securite.js';
import { Services } from './ecrans/Services.js';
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
  { id: 'donnees', cle: 'nav.donnees' },
  { id: 'sauvegardes', cle: 'nav.sauvegardes' },
  { id: 'infrastructure', cle: 'nav.infrastructure' },
  { id: 'securite', cle: 'nav.securite' },
  { id: 'acces', cle: 'nav.acces' },
  { id: 'services', cle: 'nav.services' },
  { id: 'facturation', cle: 'nav.facturation' },
  { id: 'support', cle: 'nav.support' },
  { id: 'autonomie', cle: 'nav.autonomie' },
  { id: 'maintenance', cle: 'nav.maintenance' },
  { id: 'sessions', cle: 'nav.sessions' },
  { id: 'reglages', cle: 'nav.reglages' },
];

/** Écrans qui lisent le plan de contrôle : absents de la démonstration (aucune donnée inventée pour eux). */
const ECRANS_API = [
  'donnees',
  'sauvegardes',
  'securite',
  'acces',
  'services',
  'facturation',
  'support',
  'autonomie',
  'maintenance',
  'reglages',
];

function ecranCourant(): string {
  const h = window.location.hash.replace(/^#\/?/, '');
  return ECRANS.some((e) => e.id === h) ? h : 'tableau';
}

// T1-10 : le panneau parle au plan de contrôle. La démonstration n'existe que dans une construction explicite
// (« vite build --mode demonstration ») : vite.config.ts refuse de l'inclure dans une construction de production.
const source: Source = DEMONSTRATION ? new SourceDemonstration() : new SourceApi();
// A4 : les écrans branchés sur l'API réelle (hors démonstration, qui n'invente aucune donnée pour eux).
const api = new ClientApi();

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
  // Jeton d'API de locataire (portail), tenu en mémoire de la page seulement.
  const [acces, setAcces] = useState<AccesLocataire | undefined>();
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
        {DEMONSTRATION ? (
          <>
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
                    valeur: (n) =>
                      t('unite.go_sur', { utilise: String(n.memoireUtiliseeGo), total: String(n.memoireGo) }),
                  },
                ]}
                surJournal={noter}
              />
            ) : null}
            {ECRANS_API.includes(ecran) ? (
              <>
                <h1>{t(ECRANS.find((e) => e.id === ecran)?.cle ?? 'nav.tableau')}</h1>
                <p className="discret" role="note">
                  {t('commun.indisponible_demonstration')}
                </p>
              </>
            ) : null}
          </>
        ) : (
          <>
            {ecran === 'applications' ? (
              <PorteJeton
                acces={acces}
                surAcces={setAcces}
                titre={<h1>{t('nav.applications')}</h1>}
                enfants={(a) => (
                  <Applications api={a.api} organisation={a.organisation} surJournal={noter} publication={false} />
                )}
              />
            ) : null}
            {ecran === 'donnees' ? (
              <PorteJeton
                acces={acces}
                surAcces={setAcces}
                titre={<h1>{t('nav.donnees')}</h1>}
                enfants={(a) => <Donnees api={a.api} organisation={a.organisation} />}
              />
            ) : null}
            {ecran === 'domaines' ? <Domaines api={api} surJournal={noter} /> : null}
            {ecran === 'sauvegardes' ? <Sauvegardes api={api} surJournal={noter} /> : null}
            {ecran === 'infrastructure' ? <Infrastructure api={api} surJournal={noter} /> : null}
            {ecran === 'securite' ? <Securite api={api} surJournal={noter} /> : null}
            {ecran === 'acces' ? <AccesClients /> : null}
            {ecran === 'services' ? <Services api={api} surJournal={noter} /> : null}
            {ecran === 'facturation' ? <Facturation api={api} surJournal={noter} /> : null}
            {ecran === 'support' ? <SupportAbus api={api} /> : null}
            {ecran === 'autonomie' ? <Autonomie api={api} surJournal={noter} /> : null}
            {ecran === 'maintenance' ? <Maintenance api={api} surJournal={noter} /> : null}
            {ecran === 'reglages' ? <Reglages api={api} surJournal={noter} /> : null}
          </>
        )}
      </main>
    </>
  );
}
