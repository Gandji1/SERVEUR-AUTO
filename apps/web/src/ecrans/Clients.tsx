import { useState, type ReactElement } from 'react';
import { Confirmation } from '../composants/Confirmation.js';
import { Etat } from '../composants/Etat.js';
import {
  identifiantPropose,
  RefusSaisie,
  transitionsClient,
  type Client,
  type EtatClient,
  type Source,
} from '../donnees/source.js';

const LIBELLE: Readonly<Record<EtatClient, string>> = {
  ACTIVE: 'Réactiver',
  SUSPENDUE: 'Suspendre',
  SUPPRIMEE: 'Supprimer',
};
const date = (iso: string): string =>
  new Date(iso).toLocaleDateString('fr-FR', { day: 'numeric', month: 'short', year: 'numeric' });

/** Super-administrateur : créer un client (organisation), le suspendre, le réactiver ou le supprimer (ADM-08). */
export function Clients(props: { readonly source: Source; readonly surJournal: (m: string) => void }): ReactElement {
  const [clients, setClients] = useState<Client[]>(() => props.source.clients());
  const [nom, setNom] = useState('');
  const [identifiant, setIdentifiant] = useState('');
  const [libre, setLibre] = useState(false);
  const [erreur, setErreur] = useState<{ champ: string; message: string } | undefined>();
  const [aSupprimer, setASupprimer] = useState<Client | undefined>();
  const ident = libre ? identifiant : identifiantPropose(nom);

  const creer = (): void => {
    try {
      const c = props.source.creerClient(nom, ident);
      setClients(props.source.clients());
      setNom('');
      setIdentifiant('');
      setLibre(false);
      setErreur(undefined);
      props.surJournal(`Client créé : ${c.nom} (${c.identifiant})`);
    } catch (e) {
      if (e instanceof RefusSaisie) setErreur({ champ: e.champ, message: e.message });
      else throw e;
    }
  };
  const changer = (c: Client, vers: EtatClient): void => {
    props.source.changerEtatClient(c.id, vers);
    setClients(props.source.clients());
    props.surJournal(`${LIBELLE[vers]} : ${c.nom} → ${vers}`);
  };

  return (
    <>
      <h1>Clients</h1>
      <form
        className="formulaire"
        onSubmit={(e) => {
          e.preventDefault();
          creer();
        }}
        aria-describedby="aide-client"
      >
        <h2>Nouveau client</h2>
        <p id="aide-client" className="discret">
          Une organisation cliente : ses applications, ses noms et ses membres lui appartiennent.
        </p>
        <div className="champs">
          <label htmlFor="client-nom">
            Nom
            <input
              id="client-nom"
              value={nom}
              onChange={(e) => {
                setNom(e.target.value);
              }}
              placeholder="ex. Coopérative des Pêcheurs"
              aria-invalid={erreur?.champ === 'nom'}
              required
            />
          </label>
          <label htmlFor="client-identifiant">
            Identifiant
            <input
              id="client-identifiant"
              value={ident}
              onChange={(e) => {
                setLibre(true);
                setIdentifiant(e.target.value);
              }}
              aria-invalid={erreur?.champ === 'identifiant'}
              spellCheck={false}
              required
            />
          </label>
          <button type="submit" className="principal">
            Créer le client
          </button>
        </div>
        {erreur !== undefined ? (
          <p className="erreur" role="alert">
            {erreur.message}
          </p>
        ) : null}
      </form>

      <div className="tableau-defilant" role="region" aria-label="Liste des clients" tabIndex={0}>
        <table>
          <thead>
            <tr>
              <th scope="col">Nom</th>
              <th scope="col">Identifiant</th>
              <th scope="col">Créé le</th>
              <th scope="col">État</th>
              <th scope="col">Actions</th>
            </tr>
          </thead>
          <tbody>
            {clients.map((c) => (
              <tr key={c.id}>
                <th scope="row">{c.nom}</th>
                <td>
                  <code>{c.identifiant}</code>
                </td>
                <td>{date(c.creeLe)}</td>
                <td>
                  <Etat valeur={c.etat} />
                </td>
                <td>
                  <div className="actions" role="group" aria-label={`Actions — ${c.nom}`}>
                    {transitionsClient(c.etat).map((v) => (
                      <button
                        key={v}
                        type="button"
                        className={v === 'SUPPRIMEE' ? 'danger' : ''}
                        onClick={() => {
                          if (v === 'SUPPRIMEE') setASupprimer(c);
                          else changer(c, v);
                        }}
                      >
                        {LIBELLE[v]}
                      </button>
                    ))}
                    {transitionsClient(c.etat).length === 0 ? <span className="discret">Aucune action</span> : null}
                  </div>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <Confirmation
        nom={aSupprimer?.identifiant ?? ''}
        action="Supprimer le client"
        ouvert={aSupprimer !== undefined}
        surAnnulation={() => {
          setASupprimer(undefined);
        }}
        surConfirmation={() => {
          if (aSupprimer) changer(aSupprimer, 'SUPPRIMEE');
          setASupprimer(undefined);
        }}
      />
    </>
  );
}
