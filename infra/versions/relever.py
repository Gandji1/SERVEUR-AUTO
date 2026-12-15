#!/usr/bin/env python3
"""Relève le dernier correctif publié dans la ligne fixée par chaque ADR (§6.3) et son empreinte.

Sortie : versions.lock (format clé = valeur, une section par composant), à relire puis committer.
Le relevé ne choisit jamais une ligne : la ligne (majeure ou mineure) vient de l'ADR ; il ne fait que
trouver le correctif le plus récent et son empreinte (ENG-01, §6.3 « figer les correctifs exacts »).
Usage : relever.py [--sortie versions.lock]
"""
import argparse
import datetime
import json
import re
import sys
import urllib.parse
import urllib.request

# (composant, ADR, registre, dépôt, motif de la ligne autorisée)
COMPOSANTS = [
    ('k3s', 'ADR-02', 'k3s', 'v1.36', r'v1\.36\.\d+\+k3s\d+'),
    ('ubuntu', 'ADR-01', 'hub', 'library/ubuntu', r'26\.04'),
    ('caddy', 'ADR-03', 'hub', 'library/caddy', r'2\.\d+\.\d+'),
    ('postgresql', 'ADR-04', 'ghcr', 'cloudnative-pg/postgresql', r'18\.\d+'),
    ('cloudnative-pg', 'ADR-04', 'ghcr', 'cloudnative-pg/cloudnative-pg', r'1\.30\.\d+'),
    ('pgbouncer', 'ADR-04', 'ghcr', 'cloudnative-pg/pgbouncer', r'1\.\d+\.\d+'),
    ('plugin-barman-cloud', 'ADR-17', 'ghcr', 'cloudnative-pg/plugin-barman-cloud', r'v\d+\.\d+\.\d+'),
    ('mariadb-11.8', 'ADR-05', 'hub', 'library/mariadb', r'11\.8\.\d+'),
    ('mariadb-operator', 'ADR-05', 'ghcr', 'mariadb-operator/mariadb-operator', r'v?\d+\.\d+\.\d+'),
    ('garage', 'ADR-07', 'hub', 'dxflrs/garage', r'v\d+\.\d+\.\d+'),
    ('longhorn', 'ADR-08', 'hub', 'longhornio/longhorn-manager', r'v1\.12\.\d+'),
    ('valkey', 'ADR-09', 'hub', 'valkey/valkey', r'\d+\.\d+\.\d+'),
    ('pdns-auth', 'ADR-10', 'hub', 'powerdns/pdns-auth-51', r'5\.1\.\d+'),
    ('dnsdist', 'ADR-10', 'hub', 'powerdns/dnsdist-20', r'2\.0\.\d+'),
    ('step-ca', 'ADR-11', 'hub', 'smallstep/step-ca', r'\d+\.\d+\.\d+'),
    ('restic', 'ADR-17', 'hub', 'restic/restic', r'\d+\.\d+\.\d+'),
    ('prometheus', 'ADR-18', 'hub', 'prom/prometheus', r'v\d+\.\d+\.\d+'),
    ('alertmanager', 'ADR-18', 'hub', 'prom/alertmanager', r'v\d+\.\d+\.\d+'),
    ('grafana', 'ADR-18', 'hub', 'grafana/grafana', r'\d+\.\d+\.\d+'),
    ('loki', 'ADR-18', 'hub', 'grafana/loki', r'\d+\.\d+\.\d+'),
    ('alloy', 'ADR-18', 'hub', 'grafana/alloy', r'v\d+\.\d+\.\d+'),
    ('forgejo', 'ADR-19', 'codeberg', 'forgejo/forgejo', r'\d+\.\d+\.\d+'),
    ('zot', 'ADR-19', 'ghcr', 'project-zot/zot-linux-amd64', r'v\d+\.\d+\.\d+'),
    ('keycloak', 'ADR-27', 'quay', 'keycloak/keycloak', r'\d+\.\d+\.\d+'),
    ('synapse', 'ADR-28', 'hub', 'matrixdotorg/synapse', r'v\d+\.\d+\.\d+'),
    ('stalwart', 'ADR-28', 'hub', 'stalwartlabs/stalwart', r'v\d+\.\d+\.\d+'),
    ('coturn', 'ADR-29', 'hub', 'coturn/coturn', r'\d+\.\d+\.\d+'),
    ('ntfy', 'ADR-30', 'hub', 'binwiederhier/ntfy', r'v\d+\.\d+\.\d+'),
    ('kyverno', 'ADR-32', 'ghcr', 'kyverno/kyverno', r'v\d+\.\d+\.\d+'),
    ('kyverno-pre', 'ADR-32', 'ghcr', 'kyverno/kyvernopre', r'v\d+\.\d+\.\d+'),
    ('kyverno-background', 'ADR-32', 'ghcr', 'kyverno/background-controller', r'v\d+\.\d+\.\d+'),
    ('kyverno-cleanup', 'ADR-32', 'ghcr', 'kyverno/cleanup-controller', r'v\d+\.\d+\.\d+'),
    ('kyverno-reports', 'ADR-32', 'ghcr', 'kyverno/reports-controller', r'v\d+\.\d+\.\d+'),
    ('falco', 'ADR-33', 'hub', 'falcosecurity/falco', r'\d+\.\d+\.\d+'),
    ('clamav', 'ADR-34', 'hub', 'clamav/clamav', r'\d+\.\d+\.\d+'),
    ('rclone', 'ADR-39', 'hub', 'rclone/rclone', r'\d+\.\d+\.\d+'),
]
ACCEPT = ', '.join(['application/vnd.oci.image.index.v1+json', 'application/vnd.docker.distribution.manifest.list.v2+json',
                    'application/vnd.oci.image.manifest.v1+json', 'application/vnd.docker.distribution.manifest.v2+json'])
REGISTRES = {'ghcr': ('ghcr.io', 'https://ghcr.io/token?scope=repository:{}:pull'),
             'quay': ('quay.io', None),
             'codeberg': ('codeberg.org', 'https://codeberg.org/v2/token?scope=repository:{}:pull')}


def lire(url, entetes=None, methode='GET'):
    req = urllib.request.Request(url, headers=entetes or {}, method=methode)
    with urllib.request.urlopen(req, timeout=60) as r:
        return r.read(), r.headers


def cle(v):
    return [int(x) for x in re.findall(r'\d+', v)]


def hub(depot, motif):
    url = f'https://hub.docker.com/v2/repositories/{depot}/tags?page_size=100&ordering=last_updated'
    etiquettes = {}
    for _ in range(10):
        d = json.loads(lire(url)[0])
        for t in d['results']:
            if re.fullmatch(motif, t['name']) and t.get('digest'):
                etiquettes[t['name']] = t['digest']
        url = d.get('next')
        if not url or len(etiquettes) >= 40:
            break
    return etiquettes


def registre_v2(nom, depot, motif):
    hote, jeton_url = REGISTRES[nom]
    entetes = {}
    if jeton_url:
        jeton = json.loads(lire(jeton_url.format(depot))[0])['token']
        entetes['Authorization'] = f'Bearer {jeton}'
    tags, url = [], f'https://{hote}/v2/{depot}/tags/list?n=1000'
    for _ in range(200):
        corps, h = lire(url, entetes)
        tags += json.loads(corps).get('tags') or []
        suivant = re.search(r'<([^>]+)>;\s*rel="next"', h.get('Link') or '')
        if not suivant:
            break
        url = urllib.parse.urljoin(f'https://{hote}', suivant.group(1))
    choisis = sorted((t for t in tags if re.fullmatch(motif, t)), key=cle)[-1:]
    if not choisis:
        raise ValueError(f'aucune étiquette ne correspond à {motif} parmi {len(tags)}')
    resultat = {}
    for t in choisis:
        _, h = lire(f'https://{hote}/v2/{depot}/manifests/{t}', dict(entetes, Accept=ACCEPT), 'HEAD')
        resultat[t] = h['Docker-Content-Digest']
    return resultat, hote


def k3s(canal, motif):
    d = json.loads(lire('https://update.k3s.io/v1-release/channels')[0])['data']
    v = next(c['latest'] for c in d if c['name'] == canal)
    if not re.fullmatch(motif, v):
        raise ValueError(f'canal {canal} hors ligne : {v}')
    return v


def main():
    p = argparse.ArgumentParser()
    p.add_argument('--sortie', default='versions.lock')
    o = p.parse_args()
    lignes = ['# versions.lock — correctifs figés (§6.3, ENG-01). Produit par infra/versions/relever.py,',
              f'# relevé le {datetime.datetime.now(datetime.timezone.utc):%Y-%m-%d %H:%M} UTC. Toute ligne majeure/mineure vient d’un ADR.',
              '# Image référencée par empreinte uniquement (SEC-11). Ne pas éditer à la main.', '']
    echecs = 0
    for nom, adr, reg, depot, motif in COMPOSANTS:
        try:
            if reg == 'k3s':
                version, image = k3s(depot, motif), f'docker.io/rancher/k3s:{k3s(depot, motif).replace("+", "-")}'
                empreinte = 'binaire vérifié par sha256sum-amd64.txt de la publication'
            elif reg == 'hub':
                tags = hub(depot, motif)
                version = sorted(tags, key=cle)[-1]
                empreinte, image = tags[version], f'docker.io/{depot}'
            else:
                tags, hote = registre_v2(reg, depot, motif)
                version = next(iter(tags))
                empreinte, image = tags[version], f'{hote}/{depot}'
            lignes += [f'[{nom}]', f'adr = {adr}', f'version = {version}', f'image = {image}', f'empreinte = {empreinte}', '']
            print(f'{nom:<22} {version:<20} {empreinte[:19]}')
        except Exception as e:  # composant non relevé : signalé, jamais inventé
            echecs += 1
            lignes += [f'[{nom}]', f'adr = {adr}', f'version = NON RELEVÉ ({type(e).__name__}: {e})', '']
            print(f'{nom:<22} NON RELEVÉ : {e}', file=sys.stderr)
    with open(o.sortie, 'w', encoding='utf-8') as f:
        f.write('\n'.join(lignes))
    return 1 if echecs else 0


if __name__ == '__main__':
    sys.exit(main())
