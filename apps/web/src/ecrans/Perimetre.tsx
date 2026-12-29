import type { ReactElement } from 'react';
import { Etat } from '../composants/Etat.js';
import { Alerte, Note, TableDonnees, useLecture } from '../composants/Lecture.js';
import type { ClientApi } from '../donnees/api.js';
import type { Domaine } from '../donnees/types-api.js';
import { t } from '../messages.js';

/**
 * Support et abus (TDR §11.2, §20.2) : tickets, signalements, décisions et preuves n'ont AUCUNE route dans le contrat
 * (`/support`, `/abuse`) : l'écran le dit et ne montre aucune donnée inventée. Seul ce que l'API sert est lu : les noms
 * suspendus ou bloqués (machine « nom »), à décider depuis l'écran Domaines.
 */
export function SupportAbus(props: { readonly api: ClientApi }): ReactElement {
  const suspendus = useLecture(() => props.api.tout<Domaine>('/domains?etat=SUSPENDU'));
  const bloques = useLecture(() => props.api.tout<Domaine>('/domains?etat=BLOQUE'));
  const lignes =
    suspendus.valeur === undefined || bloques.valeur === undefined
      ? undefined
      : [...suspendus.valeur, ...bloques.valeur];
  return (
    <>
      <h1>{t('nav.support')}</h1>
      <Alerte message={suspendus.erreur ?? bloques.erreur} />
      <Note cle="support.non_livre" />
      <h2>{t('support.noms_en_revue')}</h2>
      <TableDonnees<Domaine>
        nom="support.noms_en_revue"
        lignes={lignes}
        cle={(d) => d.id}
        vide="support.aucun_nom"
        colonnes={[
          { titre: 'domaines.nom', entete: true, cellule: (d) => `${d.etiquette}.${d.extension}` },
          { titre: 'colonne.etat', cellule: (d) => <Etat valeur={d.etat} /> },
        ]}
      />
    </>
  );
}

/**
 * Clients d'accès (TDR §11.2, chapitre 14) : versions publiées, canaux et révocation n'ont aucune route dans le contrat
 * (`/client-releases`, `/bootstrap`) : l'écran le dit, sans donnée inventée. Les amorçages (QR, fichier signé) relèvent de
 * la configuration signée des domaines publics (`/acces`), servie sans authentification et vérifiée par les clients.
 */
export function AccesClients(): ReactElement {
  return (
    <>
      <h1>{t('nav.acces')}</h1>
      <Note cle="acces_clients.non_livre" />
    </>
  );
}
