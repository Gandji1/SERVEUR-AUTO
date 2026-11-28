# Porte unique. Fichier protégé : les contrôles du projet vont dans Makefile.projet.
.PHONY: verifier verifier-kit trace
verifier: verifier-kit trace
	@$(MAKE) -s -f Makefile.projet verifier-projet
verifier-kit:
	@python3 -B -m unittest discover -q -s tests/kit
trace:
	@python3 -B tools/trace.py
