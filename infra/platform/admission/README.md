# Admission et isolement des locataires (T2-10)

Exigences : APP-11 à APP-15, SEC-11 (E-28). Essai : `tests/grappe/admission.test.ts` (banc k3d, lancé sous
`flock /tmp/grappe.lock`). Ce fichier dit ce qui est PROUVÉ par un essai exécuté, ce qui ne l'est PAS, et ce que le
MOA doit trancher (ENG-11). Rien n'y est simulé.

| Fichier | Rôle |
|---|---|
| `espace-locataire.yaml` | Modèle d'espace d'une application : compte de service, réseau fermé, quota, plage de limites |
| `politique-locataires.yaml` | Politique d'admission (ValidatingAdmissionPolicy, D35) : SEC-11, APP-11, APP-13, APP-14, APP-15 |
| `classe-gvisor.yaml` | RuntimeClass `gvisor` (gestionnaire `runsc`) |
| `exceptions.yaml` | Exceptions des espaces de la plateforme (E-28), aucune pour un locataire |

## APP-12 — réseau fermé : prouvé par des connexions réelles

Le contrôleur de NetworkPolicy de k3s est celui qu'il embarque (kube-router) : l'essai exige ses chaînes
`KUBE-NWPLCY` dans iptables sur chacun des 4 nœuds, sinon les politiques seraient lues sans être appliquées.

Depuis un pod du locataire, l'essai tente de VRAIES connexions TCP (`nc`, dans le pod) :

- vers un hôte hors de la grappe (le rôle d'« Internet » ; les nœuds du banc n'ont pas d'accès Internet, un hôte
  extérieur joignable est ce qui rend la sonde significative), vers un pod d'un autre locataire, vers l'API de la
  grappe (service et nœud) et vers le kubelet d'un nœud : chacune échoue, 3 fois de suite ;
- le même jeu depuis un pod d'un espace TÉMOIN, sans aucune politique : chaque cible aboutit. Un refus ne vient donc
  pas d'une cible morte ;
- cas positifs : le pod de la même application et la résolution de noms (déclarés d'office) aboutissent ; une
  NetworkPolicy additionnelle qui déclare l'hôte extérieur le fait aboutir, lui seul, le reste demeurant fermé ;
  entre deux locataires, la sortie déclarée d'un côté ne suffit pas (refus constaté), l'entrée déclarée de l'autre
  côté la fait aboutir.

Non vérifié : UDP, ICMP, IPv6 (la simulation est en simple pile IPv4) ; vrai accès Internet (les sorties
extérieures passeront par le proxy de sortie SVC-11, lot L5, non déployé) ; le chiffrement `wireguard-native`
du banc de référence (la simulation utilise vxlan, écart Docker listé dans `infra/grappe/config-simulation.mjs`).

## APP-15 — limites : ce que le banc applique réellement

| Limite | Mécanisme | État |
|---|---|---|
| Mémoire | limite de conteneur, plage `LimitRange`, quota d'espace | Prouvé : un pod au-delà de sa limite est `OOMKilled`, le voisin reste intact |
| Processeur | limite de conteneur appliquée par quota CFS | Prouvé APRÈS correction (voir ci-dessous) : consommation mesurée sur le nœud, durée d'un travail fixe du voisin avec et sans saturation à côté |
| Processus | `pod-max-pids=1024` du kubelet (aucun champ de pod ne le porte) | Prouvé : la limite est celle des 4 nœuds et du cgroup du pod ; une bombe de processus l'atteint sans la dépasser, le voisin crée ses processus |
| Débit sortant | annotation `kubernetes.io/egress-bandwidth` (greffon `bandwidth` du réseau de pods), exigée et plafonnée par la politique | Déclaration PROUVÉE (sans annotation, illisible ou au-delà de 100M : refusé). Limitation effective : NON VÉRIFIÉ, essai sauté (constat ci-dessous) |
| Débit entrant | annotation `kubernetes.io/ingress-bandwidth` | NON VÉRIFIÉ : sans effet constaté, donc non exigé |
| Requêtes | limitation au point d'entrée (Caddy, PKI-08) | NON VÉRIFIÉ : aucun point d'entrée sur le banc, rien n'est simulé |
| Disque | quota de volumes (`requests.storage`, 20Gi) et plafond par volume (10Gi) | Posés et lus par l'essai ; aucune limite de disque ÉPHÉMÈRE par pod : NON VÉRIFIÉ |

**Constat — limites de processeur désactivées sur le banc.** Le kubelet démarrait avec `cpuCFSQuota: false` : k3s
« désactive les quotas processeur faute de contrôleur cpu » (message `Disabling CPU quotas due to missing cpu
controller or cpu.cfs_period_us`) alors que le contrôleur est présent et accepte le quota. Un pod limité à 500m
consommait alors presque un cœur entier (964 ms/s mesurés sur un k3s jetable de même version). Correction :
`cpu-cfs-quota=true` explicite dans les configurations de référence `lab/banc/k3s-config.yaml` et
`lab/banc/k3s-agent-config.yaml` (la simulation les dérive). Même mesure après correction : 500 ms/s.

**Constat — limitation de débit inopérante sur le banc.** Le greffon `bandwidth` est bien chaîné au réseau de pods et crée
son dispositif de limitation pour un pod annoté (un `ifb` `bwp…` avec un qdisc `tbf`, constaté sur le nœud). Pourtant, sur
la grappe d'essai, 10 Mo envoyés par un pod sous `egress-bandwidth: 1M` (pod de même nœud ou d'un autre) sont reçus en
moins d'une seconde : soit environ 80 Mbit/s ou plus, au lieu de 1. Sur un k3s jetable de même version (un seul nœud),
un envoi de 3 Mo a, lui, duré 15 s sous 1M contre moins d'une seconde sans annotation ; `ingress-bandwidth: 1M` n'y
avait aucun effet. L'écart entre les deux n'est pas expliqué (le dispositif existe dans les deux cas) : la limitation
est donc NON VÉRIFIÉE, l'essai de mesure est écrit mais SAUTÉ (`it.skip`), et rien n'est simulé. À rejouer sur le
matériel (noyau de production, réseau `wireguard-native`) ; si elle y reste inopérante, la limitation doit venir
d'ailleurs (voir décision 2).

**Changement de configuration du banc.** Les deux arguments du kubelet ci-dessus modifient la configuration de
référence : `simulation.sh creer` recrée donc la grappe d'essai la première fois, et un nœud réel doit les recevoir
au prochain déploiement de `k3s-config.yaml`.

## APP-14 — gVisor : règle prouvée, isolation NON VÉRIFIÉE

- Déclaré : RuntimeClass `gvisor`, gestionnaire `runsc`, planifiée uniquement sur les nœuds étiquetés
  `souverain.internal/gvisor=true`.
- Règle d'admission : un pod portant l'étiquette `souverain.internal/code=non-verifie` sans
  `runtimeClassName: gvisor` est refusé (message APP-14). Essai : refusé sans classe, refusé sous une autre classe
  existante, admis sous `gvisor`, un pod d'une autre sorte n'est pas gêné (admission à blanc du serveur).
- **Non vérifié : à prouver sur le matériel.** `runsc` n'est pas installé sur les nœuds simulés : l'essai ne prouve
  PAS que le code s'exécute isolé. Dispositions matériel : installer `runsc` et `containerd-shim-runsc-v1` sur les
  nœuds de calcul, déclarer le gestionnaire `runsc` dans la configuration de containerd, étiqueter ces nœuds
  `souverain.internal/gvisor=true`, puis rejouer un pod de code non vérifié et constater `dmesg` de gVisor dans le
  pod (noyau « Sentry »), la réussite d'un appel système refusé à l'hôte et le refus de `hostPath`.

## À faire trancher par le MOA (ENG-11)

1. **Processus** : `1024` par pod est une valeur provisoire (choisie sans ADR). La limite est par POD, pas par
   application : une application de 20 pods (quota) peut atteindre 20 × 1024. Valeur et éventuelle limite par
   application (qui exigerait un autre mécanisme) à décider.
2. **Débit** : le débit par application n'est pas garanti à ce jour (voir constat). Plafond de `100M` par pod
   (provisoire, déclaré seulement) ; débit par défaut des modèles. Si le greffon reste inopérant sur le matériel :
   changer le mécanisme (par exemple le gestionnaire de débit d'un autre réseau de pods, ce qui change de composant
   et relève d'ENG-01) ou limiter à la passerelle et au proxy de sortie. Décision à prendre.
3. **Requêtes** : où la limite par application s'applique (Caddy, PKI-08), avec quelle valeur ; à prouver au lot L5.
4. **Disque éphémère** : exiger une limite `ephemeral-storage` par conteneur (non faite : elle exige que le
   kubelet évince sur le disque, ce que le banc désactive volontairement, voir `config-simulation.mjs`).
5. **APP-14** : l'étiquette `souverain.internal/code` est posée par le moteur de déploiement (T2-11). Un pod SANS
   étiquette est aujourd'hui admis sans classe gvisor. Alternative plus sûre : tout pod est « non vérifié » sauf
   preuve (étiquette `verifie` posée par la chaîne de vérification) — elle exige de définir qui atteste « vérifié ».
