# SouverainNet : installateur léger pour Windows. Un seul fichier ; aucune autre dépendance que ce que Windows fournit
# (PowerShell, Get-FileHash, msiexec).
#
#   powershell -ExecutionPolicy Bypass -File installer-windows.ps1 [-Oui] [-HorsLigne FICHIER]
#   (ou : clic droit sur le fichier, « Exécuter avec PowerShell »)
#
# Il télécharge LE paquet MSI de l'agent depuis la plateforme du MOA (adresse incrustée ci-dessous, jamais une autre),
# vérifie son SHA-256 AVANT toute exécution (somme différente : refus net, rien n'est installé), puis l'installe avec
# msiexec, avec sa fenêtre de progression visible (jamais d'installation muette, CLI-19). Il n'installe rien d'autre et
# n'active pas le client (INV-03). Rejouer = même état. Hors ligne : le paquet déjà présent à côté de ce script (clé USB,
# partage local, QR de repli) est vérifié par la même somme.
# Mise à jour : paquets signés avec retour arrière (CLI-11). Désinstallation : Paramètres, Applications, SouverainNet
# (rétablit l'état antérieur, CLI-10).
#
# Les valeurs ci-dessous sont incrustées à la publication (clients/agent/installateur-leger/publier.sh) : aucune clé,
# aucun secret. Tant qu'elles ne sont pas renseignées, ce script refuse d'agir.
param([switch]$Oui, [string]$HorsLigne = $null, [switch]$Aide)
$UrlPaquet = '@URL@'
$SommePaquet = '@SOMME@'
$TaillePaquet = '@TAILLE@'
$NomPaquet = '@NOM@'
$VersionPaquet = '@VERSION@'
$TypePaquet = '@TYPE@'
$ArchPaquet = '@ARCH@'
$HttpEssai = 'non'

$ErrorActionPreference = 'Stop'
function Refus([int]$code, [string]$msg) { [Console]::Error.WriteLine("SouverainNet : REFUS : $msg"); exit $code }
if ($Aide) { Get-Content -LiteralPath $PSCommandPath -TotalCount 14 | ForEach-Object { Write-Host $_ }; exit 2 }

# 1. Valeurs incrustées : sans elles, rien ne se fait (installateur générique non publié).
if ($UrlPaquet -notmatch '^https://') {
  if ($UrlPaquet -match '^http://' -and $HttpEssai -eq 'oui') { } elseif ($UrlPaquet -match '^http://') { Refus 3 'adresse non sécurisée dans cet installateur (https exigé)' } else { Refus 3 "installateur non publié : l'adresse du paquet n'est pas renseignée (voir LISEZMOI-UTILISATEUR.md)" }
}
if ($SommePaquet -notmatch '^[0-9a-f]{64}$') { Refus 3 'installateur non publié : somme SHA-256 absente ou invalide' }
if (("$NomPaquet$VersionPaquet$TaillePaquet") -notmatch '^[A-Za-z0-9._-]+$') { Refus 3 'installateur non publié : valeurs incrustées invalides' }
if ($TypePaquet -ne 'msi' -or $ArchPaquet -ne 'amd64') { Refus 3 'installateur non publié : type ou architecture invalide' }

# 2. Système et architecture.
if ($env:OS -ne 'Windows_NT') { Refus 4 'cet installateur est pour Windows ; utilisez celui de votre système' }
if ($env:PROCESSOR_ARCHITECTURE -ne 'AMD64' -and $env:PROCESSOR_ARCHITEW6432 -ne 'AMD64') { Refus 4 "architecture $($env:PROCESSOR_ARCHITECTURE) non prise en charge par ce paquet (amd64)" }

# 3. Idempotence : même version déjà là = rien à faire ; version plus récente = refus.
$cles = 'HKLM:\Software\Microsoft\Windows\CurrentVersion\Uninstall\*', 'HKLM:\Software\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall\*'
$deja = Get-ItemProperty -Path $cles -ErrorAction SilentlyContinue | Where-Object { $_.DisplayName -eq 'SouverainNet' } | Select-Object -First 1
if ($deja) {
  if ($deja.DisplayVersion -eq $VersionPaquet) { Write-Host "SouverainNet : déjà installé (version $($deja.DisplayVersion)) : rien à faire."; exit 0 }
  if ([version]$deja.DisplayVersion -gt [version]$VersionPaquet) { Refus 6 "la version $($deja.DisplayVersion), plus récente, est déjà installée" }
}

# 4. Accord de la personne : jamais d'installation sans confirmation visible (CLI-19).
Write-Host "SouverainNet : installer l'agent $VersionPaquet ($NomPaquet)"
Write-Host "  source : $UrlPaquet"
Write-Host "  somme  : $SommePaquet (vérifiée avant toute installation)"
if (-not $Oui) {
  if (-not [Environment]::UserInteractive) { Refus 8 'aucune confirmation possible (session non interactive) : relancez avec -Oui si vous êtes d''accord' }
  $rep = Read-Host 'Continuer ? [o/N]'
  if ($rep -notmatch '^(o|oui|y|yes)$') { Refus 8 "annulé : rien n'a été installé" }
}

$tmp = Join-Path ([IO.Path]::GetTempPath()) ('souverain-' + [Guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $tmp | Out-Null
try {
  $paquet = Join-Path $tmp $NomPaquet

  # 5. Le paquet : à côté du script (hors ligne) ou téléchargé de l'adresse incrustée, sans suivre aucune redirection.
  $local = $HorsLigne
  if (-not $local) { $voisin = Join-Path (Split-Path -Parent $PSCommandPath) $NomPaquet; if (Test-Path -LiteralPath $voisin) { $local = $voisin } }
  if ($local) {
    if (-not (Test-Path -LiteralPath $local -PathType Leaf)) { Refus 9 "paquet hors ligne introuvable : $local" }
    Write-Host "SouverainNet : paquet local : $local"
    Copy-Item -LiteralPath $local -Destination $paquet
  } else {
    if ($PSBoundParameters.ContainsKey('HorsLigne')) { Refus 9 "mode hors ligne : $NomPaquet n'est pas à côté du script (ni indiqué)" }
    Write-Host 'SouverainNet : téléchargement...'
    try {
      [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
      $ProgressPreference = 'SilentlyContinue'
      Invoke-WebRequest -UseBasicParsing -MaximumRedirection 0 -Uri $UrlPaquet -OutFile $paquet
    } catch { Refus 9 "téléchargement impossible (réseau ou adresse) ; hors ligne : placez $NomPaquet à côté du script" }
  }

  # 6. Vérification AVANT toute exécution : SHA-256. Une différence efface le fichier et arrête tout.
  $reel = (Get-FileHash -LiteralPath $paquet -Algorithm SHA256).Hash.ToLowerInvariant()
  if ($reel -ne $SommePaquet) {
    Remove-Item -LiteralPath $paquet -Force
    Refus 5 "SOMME FAUSSE : le paquet n'est pas celui que le MOA a publié (attendu $SommePaquet, reçu $reel). Rien n'a été installé."
  }
  Write-Host 'SouverainNet : somme conforme.'

  # 7. Installation par msiexec, fenêtre de progression visible (/qb : jamais muette). Droits d'administration demandés par Windows.
  $arguments = @('/i', "`"$paquet`"", '/qb')
  $p = Start-Process -FilePath "$env:SystemRoot\System32\msiexec.exe" -ArgumentList $arguments -Verb RunAs -Wait -PassThru
  if ($p.ExitCode -ne 0 -and $p.ExitCode -ne 3010) { Refus 10 "msiexec a refusé le paquet (code $($p.ExitCode)) : rien d'autre n'a été modifié" }
  Write-Host "SouverainNet : agent $VersionPaquet installé, NON activé (INV-03). L'activation demande votre accord (lanceur « Activer SouverainNet » du menu Démarrer)."
} finally {
  Remove-Item -LiteralPath $tmp -Recurse -Force -ErrorAction SilentlyContinue
}
