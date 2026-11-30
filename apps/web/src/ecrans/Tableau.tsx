import type { ReactElement } from 'react';
import { APPLICATIONS, DOMAINES, NOEUDS } from '../donnees/apercu.js';
import { capaciteApresPanne } from '../donnees/demonstration.js';
import { t } from '../messages.js';

function Tuile(props: {
  readonly titre: string;
  readonly valeur: string;
  readonly detail?: string;
  readonly ton?: string;
}): ReactElement {
  return (
    <section className={`tuile ${props.ton ?? ''}`} aria-label={props.titre}>
      <h3>{props.titre}</h3>
      <p className="valeur">{props.valeur}</p>
      {props.detail ? <p className="discret">{props.detail}</p> : null}
    </section>
  );
}

/** ADM-10 : activité en temps réel (flux WebSocket de la plateforme). */
function Flux(props: { readonly flux: readonly string[] }): ReactElement {
  return (
    <section aria-labelledby="flux">
      <h2 id="flux">{t('tableau.temps_reel')}</h2>
      <ol className="liste flux" aria-live="polite">
        {props.flux.length === 0 ? <li className="discret">En attente d'événements…</li> : null}
        {props.flux.map((m, i) => (
          <li key={`${String(i)}-${m}`}>{m}</li>
        ))}
      </ol>
    </section>
  );
}

export function Tableau(props: {
  readonly flux: readonly string[];
  readonly clients: number | undefined;
  readonly demonstration: boolean;
}): ReactElement {
  if (!props.demonstration)
    return (
      <>
        <h1>{t('nav.tableau')}</h1>
        <div className="grille">
          <Tuile titre={t('nav.clients')} valeur={props.clients === undefined ? '…' : String(props.clients)} />
          <Tuile titre="Sites, capacité, énergie" valeur="—" detail={t('tableau.non_mesure')} />
        </div>
        <Flux flux={props.flux} />
      </>
    );
  const capacite = capaciteApresPanne(NOEUDS);
  const enErreur = APPLICATIONS.filter((a) => ['DEGRADEE', 'ECHEC'].includes(a.etat)).length;
  const expirent = DOMAINES.filter((d) => ['EXPIRATION_PROCHE', 'GRACE'].includes(d.etat));
  return (
    <>
      <h1>{t('nav.tableau')}</h1>
      <div className="grille">
        <Tuile titre={t('nav.clients')} valeur={props.clients === undefined ? '…' : String(props.clients)} />
        <Tuile
          titre="Sites actifs"
          valeur={String(APPLICATIONS.filter((a) => a.etat === 'EN_SERVICE').length)}
          detail={`${String(APPLICATIONS.length)} applications`}
        />
        <Tuile titre="Sites en erreur" valeur={String(enErreur)} ton={enErreur > 0 ? 'alerte' : ''} />
        <Tuile
          titre={t('tableau.capacite')}
          valeur={`${String(capacite)} Go`}
          detail={t('tableau.capacite.aide')}
          ton={capacite < 0 ? 'danger' : capacite < 64 ? 'alerte' : 'ok'}
        />
        <Tuile titre="Disque" valeur="31 %" detail="Garage · seuil d'alerte 70 % (DAT-18)" />
        <Tuile
          titre={t('tableau.energie')}
          valeur="Région mère : secteur"
          detail="Batteries 92 % · autonomie estimée 31 h"
          ton="ok"
        />
      </div>
      <div className="colonnes">
        <section aria-labelledby="expirent">
          <h2 id="expirent">{t('tableau.expirent')}</h2>
          <ul className="liste">
            {expirent.map((d) => (
              <li key={d.id}>
                <strong>{d.nom}</strong> — {d.client} — {d.echeance}
              </li>
            ))}
          </ul>
        </section>
        <Flux flux={props.flux} />
      </div>
    </>
  );
}
