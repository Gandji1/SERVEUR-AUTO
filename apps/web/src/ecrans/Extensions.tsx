import { useState, type ReactElement } from 'react';
import { RefusSaisie, VERSION_RACINE, type Extension, type Source } from '../donnees/source.js';

const date = (iso: string): string =>
  new Date(iso).toLocaleDateString('fr-FR', { day: 'numeric', month: 'short', year: 'numeric' });

/**
 * Super-administrateur : extensions du réseau souverain (DNS-02, DNS-17, D1). Le contrôle de collision avec la
 * racine publique d'Internet s'affiche pendant la saisie ; le serveur applique la même règle (contrats partagés).
 */
export function Extensions(props: { readonly source: Source; readonly surJournal: (m: string) => void }): ReactElement {
  const [extensions, setExtensions] = useState<Extension[]>(() => props.source.extensions());
  const [saisie, setSaisie] = useState('');
  const [erreur, setErreur] = useState<string | undefined>();
  const nom = saisie.trim().toLowerCase().replace(/^\./, '');
  const verdict = nom === '' ? undefined : props.source.verifierExtension(nom);

  return (
    <>
      <h1>Extensions</h1>
      <form
        className="formulaire"
        onSubmit={(e) => {
          e.preventDefault();
          try {
            const x = props.source.creerExtension(nom);
            setExtensions(props.source.extensions());
            setSaisie('');
            setErreur(undefined);
            props.surJournal(`Extension créée : .${x.nom}`);
          } catch (err) {
            if (err instanceof RefusSaisie) setErreur(err.message);
            else throw err;
          }
        }}
      >
        <h2>Nouvelle extension</h2>
        <p className="discret">
          Chaque extension est vérifiée contre la racine publique d’Internet (instantané IANA n° {VERSION_RACINE}) : une
          collision est interdite.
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
          <button type="submit" className="principal" disabled={verdict === undefined || verdict.refus !== null}>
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

      <div className="tableau-defilant" role="region" aria-label="Liste des extensions" tabIndex={0}>
        <table>
          <thead>
            <tr>
              <th scope="col">Extension</th>
              <th scope="col">Créée le</th>
              <th scope="col">Voisines publiques</th>
            </tr>
          </thead>
          <tbody>
            {extensions.map((x) => (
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
