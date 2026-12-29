# Installer SouverainNet (une seule fois par appareil)

Pour ouvrir les sites SouverainNet sans rien d'autre à faire ensuite, il faut installer **un petit programme** sur l'appareil.
L'installateur est un seul fichier de quelques Kio ; il télécharge le programme depuis la plateforme du MOA, **vérifie qu'il est
intact avant de l'installer**, puis l'installe. Une fois installé, tous les sites de l'écosystème s'ouvrent sans nouveau message.

1. Prenez le fichier qui correspond à votre système (celui que vous a indiqué la page d'accès) :
   - Linux : `installer-linux-deb.sh` (Debian, Ubuntu) ou `installer-linux-rpm.sh` (Fedora, AlmaLinux, openSUSE)
   - Windows : `installer-windows.ps1`
   - macOS : `installer-macos-arm64.sh` (Mac récent) ou `installer-macos-amd64.sh` (Mac Intel)
2. Lancez-le :
   - Linux et macOS : `sh installer-linux-deb.sh` (ou le fichier macOS). Il demande votre accord, puis les droits d'administration.
   - Windows : clic droit sur le fichier, « Exécuter avec PowerShell », ou
     `powershell -ExecutionPolicy Bypass -File installer-windows.ps1`. Windows affiche sa propre fenêtre de progression.
3. L'installation **n'active rien** : l'activation est un second geste, qui demande votre accord. Désinstaller rétablit l'état
   antérieur de l'appareil.

**Sans réseau** (clé USB, partage du réseau local, QR de repli) : copiez le paquet (`souverain-agent-...`) **à côté** de
l'installateur, puis lancez-le de la même façon. Il vérifie la même somme avant d'installer.

**Si l'installateur refuse** (« SOMME FAUSSE », « installateur non publié ») : n'insistez pas, rien n'a été installé. Reprenez
le fichier depuis la page d'accès de votre plateforme ou demandez-le à votre administrateur.

Les fichiers de ce dossier sont des modèles : tant que le MOA n'y a pas renseigné l'adresse et la somme de son paquet
(`publier.sh`), ils refusent d'agir.
