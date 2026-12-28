"""Émulateur d'une liaison d'opérateur (banc d'essai OBS-10) : point de référence HTTP dont le délai de réponse et le
taux d'échec sont réglés par /conf/lien.json, relu à chaque requête : {"delai_ms": 0, "un_sur": 0}.
`un_sur` = N > 0 : une requête sur N, PAR ADRESSE SOURCE, est coupée sans réponse (perte déterministe, donc vérifiable) ;
`coupe` = true : toute requête est coupée (liaison coupée). Compteurs lisibles sur /compteurs (instrument INDÉPENDANT de la
sonde : ils viennent du serveur, pas du client). Ce n'est pas une liaison réelle : la mesure sur les liaisons des opérateurs reste « non vérifié »."""
import json
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

VERROU = threading.Lock()
VUES: dict[str, int] = {}
COUPEES: dict[str, int] = {}


def reglage() -> dict:
    try:
        with open("/conf/lien.json", encoding="utf-8") as f:
            return json.load(f)
    except (OSError, ValueError):
        return {}


class H(BaseHTTPRequestHandler):
    def log_message(self, *_a) -> None:  # silence
        return

    def do_GET(self) -> None:  # noqa: N802
        src = self.client_address[0]
        if self.path == "/compteurs":
            with VERROU:
                corps = json.dumps({"vues": VUES, "coupees": COUPEES}).encode()
            self.send_response(200)
            self.send_header("Content-Length", str(len(corps)))
            self.end_headers()
            self.wfile.write(corps)
            return
        r = reglage()
        with VERROU:
            VUES[src] = VUES.get(src, 0) + 1
            n = VUES[src]
            coupe = bool(r.get("coupe")) or (int(r.get("un_sur", 0)) > 0 and n % int(r["un_sur"]) == 0)
            if coupe:
                COUPEES[src] = COUPEES.get(src, 0) + 1
        if coupe:
            self.close_connection = True
            self.connection.close()
            return
        time.sleep(int(r.get("delai_ms", 0)) / 1000)
        self.send_response(200)
        self.send_header("Content-Length", "2")
        self.end_headers()
        self.wfile.write(b"ok")


if __name__ == "__main__":
    ThreadingHTTPServer(("0.0.0.0", 80), H).serve_forever()
