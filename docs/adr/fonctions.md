# Table fonction → technologie (INV-06, E-19)

Une seule technologie par fonction, une seule couche de réplication par donnée (§6.4). Toute ligne nouvelle
exige un ADR (ENG-01). Contrôlée par `tests/integration/donnees.test.ts`.

| Fonction | Technologie | ADR |
|---|---|---|
| Système des nœuds | Ubuntu Server 26.04 LTS | ADR-01 |
| Orchestration | k3s | ADR-02 |
| Passerelle HTTPS et pare-feu applicatif | Caddy + Coraza | ADR-03, ADR-31 |
| Base relationnelle principale | PostgreSQL + CloudNativePG | ADR-04 |
| Base compatible MySQL | MariaDB + mariadb-operator | ADR-05 |
| Petite base embarquée | SQLite | ADR-06 |
| Stockage objet | Garage | ADR-07, ADR-42 |
| Volumes persistants | Longhorn | ADR-08 |
| Cache et temps réel | Valkey | ADR-09 |
| DNS faisant autorité et DNS chiffré | PowerDNS + dnsdist | ADR-10 |
| DNS et DHCP internes | PowerDNS Recursor + Kea | ADR-43 |
| Autorité de certification | step-ca | ADR-11 |
| Dorsale applicative | Node.js + NestJS + TypeScript | ADR-12 |
| File de tâches plateforme | pg-boss | ADR-13 |
| Interface | React + Vite | ADR-14 |
| Agent de nœud et client de bureau | Go | ADR-15 |
| Application Android | Kotlin | ADR-16 |
| Sauvegarde des fichiers et objets | restic | ADR-17 |
| Sauvegarde PostgreSQL | plugin Barman Cloud | ADR-17 |
| Immuabilité des sauvegardes | ZFS | ADR-17 |
| Observabilité | Prometheus + Alertmanager + Grafana + Loki + Alloy | ADR-18 |
| Forge et registre d'images | Forgejo + Zot | ADR-19 |
| Sites statiques | Garage web + Caddy | ADR-20 |
| Identité | Keycloak | ADR-50 |
| Messagerie | Synapse | ADR-47 |
| Courriel interne | Stalwart | ADR-48 |
| Relais d'appels | coturn | ADR-29 |
| Notifications | ntfy + UnifiedPush | ADR-53 |
| Admission et signatures | Kyverno + cosign | ADR-32 |
| Détection à l'exécution | Falco | ADR-33 |
| Antivirus | ClamAV | ADR-34 |
| Proxy de sortie | Squid | ADR-49 |
| Pare-feu de bordure | OPNsense | ADR-36 |
| Mutualiseur de connexions | PgBouncer | ADR-38 |
| Copie entre régions | rclone | ADR-39 |
| Secrets dans Git | SOPS + age | ADR-40 |
| Transcodage | FFmpeg | ADR-41 |
| Temps | chrony | ADR-44 |
| Adresse virtuelle | keepalived | ADR-45 |
| Tunnels | WireGuard | ADR-46 |
| Modèles formels | TLA+ et TLC | ADR-54 |
