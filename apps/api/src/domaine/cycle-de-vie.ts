/**
 * Règle de cycle de vie des compartiments d'objets (DAT-12) : abandon des envois fractionnés inachevés et
 * expiration du préfixe temporaire. Garage 2.x prend en charge PutBucketLifecycleConfiguration pour ces deux
 * actions (AbortIncompleteMultipartUpload, Expiration) ; sa granularité est le JOUR, et son passage de
 * nettoyage est quotidien : l'effet n'est pas observable en un essai. Ce qui est éprouvé : la règle est
 * posée sur Garage réel et relue à l'identique.
 */
import { EXPIRATION_ENVOI_INACHEVE_H } from './medias.js';

/** Préfixe des objets temporaires d'une application (miniatures en cours, transcodages intermédiaires, etc.). */
export const PREFIXE_TEMPORAIRE = 'tmp/';

/** Identifiants des règles, relus pour vérifier la pose. */
export const REGLE_ENVOIS_INACHEVES = 'abandon-envois-inacheves';
export const REGLE_PREFIXE_TEMPORAIRE = 'expiration-prefixe-temporaire';

/** Jours entiers, au moins 1 : Garage ne connaît pas de délai plus fin. */
export const joursDeLaRegle = (heures: number = EXPIRATION_ENVOI_INACHEVE_H): number =>
  Math.max(1, Math.ceil(heures / 24));

/** Corps XML de PutBucketLifecycleConfiguration. */
export function configurationCycleDeVie(heures: number = EXPIRATION_ENVOI_INACHEVE_H): string {
  const jours = String(joursDeLaRegle(heures));
  return (
    '<LifecycleConfiguration>' +
    `<Rule><ID>${REGLE_ENVOIS_INACHEVES}</ID><Status>Enabled</Status><Filter><Prefix></Prefix></Filter>` +
    `<AbortIncompleteMultipartUpload><DaysAfterInitiation>${jours}</DaysAfterInitiation></AbortIncompleteMultipartUpload></Rule>` +
    `<Rule><ID>${REGLE_PREFIXE_TEMPORAIRE}</ID><Status>Enabled</Status><Filter><Prefix>${PREFIXE_TEMPORAIRE}</Prefix></Filter>` +
    `<Expiration><Days>${jours}</Days></Expiration></Rule>` +
    '</LifecycleConfiguration>'
  );
}

/**
 * Compartiment de QUARANTAINE (envois présignés non encore contrôlés) : tout y expire, sans préfixe, et les
 * envois fractionnés inachevés y sont abandonnés. Même limite que ci-dessus : seule la POSE est éprouvée ;
 * l'effet du passage quotidien de Garage est non vérifié.
 */
export function configurationCycleDeVieQuarantaine(heures: number = EXPIRATION_ENVOI_INACHEVE_H): string {
  const jours = String(joursDeLaRegle(heures));
  return (
    '<LifecycleConfiguration>' +
    `<Rule><ID>${REGLE_ENVOIS_INACHEVES}</ID><Status>Enabled</Status><Filter><Prefix></Prefix></Filter>` +
    `<AbortIncompleteMultipartUpload><DaysAfterInitiation>${jours}</DaysAfterInitiation></AbortIncompleteMultipartUpload></Rule>` +
    `<Rule><ID>expiration-quarantaine</ID><Status>Enabled</Status><Filter><Prefix></Prefix></Filter>` +
    `<Expiration><Days>${jours}</Days></Expiration></Rule>` +
    '</LifecycleConfiguration>'
  );
}
