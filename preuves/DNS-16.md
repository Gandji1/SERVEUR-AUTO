# DNS-16 — DNSSEC non requis en V2.0

Méthode : A (analyse). Ticket : T2-02. Date : 2026-12-04. Rédigée par l'agent ; **à valider par le MOA**.

## Énoncé

DNSSEC n'est pas requis en V2.0 : l'intégrité entre client et service repose sur le DNS chiffré authentifié.
Un ADR réexaminera ce choix avant l'ouverture à des résolveurs non maîtrisés.

## Analyse

1. **Les zones souveraines ne sont servies que par un canal authentifié.** Hors du réseau local, le frontal
   dnsdist ne répond pour elles que sur DoT (853) et DoH (443), avec le certificat du service ; sur le port 53
   public, il les refuse. Constaté sur conteneurs réels : `tests/integration/dns.test.ts`, essai « DNS-11 :
   port 53 public » (refus en UDP et TCP ; réponse en DoT et DoH avec certificat vérifié).
2. **Le seul chemin non chiffré est le réseau local** (INF-05, DNS-14), dans le périmètre physique du MOA.
   Un attaquant capable d'y injecter des réponses est déjà dans le réseau des usagers ; DNSSEC n'y ajouterait
   rien tant que les clients ne valident pas eux-mêmes les signatures (aucun résolveur tiers n'est en jeu).
3. **La zone publique d'amorçage** est servie en clair sur le port 53 (CLI-02). Une réponse falsifiée y
   détourne au plus vers un hôte incapable de présenter le certificat public du domaine d'amorçage ; la
   configuration téléchargée est signée (CLI-11, CLI-12). Signer cette zone reste possible sans changer de
   composant (PowerDNS signe en ligne, y compris les enregistrements Lua).
4. **Transferts primaire → secondaires** : authentifiés par TSIG (HMAC-SHA256) ; un transfert sans signature
   est refusé (essai « primaire masqué »). L'intégrité interne ne dépend donc pas de DNSSEC.

## Condition de réexamen (à reprendre dans l'ADR prévu)

Avant toute délégation d'une zone souveraine à un résolveur que le MOA ne maîtrise pas (résolveur public,
opérateur, navigateur sans le client SouverainNet), ou toute publication des zones souveraines sur le port 53
public : DNSSEC devient nécessaire, avec gestion des clés hors ligne (§15, tableau des clés).

Résultat : analyse favorable — l'intégrité client ↔ service repose sur DoT/DoH authentifiés, essayés sur le banc ; condition de réexamen fixée ci-dessus.
Validé par :
