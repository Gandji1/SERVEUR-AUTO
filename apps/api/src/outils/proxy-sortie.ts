import { readFileSync } from 'node:fs';
import { creerPool } from '../donnees/base.js';
import { espacesKubernetes } from '../infra/espaces-k8s.js';
import { proxyParFichiers } from '../infra/proxy-sortie-fichiers.js';
import { tourProxySortie } from '../domaine/proxy-sortie.js';

/**
 * T5-01, SVC-11 — réconciliateur du proxy de sortie, lancé à côté du proxy (infra/proxy-sortie/proxy-sortie.yaml).
 * Boucle : un tour toutes les `SOUVERAIN_PROXY_INTERVALLE_S` secondes ; un tour en échec est journalisé et repris au
 * suivant (le proxy garde sa dernière configuration : échec fermé, rien ne s'ouvre de plus). Variables :
 *   SOUVERAIN_PG_APP                  URL PostgreSQL du rôle applicatif (secret)
 *   SOUVERAIN_PROXY_CONFIGURATION     fichier de configuration généré (lu par le proxy)
 *   SOUVERAIN_PROXY_JOURNAL           journal d'accès du proxy
 *   SOUVERAIN_PROXY_PID               fichier de processus du proxy (rechargement par signal)
 *   SOUVERAIN_PROXY_DECALAGE          décalage acquitté du journal
 *   SOUVERAIN_PROXY_INSTANCE          nom de l'instance (clé de source du journal)
 *   SOUVERAIN_PROXY_INTERVALLE_S      intervalle des tours (1 à 3600)
 * Dans la grappe (KUBERNETES_SERVICE_HOST posé), l'outil écrit aussi les politiques réseau et la configuration cliente
 * des espaces d'applications (APP-12) avec le compte de service du pod ; hors grappe, il ne touche que le proxy.
 */
const env = process.env;
const exiger = (nom: string): string => {
  const v = env[nom];
  if (v === undefined || v === '') throw new Error(`${nom} est obligatoire`);
  return v;
};
const intervalle = Number(exiger('SOUVERAIN_PROXY_INTERVALLE_S'));
if (!Number.isInteger(intervalle) || intervalle < 1 || intervalle > 3600)
  throw new Error('SOUVERAIN_PROXY_INTERVALLE_S : entier de 1 à 3600');
const pool = creerPool(exiger('SOUVERAIN_PG_APP'));
const proxy = proxyParFichiers({
  configuration: exiger('SOUVERAIN_PROXY_CONFIGURATION'),
  journal: exiger('SOUVERAIN_PROXY_JOURNAL'),
  pid: exiger('SOUVERAIN_PROXY_PID'),
  decalage: exiger('SOUVERAIN_PROXY_DECALAGE'),
  instance: exiger('SOUVERAIN_PROXY_INSTANCE'),
});
const hote = env['KUBERNETES_SERVICE_HOST'];
const dossier = '/var/run/secrets/kubernetes.io/serviceaccount';
const grappe =
  hote === undefined
    ? undefined
    : espacesKubernetes({
        serveur: `https://${hote.includes(':') ? `[${hote}]` : hote}:${env['KUBERNETES_SERVICE_PORT'] ?? '443'}`,
        ca: readFileSync(`${dossier}/ca.crt`),
        jeton: () => readFileSync(`${dossier}/token`, 'utf8').trim(),
      });
for (;;) {
  try {
    const r = await tourProxySortie({ pool, proxy, ...(grappe !== undefined ? { grappe } : {}) });
    process.stdout.write(`${JSON.stringify({ niveau: 'info', message: 'tour du proxy de sortie', ...r })}\n`);
  } catch (e) {
    process.stderr.write(
      `${JSON.stringify({ niveau: 'alerte', message: 'tour du proxy de sortie en échec', erreur: e instanceof Error ? e.name : 'inconnue' })}\n`,
    );
  }
  await new Promise((ok) => setTimeout(ok, intervalle * 1000));
}
