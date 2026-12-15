"""Récepteur d'essai (hors système supervisé) : consigne chaque notification reçue dans /recus/recus.jsonl.
Il tient la place de la passerelle SMS (SVC-10) sur le banc ; le modem et le réseau mobile sont du matériel (non vérifié)."""
import json
import sys
import time
from http.server import BaseHTTPRequestHandler, HTTPServer

FICHIER = "/recus/recus.jsonl"


class H(BaseHTTPRequestHandler):
    def do_POST(self):
        n = int(self.headers.get("Content-Length", "0"))
        corps = self.rfile.read(n).decode("utf-8", "replace")
        try:
            charge = json.loads(corps)
        except ValueError:
            charge = {"brut": corps}
        with open(FICHIER, "a", encoding="utf-8") as f:
            f.write(json.dumps({"recu_a": time.time(), "chemin": self.path, "charge": charge}) + "\n")
        self.send_response(204)
        self.end_headers()

    def log_message(self, *a):
        pass


if __name__ == "__main__":
    open(FICHIER, "a").close()
    HTTPServer(("0.0.0.0", int(sys.argv[1]) if len(sys.argv) > 1 else 8080), H).serve_forever()
