module souverainnet/clients/agent

// ADR-15 : Go. versions.lock fige la chaîne de construction (1.27.4). Ce module n'emploie QUE la bibliothèque
// standard (aucune dépendance : pas de go.sum à figer) ; la directive reste à la plus basse version qui compile
// le code, car le poste de développement ne dispose que de Go 1.24 (go.dev est inaccessible) : voir
// docs/exploitation/client-agent.md, « Chaîne de construction ».
go 1.24
