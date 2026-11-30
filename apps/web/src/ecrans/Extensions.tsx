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
      setErreur(e instanceof Error ? e.message : 'Lecture impossible.');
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
      surJournal(`Extension créée : .${x.nom}`);
    } catch (err) {
      setErreur(err instanceof RefusSaisie || err instanceof Error ? err.message : 'Création impossible.');
    } finally {
      setOccupe(false);
    }
  };

  if (!peut('extension.lire'))
    return (
      <>
        <h1>Extensions</h1>
        <p className="discret" role="note">
          Votre rôle ne donne pas accès aux extensions.
        </p>
      </>
    );
  return (
    <>
      <h1>Extensions</h1>
      {peut('extension.gerer') ? null : (
        <p className="discret" role="note">
          Lecture seule : seul le super-administrateur crée une extension.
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
          <h2>Nouvelle extension</h2>
          <p className="discret">
            Chaque extension est vérifiée contre la racine publique d’Internet (instantané IANA n° {VERSION_RACINE}) :
            une collision est interdite.
          </p>
          <div className="champs">
            <label htmlFor="extension-nom">
              Extension
              <span className="prefixe-saisie">
                <span aria-hidden="true">.</span>
                <input
                  id="extension-nom"
                  value={saisie}
                  onChange={(e) => {
                    setSaisie(e.target.value);
                    setErreur(undefined);
                  }}
                  placeholder="ex. benin"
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
              Créer l’extension
            </button>
          </div>
          <p id="extension-verdict" className={verdict?.refus ? 'erreur' : 'discret'} aria-live="polite">
            {verdict === undefined
              ? 'Saisissez une extension pour la vérifier.'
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
          Chargement des extensions…
        </p>
      ) : null}
      <div
        className="tableau-defilant"
        role="region"
        aria-label="Liste des extensions"
        aria-busy={occupe || extensions === undefined}
        tabIndex={0}
      >
        <table>
          <thead>
            <tr>
              <th scope="col">Extension</th>
              <th scope="col">Créée le</th>
              <th scope="col">Voisines publiques</th>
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
                    <span className="discret">aucune</span>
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
