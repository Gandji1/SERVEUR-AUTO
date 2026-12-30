import { readFileSync, statSync } from 'node:fs';
import { isIP } from 'node:net';
import { isAbsolute } from 'node:path';
/**
 * Point d'entrée du plan de contrôle. Configuration par variables d'environnement uniquement (aucun secret dans
 * le dépôt) :
 *   SOUVERAIN_PROFIL        dev | prod (prod par défaut : échec fermé si le profil n'est pas déclaré)
 *   SOUVERAIN_PG_MIGRATION  URL du propriétaire des tables (migrations)
 *   SOUVERAIN_PG_APP        URL du rôle applicatif souverain_app
 *   SOUVERAIN_VALKEY        URL Valkey (obligatoire en prod)
 *   SOUVERAIN_CLE_CURSEURS, SOUVERAIN_CLE_CROCHETS  clés en base64 (≥ 32 octets) ; en dev, tirées au démarrage
 *   SOUVERAIN_PLAGES_INTERNES  plages CIDR du MOA, séparées par des virgules (obligatoire en prod)
 *   SOUVERAIN_PLAGES_PUBLIQUES plages CIDR publiques du MOA où un A/AAAA de locataire peut pointer (facultatif ; absent :
 *                              tout A/AAAA de locataire est refusé, DNS-09, E-14)
 *   SOUVERAIN_INSTALLEURS_DIR  dossier (chemin absolu, existant) où l'administrateur dépose, avec publier.sh, les installateurs
 *                              légers et leur inventaire installeurs.json (T4-03 ; facultatif ; absent : aucun installateur
 *                              proposé, `disponible: false`) ; chaque fichier est recontrôlé (SHA-256) à chaque lecture
 *   SOUVERAIN_PROXY_SORTIE     hote:port du proxy de sortie (obligatoire en prod)
 *   SOUVERAIN_ECOUTE           adresse:port d'écoute (127.0.0.1:8080 par défaut)
 *   SOUVERAIN_APERCU_DEMO      « oui » : sème une organisation de démonstration (dev seulement)
 *   SOUVERAIN_OIDC_EMETTEUR    émetteur Keycloak du realm plateforme (E-31 ; obligatoire en prod)
 *   SOUVERAIN_OIDC_CLES        adresse des clés publiques (facultative : interne à la grappe)
 *   SOUVERAIN_OIDC_ACR         niveaux d'authentification admis (prod : « cle-securite », ADM-02 ; un niveau
 *                              mot de passe seul — 0, 1, mot-de-passe — est refusé au démarrage)
 *   SOUVERAIN_PANNEAU_ORIGINE  origine du panneau (https://admin.<domaine>) : active la connexion (ADM-05)
 *   SOUVERAIN_OIDC_JETON       point d'échange du code (facultatif : interne à la grappe)
 *   SOUVERAIN_IDP_COLLECTEUR_SECRET  secret du client souverain-collecteur-audit : journal des connexions (ADM-06 ;
 *                              obligatoire en prod) ; SOUVERAIN_IDP_INTERNE : base interne de Keycloak (facultative)
 *   SOUVERAIN_ANCRE_AUDIT      dossier du site de sauvegarde (ajout seul) : ancre du journal d'audit (ADM-06 ;
 *                              obligatoire en prod)
 *   SOUVERAIN_ALERTES_URL      adresse des astreintes : toute alerte y est POSTée (SEC-07 ; obligatoire en prod)
 *   SOUVERAIN_DNS_PRIMAIRE_API, SOUVERAIN_DNS_PRIMAIRE_ADRESSE, SOUVERAIN_DNS_SECONDAIRES_API,
 *   SOUVERAIN_DNS_CLE_API, SOUVERAIN_DNS_CLE_TSIG : API PowerDNS (surveillance des séries, DNS-15 ;
 *                              obligatoires en prod)
 *   SOUVERAIN_DNS_CONFIG       fichier JSON des zones (modèle infra/dns/service-dns.exemple.json) : active la
 *                              réconciliation registre → PowerDNS (T2-02 ; obligatoire en prod)
 *   Moteur de déploiement (T2-11, APP-01 à APP-06 ; obligatoire en prod, tout ou rien) :
 *   SOUVERAIN_REGISTRE_INTERNE hôte du registre interne tel que les pods le nomment (hôte[:port])
 *   SOUVERAIN_REGISTRE_URL     adresse de l'API de distribution OCI du registre (lecture) ; SOUVERAIN_REGISTRE_CA
 *                              (facultatif) : autorité de certificat
 *   SOUVERAIN_CLES_SIGNATURE_IMAGES  fichier PEM des clés publiques ECDSA P-256 du MOA (signature des images)
 *   SOUVERAIN_SYFT, SOUVERAIN_OSV_SCANNER  binaires (SBOM, analyse) ; SOUVERAIN_OSV_BASE  dossier de la base OSV
 *                              locale (miroir interne, rempli par le travail planifié) ;
 *                              SOUVERAIN_OSV_AGE_MAX_JOURS  âge maximal de cette base (SANS défaut : décision du MOA)
 *   SOUVERAIN_MODELE_ESPACE    infra/platform/admission/espace-locataire.yaml
 *   SOUVERAIN_QUOTAS_DEFAUT    JSON {memoireOctets, processeurMillicoeurs, disqueOctets} des organisations sans quotas
 *   SOUVERAIN_BANC_SANS_GVISOR « oui » : nœuds sans gVisor (dev seulement)
 *   L'API Kubernetes est celle de la grappe (compte de service du pod).
 *   Sauvegardes (T3-03, BAK-01, BAK-02, BAK-04, BAK-08 ; facultatif, tout ou rien ; branche aussi Moteur.donnees :
 *   sauvegarde avant migration et finale avant suppression) : SOUVERAIN_SAUVEGARDES_S3, _REGION, _COMPARTIMENT, _CLE,
 *                              _DESTINATAIRE, _SOURCES (obligatoires), _IDENTITE, _INTERVALLE_S (facultatives) ; détail :
 *                              infra/sauvegardes-env.ts. Absent : service désactivé, routes en 503, suppression d'une
 *                              application refusée (aucune sauvegarde simulée). La migration d'application n'est pas livrée.
 *                              Exercices de restauration (BAK-06) : lancés avec le service (_EXERCICES_INTERVALLE_S, _SITES, _ECHANTILLON).
 *   Service statique mutualisé (T2-13, APP-03, ADR-20 ; facultatif, tout ou rien, nécessite le moteur) :
 *   SOUVERAIN_STATIQUE_S3, _REGION, _QUARANTAINE, _CLE_QUARANTAINE, _CLAMD, _GARAGE_COMMANDE, _AMONT_WEB,
 *                              _DOMAINE_WEB (détail : infra/statique-env.ts). Absent : un site statique est refusé en 501.
 *   Maintenance des nœuds (T3-01, CLU-05, CLU-06 ; facultatif, tout ou rien) : SOUVERAIN_MAINTENANCE_KUBECTL (chemin absolu
 *                              de kubectl, lecture seule), SOUVERAIN_MAINTENANCE_STATEFULSETS (groupes de répliques, JSON) ;
 *                              détail : infra/maintenance-env.ts. Absent : `vidanger` et `retirer` d'un nœud refusés
 *                              (CLUSTER_STATE_UNAVAILABLE, échec fermé) ; à moitié posé : démarrage refusé.
 *   Remédiation automatique (T3-10, AUT-08, AUT-09 ; facultatif) : SOUVERAIN_REMEDIATION_INTERVALLE_S (suivi des pannes, 60 s par
 *                              défaut). Aucun exécutant réel n'est livré : aucune action n'est exécutée, toute ressource en panne est
 *                              alertée (échec fermé, ENG-07) ; SOUVERAIN_REMEDIATION_EXECUTANTS est refusée (aucun exécutant livré).
 *                              Routes : GET /remediations, GET /remediations/metrics (remediation_disjoncteur_ouvert).
 *   Délestage sous seuil d'énergie (T3-07, INF-10, AUT-06 ; facultatif) : SOUVERAIN_DELESTAGE_PROMETHEUS (adresse de Prometheus,
 *                              `batterie_charge_pourcent`) et SOUVERAIN_DELESTAGE_INTERVALLE_S (60 s par défaut). Seuils, hystérésis, délai
 *                              entre démarrages et ordre : tables delestage_* (exploitation). Sans adresse, ou sans configuration
 *                              valide en base : la boucle ne démarre pas (écrit au journal). Aucun exécutant d'arrêt/reprise livré :
 *                              les gestes échouent fermés et sont alertés (non vérifié, ENG-07).
 *   Autonomie (T3-06, OBS-11 ; facultatif) : SOUVERAIN_AUTONOMIE_MESURES (chemin absolu du fichier texte Prometheus écrit à partir du
 *                              journal d'audit : dernière intervention humaine, actions automatiques, changements) et
 *                              SOUVERAIN_AUTONOMIE_INTERVALLE_S (60 s par défaut). Absent : aucun export.
 *   Horloge de confiance (T3-12, AUT-15 ; facultatif) : SOUVERAIN_HORLOGE_NOEUD (nom du nœud : active la garde, sessions et jetons OIDC
 *                              échouent fermés si l'horloge est incertaine), SOUVERAIN_HORLOGE_SOURCE (fichier de l'écart à la source de
 *                              temps, en ms), SOUVERAIN_HORLOGE_INTERVALLE_S (60 s). Absent : horloge murale seule.
 *   Reconstruction du plan de contrôle (T3-09, CLU-22 ; facultatif) : SOUVERAIN_QUORUM_GARDE=oui active le 503 en lecture seule
 *                              ou en reconstruction avant toute route. Absent : aucune garde.
 *   Consommation par locataire (ADM-09) et convergence des suspensions (ADM-08) :
 *   SOUVERAIN_CONSOMMATION_JOURNAL  dossier du journal d'accès des passerelles (lu par ce processus) : mesure du
 *                              trafic ; obligatoire en prod (échec fermé : sans lui, le trafic ne serait pas mesuré)
 *   SOUVERAIN_CONSOMMATION_INTERVALLE_S  période de la collecte (300 s par défaut ; 5 s à 24 h)
 *                              Mémoire et processeur : API metrics.k8s.io de la grappe (compte de service du pod).
 *   SOUVERAIN_PASSERELLES_CONFIG  fichier JSON des passerelles HTTPS par région (cibles d'exécution, autorité ACME) :
 *                              active le planificateur SEC-10/PKI-07 (régénération et application sans action humaine) ;
 *                              obligatoire en prod. PASSERELLE_ACME_INTERNES : répertoires ACME internes (DNS-18)
 */
import { randomBytes, type KeyObject } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { Redis } from 'iovalkey';
import { creerJeton, PORTEES } from './domaine/jetons-api.js';
import { creerOrganisation } from './domaine/organisations.js';
import { alerteurHttp, remettreAlertesSecours } from './alertes.js';
import { JournalRecent } from './domaine/diagnostic-sources.js';
import { filtreAlertesMaintenance } from './domaine/maintenance.js';
import { definirReglagesMaintenance } from './http/maintenance.js';
import { redemarrageDeLEnvironnement, versionsDeLEnvironnement } from './infra/maintenance-redemarrage-env.js';
import { dossierAncre, entrepotDossier, surveillerAudit } from './donnees/ancre-audit.js';
import { collecterConnexions, type ConfigCollecte } from './domaine/connexions-idp.js';
import { creerPool, transaction } from './donnees/base.js';
import { enregistrerEvenement } from './donnees/evenements.js';
import { recontrolerExtensions } from './domaine/extensions.js';
import { surveillerJournalChangements } from './domaine/surveillance-changements.js';
import { inscrireCertificats, surveillerEcheances } from './domaine/echeances.js';
import { lireChainePem } from './domaine/pki.js';
import { clesDeConfiance } from './domaine/configuration-signee.js';
import { sceller } from './donnees/audit.js';
import { purgerIdempotence } from './donnees/idempotence.js';
import { migrer } from './donnees/migrations.js';
import { constructionsEnBase } from './domaine/construction-git.js';
import { migrationParJob } from './domaine/migration-application.js';
import { jobsKubernetes } from './infra/jobs-k8s.js';
import { executerSuivante, reprendreOrphelines, type Executant } from './domaine/taches.js';
import { livrerCrochets, planifierLivraisons, type ConfigCrochets } from './domaine/crochets.js';
import { publier } from './donnees/evenements.js';
import { diffuser } from './http/temps-reel.js';
import type { Redis as ClientValkey } from 'iovalkey';
import { VerificateurOidc } from './http/oidc.js';
import {
  creerServeur,
  executantEssaiCrochet,
  executantsOrganisation,
  type ConfigApi,
  type Profil,
} from './http/serveur.js';
import { politiqueSortie } from './http/sortie.js';
import {
  executantsNoeuds,
  MESSAGE_SANS_VIDANGE,
  reconcilierNoeuds,
  SIGNAL_S,
  type PorteGrappe,
} from './domaine/noeuds.js';
import { grappeKubernetes } from './infra/grappe-k8s.js';
import { espacesKubernetes } from './infra/espaces-k8s.js';
import { depotsSourcesDeLEnvironnement } from './infra/depots-sources-env.js';
import { statiqueDeLEnvironnement } from './infra/statique-env.js';
import { visiteursDeLEnvironnement } from './infra/visiteurs-env.js';
import { maintenanceDeLEnvironnement } from './infra/maintenance-env.js';
import { sauvegardesDeLEnvironnement } from './infra/sauvegardes-env.js';
import { ErreurMetier } from './domaine/erreurs.js';
import type { PorteDonnees } from './domaine/deploiement.js';
import { demarrerMinuterieBornee } from './domaine/minuterie-bornee.js';
import { ecrireMesuresAudit } from './outils/exporter-autonomie.js';
import { autonomieDeLEnvironnement } from './infra/autonomie-env.js';
import { demarrerDelestage } from './domaine/delestage-fond.js';
import { delestageDeLEnvironnement } from './infra/delestage-env.js';
import { lireChargePrometheus } from './infra/delestage-prometheus.js';
import { tourSuiviRemediation } from './domaine/remediation-fond.js';
import { remediationDeLEnvironnement } from './infra/remediation-env.js';
import { demarrerExercices } from './domaine/sauvegardes-exercices-fond.js';
import { demarrerSauvegardes } from './domaine/sauvegardes-fond.js';
import { porteSauvegardes, type MoteurSauvegardes } from './domaine/sauvegardes.js';
import { registreHttp } from './infra/registre-oci.js';
import { executantsApplications, nomsHebergesParApplication, type Moteur } from './domaine/applications.js';
import { analyseOsvHorsLigne, sbomSyft } from './domaine/construction.js';
import { lireModeleEspace } from './domaine/deploiement.js';
import { mediasDeLEnvironnement } from './infra/medias-env.js';
import { powerDns } from './infra/powerdns.js';
import { GardeHorloge } from './domaine/horloge-fiable.js';
import { chargerPlancher, tourHorloge } from './domaine/horloge-fond.js';
import { lireEtatQuorum } from './domaine/reconstruction-quorum.js';
import { horlogeDeLEnvironnement, quorumGardeActive } from './infra/garde-env.js';
import { demarrerPasserelles } from './infra/passerelle-porte.js';
import { serviceReglages } from './domaine/reglages-plateforme.js';
import {
  demarrerConsommationReglable,
  demarrerSuspensions,
  type ConfigConsommation,
} from './domaine/consommation-fond.js';
import { metriquesKubernetes } from './infra/metriques-k8s.js';
import {
  demarrerReconciliationDns,
  surveillerSeries,
  type ConfigurationDns,
  type PorteDns,
} from './domaine/reconciliation-dns.js';
import { absolu, enregistrementPasserelle, soa, zoneSante, type SuiviSeries } from './domaine/zones-dns.js';

type Env = Readonly<Record<string, string | undefined>>;

/**
 * CLU-04, E-20 : accès à l'API Kubernetes de la région depuis le pod du plan de contrôle (compte de service,
 * droits limités aux Secrets d'amorçage de kube-system et aux nœuds). Absent hors grappe : aucune adhésion.
 */
export function grappeDeLEnvironnement(
  env: Env,
  dossier = '/var/run/secrets/kubernetes.io/serviceaccount',
): PorteGrappe | undefined {
  const hote = env['KUBERNETES_SERVICE_HOST'];
  const empreinteAc = env['SOUVERAIN_K3S_EMPREINTE_AC'];
  if (hote === undefined || empreinteAc === undefined) return undefined;
  if (!/^[0-9a-f]{64}$/.test(empreinteAc)) throw new Error('SOUVERAIN_K3S_EMPREINTE_AC : SHA-256 hexadécimal attendu');
  return grappeKubernetes({
    serveur: `https://${hote.includes(':') ? `[${hote}]` : hote}:${env['KUBERNETES_SERVICE_PORT'] ?? '443'}`,
    ca: readFileSync(`${dossier}/ca.crt`),
    jeton: () => readFileSync(`${dossier}/token`, 'utf8').trim(),
    empreinteAc,
  });
}

/**
 * T3-03 (APP-02, APP-06, BAK-02) : porte de données du moteur de déploiement — la sauvegarde précédant une migration et
 * la sauvegarde FINALE avant toute suppression passent par le moteur de sauvegarde. La migration d'une application
 * n'a pas d'exécutant de production : elle est refusée (501), jamais simulée.
 */
export function porteDonnees(sauvegardes: MoteurSauvegardes, migrer?: PorteDonnees['migrer']): PorteDonnees {
  return porteSauvegardes(
    sauvegardes,
    migrer ??
      (() =>
        Promise.reject(
          new ErreurMetier('MIGRATION_NOT_DELIVERED', 501, 'APP-06 : migration d’application non livrée'),
        )),
  );
}

/**
 * T2-11 : moteur de déploiement. Obligatoire en production (la plateforme déploie des applications) ; en dev,
 * absent si SOUVERAIN_REGISTRE_INTERNE ne l'est pas, et alors les routes `/applications` répondent 503. Tout ou
 * rien : une configuration à moitié posée est refusée au démarrage. Aucune valeur n'est inventée ici (âge de la
 * base OSV, quotas, clés de signature) : chacune est obligatoire.
 */
export function moteurDeLEnvironnement(
  env: Env,
  profil: Profil,
  pool: Parameters<typeof executerSuivante>[0],
  dossierServiceAccount = '/var/run/secrets/kubernetes.io/serviceaccount',
  /** T3-03 : service de sauvegarde ; présent, il devient la porte de données du moteur (sauvegarde finale, BAK-02). */
  sauvegardes?: MoteurSauvegardes,
): Moteur | undefined {
  const registreInterne = env['SOUVERAIN_REGISTRE_INTERNE'];
  // T2-13 : service statique mutualisé ; absent, un site statique est refusé en 501 ; à moitié posé, démarrage refusé.
  const statique = statiqueDeLEnvironnement(env);
  if (registreInterne === undefined || registreInterne === '') {
    if (statique !== undefined)
      throw new Error('SOUVERAIN_STATIQUE_* posées sans SOUVERAIN_REGISTRE_INTERNE : moteur de déploiement requis');
    if (profil === 'prod')
      throw new Error('profil prod refusé : SOUVERAIN_REGISTRE_INTERNE requise (moteur de déploiement, T2-11)');
    return undefined;
  }
  const hote = env['KUBERNETES_SERVICE_HOST'];
  if (hote === undefined)
    throw new Error(
      'moteur de déploiement : KUBERNETES_SERVICE_HOST absent (le plan de contrôle doit tourner en grappe)',
    );
  const urlRegistre = exiger(env, 'SOUVERAIN_REGISTRE_URL');
  const ca = env['SOUVERAIN_REGISTRE_CA'];
  const pems = readFileSync(exiger(env, 'SOUVERAIN_CLES_SIGNATURE_IMAGES'), 'utf8').match(
    /-----BEGIN PUBLIC KEY-----[\s\S]+?-----END PUBLIC KEY-----/g,
  );
  if (pems === null) throw new Error('SOUVERAIN_CLES_SIGNATURE_IMAGES : aucune clé publique PEM');
  const age = Number(exiger(env, 'SOUVERAIN_OSV_AGE_MAX_JOURS'));
  const quotas = JSON.parse(exiger(env, 'SOUVERAIN_QUOTAS_DEFAUT')) as Moteur['quotas'];
  for (const k of ['memoireOctets', 'processeurMillicoeurs', 'disqueOctets'] as const)
    if (typeof quotas[k] !== 'number' || !(quotas[k] > 0)) throw new Error(`SOUVERAIN_QUOTAS_DEFAUT : ${k} invalide`);
  const sansGvisor = env['SOUVERAIN_BANC_SANS_GVISOR'] === 'oui';
  if (sansGvisor && profil === 'prod') throw new Error('profil prod refusé : SOUVERAIN_BANC_SANS_GVISOR');
  const registre = new URL(urlRegistre);
  const accesGrappe = {
    serveur: `https://${hote.includes(':') ? `[${hote}]` : hote}:${env['KUBERNETES_SERVICE_PORT'] ?? '443'}`,
    ca: readFileSync(`${dossierServiceAccount}/ca.crt`),
    jeton: () => readFileSync(`${dossierServiceAccount}/token`, 'utf8').trim(),
  };
  return {
    pool,
    grappe: espacesKubernetes(accesGrappe),
    chaine: {
      registre: registreHttp(urlRegistre, ca !== undefined && ca !== '' ? readFileSync(ca) : undefined),
      adresseRegistre: registre.host,
      cles: pems.map((pem) => ({ pem })),
      sbom: sbomSyft(exiger(env, 'SOUVERAIN_SYFT'), registre.protocol === 'http:'),
      analyse: analyseOsvHorsLigne({
        binaire: exiger(env, 'SOUVERAIN_OSV_SCANNER'),
        dossierBase: exiger(env, 'SOUVERAIN_OSV_BASE'),
        ageMaxJours: age,
      }),
    },
    registreInterne,
    quotas,
    modeleEspace: lireModeleEspace(exiger(env, 'SOUVERAIN_MODELE_ESPACE')),
    options: sansGvisor ? { bancSansGvisor: true } : {},
    ...(statique !== undefined ? { statique: statique.statique, archives: statique.archives } : {}),
    // APP-06 : la migration d'une application tourne en Job dans l'espace du locataire (migration-application.ts) ;
    // APP-03 : les constructions depuis une source Git sont lues en base (construction-git.ts).
    ...(sauvegardes !== undefined
      ? {
          donnees: porteDonnees(
            sauvegardes,
            migrationParJob({
              pool,
              jobs: jobsKubernetes(accesGrappe),
              options: sansGvisor ? { bancSansGvisor: true } : {},
            }),
          ),
        }
      : {}),
    constructions: constructionsEnBase(pool),
  };
}

/** T4-03 : dossier des installateurs légers (facultatif) ; chemin absolu d'un dossier existant, sinon démarrage refusé. */
export function installeursDeLEnvironnement(env: Env): string | undefined {
  const v = env['SOUVERAIN_INSTALLEURS_DIR'];
  if (v === undefined || v === '') return undefined;
  const dossier = statSync(v, { throwIfNoEntry: false })?.isDirectory() === true;
  if (!isAbsolute(v) || !dossier)
    throw new Error('SOUVERAIN_INSTALLEURS_DIR : chemin absolu d’un dossier existant exigé');
  return v;
}

/**
 * ADM-09 : sources de la consommation, depuis l'environnement. Échec fermé : en production, une source absente
 * (journal des passerelles, API de la grappe) refuse le démarrage plutôt que de laisser une grandeur sans mesure.
 * En dev, ce qui n'est pas configuré n'est pas mesuré ; rien configuré : aucune collecte. Aucune valeur inventée.
 */
export function consommationDeLEnvironnement(
  env: Env,
  profil: Profil,
  pool: ConfigConsommation['pool'],
  dossierServiceAccount = '/var/run/secrets/kubernetes.io/serviceaccount',
): ConfigConsommation | undefined {
  const journal = env['SOUVERAIN_CONSOMMATION_JOURNAL'];
  const hote = env['KUBERNETES_SERVICE_HOST'];
  if (profil === 'prod') {
    if (journal === undefined || journal === '')
      throw new Error('profil prod refusé : SOUVERAIN_CONSOMMATION_JOURNAL requise (trafic par locataire, ADM-09)');
    if (hote === undefined || hote === '')
      throw new Error('profil prod refusé : KUBERNETES_SERVICE_HOST absent (mémoire et processeur, ADM-09)');
  }
  const brut = env['SOUVERAIN_CONSOMMATION_INTERVALLE_S'];
  const secondes = brut === undefined || brut === '' ? 300 : Number(brut);
  if (!Number.isInteger(secondes) || secondes < 5 || secondes > 86_400)
    throw new Error('SOUVERAIN_CONSOMMATION_INTERVALLE_S : entier entre 5 et 86400');
  const avecJournal = journal !== undefined && journal !== '';
  const avecGrappe = hote !== undefined && hote !== '';
  if (avecJournal && !statSync(journal, { throwIfNoEntry: false })?.isDirectory())
    throw new Error('SOUVERAIN_CONSOMMATION_JOURNAL : dossier du journal d’accès introuvable');
  if (!avecJournal && !avecGrappe) return undefined;
  return {
    pool,
    intervalleMs: secondes * 1000,
    ...(avecJournal ? { dossierJournal: journal } : {}),
    ...(avecGrappe
      ? {
          metriques: metriquesKubernetes({
            serveur: `https://${hote.includes(':') ? `[${hote}]` : hote}:${env['KUBERNETES_SERVICE_PORT'] ?? '443'}`,
            ca: readFileSync(`${dossierServiceAccount}/ca.crt`),
            jeton: () => readFileSync(`${dossierServiceAccount}/token`, 'utf8').trim(),
          }),
        }
      : {}),
  };
}

/**
 * T2-02 : zones du service de résolution (paramètres SOA/NS, régions et passerelles, zone d'amorçage), lues
 * dans le fichier SOUVERAIN_DNS_CONFIG. Obligatoire en production : sans lui, aucune zone n'est jamais créée.
 * Toute valeur invalide (modèle non rempli, adresse ou nom faux) est refusée AU DÉMARRAGE : sinon chaque tour
 * de réconciliation échouerait derrière une alerte répétée.
 */
export function zonesDnsDeLEnvironnement(env: Env, profil: Profil): ConfigurationDns | undefined {
  const fichier = env['SOUVERAIN_DNS_CONFIG'];
  if (fichier === undefined || fichier === '') {
    if (profil === 'prod')
      throw new Error('profil prod refusé : SOUVERAIN_DNS_CONFIG requise (zones du service de résolution, T2-02)');
    return undefined;
  }
  const c = JSON.parse(readFileSync(fichier, 'utf8')) as {
    parametres: ConfigurationDns['parametres'];
    zoneAmorcage: string;
    amorcage: ConfigurationDns['amorcage'];
  };
  try {
    absolu(c.zoneAmorcage);
    soa(c.parametres);
    zoneSante(c.parametres);
    for (const f of [4, 6] as const)
      if (c.parametres.regions.some((r) => r.adressesPubliques.some((a) => isIP(a) === f)))
        enregistrementPasserelle(c.parametres.regions, f);
    for (const r of c.amorcage) absolu(r.name);
  } catch (e) {
    throw new Error(`SOUVERAIN_DNS_CONFIG invalide : ${e instanceof Error ? e.message : String(e)}`, { cause: e });
  }
  // Noms liés à une application : lus dans le registre du moteur de déploiement (T2-11), rafraîchis par `demarrer`.
  return { parametres: c.parametres, zoneAmorcage: c.zoneAmorcage, amorcage: c.amorcage, heberges: new Set() };
}

/**
 * DNS-15 : accès aux API de PowerDNS (primaire masqué et secondaires), sur le réseau d'administration.
 * Obligatoire en production (le service de résolution fait partie de la plateforme, §9.5) ; facultatif en dev.
 */
export function dnsDeLEnvironnement(env: Env, profil: Profil): PorteDns | undefined {
  const primaire = env['SOUVERAIN_DNS_PRIMAIRE_API'];
  if (primaire === undefined || primaire === '') {
    if (profil === 'prod')
      throw new Error('profil prod refusé : SOUVERAIN_DNS_PRIMAIRE_API requise (surveillance des séries, DNS-15)');
    return undefined;
  }
  const cle = exiger(env, 'SOUVERAIN_DNS_CLE_API');
  const secondaires = exiger(env, 'SOUVERAIN_DNS_SECONDAIRES_API')
    .split(',')
    .map((x) => x.trim())
    .filter((x) => x !== '');
  if (secondaires.length === 0) throw new Error('SOUVERAIN_DNS_SECONDAIRES_API : au moins un secondaire');
  return powerDns({
    primaire: { api: primaire, cle, adresse: exiger(env, 'SOUVERAIN_DNS_PRIMAIRE_ADRESSE') },
    secondaires: secondaires.map((api) => ({ api, cle })),
    cleTsig: exiger(env, 'SOUVERAIN_DNS_CLE_TSIG'),
  });
}

/**
 * DNS-01 (D34) : clés publiques de confiance de la liste signée des extensions, lues dans le fichier PEM désigné
 * par SOUVERAIN_CLES_CONFIGURATION (une ou plusieurs clés Ed25519 : rotation sans interruption). Obligatoire en
 * production ; absent en dev : aucun chargement possible, donc aucune création d'extension.
 */
export function clesConfigurationDeLEnvironnement(env: Env, profil: Profil): KeyObject[] | undefined {
  const fichier = env['SOUVERAIN_CLES_CONFIGURATION'];
  if (fichier === undefined || fichier === '') {
    if (profil === 'prod')
      throw new Error(
        'profil prod refusé : SOUVERAIN_CLES_CONFIGURATION requise (liste signée des extensions, DNS-01)',
      );
    return undefined;
  }
  const pems = readFileSync(fichier, 'utf8').match(/-----BEGIN PUBLIC KEY-----[\s\S]+?-----END PUBLIC KEY-----/g);
  if (pems === null) throw new Error('SOUVERAIN_CLES_CONFIGURATION : aucune clé publique PEM');
  return clesDeConfiance(pems);
}

/**
 * PKI-06, E-18 : chaîne publiée active (racine et intermédiaires, certificats PEM PUBLICS) désignée par
 * SOUVERAIN_CHAINE_PUBLIEE : le PEM lui-même, ou le chemin d'un fichier PEM. Une clé privée est refusée (ENG-10), de
 * même qu'une valeur sans certificat. Absente : aucune extension ne peut être créée (422 EXTENSION_CHAIN_REQUIRED),
 * dans tous les profils ; le démarrage n'est pas refusé (l'API sert le reste).
 */
export function chainePublieeDeLEnvironnement(env: Env): string[] | undefined {
  const v = env['SOUVERAIN_CHAINE_PUBLIEE'];
  if (v === undefined || v.trim() === '') return undefined;
  const pem = v.includes('-----BEGIN') ? v : readFileSync(v, 'utf8');
  lireChainePem([pem]);
  return [pem];
}

/**
 * E-14 §2, DNS-09 : plages publiques du MOA (CIDR, séparées par des virgules) où un A/AAAA de locataire peut pointer
 * (SOUVERAIN_PLAGES_PUBLIQUES). Absentes : tout A/AAAA de locataire est refusé (422), le reste des types est admis.
 * Une plage mal formée refuse le démarrage.
 */
export function plagesPubliquesDeLEnvironnement(env: Env): string[] | undefined {
  const plages = (env['SOUVERAIN_PLAGES_PUBLIQUES'] ?? '')
    .split(',')
    .map((p) => p.trim())
    .filter((p) => p !== '');
  for (const p of plages) {
    const [base, taille, ...reste] = p.split('/');
    const f = isIP(base ?? '');
    if (f === 0 || reste.length > 0 || !/^\d{1,3}$/.test(taille ?? '') || Number(taille) > (f === 4 ? 32 : 128))
      throw new Error(`SOUVERAIN_PLAGES_PUBLIQUES : plage invalide : ${p.slice(0, 64)}`);
  }
  return plages.length > 0 ? plages : undefined;
}

const exiger = (env: Env, nom: string): string => {
  const v = env[nom];
  if (v === undefined || v === '') throw new Error(`variable d'environnement requise : ${nom}`);
  return v;
};

function cle(env: Env, nom: string, profil: Profil): Buffer {
  const v = env[nom];
  if (v === undefined || v === '') {
    if (profil === 'prod') throw new Error(`variable d'environnement requise : ${nom}`);
    return randomBytes(32);
  }
  const b = Buffer.from(v, 'base64');
  if (b.length < 32) throw new Error(`${nom} : 32 octets au moins`);
  return b;
}

/**
 * Confort de développement (docs/securite/verrouillage.md) : organisation, utilisateur propriétaire et jeton de
 * démonstration. Refusé hors du profil dev ; le jeton est affiché une seule fois sur la console.
 */
export async function semerDemonstration(
  profil: Profil,
  urlApp: string,
): Promise<{ organisationId: string; jeton: string }> {
  if (profil !== 'dev') throw new Error('données de démonstration refusées hors du profil dev');
  const pool = creerPool(urlApp, { max: 2 });
  try {
    return await transaction(pool, async (c) => {
      const x = { auteur: 'apercu:demonstration', correlation: randomBytes(16).toString('hex') };
      const ident = `demo-${randomBytes(3).toString('hex')}`;
      const organisationId = await creerOrganisation(c, x, ident, 'Organisation de démonstration');
      const u = await c.query<{ id: string }>(
        "INSERT INTO utilisateurs (sujet_oidc, realm) VALUES ($1, 'locataires') RETURNING id",
        [`apercu-${ident}`],
      );
      const utilisateurId = u.rows[0]?.id ?? '';
      await enregistrerEvenement(c, {
        agregatType: 'utilisateur',
        agregatId: utilisateurId,
        version: 1,
        type: 'utilisateur.cree',
        donnees: {},
        correlation: x.correlation,
      });
      await c.query(
        "INSERT INTO appartenances (utilisateur_id, organisation_id, role) VALUES ($1, $2, 'proprietaire')",
        [utilisateurId, organisationId],
      );
      const { jeton } = await creerJeton(c, x, {
        organisationId,
        creePar: utilisateurId,
        nom: 'apercu local',
        portees: PORTEES,
        dureeJours: 1,
      });
      return { organisationId, jeton };
    });
  } finally {
    await pool.end();
  }
}

/** Client OIDC unique du panneau et audience de l'API (realm plateforme, infra/identite/realms/plateforme.json). */
export const CLIENT_PANNEAU = 'souverain-panneau';
export const AUDIENCE_API = 'souverain-api';
/** Client OIDC unique du portail des clients (realm locataires, infra/identite/realms/locataires.json). */
export const CLIENT_PORTAIL = 'souverain-portail';

/**
 * E-31 et ADM-05 : vérification des jetons Keycloak et connexion du panneau, depuis l'environnement. Sans
 * émetteur, aucune route de plateforme n'est ouverte (le profil prod refuse alors de démarrer).
 */
export function configurationIdentite(env: Env): Pick<ConfigApi, 'oidc' | 'connexion' | 'connexionLocataires'> {
  const issuer = env['SOUVERAIN_OIDC_EMETTEUR'];
  if (issuer === undefined || issuer === '') return {};
  const acr = (env['SOUVERAIN_OIDC_ACR'] ?? '').split(',').filter((a) => a !== '');
  const cles = env['SOUVERAIN_OIDC_CLES'];
  // D32 : realm « locataires » (portail des clients), seulement si son émetteur ET l'origine du portail sont déclarés ensemble.
  const issuerClients = env['SOUVERAIN_OIDC_EMETTEUR_LOCATAIRES'] ?? '';
  const originePortail = env['SOUVERAIN_PORTAIL_ORIGINE'] ?? '';
  if ((issuerClients === '') !== (originePortail === ''))
    throw new Error('SOUVERAIN_OIDC_EMETTEUR_LOCATAIRES et SOUVERAIN_PORTAIL_ORIGINE vont ensemble (ou aucune)');
  if (originePortail !== '' && !/^https?:\/\/[^/\s]+$/.test(originePortail))
    throw new Error('SOUVERAIN_PORTAIL_ORIGINE : origine sans chemin');
  const clesClients = env['SOUVERAIN_OIDC_CLES_LOCATAIRES'];
  const oidc = new VerificateurOidc([
    {
      issuer,
      realm: 'plateforme',
      audience: AUDIENCE_API,
      clients: [CLIENT_PANNEAU],
      ...(acr.length > 0 ? { acr } : {}),
      ...(cles !== undefined && cles !== '' ? { jwks: cles } : {}),
    },
    ...(issuerClients !== ''
      ? [
          {
            issuer: issuerClients,
            realm: 'locataires' as const,
            audience: AUDIENCE_API,
            clients: [CLIENT_PORTAIL],
            ...(clesClients !== undefined && clesClients !== '' ? { jwks: clesClients } : {}),
          },
        ]
      : []),
  ]);
  const jetonClients = env['SOUVERAIN_OIDC_JETON_LOCATAIRES'];
  const connexionLocataires =
    issuerClients === ''
      ? {}
      : {
          connexionLocataires: {
            issuer: issuerClients,
            client: CLIENT_PORTAIL,
            redirection: `${originePortail}/api/v1/connexion/retour`,
            origine: originePortail,
            ...(jetonClients !== undefined && jetonClients !== '' ? { jetonUrl: jetonClients } : {}),
          },
        };
  const origine = env['SOUVERAIN_PANNEAU_ORIGINE'];
  if (origine === undefined || origine === '') return { oidc, ...connexionLocataires };
  if (!/^https?:\/\/[^/\s]+$/.test(origine)) throw new Error('SOUVERAIN_PANNEAU_ORIGINE : origine sans chemin');
  const jeton = env['SOUVERAIN_OIDC_JETON'];
  return {
    oidc,
    ...connexionLocataires,
    connexion: {
      issuer,
      client: CLIENT_PANNEAU,
      redirection: `${origine}/api/v1/connexion/retour`,
      origine,
      ...(jeton !== undefined && jeton !== '' ? { jetonUrl: jeton } : {}),
    },
  };
}

/** Exécutants des tâches 202 servies par ce plan de contrôle (ADM-08, API-06). */
export const EXECUTANTS: Readonly<Record<string, Executant>> = {
  ...executantsOrganisation,
  'crochet.essai': executantEssaiCrochet,
};

/**
 * API-04 : exécutant des tâches en file — toutes les `intervalleMs`, il vide la file (au plus `parTour` tâches).
 * Plusieurs instances coexistent sans doublon (FOR UPDATE SKIP LOCKED). Renvoie la fonction d'arrêt.
 */
export function demarrerExecutant(
  pool: Parameters<typeof executerSuivante>[0],
  executants: Readonly<Record<string, Executant>>,
  alerter: (e: unknown) => void,
  intervalleMs = 500,
  parTour = 50,
): () => Promise<void> {
  let enCours: Promise<void> = Promise.resolve();
  let arrete = false;
  const tour = async (): Promise<void> => {
    // APP-01 : les tâches laissées EN_COURS par un processus mort (bail perdu) reprennent ici, au démarrage et à
    // chaque tour : reprise à l'étape idempotente, ou compensation. Aucun reliquat orphelin.
    if (!arrete) await reprendreOrphelines(pool, executants);
    for (let i = 0; i < parTour && !arrete; i++) {
      if ((await executerSuivante(pool, executants)) === undefined) return;
    }
  };
  const minuterie = setInterval(() => {
    enCours = enCours.then(tour).catch(alerter);
  }, intervalleMs);
  minuterie.unref();
  return async () => {
    arrete = true;
    clearInterval(minuterie);
    await enCours;
  };
}

/**
 * Modèle M3 et API-06 : publieur des événements (au moins une fois, ordre par agrégat) — chaque événement est
 * planifié pour les crochets de son organisation et diffusé en temps réel (ADM-10) ; puis les livraisons dues
 * des crochets partent. Plusieurs instances coexistent (SKIP LOCKED, baux). Renvoie la fonction d'arrêt.
 */
export function demarrerPublieur(
  pool: Parameters<typeof publier>[0],
  valkey: ClientValkey | undefined,
  espace: string,
  crochets: ConfigCrochets,
  alerter: (e: unknown) => void,
  intervalleMs = 500,
): () => Promise<void> {
  let enCours: Promise<void> = Promise.resolve();
  let arrete = false;
  const tour = async (): Promise<void> => {
    while (!arrete) {
      const n = await publier(pool, async (e) => {
        await planifierLivraisons(pool, e);
        if (valkey !== undefined) await diffuser(valkey, e, espace);
      });
      if (n === 0) break;
    }
    if (!arrete) await livrerCrochets(pool, crochets);
  };
  const minuterie = setInterval(() => {
    enCours = enCours.then(tour).catch(alerter);
  }, intervalleMs);
  minuterie.unref();
  return async () => {
    arrete = true;
    clearInterval(minuterie);
    await enCours;
  };
}

/** SEC-07 : adresse des astreintes ; obligatoire en production (l'emploi du secours doit alerter quelqu'un). */
export function adresseAstreintes(env: Env, profil: Profil): string | undefined {
  const url = env['SOUVERAIN_ALERTES_URL'];
  if (url !== undefined && url !== '') return url;
  if (profil === 'prod')
    throw new Error('profil prod refusé : SOUVERAIN_ALERTES_URL requise (alerte d’emploi du secours, SEC-07)');
  return undefined;
}

/** ADM-06 : collecte des connexions de Keycloak (client de service en lecture seule) ; obligatoire en prod. */
export function configurationCollecte(env: Env, profil: Profil): ConfigCollecte | undefined {
  const issuer = env['SOUVERAIN_OIDC_EMETTEUR'];
  const secret = env['SOUVERAIN_IDP_COLLECTEUR_SECRET'];
  if (issuer === undefined || issuer === '' || secret === undefined || secret === '') {
    if (profil === 'prod')
      throw new Error('profil prod refusé : SOUVERAIN_IDP_COLLECTEUR_SECRET requis (journal des connexions, ADM-06)');
    return undefined;
  }
  const m = /^(https?:\/\/[^/]+)\/realms\/([a-z0-9-]+)$/.exec(issuer);
  if (!m?.[1] || !m[2]) throw new Error('SOUVERAIN_OIDC_EMETTEUR invalide');
  const interne = env['SOUVERAIN_IDP_INTERNE'];
  return {
    base: interne !== undefined && interne !== '' ? interne : m[1],
    realm: m[2],
    client: 'souverain-collecteur-audit',
    secret,
  };
}

/**
 * DNS-15 : relève les séries de toutes les zones à chaque période et alerte, zone par zone, quand la divergence
 * dure plus de 5 minutes ; une panne du relevé (primaire injoignable) est elle aussi alertée. Un seul relevé à
 * la fois. Rend la fonction d'arrêt.
 */
export function demarrerSurveillanceSeries(
  porte: PorteDns,
  alerter: (message: string, champs: Record<string, unknown>) => void,
  intervalleMs = 30_000,
  horloge: () => Date = () => new Date(),
): () => void {
  const suivis = new Map<string, SuiviSeries>();
  let enCours = false;
  const minuterie = setInterval(() => {
    if (enCours) return;
    enCours = true;
    void surveillerSeries(porte, suivis, horloge())
      .then(
        (alertes) => {
          for (const a of alertes)
            alerter('numéros de série divergents depuis plus de 5 min (DNS-15)', {
              zone: a.zone,
              enRetard: a.enRetard,
            });
        },
        (e: unknown) => {
          alerter('surveillance des numéros de série en échec (DNS-15)', { nom: e instanceof Error ? e.name : '' });
        },
      )
      .finally(() => {
        enCours = false;
      });
  }, intervalleMs);
  minuterie.unref();
  return () => {
    clearInterval(minuterie);
  };
}

/** Intervalles des tâches de fond (réglables pour les essais). */
export interface Intervalles {
  readonly surveillanceMs: number;
  readonly alertesMs: number;
  /** DNS-15 : relevé des numéros de série (30 s par défaut). */
  readonly seriesMs?: number;
  /** SEC-10, PKI-07 : tour du planificateur des passerelles (30 s par défaut). */
  readonly passerellesMs?: number;
  /** PKI-05 : surveillance des échéances de certificats (1 h par défaut ; les seuils sont en jours). */
  readonly echeancesMs?: number;
  /** EXP-06 : vérification du journal des changements (60 s par défaut). */
  readonly changementsMs?: number;
}

export async function demarrer(
  env: Env,
  intervalles: Intervalles = { surveillanceMs: 60_000, alertesMs: 5_000 },
  /** Dossier du compte de service du pod (ca.crt, token) ; l'emplacement standard par défaut, un essai en désigne un autre. */
  dossierServiceAccount?: string,
): Promise<{ fermer: () => Promise<void>; adresse: string }> {
  const brut = env['SOUVERAIN_PROFIL'] ?? 'prod';
  if (brut !== 'dev' && brut !== 'prod') throw new Error('SOUVERAIN_PROFIL : dev ou prod');
  const profil: Profil = brut;
  // T3-03 : lue (et refusée si incomplète) avant de démarrer quoi que ce soit.
  const sauvegardesConfig = sauvegardesDeLEnvironnement(env);
  // T3-01 : garde de maintenance des nœuds, lue (et refusée si incomplète) avant de démarrer quoi que ce soit.
  const gardeMaintenance = maintenanceDeLEnvironnement(env);
  // T3-10 : suivi de la remédiation (refuse une variable d'exécutants réels : aucun n'est livré).
  const remediation = remediationDeLEnvironnement(env);
  // T3-06 : export des mesures d'autonomie, lu (et refusé si invalide) avant de démarrer quoi que ce soit.
  const autonomie = autonomieDeLEnvironnement(env);
  // T3-12 (AUT-15) et T3-09 (CLU-22) : gardes facultatives, lues (et refusées si invalides) avant de démarrer quoi que ce soit.
  const horlogeConfig = horlogeDeLEnvironnement(env);
  const gardeQuorum = quorumGardeActive(env);
  const proprietaire = creerPool(exiger(env, 'SOUVERAIN_PG_MIGRATION'), { max: 1 });
  try {
    await migrer(proprietaire, fileURLToPath(new URL('../migrations', import.meta.url)));
  } finally {
    await proprietaire.end();
  }
  const urlApp = exiger(env, 'SOUVERAIN_PG_APP');
  const urlAlertes = adresseAstreintes(env, profil);
  const collecte = configurationCollecte(env, profil);
  const dossier = dossierAncre(env, profil === 'prod');
  const pool = creerPool(urlApp, {
    journal: (e) => {
      process.stderr.write(`base : ${e.name}\n`);
    },
  });
  // AUT-15 : la garde repart du plancher persisté (une horloge murale revenue en arrière au redémarrage est INCERTAINE).
  const gardeHorloge =
    horlogeConfig === undefined
      ? undefined
      : new GardeHorloge({
          murale: () => new Date(),
          monotone: () => performance.now(),
          plancher: await chargerPlancher(pool, horlogeConfig.noeud),
        });
  const urlValkey = env['SOUVERAIN_VALKEY'];
  const valkey = urlValkey === undefined ? undefined : new Redis(urlValkey, { maxRetriesPerRequest: 1 });
  const abonne = urlValkey === undefined ? undefined : new Redis(urlValkey);
  // Back-office de maintenance : anneau du journal local (diagnostic), versions déployées, redémarrage (liste blanche).
  const journalRecent = new JournalRecent();
  const versionsDeployees = versionsDeLEnvironnement(env);
  const redemarrage = redemarrageDeLEnvironnement(env);
  definirReglagesMaintenance({
    journalRecent,
    ...(versionsDeployees !== undefined ? { versions: versionsDeployees } : {}),
    ...(redemarrage !== undefined ? { redemarrage } : {}),
  });
  const local = (niveau: string, message: string, champs?: Record<string, unknown>): void => {
    process.stderr.write(`${JSON.stringify({ niveau, message, ...champs })}\n`);
    journalRecent.ajouter(niveau, message, champs);
  };
  const astreintesBrutes =
    urlAlertes === undefined
      ? undefined
      : alerteurHttp(urlAlertes, {
          echec: (m) => {
            local('erreur', 'alerte non remise aux astreintes', { alerte: m });
          },
        });
  // Fenêtre de maintenance en cours qui suspend les alertes : le niveau « alerte » n'est pas envoyé aux astreintes (il reste
  // dans le journal local) ; le niveau « erreur » passe toujours.
  const astreintes =
    astreintesBrutes === undefined
      ? undefined
      : {
          ...astreintesBrutes,
          envoyer: filtreAlertesMaintenance(pool, astreintesBrutes.envoyer, {
            retenue: (m) => {
              local('info', 'alerte retenue : fenêtre de maintenance en cours', { alerte: m });
            },
          }),
        };
  const proxy = env['SOUVERAIN_PROXY_SORTIE'];
  const [hoteProxy, portProxy] = proxy?.split(':') ?? [];
  const alerter = (niveau: 'alerte' | 'erreur', message: string, champs: Record<string, unknown>): void => {
    local(niveau, message, champs);
    astreintes?.envoyer(niveau, message, champs);
  };
  const sauvegardes = sauvegardesConfig?.creer(pool, alerter);
  if (sauvegardes === undefined)
    local('alerte', 'sauvegardes non configurées (SOUVERAIN_SAUVEGARDES_* absentes) : aucune sauvegarde (BAK-01)');
  if (gardeMaintenance === undefined)
    local(
      'alerte',
      'maintenance des nœuds non configurée (SOUVERAIN_MAINTENANCE_* absentes) : vidange et retrait refusés (CLU-05)',
    );
  const grappe = grappeDeLEnvironnement(env, dossierServiceAccount);
  const clesConfiguration = clesConfigurationDeLEnvironnement(env, profil);
  const moteur = moteurDeLEnvironnement(env, profil, pool, dossierServiceAccount, sauvegardes);
  // APP-03, APP-05, APP-06 : dépôt de code et de base (SOUVERAIN_DEPOT_*) ; absent, les routes /depots-sources répondent 501.
  const depotsSources = depotsSourcesDeLEnvironnement(env, pool, moteur, dossierServiceAccount);
  // T2-08 : routes de médias (stockage Garage, clamd) ; absentes, elles répondent 503 ; la purge démarre avec le serveur.
  const medias = mediasDeLEnvironnement(env, pool);
  // ADM-09 : lue (et refusée si incomplète en prod) avant de démarrer quoi que ce soit.
  const consommation = consommationDeLEnvironnement(env, profil, pool, dossierServiceAccount);
  const chainePubliee = chainePublieeDeLEnvironnement(env);
  const plagesPubliquesMoa = plagesPubliquesDeLEnvironnement(env);
  // T5-02 : identité des visiteurs (console « mon compte souverain ») ; absente, /compte-souverain répond 404.
  const visiteurs = visiteursDeLEnvironnement(env, profil);
  const installeursDir = installeursDeLEnvironnement(env);
  const config: ConfigApi = {
    profil,
    pool,
    ...(installeursDir !== undefined ? { installeursDir } : {}),
    ...(grappe !== undefined ? { grappe } : {}),
    ...(moteur !== undefined ? { moteur } : {}),
    ...(depotsSources !== undefined ? { depotsSources } : {}),
    ...(medias !== undefined ? { medias } : {}),
    ...(sauvegardes !== undefined ? { sauvegardes } : {}),
    ...(clesConfiguration !== undefined ? { clesConfiguration } : {}),
    ...(chainePubliee !== undefined ? { chainePubliee } : {}),
    ...(plagesPubliquesMoa !== undefined ? { plagesPubliquesMoa } : {}),
    ...(visiteurs !== undefined ? { visiteurs } : {}),
    ...(gardeHorloge !== undefined ? { gardeHorloge } : {}),
    ...(gardeQuorum ? { etatQuorum: () => lireEtatQuorum(pool) } : {}),
    ...configurationIdentite(env),
    ...(valkey !== undefined && abonne !== undefined ? { valkey, abonneValkey: abonne } : {}),
    curseurs: { courante: { id: 'k1', cle: cle(env, 'SOUVERAIN_CLE_CURSEURS', profil) } },
    crochets: {
      cleMaitresse: cle(env, 'SOUVERAIN_CLE_CROCHETS', profil),
      journal: pool,
      politique: politiqueSortie(
        (env['SOUVERAIN_PLAGES_INTERNES'] ?? '').split(',').filter((p) => p !== ''),
        hoteProxy !== undefined && portProxy !== undefined
          ? { proxy: { hote: hoteProxy, port: Number(portProxy) } }
          : {},
      ),
    },
    journal: (niveau, message, champs) => {
      local(niveau, message, champs);
      astreintes?.envoyer(niveau, message, champs);
    },
  };
  const serveur = await creerServeur(config);
  const [hote = '127.0.0.1', port = '8080'] = (env['SOUVERAIN_ECOUTE'] ?? '127.0.0.1:8080').split(':');
  await serveur.app.listen(Number(port), hote);
  if (env['SOUVERAIN_APERCU_DEMO'] === 'oui') {
    const d = await semerDemonstration(profil, urlApp);
    process.stdout.write(
      `\nDémonstration : organisation ${d.organisationId}\nJeton d'API (montré une seule fois, valable 24 h) :\n${d.jeton}\n\n`,
    );
  }
  // E-22 : purge horaire des réponses d'idempotence de plus de 24 h (l'expiration est aussi appliquée à la lecture).
  const purge = setInterval(() => {
    void purgerIdempotence(pool).catch((e: unknown) => {
      config.journal?.('alerte', 'purge d’idempotence en échec', { nom: e instanceof Error ? e.name : '' });
    });
  }, 3_600_000);
  purge.unref();
  // ADM-06 : scellement du journal d'audit toutes les 5 s (scelleur unique, verrou consultatif en base).
  const scellement = setInterval(() => {
    void sceller(pool).catch((e: unknown) => {
      config.journal?.('alerte', 'scellement du journal d’audit en échec', { nom: e instanceof Error ? e.name : '' });
    });
  }, 5000);
  scellement.unref();
  // INV-02 : recontrôle quotidien des extensions existantes contre l'instantané de la racine publique.
  const recontrole = setInterval(() => {
    void recontrolerExtensions(pool, undefined, (nom) => {
      config.journal?.('alerte', 'extension en collision avec la racine publique', { extension: nom });
    }).catch(() => undefined);
  }, 86_400_000);
  recontrole.unref();
  // PKI-05 : la chaîne publiée alimente l'inventaire ; chaque certificat sous son seuil (10 j site, 180 j autorité)
  // est alerté UNE fois (INV-07). Un seul tour à la fois dans l'instance.
  let tourEcheances: Promise<void> | undefined;
  const surveillanceEcheances = (): void => {
    if (tourEcheances !== undefined) return;
    tourEcheances = (async () => {
      if (chainePubliee !== undefined)
        await transaction(pool, (c) => inscrireCertificats(c, lireChainePem(chainePubliee)));
      await surveillerEcheances(
        pool,
        gardeHorloge?.evaluer().tard ?? (config.horloge ?? (() => new Date()))(),
        (niveau, message, champs) => {
          config.journal?.(niveau, message, champs);
        },
      );
    })()
      .catch((e: unknown) => {
        config.journal?.('alerte', 'surveillance des échéances de certificats en échec (PKI-05)', {
          nom: e instanceof Error ? e.name : '',
        });
      })
      .finally(() => {
        tourEcheances = undefined;
      });
  };
  const echeances = setInterval(surveillanceEcheances, intervalles.echeancesMs ?? 3_600_000);
  echeances.unref();
  surveillanceEcheances();
  // ADM-06 : ancre hors site, comparaison base ↔ ancre et chaîne, chaque minute ; écart ou panne → alerte.
  const entrepot = dossier === undefined ? undefined : entrepotDossier(dossier);
  const ancrage = setInterval(() => {
    if (entrepot === undefined) return;
    void surveillerAudit(pool, entrepot, (m, champs) => {
      config.journal?.('alerte', m, champs);
    });
  }, intervalles.surveillanceMs);
  ancrage.unref();
  // EXP-06 : le journal chaîné des changements est revérifié (chaîne, contenu, ancre) ; toute rupture est alertée.
  let tourChangements = false;
  const verifChangements = setInterval(() => {
    if (tourChangements) return;
    tourChangements = true;
    void surveillerJournalChangements(pool, (m, champs) => {
      config.journal?.('alerte', m, champs);
    }).finally(() => {
      tourChangements = false;
    });
  }, intervalles.changementsMs ?? 60_000);
  verifChangements.unref();
  const collecteConnexions = setInterval(() => {
    if (collecte === undefined) return;
    void collecterConnexions(pool, collecte).catch((e: unknown) => {
      config.journal?.('alerte', 'journal des connexions : collecte en échec', {
        nom: e instanceof Error ? e.name : '',
      });
    });
  }, 30_000);
  collecteConnexions.unref();
  // CLU-07, CLU-08 : réconciliation des nœuds toutes les 10 s (injoignable, quarantaine, admission).
  const nodes = setInterval(() => {
    if (grappe === undefined) return;
    void reconcilierNoeuds(pool, grappe).then(
      (r) => {
        if (r.inventairesPerimes.length > 0)
          config.journal?.('alerte', 'inventaire des nœuds périmé (CLU-07)', { noeuds: r.inventairesPerimes });
        if (r.quarantainesSansVidange.length > 0)
          config.journal?.('alerte', `quarantaine d'un nœud en service : ${MESSAGE_SANS_VIDANGE} (CLU-05)`, {
            noeuds: r.quarantainesSansVidange,
          });
      },
      (e: unknown) => {
        config.journal?.('alerte', 'réconciliation des nœuds en échec', { nom: e instanceof Error ? e.name : '' });
      },
    );
  }, SIGNAL_S * 1000);
  nodes.unref();
  // DNS-15 : numéros de série du primaire et des secondaires relevés toutes les 30 s ; alerte au-delà de 5 min.
  const dns = dnsDeLEnvironnement(env, profil);
  const arreterSeries =
    dns === undefined
      ? (): void => undefined
      : demarrerSurveillanceSeries(
          dns,
          (m, champs) => config.journal?.('alerte', m, champs),
          intervalles.seriesMs ?? 30_000,
        );
  // T2-02 : réconciliation registre → PowerDNS toutes les 30 s ; toute anomalie part en alerte.
  const zonesDns = zonesDnsDeLEnvironnement(env, profil);
  // DNS-15 : les noms servis par une application viennent du registre du moteur (routes actives) ; l'ensemble lu à
  // chaque tour de réconciliation est rafraîchi ici toutes les 15 s (rien de figé au démarrage).
  const rafraichirHeberges = (): void => {
    if (zonesDns === undefined) return;
    void nomsHebergesParApplication(pool).then(
      (noms) => {
        const cible = zonesDns.heberges as Set<string>;
        for (const n of cible) if (!noms.has(n)) cible.delete(n);
        for (const n of noms) cible.add(n);
      },
      (e: unknown) => {
        config.journal?.('alerte', 'noms hébergés : lecture en échec', { nom: e instanceof Error ? e.name : '' });
      },
    );
  };
  rafraichirHeberges();
  const hebergesMinuterie = setInterval(rafraichirHeberges, 15_000);
  hebergesMinuterie.unref();
  const arreterDns =
    dns === undefined || zonesDns === undefined
      ? (): Promise<void> => Promise.resolve()
      : demarrerReconciliationDns(pool, dns, zonesDns, (m, champs) => config.journal?.('alerte', m, champs));
  // SEC-10, PKI-07 : le planificateur des passerelles relit le registre toutes les 30 s ; un changement du registre
  // (route, site désactivé, dérogation) ou l'échéance J+14 régénère et applique la configuration, sans action humaine.
  const arreterPasserelles = demarrerPasserelles(
    env,
    profil,
    pool,
    (m, champs) => config.journal?.('alerte', m, champs),
    intervalles.passerellesMs ?? 30_000,
  );
  const executants = {
    ...(grappe === undefined
      ? EXECUTANTS
      : { ...EXECUTANTS, ...executantsNoeuds(gardeMaintenance, (m, champs) => config.journal?.('alerte', m, champs)) }),
    ...(moteur === undefined ? {} : executantsApplications(moteur)),
  };
  const arreterExecutant = demarrerExecutant(pool, executants, (e: unknown) => {
    config.journal?.('alerte', 'exécutant des tâches en échec', { nom: e instanceof Error ? e.name : '' });
  });
  // ADM-08 : les instances suivent le registre des suspensions (arrêt sans suppression, remise en service).
  const alerterFond: Parameters<typeof demarrerSuspensions>[1] = (m, champs) => config.journal?.('alerte', m, champs);
  const arreterSuspensions =
    moteur === undefined ? (): Promise<void> => Promise.resolve() : demarrerSuspensions(moteur, alerterFond);
  // ADM-09 : collecte de la consommation (mémoire, processeur, stockage, trafic), un tour à la fois.
  const arreterConsommation =
    consommation === undefined
      ? (): Promise<void> => Promise.resolve()
      : // P0-1 : la période vient du réglage `consommation.intervalle_s` (la variable d'environnement en est le défaut).
        demarrerConsommationReglable(consommation, alerterFond, async () => {
          return (await serviceReglages(pool).lireEntier('consommation.intervalle_s')) * 1000;
        });
  serviceReglages(pool).definirDefauts({ 'consommation.intervalle_s': (consommation?.intervalleMs ?? 300_000) / 1000 });
  // BAK-01, BAK-04, BAK-07 : sauvegardes automatiques, vérification d'intégrité, rétention et alertes, un tour à la fois.
  const arreterSauvegardes =
    sauvegardes === undefined || sauvegardesConfig === undefined
      ? (): Promise<void> => Promise.resolve()
      : demarrerSauvegardes(sauvegardes, sauvegardesConfig.intervalleMs);
  // BAK-06 : exercices de restauration (échantillon hebdomadaire, classes mensuelles) et alerte de l'astreinte si un
  // exercice échoue, est interrompu ou manque ; un tour à la fois, arrêté avec le reste.
  const arreterExercices =
    sauvegardes === undefined || sauvegardesConfig === undefined
      ? (): Promise<void> => Promise.resolve()
      : demarrerExercices(sauvegardesConfig.creerExercices(sauvegardes), sauvegardesConfig.exercicesIntervalleMs);
  // T3-10 (AUT-08, AUT-09) : suivi des pannes de remédiation. Aucune action exécutée (aucun exécutant réel livré, ENG-07) :
  // une ressource qui reste en panne est alertée à l'astreinte, une fois ; le réarmement du disjoncteur reste manuel.
  const arreterRemediation = demarrerMinuterieBornee(
    async () => {
      await tourSuiviRemediation(pool, (niveau, message, champs) => {
        alerter(niveau === 'critique' ? 'erreur' : 'alerte', message, champs);
      });
    },
    remediation.intervalleMs,
    (e: unknown) => {
      config.journal?.('alerte', 'suivi de la remédiation en échec', { nom: e instanceof Error ? e.name : '' });
    },
  );
  // T3-07 (INF-10, AUT-06) : boucle de délestage ; démarrée seulement si l'adresse de Prometheus ET la configuration de la base
  // (seuils, hystérésis, délai, ordre) sont valides ; sinon le motif est écrit au journal et rien ne tourne.
  const delestage = delestageDeLEnvironnement(env);
  let arreterDelestage: () => Promise<void> = () => Promise.resolve();
  if (delestage.config === undefined)
    config.journal?.('alerte', delestage.refus ?? 'délestage non configuré', { exigence: 'INF-10' });
  else
    arreterDelestage = await demarrerDelestage(pool, {
      lireCharge: lireChargePrometheus(delestage.config.urlPrometheus),
      intervalleMs: delestage.config.intervalleMs,
      journal: (niveau, message, champs) => config.journal?.(niveau, message, champs),
    });
  // AUT-15 (T3-12) : tour de la garde d'horloge (source de temps, événements au journal d'audit, plancher persisté), un tour à la fois.
  const arreterHorloge =
    gardeHorloge === undefined || horlogeConfig === undefined
      ? (): Promise<void> => Promise.resolve()
      : demarrerMinuterieBornee(
          async () => {
            await tourHorloge(
              pool,
              gardeHorloge,
              horlogeConfig.noeud,
              horlogeConfig.lireSource,
              (niveau, message, champs) => {
                alerter(niveau === 'critique' ? 'erreur' : 'alerte', message, champs);
              },
            );
          },
          horlogeConfig.intervalleMs,
          (e: unknown) => {
            config.journal?.('alerte', 'tour de la garde d’horloge en échec (AUT-15)', {
              nom: e instanceof Error ? e.name : '',
            });
          },
        );
  // OBS-11 (T3-06) : le journal d'audit est exporté périodiquement vers le fichier du collecteur de fichiers texte.
  const arreterAutonomie =
    autonomie === undefined
      ? (): Promise<void> => Promise.resolve()
      : demarrerMinuterieBornee(
          () => ecrireMesuresAudit(pool, autonomie.chemin),
          autonomie.intervalleMs,
          (e: unknown) => {
            config.journal?.('alerte', 'export des mesures d’autonomie en échec (OBS-11)', {
              nom: e instanceof Error ? e.name : '',
            });
          },
        );
  const arreterPublieur = demarrerPublieur(
    pool,
    valkey,
    'souverain',
    config.crochets,
    (e: unknown) => {
      config.journal?.('alerte', 'publication des événements en échec', { nom: e instanceof Error ? e.name : '' });
    },
    500,
  );
  // SEC-07 : alertes du secours remises aux astreintes par un consommateur séparé (file jamais bloquée).
  let tourAlertes = false;
  const alertesSecours = setInterval(() => {
    // Un seul tour à la fois dans l'instance (un tour peut durer plus que l'intervalle).
    if (urlAlertes === undefined || tourAlertes) return;
    tourAlertes = true;
    void remettreAlertesSecours(pool, urlAlertes)
      .catch((e: unknown) => {
        local('erreur', 'alerte du secours non remise aux astreintes (nouvel essai)', {
          nom: e instanceof Error ? e.name : '',
        });
      })
      .finally(() => {
        tourAlertes = false;
      });
  }, intervalles.alertesMs);
  alertesSecours.unref();
  return {
    // Adresse réelle (port effectif si SOUVERAIN_ECOUTE demande le port 0).
    adresse: await serveur.app.getUrl(),
    fermer: async () => {
      clearInterval(purge);
      clearInterval(nodes);
      clearInterval(hebergesMinuterie);
      arreterSeries();
      clearInterval(scellement);
      clearInterval(recontrole);
      clearInterval(echeances);
      await tourEcheances;
      clearInterval(ancrage);
      clearInterval(verifChangements);
      clearInterval(alertesSecours);
      clearInterval(collecteConnexions);
      await arreterExecutant();
      await arreterSuspensions();
      await arreterConsommation();
      await arreterExercices();
      await arreterRemediation();
      await arreterDelestage();
      await arreterAutonomie();
      await arreterHorloge();
      await arreterSauvegardes();
      await arreterPublieur();
      await arreterDns();
      await arreterPasserelles();
      await serveur.fermer();
      valkey?.disconnect();
      abonne?.disconnect();
      await pool.end();
    },
  };
}

if (process.argv[1] !== undefined && fileURLToPath(import.meta.url) === process.argv[1]) {
  demarrer(process.env).then(
    (s) => {
      process.stdout.write(`API du plan de contrôle : ${s.adresse}/api/v1\n`);
      const arret = (): void => {
        void s.fermer().then(() => process.exit(0));
      };
      process.on('SIGINT', arret);
      process.on('SIGTERM', arret);
    },
    (e: unknown) => {
      process.stderr.write(`démarrage refusé : ${e instanceof Error ? e.message : String(e)}\n`);
      process.exit(1);
    },
  );
}
