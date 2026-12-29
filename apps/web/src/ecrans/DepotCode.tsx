import { useEffect, useRef, useState, type ReactElement } from 'react';
import { Alerte, Note } from '../composants/Lecture.js';
import { Etat } from '../composants/Etat.js';
import { HorsConnexionChoix } from '../composants/HorsConnexionChoix.js';
import { messageErreur, type ClientApi } from '../donnees/api.js';
import type { Application } from '../donnees/types-api.js';
import { CHOIX_DEFAUT, depuisApi, versCorps, type ChoixApi, type ChoixSaisi } from '../donnees/hors-connexion.js';
import { t, tSi, type Cle } from '../messages.js';
import { envoyer, ErreurEnvoi, type DepotVue, type Progres } from '../portail/envoi.js';
import { ErreurPaquet, preparerPaquet, type PaquetPret } from '../portail/paquet.js';

interface PaireVue {
  readonly numero: number;
  readonly code: string;
  readonly schema: string;
}

/**
 * Dépôt de code et de base (APP-03, APP-05, APP-06) : dossier complet, archive ou fichiers ramenés à UNE archive dans le navigateur,
 * envoi par parts avec progression et reprise, puis construction, déploiement (code et base ensemble) ou application de la base.
 * Le serveur refait toutes les vérifications ; l’écran ne juge rien (le droit `applications:ecrire` est jugé côté serveur).
 */
export function DepotCode(props: {
  readonly api: ClientApi;
  readonly organisationId: string;
  readonly applications: readonly Application[];
  readonly surJournal: (m: string) => void;
}): ReactElement {
  const { api, organisationId, applications, surJournal } = props;
  const [nature, setNature] = useState<'code' | 'base'>('code');
  const [fichiers, setFichiers] = useState<File[]>([]);
  const [appId, setAppId] = useState('');
  const [paquet, setPaquet] = useState<PaquetPret | undefined>();
  const [progres, setProgres] = useState<Progres | undefined>();
  const [depot, setDepot] = useState<DepotVue | undefined>();
  const [paire, setPaire] = useState<PaireVue | null | undefined>();
  const [echec, setEchec] = useState<string | undefined>();
  const [occupe, setOccupe] = useState(false);
  const [hc, setHc] = useState<ChoixSaisi>(CHOIX_DEFAUT);
  const arret = useRef<AbortController | undefined>(undefined);
  const dossier = useRef<HTMLInputElement>(null);

  useEffect(() => {
    // `webkitdirectory` n'est pas dans les types React : attribut posé à la main.
    dossier.current?.setAttribute('webkitdirectory', '');
  }, [nature]);
  useEffect(() => {
    // Le choix affiché est celui de l'application visée : jamais un défaut qui écraserait le choix déjà fait.
    setHc(CHOIX_DEFAUT);
    if (appId === '') return;
    api.lire<ChoixApi>(`/applications/${appId}/hors-connexion`).then(
      (c) => {
        setHc(depuisApi(c));
      },
      () => undefined,
    );
  }, [api, appId]);
  useEffect(() => {
    setPaire(undefined);
    if (appId === '') return;
    api.lire<{ active: PaireVue | null }>(`/applications/${appId}/paire`).then(
      (r) => {
        setPaire(r.active);
      },
      () => {
        setPaire(undefined);
      },
    );
  }, [api, appId, depot?.etat]);

  const choisir = (liste: FileList | null): void => {
    setEchec(undefined);
    setDepot(undefined);
    const f = liste === null ? [] : Array.from(liste);
    setFichiers(f);
    try {
      setPaquet(f.length === 0 ? undefined : preparerPaquet(f, nature));
    } catch (e) {
      setPaquet(undefined);
      setEchec(texteErreur(e));
    }
  };

  const executer = async (travail: () => Promise<void>): Promise<void> => {
    setOccupe(true);
    setEchec(undefined);
    try {
      await travail();
    } catch (e) {
      setEchec(texteErreur(e));
    } finally {
      setOccupe(false);
      setProgres(undefined);
    }
  };

  const deposer = (): Promise<void> =>
    executer(async () => {
      if (paquet === undefined) return;
      arret.current = new AbortController();
      const d = await envoyer({
        api,
        organisationId,
        nature,
        format: paquet.format,
        blob: paquet.blob,
        ...(appId !== '' ? { applicationId: appId } : {}),
        progres: setProgres,
        signal: arret.current.signal,
      });
      setDepot(d);
      surJournal(t('depot.verifie', { id: d.id }));
    });

  const construire = (): Promise<void> =>
    executer(async () => {
      if (depot === undefined) return;
      for (;;) {
        const r = await api.ecrire<{ etat: string }>(`/depots-sources/${depot.id}/actions/construire`, {
          nomImage: 'app',
        });
        if (r.etat === 'PRETE') break;
        surJournal(t('depot.construction.encours', { etat: r.etat }));
        await new Promise((ok) => setTimeout(ok, 5000));
      }
      surJournal(t('depot.construction.prete'));
    });

  const deployer = (): Promise<void> =>
    executer(async () => {
      if (depot === undefined || appId === '') return;
      // Le choix « hors connexion » affiché est joint au déploiement : il prime sur souverain.yaml.
      await api.ecrire(`/depots-sources/${depot.id}/actions/deployer`, {
        applicationId: appId,
        horsConnexion: versCorps(hc),
      });
      surJournal(t('depot.deploiement.demande'));
      surJournal(t('hc.depot.journal', { mode: t(`hc.mode.${hc.mode}` as Cle) }));
    });

  const appliquerBase = (): Promise<void> =>
    executer(async () => {
      if (depot === undefined || appId === '') return;
      await api.ecrire(`/depots-sources/${depot.id}/actions/appliquer-base`, { applicationId: appId });
      surJournal(t('depot.base.appliquee'));
    });

  const pct = progres === undefined || progres.total === 0 ? 0 : Math.floor((progres.octets * 100) / progres.total);
  return (
    <section aria-labelledby="depot-titre">
      <h2 id="depot-titre">{t('depot.titre')}</h2>
      <Note cle="depot.intro" />
      <Alerte message={echec} />
      <fieldset>
        <legend>{t('depot.nature')}</legend>
        {(['code', 'base'] as const).map((n) => (
          <label key={n}>
            <input
              type="radio"
              name="nature"
              checked={nature === n}
              onChange={() => {
                setNature(n);
                setFichiers([]);
                setPaquet(undefined);
                setDepot(undefined);
              }}
            />{' '}
            {t(n === 'code' ? 'depot.nature.code' : 'depot.nature.base')}
          </label>
        ))}
      </fieldset>
      {nature === 'code' ? (
        <p>
          <label>
            {t('depot.dossier')}{' '}
            <input
              ref={dossier}
              type="file"
              multiple
              disabled={occupe}
              onChange={(e) => {
                choisir(e.target.files);
              }}
            />
          </label>
        </p>
      ) : null}
      <p>
        <label>
          {t(nature === 'code' ? 'depot.archive' : 'depot.base_fichier')}{' '}
          <input
            type="file"
            multiple={nature === 'code'}
            disabled={occupe}
            onChange={(e) => {
              choisir(e.target.files);
            }}
          />
        </label>
      </p>
      <p>
        <label>
          {t('depot.application')}{' '}
          <select
            value={appId}
            onChange={(e) => {
              setAppId(e.target.value);
            }}
          >
            <option value="">{t('depot.application.aucune')}</option>
            {applications.map((a) => (
              <option key={a.id} value={a.id}>
                {a.nom}
              </option>
            ))}
          </select>
        </label>
      </p>
      {appId !== '' ? (
        <p className="discret">
          {t('depot.paire')} :{' '}
          {paire === null || paire === undefined
            ? t('depot.paire.aucune')
            : t('depot.paire.valeur', { numero: String(paire.numero), code: paire.code, schema: paire.schema })}
        </p>
      ) : null}
      {paquet !== undefined ? (
        <p className="discret">
          {t('depot.choisi', {
            nombre: String(fichiers.length),
            taille: String(paquet.blob.size),
            format: paquet.format,
          })}
        </p>
      ) : null}
      {progres !== undefined ? (
        <p>
          <progress max={100} value={pct} aria-label={t(`depot.progres.${progres.phase}`)} />{' '}
          {t(`depot.progres.${progres.phase}`)} —{' '}
          {t('depot.progres.valeur', { fait: String(progres.octets), total: String(progres.total) })}
        </p>
      ) : null}
      <p>
        <button type="button" disabled={occupe || paquet === undefined} onClick={() => void deposer()}>
          {t('depot.deposer')}
        </button>{' '}
        {occupe ? (
          <button
            type="button"
            onClick={() => {
              arret.current?.abort();
            }}
          >
            {t('depot.annuler')}
          </button>
        ) : null}
      </p>
      {nature === 'code' ? <HorsConnexionChoix valeur={hc} surChangement={setHc} desactive={occupe} /> : null}
      <p className="discret">{t('depot.reprise')}</p>
      {depot !== undefined ? (
        <p>
          <Etat valeur={depot.etat} />{' '}
          {nature === 'code' ? (
            <>
              <button type="button" disabled={occupe} onClick={() => void construire()}>
                {t('depot.construire')}
              </button>{' '}
              <button type="button" disabled={occupe || appId === ''} onClick={() => void deployer()}>
                {t('depot.deployer')}
              </button>
            </>
          ) : (
            <button type="button" disabled={occupe || appId === ''} onClick={() => void appliquerBase()}>
              {t('depot.appliquer_base')}
            </button>
          )}
        </p>
      ) : null}
    </section>
  );
}

function texteErreur(e: unknown): string {
  if (e instanceof ErreurEnvoi || e instanceof ErreurPaquet)
    return tSi(`depot.erreur.${e.code}`)?.replace('{detail}', e.detail) ?? e.code;
  return messageErreur(e, t('commun.action_impossible'));
}
