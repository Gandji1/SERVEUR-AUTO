# Modèle « Boutique simple »

Modèle de site statique (APP-08) : HTML et CSS écrits à la main, aucune bibliothèque, aucune police, aucun script
tiers, aucune mesure d'audience (APP-18). Les couleurs se changent en tête de `site/style.css` (variables CSS) ; le
contenu se modifie dans les pages HTML et dans `site/catalogue.json`.

Contraintes à respecter (la plateforme les impose : CSP stricte posée par la passerelle) : aucun style ni script en
ligne ; scripts et feuilles de style sont des fichiers du site ; toutes les URL sont relatives ; aucune ressource
n'est chargée depuis un autre domaine. Un fichier caché, un exécutable ou une extension inconnue fait refuser
l'archive. `index.html` est obligatoire ; `404.html` est la page d'erreur.

Déploiement : archive ZIP du dossier `site/` (le contenu à la racine de l'archive), déposée en quarantaine, contrôlée,
analysée par l'antivirus puis publiée (ADR-20). Manifeste d'exemple : `souverain.yaml`.
