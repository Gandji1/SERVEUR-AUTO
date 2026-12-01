import { t } from '../messages.js';
import { useCallback, useEffect, useState, type ReactElement } from 'react';
import {
  extensionSaisie,
  RefusSaisie,
  verifierExtension,
  VERSION_RACINE,
  type Extension,
  type Source,
} from '../donnees/source.js';

const date = (iso: string): string =>
  new Date(iso).toLocaleDateString('fr-FR', { day: 'numeric', month: 'short', year: 'numeric' });

/**
 * Super-administrateur : extensions du réseau souverain (DNS-02, DNS-17, D1). Le contrôle de collision avec la
 * racine publique d'Internet s'affiche pendant la saisie ; le serveur applique la même règle (contrats partagés).
 */
export function Extensions(props: {
  readonly source: Source;
  readonly surJournal: (m: string) => void;
  readonly peut?: (action: string) => boolean;
}): ReactElement {
  const peut = props.peut ?? ((): boolean => true);
  const [extensions, setExtensions] = useState<Extension[] | undefined>();
  const [saisie, setSaisie] = useState('');
  const [erreur, setErreur] = useState<string | undefined>();
  const [occupe, setOccupe] = useState(false);
  const { source, surJournal } = props;
  const relire = useCallback(async (): Promise<void> => {
    setExtensions(await source.extensions());
  }, [source]);
  useEffect(() => {
    relire().catch((e: unknown) => {
      setErreur(e instanceof Error ? e.message : t('commun.lecture_impossible'));
    });
  }, [relire]);
  const nom = extensionSaisie(saisie);
  const verdict =
    nom === ''
      ? undefined
      : verifierExtension(
          nom,
          (extensions ?? []).map((x) => x.nom),
        );
  const creer = async (): Promise<void> => {
    setOccupe(true);
    try {
      const x = await source.creerExtension(nom);
      await relire();
      setSaisie('');
      setErreur(undefined);
      surJournal(`${t('journal.extension_creee')} .${x.nom}`);
    } catch (err) {
      setErreur(err instanceof RefusSaisie || err instanceof Error ? err.message : t('commun.creation_impossible'));
    } finally {
      setOccupe(false);
    }
  };

  if (!peut('extension.lire'))
    return (
      <>
        <h1>{t('extensions.extensions')}</h1>
        <p className="discret" role="note">
          {t('extensions.votre_role_ne_donne_pas_acces_aux_extens')}
        </p>
      </>
    );
  return (
    <>
      <h1>{t('extensions.extensions')}</h1>
      {peut('extension.gerer') ? null : (
        <p className="discret" role="note">
          {t('extensions.lecture_seule_seul_le_super_administrate')}
        </p>
      )}
      {peut('extension.gerer') ? (
        <form
          className="formulaire"
          onSubmit={(e) => {
            e.preventDefault();
            void creer();
          }}
        >
          <h2>{t('extensions.nouvelle_extension')}</h2>
          <p className="discret">
            {t('extensions.chaque_extension_est_verifiee_contre_la_')} {VERSION_RACINE}
            {t('extensions.une_collision_est_interdite')}
          </p>
          <div className="champs">
            <label htmlFor="extension-nom">
              {t('extensions.extension')}
              <span className="prefixe-saisie">
                <span aria-hidden="true">.</span>
                <input
                  id="extension-nom"
                  value={saisie}
                  onChange={(e) => {
                    setSaisie(e.target.value);
                    setErreur(undefined);
                  }}
                  placeholder={t('extensions.ex_benin')}
                  aria-invalid={verdict?.refus !== null && verdict !== undefined}
                  aria-describedby="extension-verdict"
                  spellCheck={false}
                  required
                />
              </span>
            </label>
            <button
              type="submit"
              className="principal"
              disabled={occupe || verdict === undefined || verdict.refus !== null}
            >
              {t('extensions.creer_l_extension')}
            </button>
          </div>
          <p id="extension-verdict" className={verdict?.refus ? 'erreur' : 'discret'} aria-live="polite">
            {verdict === undefined
              ? t('extensions.saisir_pour_verifier')
              : verdict.refus !== null
                ? `.${nom} : ${verdict.refus}.`
                : `.${nom} est libre${verdict.voisines.length > 0 ? ` — proche de .${verdict.voisines.join(', .')} (à examiner pour la charte, DNS-18)` : ''}.`}
          </p>
          {erreur !== undefined ? (
            <p className="erreur" role="alert">
              {erreur}
            </p>
          ) : null}
        </form>
      ) : null}

      {extensions === undefined ? (
        <p className="discret" role="status">
          {t('extensions.chargement_des_extensions')}
        </p>
      ) : null}
      <div
        className="tableau-defilant"
        role="region"
        aria-label={t('extensions.liste_des_extensions')}
        aria-busy={occupe || extensions === undefined}
        tabIndex={0}
      >
        <table>
          <thead>
            <tr>
              <th scope="col">{t('extensions.extension')}</th>
              <th scope="col">{t('extensions.creee_le')}</th>
              <th scope="col">{t('extensions.voisines_publiques')}</th>
            </tr>
          </thead>
          <tbody>
            {(extensions ?? []).map((x) => (
              <tr key={x.nom}>
                <th scope="row">
                  <code>.{x.nom}</code>
                </th>
                <td>{date(x.creeLe)}</td>
                <td>
                  {x.voisines.length > 0 ? (
                    x.voisines.map((v) => `.${v}`).join(', ')
                  ) : (
                    <span className="discret">{t('extensions.aucune')}</span>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </>
  );
}
