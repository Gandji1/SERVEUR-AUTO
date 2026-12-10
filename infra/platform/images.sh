# Fonctions communes aux installateurs de plateforme de la simulation (CloudNativePG, MariaDB) : une seule
# façon d'importer une image figée dans les nœuds k3d. À sourcer après avoir défini NOM et noeuds().
# Empreinte d'une image de versions.lock, par le nom de sa section.
empreinte() {
  awk -v s="[$1]" '$0 == s { d = 1; next } d && /^\[/ { exit } d && /^empreinte = sha256:/ { print $3; exit }' versions.lock
}

# Tire l'image par empreinte (versions.lock), l'étiquette comme le manifeste la nomme, l'importe dans chaque
# nœud, et vérifie qu'elle y est résolvable SOUS LES DEUX FORMES que les manifestes emploient : l'étiquette
# (le manifeste amont de l'opérateur désigne ainsi son image) et l'empreinte (le « Cluster » du plan de
# contrôle désigne ainsi la sienne, SEC-11).
#
# Deux pièges, tous deux constatés sur un nœud vierge par la vérification indépendante du 2026-12-02 :
#  - « docker save » par la SEULE empreinte produit une archive sans étiquette (RepoTags nul) ; « ctr import »
#    l'enregistre alors sous un nom inventé (« import-<date>@sha256:… ») et le nœud reste sans image utile.
#    L'archive porte donc les deux références ;
#  - sans « --digests », aucun enregistrement ne porte l'empreinte, et le nœud, qui n'atteint aucun registre,
#    tente un téléchargement et reste en ErrImagePull.
# Les deux noms ne sont posés qu'à partir de l'enregistrement qui porte EXACTEMENT l'empreinte attendue : si
# l'import n'a rien produit de tel, le script échoue au lieu de nommer un contenu non contrôlé.
# Arguments : « section=étiquette », section de versions.lock et étiquette employée par les manifestes.
importer() {
  for ref in "$@"; do
    section=${ref%%=*} etiquette=${ref#*=}
    nom=${etiquette%%:*}
    e=$(empreinte "$section")
    [ -n "$e" ] || { echo "empreinte absente de versions.lock : $section" >&2; exit 1; }
    docker pull -q "$nom@$e" >/dev/null
    docker tag "$nom@$e" "$etiquette"
    for n in $(noeuds); do
      if docker exec "$n" crictl inspecti "$etiquette" >/dev/null 2>&1 &&
        docker exec "$n" crictl inspecti "$nom@$e" >/dev/null 2>&1; then
        continue
      fi
      docker save "$etiquette" "$nom@$e" |
        docker exec -i "$n" ctr -n k8s.io images import --digests - >/dev/null 2>&1
      src=$(docker exec "$n" ctr -n k8s.io images ls 2>/dev/null | awk -v e="$e" '$3 == e { print $1; exit }')
      [ -n "$src" ] || { echo "$n : aucune image importée ne porte l'empreinte $e" >&2; exit 1; }
      docker exec "$n" ctr -n k8s.io images tag --force "$src" "$etiquette" >/dev/null
      docker exec "$n" ctr -n k8s.io images tag --force "$src" "$nom@$e" >/dev/null
      docker exec "$n" crictl inspecti "$etiquette" >/dev/null
      docker exec "$n" crictl inspecti "$nom@$e" >/dev/null
    done
  done
}

