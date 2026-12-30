<#
.SYNOPSIS
  Point d'entrée Windows de l'archive d'ADMINISTRATION de SouverainNet : installe sur un poste Windows un NŒUD DE STOCKAGE qui
  rejoint la grappe d'objets Garage existante (rôle noeud-stockage-poste-windows, ADR-07, INV-06).

.DESCRIPTION
  Garage tourne DANS WSL2, fonction native de Microsoft (aucun logiciel tiers), avec le MÊME binaire Linux que les autres nœuds
  (même version, même empreinte, somme figée par le MOA dans versions.lock). Les données vont sur le disque Windows déclaré à
  l'inventaire (poste.dossier, par exemple D:/SouverainStockage), les métadonnées dans la distribution WSL2. Ce script ne télécharge
  rien et n'installe rien : WSL2 et la distribution sont des prérequis ; absents, il REFUSE et donne la commande à lancer.
  Le rôle lui-même (refus, capacité jamais supérieure à l'espace libre, secret de la grappe, jonction, désinstallation qui garde les
  données) est celui de infra/installation/lib/poste.sh, lancé DANS WSL2 par installer-noeud-linux.sh.

  Commandes :
    .\installer-noeud-windows.ps1 controler    -Fiche fiche-pc-1.env      contrôle (WSL2, distribution, réseau miroir, disque, espace) sans rien changer
    .\installer-noeud-windows.ps1 simuler      -Fiche fiche-pc-1.env      affiche ce qui serait fait, ne change rien (équivaut à -Simuler)
    .\installer-noeud-windows.ps1 poser        -Fiche fiche-pc-1.env [-SecretRpc fichier] [-AuDemarrage]
    .\installer-noeud-windows.ps1 verifier     -Fiche fiche-pc-1.env
    .\installer-noeud-windows.ps1 desinstaller -Fiche fiche-pc-1.env [-RetirerDeLaGrappe] [-PurgerDonnees -ConfirmerDestruction]
  La fiche se produit sur le poste d'administration : installer-noeud-linux.sh fiche inventaire.yaml --machine pc-1 > fiche-pc-1.env

  Codes de sortie : 0 ok · 2 usage · 3 fiche invalide · 6 poste refusé · 8 prérequis manquant (WSL2, distribution, réseau miroir, secret).

  NON VÉRIFIÉ sur un vrai Windows et avec un vrai WSL2 (aucun ici) : ce script n'a pas été exécuté ; sa logique de décision (fiche,
  refus) est contrôlée par tests/infra/installation-poste-windows.test.ts, la logique du rôle par le même rôle dans un faux WSL2.
#>
[CmdletBinding()]
param(
  [Parameter(Position = 0, Mandatory = $true)]
  [ValidateSet('controler', 'simuler', 'poser', 'verifier', 'desinstaller')]
  [string]$Commande,
  [string]$Fiche,
  [string]$SecretRpc,
  [switch]$Simuler,
  [switch]$Forcer,
  [switch]$AuDemarrage,
  [switch]$RetirerDeLaGrappe,
  [switch]$PurgerDonnees,
  [switch]$ConfirmerDestruction
)
Set-StrictMode -Version 2.0
$ErrorActionPreference = 'Stop'
if ($Commande -eq 'simuler') { $Simuler = $true }
$Tache = 'SouverainNet - noeud de stockage'
$Archive = $PSScriptRoot

function Fail([int]$Code, [string]$Message) {
  [Console]::Error.WriteLine("ERREUR : $Message")
  exit $Code
}
function Info([string]$Message) { Write-Host "INFO $Message" }
function Plan([string]$Message) { Write-Host "SIMULER $Message" }
function Alerte([string]$Message) { Write-Host "ALERTE $Message" }

# --- Fiche : lecture stricte, aucune exécution (mêmes motifs que lib/poste-fiche.sh) -----------------------------------
function Read-Fiche([string]$Chemin) {
  if (-not $Chemin -or -not (Test-Path -LiteralPath $Chemin -PathType Leaf)) { Fail 2 "fiche illisible ou absente : « $Chemin » (voir l'aide en tête du script)" }
  $v = @{}
  foreach ($ligne in (Get-Content -LiteralPath $Chemin)) {
    $l = $ligne.TrimEnd("`r")
    if ($l -eq '' -or $l.StartsWith('#')) { continue }
    if ($l -notmatch '^(INV_[A-Z0-9_]+)=(.*)$') { Fail 3 "fiche invalide : ligne illisible" }
    $nom = $Matches[1]
    $val = $Matches[2]
    if ($val.Length -ge 2 -and $val.StartsWith("'") -and $val.EndsWith("'")) {
      $val = $val.Substring(1, $val.Length - 2)
      if ($val.Contains("'")) { Fail 3 "fiche invalide : apostrophe dans $nom" }
    }
    if ($val -notmatch '^[A-Za-z0-9_./:@%+=, |-]*$') { Fail 3 "fiche invalide : caractère interdit dans $nom" }
    $v[$nom] = $val
  }
  if ($v.Count -eq 0) { Fail 3 'fiche vide' }
  return $v
}

# Refus décidés ici, avant tout appel à WSL2 : rôle, dossier Windows, distribution (le reste est refusé par le rôle, dans WSL2).
function Test-Fiche($F) {
  foreach ($k in 'INV_MACHINE', 'INV_ROLES', 'INV_POSTE_DOSSIER', 'INV_POSTE_CAPACITE', 'INV_POSTE_PORT_RPC', 'INV_WINDOWS_DISTRIBUTION') {
    if (-not $F.ContainsKey($k)) { Fail 3 "fiche invalide : $k absent" }
  }
  if ($F['INV_ROLES'] -ne 'noeud-stockage-poste-windows') { Fail 3 "la fiche est celle du rôle « $($F['INV_ROLES']) » : utiliser l'installateur de son système" }
  $d = $F['INV_POSTE_DOSSIER']
  if ($d -notmatch '^[A-Za-z]:/[A-Za-z0-9._-]+(/[A-Za-z0-9._-]+)*$') { Fail 3 "poste.dossier « $d » : un dossier sur un disque Windows est exigé (lettre et barres obliques : D:/SouverainStockage)" }
  if ($d -match '(^|/)\.\.(/|$)') { Fail 3 "poste.dossier « $d » : chemin relatif refusé" }
  $reste = $d.Substring(2).ToLowerInvariant()
  foreach ($interdit in '/windows', '/program files', '/programdata', '/system volume information', '/$recycle.bin') {
    if ($reste -eq $interdit -or $reste.StartsWith("$interdit/")) { Fail 3 "poste.dossier « $d » : dossier du système Windows refusé" }
  }
  if ($F['INV_WINDOWS_DISTRIBUTION'] -notmatch '^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$') { Fail 3 'windows.distribution : nom de distribution WSL2 exigé (décision du MOA)' }
  if ($d.Substring(0, 2).ToUpperInvariant() -eq 'C:') { Alerte "les données sont sur le disque système C: : un disque de données dédié est préférable" }
}

# --- WSL2 ----------------------------------------------------------------------------------------------------------------
# wsl.exe écrit en UTF-16 : lecture sans caractères nuls.
function Invoke-WslTexte([string[]]$Arguments) {
  $ancien = [Console]::OutputEncoding
  try {
    [Console]::OutputEncoding = [System.Text.Encoding]::Unicode
    $sortie = & wsl.exe @Arguments 2>&1
  } finally { [Console]::OutputEncoding = $ancien }
  return (($sortie | Out-String) -replace "`0", '')
}

function Test-Wsl2([string]$Distribution, $F) {
  if (-not (Get-Command wsl.exe -ErrorAction SilentlyContinue)) {
    Fail 8 "WSL2 est absent de ce poste (fonction de Windows). Commande à lancer dans PowerShell en administrateur, puis redémarrer : wsl --install  (ce script ne l'installe pas)"
  }
  $liste = Invoke-WslTexte @('--list', '--verbose')
  $trouve = $false
  $version = ''
  foreach ($l in ($liste -split "`r?`n")) {
    $t = ($l -replace '^\s*\*?\s*', '').Trim()
    if ($t -match "^$([regex]::Escape($Distribution))\s+\S+\s+(\d)\s*$") { $trouve = $true; $version = $Matches[1] }
  }
  if (-not $trouve) {
    if ($F.ContainsKey('INV_WINDOWS_ARCHIVE_RACINE') -and $F['INV_WINDOWS_ARCHIVE_RACINE'] -ne '') {
      Import-Distribution $Distribution $F
      return
    }
    Fail 8 "la distribution WSL2 « $Distribution » est absente. Le MOA décide : soit l'installer (wsl --install -d $Distribution), soit déclarer windows.archive_racine et archive_racine_sha256 à l'inventaire (archive racine minimale du MOA, importée avec contrôle de somme). Rien n'est installé"
  }
  if ($version -ne '2') { Fail 8 "la distribution « $Distribution » est en WSL $version : WSL2 exigé (wsl --set-version $Distribution 2)" }
}

# Distribution dédiée MINIMALE importée depuis l'archive racine du MOA, SEULEMENT si le MOA l'a déclarée avec sa somme.
function Import-Distribution([string]$Distribution, $F) {
  $tar = $F['INV_WINDOWS_ARCHIVE_RACINE'] -replace '/', '\'
  $somme = $F['INV_WINDOWS_ARCHIVE_SHA256']
  if ($somme -notmatch '^[0-9a-f]{64}$') { Fail 3 'windows.archive_racine_sha256 : 64 hexadécimaux exigés (aucune distribution importée sans somme déclarée)' }
  if (-not (Test-Path -LiteralPath $tar -PathType Leaf)) { Fail 8 "archive racine introuvable : $tar" }
  $reel = (Get-FileHash -LiteralPath $tar -Algorithm SHA256).Hash.ToLowerInvariant()
  if ($reel -ne $somme) { Fail 8 "somme de l'archive racine fausse (attendue $somme, obtenue $reel) : distribution non importée" }
  $dossier = Join-Path $env:LOCALAPPDATA "Souverain\wsl\$Distribution"
  if ($Simuler) { Plan "importerait la distribution $Distribution depuis $tar (somme vérifiée) dans $dossier (wsl --import)"; return }
  New-Item -ItemType Directory -Force -Path $dossier | Out-Null
  & wsl.exe --import $Distribution $dossier $tar --version 2
  if ($LASTEXITCODE -ne 0) { Fail 1 "wsl --import a échoué pour $Distribution" }
  Info "distribution $Distribution importée (WSL2) dans $dossier"
}

# Sans le mode réseau « miroir » (Windows 11 22H2 ou plus), WSL2 a sa propre adresse : la grappe ne pourrait pas joindre Garage.
function Test-ReseauMiroir {
  $conf = Join-Path $env:USERPROFILE '.wslconfig'
  $ok = $false
  if (Test-Path -LiteralPath $conf -PathType Leaf) {
    foreach ($l in (Get-Content -LiteralPath $conf)) { if ($l -match '^\s*networkingMode\s*=\s*mirrored\s*$') { $ok = $true } }
  }
  if (-not $ok) {
    Fail 8 "le mode réseau miroir de WSL2 n'est pas actif : sans lui Garage n'est pas joignable par la grappe. Ajouter dans $conf la section [wsl2] avec networkingMode=mirrored (Windows 11 22H2 ou plus), puis « wsl --shutdown ». Sous Windows 10, ce poste n'est pas pris en charge sans décision du MOA"
  }
}

function Wsl([string]$Distribution, [string[]]$Arguments) {
  & wsl.exe -d $Distribution -- @Arguments
  return $LASTEXITCODE
}
function Convertir-Chemin([string]$Distribution, [string]$ChemWindows) {
  $r = Invoke-WslTexte @('-d', $Distribution, '--', 'wslpath', '-u', ($ChemWindows -replace '\\', '/'))
  return $r.Trim()
}
function Envoyer-Fiche([string]$Distribution, [string]$Chemin) {
  $texte = [System.IO.File]::ReadAllText((Resolve-Path -LiteralPath $Chemin).Path) -replace "`r", ''
  $texte | & wsl.exe -d $Distribution -- sh -c 'cat > /tmp/souverain-fiche.env'
  if ($LASTEXITCODE -ne 0) { Fail 1 'fiche non transmise à WSL2' }
}

# Lance le rôle (installer-noeud-linux.sh) DANS WSL2, avec les dossiers de l'archive vus par WSL2 (/mnt/…).
function Invoke-Role([string]$Distribution, [string]$Verbe, [string[]]$Plus) {
  $arch = Convertir-Chemin $Distribution $Archive
  Envoyer-Fiche $Distribution $Fiche
  $args1 = @('env', 'SOUVERAIN_POSTE_PLATEFORME=windows', 'bash', "$arch/installer-noeud-linux.sh", $Verbe, '/tmp/souverain-fiche.env') + $Plus
  if ($SecretRpc -and $Verbe -eq 'poser') {
    $secret = [System.IO.File]::ReadAllText((Resolve-Path -LiteralPath $SecretRpc).Path).Trim()
    $secret | & wsl.exe -d $Distribution -- @($args1 + @('--secret-rpc', '/dev/stdin'))
    return $LASTEXITCODE
  }
  return (Wsl $Distribution $args1)
}

function Chemin-Demarrer([string]$Distribution) {
  $r = Invoke-WslTexte @('-d', $Distribution, '--', 'sh', '-c', 'if [ "$(id -u)" = 0 ]; then printf /usr/local/bin/souverain-garage-demarrer; else printf "%s/.local/share/souverain/usr/local/bin/souverain-garage-demarrer" "$HOME"; fi')
  return $r.Trim()
}

# --- Démarrage automatique : tâche planifiée (ouverture de session ; -AuDemarrage : au démarrage de Windows, en administrateur) ------
function Set-Tache([string]$Distribution) {
  $dem = Chemin-Demarrer $Distribution
  if ($Simuler) { Plan "poserait la tâche planifiée « $Tache » ($(if ($AuDemarrage) { 'au démarrage de Windows' } else { 'à l''ouverture de session' }) : wsl.exe -d $Distribution -- $dem --premier-plan)"; return }
  $action = New-ScheduledTaskAction -Execute 'wsl.exe' -Argument "-d $Distribution -- $dem --premier-plan"
  if ($AuDemarrage) {
    $admin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
    if (-not $admin) { Fail 8 '-AuDemarrage exige PowerShell en administrateur' }
    $declencheur = New-ScheduledTaskTrigger -AtStartup
    $principal = New-ScheduledTaskPrincipal -UserId $env:USERNAME -LogonType S4U -RunLevel Limited
  } else {
    $declencheur = New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME
    $principal = New-ScheduledTaskPrincipal -UserId $env:USERNAME -LogonType Interactive -RunLevel Limited
  }
  $reglages = New-ScheduledTaskSettingsSet -StartWhenAvailable -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1) -ExecutionTimeLimit ([TimeSpan]::Zero) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
  Register-ScheduledTask -TaskName $Tache -Action $action -Trigger $declencheur -Principal $principal -Settings $reglages -Force | Out-Null
  Info "tâche planifiée « $Tache » posée"
}

# Pare-feu : seul le port RPC de Garage est ouvert vers WSL2 (règle du pare-feu Hyper-V, mode réseau miroir).
function Set-Pare-Feu($F) {
  $port = [int]$F['INV_POSTE_PORT_RPC']
  if ($Simuler) { Plan "ouvrirait le port TCP $port (RPC de Garage) vers WSL2 (règle de pare-feu Hyper-V « SouverainNet Garage RPC »)"; return }
  try {
    if (-not (Get-NetFirewallHyperVRule -Name 'SouverainNetGarageRpc' -ErrorAction SilentlyContinue)) {
      New-NetFirewallHyperVRule -Name 'SouverainNetGarageRpc' -DisplayName 'SouverainNet Garage RPC' -Direction Inbound -VMCreatorId '{40E0AC32-46A5-438A-A0B2-2B479E8F2E90}' -Protocol TCP -LocalPorts $port | Out-Null
      Info "règle de pare-feu Hyper-V posée pour le port $port"
    }
  } catch {
    Alerte "règle de pare-feu Hyper-V non posée ($($_.Exception.Message)) : à poser par le MOA en administrateur (New-NetFirewallHyperVRule, port TCP $port)"
  }
}

# --- Commandes ---------------------------------------------------------------------------------------------------------------
$F = Read-Fiche $Fiche
Test-Fiche $F
$D = $F['INV_WINDOWS_DISTRIBUTION']
if ($SecretRpc -and -not (Test-Path -LiteralPath $SecretRpc -PathType Leaf)) { Fail 8 "fichier du secret RPC illisible : $SecretRpc" }
if ($PurgerDonnees -and -not $ConfirmerDestruction) { Fail 2 '-PurgerDonnees exige -ConfirmerDestruction (suppression irréversible des données du dossier) : rien n''a été fait' }

switch ($Commande) {
  { $_ -in 'simuler', 'poser' } {
    if ($Simuler) {
      Plan "mode simulation : rien n'est modifié, aucun réseau n'est utilisé (poste $($F['INV_MACHINE']), rôle noeud-stockage-poste-windows)"
      Plan "contrôlerait : WSL2 présent (wsl --status), distribution « $D » en WSL2, réseau miroir, disque $($F['INV_POSTE_DOSSIER'].Substring(0, 2)) visible dans WSL2, capacité $($F['INV_POSTE_CAPACITE']) jamais supérieure à l'espace libre"
      Plan "lancerait dans WSL2 : installer-noeud-linux.sh poser (même rôle, même binaire Garage figé par somme ; refus « version à figer par le MOA » sans somme)"
      Set-Tache $D
      Set-Pare-Feu $F
      Plan "terminé (aucun effet)"
      break
    }
    Test-Wsl2 $D $F
    Test-ReseauMiroir
    $plus = @()
    if ($Forcer) { $plus += '--forcer' }
    $code = Invoke-Role $D 'poser' $plus
    if ($code -ne 0) { Fail $code 'le rôle a échoué dans WSL2 (voir ci-dessus) : la tâche planifiée n''est pas posée' }
    Set-Tache $D
    Set-Pare-Feu $F
    Info "terminé. Étape suivante : .\installer-noeud-windows.ps1 verifier -Fiche $Fiche"
  }
  'controler' {
    Test-Wsl2 $D $F
    Test-ReseauMiroir
    $code = Invoke-Role $D 'controler' @()
    if ($code -ne 0) { exit $code }
    Write-Host "VERDICT : PRÊT (poste $($F['INV_MACHINE']) accepté ; rien n'a été modifié)"
  }
  'verifier' {
    Test-Wsl2 $D $F
    $echecs = 0
    $code = Invoke-Role $D 'verifier' @()
    if ($code -ne 0) { $echecs++ }
    if (Get-ScheduledTask -TaskName $Tache -ErrorAction SilentlyContinue) { Write-Host "OK      poste-tache : tâche planifiée « $Tache » présente" }
    else { Write-Host "ECHEC   poste-tache : tâche planifiée « $Tache » absente : Garage ne redémarrera pas avec Windows"; $echecs++ }
    if ($echecs -gt 0) { Write-Host "VERDICT : ÉCHEC ($echecs échec(s))"; exit 1 }
    Write-Host "VERDICT : CONFORME (une sonde ignorée n'est pas une preuve)"
  }
  'desinstaller' {
    $plus = @()
    if ($RetirerDeLaGrappe) { $plus += '--retirer-de-la-grappe' }
    if ($PurgerDonnees) { $plus += '--purger-donnees'; $plus += '--confirmer-destruction' }
    if ($Simuler) {
      Plan "lancerait dans WSL2 : installer-noeud-linux.sh desinstaller $($plus -join ' ') (GARDE les données du disque Windows et les secrets)"
      Plan "retirerait la tâche planifiée « $Tache » ; GARDE la distribution WSL2 et les données du dossier"
      break
    }
    Test-Wsl2 $D $F
    $code = Invoke-Role $D 'desinstaller' $plus
    if ($code -ne 0) { Fail $code 'la désinstallation a échoué dans WSL2 (voir ci-dessus) : la tâche planifiée est conservée' }
    if (Get-ScheduledTask -TaskName $Tache -ErrorAction SilentlyContinue) { Unregister-ScheduledTask -TaskName $Tache -Confirm:$false }
    Info "tâche planifiée retirée ; distribution WSL2 « $D » et données du dossier $($F['INV_POSTE_DOSSIER']) conservées (wsl --unregister la supprime : à la main, jamais ici)"
  }
}
