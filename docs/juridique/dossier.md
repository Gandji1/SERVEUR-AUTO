# Dossier pour le juriste et le MOA (JUR-03, JUR-06, JUR-08, JUR-11, E-11, D8)

Ces exigences se prouvent par avis écrits (méthode I). Claude Code signale les besoins ; le juriste et le
MOA décident (TDR §23.3). Chaque avis reçu est archivé dans `preuves/<ID>.md` avec « Résultat : » et
« Validé par : ».

| Exigence | Question posée | Éléments fournis |
|---|---|---|
| JUR-03 | Obligations du Code du numérique béninois (loi n° 2017-20, révisée par la loi n° 2020-35), Livre V : sécurité des données, formalités auprès de l'APDP, avant toute donnée personnelle réelle | Modèle de données (§12), journaux, rétentions (E-11, E-25), localisation (JUR-05) |
| JUR-06 | Autorisations requises pour l'hébergement et l'exploitation de liaisons, par pays | Profils P1-P3, liaisons WireGuard, opérateurs |
| JUR-08 | Registre des licences et obligations (AGPL notamment) | `docs/juridique/licences.md`, SBOM (`make -f Makefile.projet sbom`) |
| JUR-11 | Licéité, par pays, des transports chiffrés de repli (CLI-28), de l'installation administrée (CLI-26), des liaisons sans fil ; ECH présenté sans visée de contournement (E-35) | Échelle d'activation (§14.7), E-02 |
| E-11 | Modération sur signalement avec clés transmises par le plaignant : suffisante au regard des obligations de retrait et de preuve ? | E-11 |
| D8 | Conditions de levée de l'interdiction des données de santé | JUR-04, DAT-02 |
| E-01 | Conditions d'usage du domaine de contenus et de l'inscription PSL | E-01, `docs/demarches/psl.md` |
