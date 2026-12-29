#!/bin/sh
# macOS n'a pas de désinstallation de paquet : ce script rétablit l'état antérieur de l'appareil (CLI-10, CLI-16)
# puis retire les fichiers du paquet.
set -e
B=/usr/local/lib/souverain-agent/souverain-agent
if [ "$(id -u)" -ne 0 ]; then echo "à lancer avec sudo" >&2; exit 1; fi
"$B" desinstaller -oui
rm -rf /usr/local/lib/souverain-agent /usr/local/etc/souverain-agent /usr/local/share/souverain-agent
rm -f /Library/LaunchDaemons/net.souverain.agent.plist /Library/LaunchDaemons/net.souverain.agent.lo.plist
pkgutil --forget net.souverain.agent >/dev/null 2>&1 || true
