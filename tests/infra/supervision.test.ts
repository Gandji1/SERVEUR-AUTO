/**
 * T3-05 — supervision (ADR-18) : OBS-01 à OBS-06, éprouvés sur des CONTENEURS RÉELS (Prometheus, Alertmanager,
 * Alloy, Loki ; infra/supervision/banc/banc.sh). Chaque alerte est provoquée réellement (disque réellement rempli,
 * conteneur réellement arrêté) et sa réception est constatée sur un récepteur d'un autre réseau, hors du système
 * supervisé. Écarts avec la production, tous « non vérifié » : le modem GSM et le réseau mobile (SVC-10, matériel),
 * l'alerte sonore locale, la seconde liaison d'opérateur de l'observateur (le banc utilise un autre réseau
 * Docker), l'affichage visuel dans un navigateur (Grafana n'est interrogé que par son API), les durées de 30 j et
 * 1 an, le délai de 5 jours ouvrés d'un vrai incident. Les six alertes critiques « sources matérielles » (batterie,
 * eau, fumée, disjoncteur) sont provoquées par l'écriture de la valeur d'un capteur d'essai (banc/capteur.sh) : le
 * chemin collecte, règle, Alertmanager, hors bande, guide est réel, le capteur physique reste « non vérifié » ; le
 * quorum, lui, est provoqué en arrêtant de vrais conteneurs « membres ».
 * SUP_CONF / SUP_GUIDES : répertoires de configuration et de guides, pour les essais d'injection de défaut.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { parse } from 'yaml';

const R = new URL('../../', import.meta.url).pathname;
const CONF = process.env['SUP_CONF'] ?? join(R, 'infra/supervision');
const GUIDES = process.env['SUP_GUIDES'] ?? join(R, 'docs/exploitation/guides');
const PYTHON =
  'mirror.gcr.io/library/python:3.13-slim@sha256:168d3a5d10f2152f8e8d77b6843ac82c22a846cfefeef7afdf9aa630404e82a7';

const docker = (...a: string[]): string =>
  execFileSync('docker', a, { encoding: 'utf8', stdio: 'pipe', maxBuffer: 64 << 20 }).trim();
const sondeTexte = (url: string, entetes: string[] = []): { code: number; sortie: string; erreur: string } => {
  const h = entetes.flatMap((x) => ['--header', x]);
  const r = spawnSync('docker', ['exec', 'sup-client', 'wget', '-S', '-q', '-O-', ...h, url], {
    encoding: 'utf8',
    timeout: 60_000,
  });
  return { code: r.status ?? -1, sortie: r.stdout, erreur: r.stderr };
};
const json = (url: string, entetes: string[] = []): unknown => {
  const r = sondeTexte(url, entetes);
  if (r.code !== 0) throw new Error(`${url} : ${r.erreur.slice(0, 300)}`);
  return JSON.parse(r.sortie);
};
const reseaux = (c: string): string[] => {
  const l = JSON.parse(docker('inspect', c)) as { NetworkSettings: { Networks: Record<string, unknown> } }[];
  return Object.keys(l[0]?.NetworkSettings.Networks ?? {});
};
const pause = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
async function attendre<T>(quoi: string, essai: () => T | undefined | false, ms: number, pas = 3000): Promise<T> {
  const fin = Date.now() + ms;
  for (;;) {
    let v: T | undefined | false;
    try {
      v = essai();
    } catch {
      v = undefined;
    }
    if (v !== undefined && v !== false) return v;
    if (Date.now() > fin) throw new Error(`délai dépassé : ${quoi}`);
    await pause(pas);
  }
}

interface Recu {
  recu_a: number;
  charge: {
    status: string;
    alerts: { status: string; labels: Record<string, string>; annotations: Record<string, string> }[];
  };
}
/** Notifications reçues par une passerelle SMS d'essai (conteneur distinct, autre réseau). */
const recus = (passerelle: string): Recu[] =>
  docker('exec', passerelle, 'cat', '/recus/recus.jsonl')
    .split('\n')
    .filter((l) => l !== '')
    .map((l) => JSON.parse(l) as Recu);
const recuAlerte = (passerelle: string, nom: string, statut: 'firing' | 'resolved', depuis: number) =>
  recus(passerelle)
    .filter((r) => r.recu_a >= depuis)
    .flatMap((r) => r.charge.alerts)
    .find((a) => a.labels['alertname'] === nom && a.status === statut);

interface AlerteAM {
  labels: Record<string, string>;
  annotations: Record<string, string>;
  status: { state: string };
}
const alertesAM = (am = 'sup-alertmanager'): AlerteAM[] => json(`http://${am}:9093/api/v2/alerts`) as AlerteAM[];
const alerteAM = (nom: string): AlerteAM | undefined => alertesAM().find((a) => a.labels['alertname'] === nom);

/** Remplit réellement le volume /donnees du nœud (100 Mio) à pct %. */
function remplir(pct: number): void {
  docker(
    'exec',
    'sup-noeud',
    'sh',
    '-c',
    `rm -f /donnees/remplissage; dd if=/dev/zero of=/donnees/remplissage bs=1M count=${String(pct)} 2>/dev/null; sync`,
  );
}
/** Alertes critiques dont le guide a été rejoué dans CE fichier (OBS-06). */
const rejouees = new Set<string>();
/** Exécute l'action écrite dans le guide (bloc « essai ») et note l'alerte comme rejouée. */
function rejouer(alerte: string, guide: string): void {
  const r = spawnSync('sh', ['-c', guideEssai(guide)], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`guide ${guide} : essai en échec : ${r.stderr}`);
  rejouees.add(alerte);
}
function capteur(metrique: string, ressource: string, valeur: number): void {
  docker('exec', 'sup-capteurs', 'sh', '/capteur.sh', metrique, ressource, String(valeur));
}
function guideEssai(nom: string): string {
  const t = readFileSync(join(GUIDES, `${nom}.md`), 'utf8');
  const m = /```essai\n([\s\S]*?)\n```/.exec(t);
  if (m?.[1] === undefined) throw new Error(`${nom} : aucun bloc « essai »`);
  return m[1];
}

interface Regle {
  alert: string;
  expr: string;
  for?: string;
  labels: Record<string, string>;
  annotations: Record<string, string>;
}
const regles = (f: string): Regle[] =>
  (parse(readFileSync(f, 'utf8')) as { groups: { rules: Regle[] }[] }).groups.flatMap((g) => g.rules);
const toutesRegles = [
  ...regles(join(CONF, 'prometheus/regles/alertes.yml')),
  ...regles(join(CONF, 'observateur/regles.yml')),
];

beforeAll(() => {
  execFileSync(join(R, 'infra/supervision/banc/banc.sh'), ['creer'], {
    encoding: 'utf8',
    stdio: 'pipe',
    env: { ...process.env, SUP_CONF: CONF },
    timeout: 400_000,
  });
}, 420_000);
afterAll(() => {
  if (process.env['SUP_GARDER'] === undefined) execFileSync(join(R, 'infra/supervision/banc/banc.sh'), ['detruire']);
}, 120_000);

describe('OBS-01 — règles d’alerte versionnées : gravité, ressource, cause probable, procédure', () => {
  it('OBS-01 : chaque règle porte gravité, ressource, cause probable et une procédure existante ; seuils du TDR §17.1', () => {
    expect(toutesRegles.length).toBeGreaterThanOrEqual(6);
    for (const r of toutesRegles) {
      expect(['moyenne', 'haute', 'critique'], r.alert).toContain(r.labels['severity']);
      for (const champ of ['resume', 'ressource', 'cause_probable', 'procedure']) {
        expect(r.annotations[champ] ?? '', `${r.alert}.${champ}`).not.toBe('');
      }
      const guide = join(GUIDES, (r.annotations['procedure'] ?? '').split('/').pop() ?? '');
      expect(readdirSync(GUIDES), r.alert).toContain(guide.split('/').pop());
    }
    const par = (n: string): Regle => toutesRegles.find((r) => r.alert === n) as Regle;
    expect(par('NoeudInjoignable').for).toBe('1m'); // « > 60 s »
    expect(par('SiteIndisponible').for).toBe('1m'); // 3 contrôles de 30 s (job « sites » à 30 s)
    expect(par('DisqueSeuil70').expr).toMatch(/>= 70 < 80/);
    expect(par('DisqueSeuil80').expr).toMatch(/>= 80 < 85/);
    expect(par('DisqueSeuil85').expr).toMatch(/>= 85$/);
    expect(par('DisqueSeuil85').labels['severity']).toBe('critique');
  });

  it('OBS-01 : disque réellement rempli à 72 % — alerte affichée par Alertmanager avec cause probable, ressource, procédure', async () => {
    remplir(72);
    const a = await attendre('DisqueSeuil70 affichée', () => alerteAM('DisqueSeuil70'), 150_000);
    expect(a.labels['severity']).toBe('moyenne');
    expect(a.annotations['cause_probable']).toMatch(/Croissance des données/);
    expect(a.annotations['ressource']).toContain('noeud-1');
    expect(a.annotations['ressource']).toContain('/donnees');
    expect(a.annotations['procedure']).toBe('docs/exploitation/guides/disque.md');
    expect(a.annotations['resume']).toMatch(/Disque à 72 %/);
    remplir(0);
  }, 240_000);

  it('OBS-01 : site réellement arrêté — SiteIndisponible apparaît après 3 contrôles de 30 s, jamais avant 60 s', async () => {
    const t0 = Date.now();
    docker('stop', 'sup-site-argent');
    try {
      const a = await attendre(
        'SiteIndisponible affichée',
        () => alertesAM().find((x) => x.labels['alertname'] === 'SiteIndisponible'),
        240_000,
        2000,
      );
      const delai = (Date.now() - t0) / 1000;
      expect(a.labels['classe']).toBe('argent');
      expect(a.annotations['ressource']).toContain('site-argent');
      expect(delai).toBeGreaterThanOrEqual(55); // pas de fausse alerte avant 60 s
      expect(delai).toBeLessThanOrEqual(200);
    } finally {
      docker('start', 'sup-site-argent');
    }
  }, 300_000);
});

describe('OBS-02 — alertes hautes et critiques aussi envoyées hors bande', () => {
  it('OBS-02 : le récepteur hors bande est hors du système supervisé (réseaux distincts)', () => {
    expect(reseaux('sup-passerelle-sms')).toEqual(['sup-hors-bande']);
    expect(reseaux('sup-obs-sms')).toEqual(['sup-obs-hb']);
    expect(reseaux('sup-noeud')).not.toContain('sup-hors-bande');
  });

  it('OBS-02 : alerte moyenne (disque 72 %) affichée mais NON envoyée hors bande', async () => {
    const t0 = Date.now() / 1000;
    remplir(72);
    await attendre('DisqueSeuil70 affichée', () => alerteAM('DisqueSeuil70'), 150_000);
    await pause(40_000); // bien au-delà de group_wait (10 s)
    expect(recuAlerte('sup-passerelle-sms', 'DisqueSeuil70', 'firing', t0)).toBeUndefined();
    remplir(0);
  }, 240_000);

  it('OBS-02 : alerte haute (disque 82 %) reçue hors bande, avec ressource, cause et procédure', async () => {
    const t0 = Date.now() / 1000;
    remplir(82);
    const a = await attendre(
      'DisqueSeuil80 reçue hors bande',
      () => recuAlerte('sup-passerelle-sms', 'DisqueSeuil80', 'firing', t0),
      200_000,
    );
    expect(a.labels['severity']).toBe('haute');
    expect(a.annotations['ressource']).toContain('noeud-1');
    expect(a.annotations['procedure']).toBe('docs/exploitation/guides/disque.md');
    remplir(0);
  }, 300_000);

  it('OBS-02 : alerte haute (nœud réellement arrêté) reçue hors bande, puis levée à son retour', async () => {
    const t0 = Date.now() / 1000;
    docker('stop', 'sup-noeud');
    try {
      const a = await attendre(
        'NoeudInjoignable reçue',
        () => recuAlerte('sup-passerelle-sms', 'NoeudInjoignable', 'firing', t0),
        240_000,
      );
      expect(a.labels['severity']).toBe('haute');
      expect(a.annotations['ressource']).toContain('noeud-1');
    } finally {
      docker('start', 'sup-noeud');
    }
    await attendre(
      'NoeudInjoignable levée',
      () => recuAlerte('sup-passerelle-sms', 'NoeudInjoignable', 'resolved', t0),
      200_000,
    );
  }, 540_000);

  it('OBS-02 + OBS-06 : alerte critique (disque 87 %) reçue hors bande ; le guide, rejoué, la résout', async () => {
    const t0 = Date.now() / 1000;
    remplir(87);
    const a = await attendre(
      'DisqueSeuil85 reçue',
      () => recuAlerte('sup-passerelle-sms', 'DisqueSeuil85', 'firing', t0),
      200_000,
    );
    expect(a.labels['severity']).toBe('critique');
    expect(a.annotations['procedure']).toBe('docs/exploitation/guides/disque-critique.md');
    // OBS-06 : on exécute l'action écrite dans le guide, rien d'autre.
    rejouer('DisqueSeuil85', 'disque-critique');
    await attendre(
      'DisqueSeuil85 levée',
      () => recuAlerte('sup-passerelle-sms', 'DisqueSeuil85', 'resolved', t0),
      200_000,
    );
    expect(alerteAM('DisqueSeuil85')).toBeUndefined();
  }, 540_000);
});

describe('OBS-03 — observateur extérieur qui surveille la supervision elle-même', () => {
  it('OBS-03 : supervision réellement arrêtée — l’observateur envoie SES alertes par sa propre passerelle ; le guide la relève', async () => {
    const t0 = Date.now() / 1000;
    // L'observateur n'a aucun lien avec le système supervisé ni avec l'Alertmanager principal.
    expect(reseaux('sup-obs-alertmanager')).not.toContain('sup-interne');
    expect(reseaux('sup-obs-alertmanager')).not.toContain('sup-hors-bande');
    docker('stop', 'sup-prometheus', 'sup-alertmanager'); // la « grappe » s'arrête : E-35 §17
    try {
      const a = await attendre(
        'SupervisionInjoignable reçue',
        () => recuAlerte('sup-obs-sms', 'SupervisionInjoignable', 'firing', t0),
        240_000,
      );
      expect(a.labels['severity']).toBe('critique');
      expect(a.annotations['procedure']).toBe('docs/exploitation/guides/supervision-injoignable.md');
      expect(recuAlerte('sup-passerelle-sms', 'SupervisionInjoignable', 'firing', t0)).toBeUndefined();
    } finally {
      rejouer('SupervisionInjoignable', 'supervision-injoignable'); // OBS-06
    }
    await attendre(
      'SupervisionInjoignable levée',
      () => recuAlerte('sup-obs-sms', 'SupervisionInjoignable', 'resolved', t0),
      240_000,
    );
  }, 600_000);
});

describe('OBS-04 — journaux structurés, cloisonnés par locataire, sans secrets, avec conservation', () => {
  const ecrire = (ligne: object): void => {
    docker('exec', 'sup-alloy-journaux', 'sh', '-c', `printf '%s\\n' '${JSON.stringify(ligne)}' >> /journaux/app.log`);
  };
  const requete = (locataire: string, flux: string): string => {
    const q = encodeURIComponent(flux);
    const r = sondeTexte(`http://sup-loki:3100/loki/api/v1/query_range?query=${q}&limit=100&since=1h`, [
      `X-Scope-OrgID: ${locataire}`,
    ]);
    return r.code === 0 ? r.sortie : '';
  };

  it('OBS-04 : masquage des secrets et des données de santé AVANT stockage ; isolement entre locataires', async () => {
    ecrire({
      locataire: 'alpha',
      type: 'app',
      niveau: 'info',
      msg: 'connexion-alpha',
      password: 'hunter2-SECRET',
      sante: 'diabete-type-2',
      entete: 'Authorization: Bearer abc.def.ghi-JETON',
    });
    // Clé privée FACTICE (jamais une vraie clé) : en-tête PEM construit ici pour ne pas figurer en clair dans le dépôt.
    const genre = ['RSA', 'PRIVATE'].join(' ');
    const enTete = `-----BEGIN ${genre} KEY-----`;
    const pied = `-----END ${genre} KEY-----`;
    ecrire({
      locataire: 'alpha',
      type: 'app',
      niveau: 'info',
      msg: 'cle-pem-alpha-unique',
      detail: `${enTete}\nFAUSSECLEESSAIMARQUEURPEM0123456789\n${pied}`,
    });
    ecrire({ locataire: 'beta', type: 'app', niveau: 'info', msg: 'connexion-beta-unique' });
    ecrire({ locataire: 'alpha', type: 'audit', niveau: 'info', msg: 'audit-alpha-unique' });
    ecrire({ type: 'app', niveau: 'info', msg: 'sans-locataire-unique' });
    const alpha = await attendre(
      'journal alpha stocké',
      () => {
        const t = requete('alpha', '{type="app"}');
        return t.includes('connexion-alpha') ? t : undefined;
      },
      120_000,
    );
    for (const secret of ['hunter2-SECRET', 'abc.def.ghi-JETON', 'diabete-type-2']) expect(alpha).not.toContain(secret);
    expect(alpha).toContain('[MASQUE]');
    // Une clé privée (PEM factice) est masquée avant tout stockage : ni l'en-tête, ni le corps, ni le pied ne passent.
    const pem = await attendre(
      'journal à clé privée factice stocké',
      () => {
        const t = requete('alpha', '{type="app"}');
        return t.includes('cle-pem-alpha-unique') ? t : undefined;
      },
      120_000,
    );
    for (const fragment of ['FAUSSECLEESSAIMARQUEURPEM0123456789', 'BEGIN RSA PRIVATE KEY', 'END RSA PRIVATE KEY'])
      expect(pem).not.toContain(fragment);
    const beta = await attendre(
      'journal beta stocké',
      () => {
        const t = requete('beta', '{type="app"}');
        return t.includes('connexion-beta-unique') ? t : undefined;
      },
      60_000,
    );
    expect(beta).not.toContain('connexion-alpha');
    expect(alpha).not.toContain('connexion-beta-unique');
    expect(requete('beta', '{type="audit"}')).not.toContain('audit-alpha-unique');
    expect(requete('alpha', '{type="audit"}')).toContain('audit-alpha-unique');
    // Un journal sans locataire n'est stocké pour personne.
    for (const t of ['alpha', 'beta', 'fake'])
      expect(requete(t, '{type="app"}')).not.toContain('sans-locataire-unique');
    // Pas de requête sans identité de locataire.
    const sans = sondeTexte('http://sup-loki:3100/loki/api/v1/query_range?query=%7Btype%3D%22app%22%7D');
    expect(sans.code).not.toBe(0);
    expect(sans.erreur).toMatch(/401/);
  }, 300_000);

  it('OBS-04 : conservation configurée à 30 j (applications) et 1 an (audit) et appliquée par le compacteur', () => {
    const c = parse(readFileSync(join(CONF, 'loki/loki.yml'), 'utf8')) as {
      auth_enabled: boolean;
      limits_config: { retention_period: string; retention_stream: { selector: string; period: string }[] };
      compactor: { retention_enabled: boolean };
    };
    expect(c.auth_enabled).toBe(true);
    expect(c.limits_config.retention_period).toBe('720h');
    expect(c.limits_config.retention_stream).toEqual([
      expect.objectContaining({ selector: '{type="audit"}', period: '8760h' }),
    ]);
    expect(c.compactor.retention_enabled).toBe(true);
    // Configuration effectivement chargée par le Loki en marche (la durée réelle de 30 j / 1 an : non vérifié).
    const effective = sondeTexte('http://sup-loki:3100/config').sortie;
    expect(effective).toMatch(/retention_period: 30d/);
    expect(effective).toMatch(/period: 1y/);
    expect(effective).toMatch(/retention_enabled: true/);
  });
});

describe('OBS-05 — objectifs de service et budget d’erreur par classe', () => {
  it('OBS-05 : objectifs du rapport = TDR §8.5 ; interruption réelle d’un site de classe Bronze mesurée dans le rapport', async () => {
    const tdr = readFileSync(join(R, 'docs/tdr/SouverainNet_TDR_v2.1.md'), 'utf8');
    const ligne = tdr.split('\n').find((l) => l.startsWith('| Disponibilité mensuelle visée'));
    const [statique, bronze, argent, or] = (ligne ?? '')
      .split('|')
      .slice(2, 6)
      .map((c) => Number(c.replace(',', '.').replace('%', '').trim()));
    const objectifs = JSON.parse(readFileSync(join(CONF, 'objectifs-classes.json'), 'utf8')) as Record<string, number>;
    expect([objectifs['statique'], objectifs['bronze'], objectifs['argent'], objectifs['or']]).toEqual([
      statique,
      bronze,
      argent,
      or,
    ]);

    // Mesure honnête : la fenêtre ne commence qu'une fois la collecte établie (≥ 2 contrôles réussis par site).
    const q = encodeURIComponent('min(count_over_time((up{job="sites"} == 1)[10m:]))');
    await attendre(
      'collecte des sites établie',
      () => {
        const r = (
          json(`http://sup-prometheus:9090/api/v1/query?query=${q}`) as {
            data: { result: { value: [number, string] }[] };
          }
        ).data.result[0];
        return r !== undefined && Number(r.value[1]) >= 2 ? true : undefined;
      },
      200_000,
      5000,
    );
    const debutMesure = Date.now() / 1000;
    const arret = Date.now();
    docker('stop', 'sup-site-bronze');
    await pause(75_000);
    docker('start', 'sup-site-bronze');
    const dureeReelle = (Date.now() - arret) / 1000;
    await pause(70_000); // au moins deux contrôles de retour
    // La couverture se compte en contrôles de 30 s entiers : sur une fenêtre courte, un contrôle de plus ou de moins
    // pèse jusqu'à 20 points (4 contrôles sur 145 s = 83 %). On mesure donc sur au moins 300 s (écart ≤ 10 points).
    while (Date.now() / 1000 - debutMesure < 300) await pause(5_000);
    const fenetre = Math.ceil(Date.now() / 1000 - debutMesure);
    const sortie = docker(
      'run',
      '--rm',
      '--network',
      'sup-interne',
      '-v',
      `${CONF}:/s:ro`,
      PYTHON,
      'python3',
      '-I',
      '/s/rapport_mensuel.py',
      '--prometheus',
      'http://sup-prometheus:9090',
      '--fenetre',
      `${String(fenetre)}s`,
      '--json',
    );
    const rapport = JSON.parse(sortie) as {
      classe: string;
      mesure: boolean;
      indisponibilite_s?: number;
      budget_s?: number;
      objectif_tenu?: boolean;
      couverture_pct?: number;
      objectif_pct: number;
    }[];
    const classe = (n: string): (typeof rapport)[number] => {
      const l = rapport.find((x) => x.classe === n);
      if (l === undefined) throw new Error(`classe absente : ${n}`);
      return l;
    };
    expect(classe('bronze').indisponibilite_s ?? 0).toBeGreaterThanOrEqual(dureeReelle - 45);
    expect(classe('bronze').indisponibilite_s ?? 0).toBeLessThanOrEqual(dureeReelle + 45);
    expect(classe('bronze').objectif_tenu).toBe(false); // 75 s d'arrêt sur quelques minutes : bien au-delà de 1 %
    expect(classe('bronze').budget_s).toBeCloseTo(fenetre * 0.01, 0);
    expect(classe('bronze').couverture_pct ?? 0).toBeGreaterThanOrEqual(85);
    expect(classe('statique').mesure).toBe(false); // aucune mesure : jamais inventée
    // La classe Argent n'a connu AUCUNE interruption dans cette fenêtre mais a été arrêtée plus tôt (OBS-01).
    expect(classe('argent').mesure).toBe(true);
  }, 480_000);
});

describe('OBS-01 — collecte réellement branchée sur le banc', () => {
  it('OBS-01 : les séries mémoire du nœud (source de MemoireNoeud) sont collectées par Prometheus ; les cibles d’essai répondent', async () => {
    const requete = (q: string): number =>
      Number(
        (
          json(`http://sup-prometheus:9090/api/v1/query?query=${encodeURIComponent(q)}`) as {
            data: { result: { value: [number, string] }[] };
          }
        ).data.result[0]?.value[1] ?? Number.NaN,
      );
    await attendre(
      'séries mémoire collectées',
      () => (requete('node_memory_MemAvailable_bytes{job="noeuds"}') > 0 ? true : undefined),
      120_000,
      5000,
    );
    expect(requete('node_memory_MemTotal_bytes{job="noeuds"}')).toBeGreaterThan(0);
    // Les règles MemoireNoeud (> 90 % pendant 10 min) lisent ces séries : le rapport de mémoire utilisée est calculable.
    const pct = requete(
      '100 * (1 - node_memory_MemAvailable_bytes{job="noeuds"} / node_memory_MemTotal_bytes{job="noeuds"})',
    );
    expect(pct).toBeGreaterThanOrEqual(0);
    expect(pct).toBeLessThanOrEqual(100);
    for (const job of ['capteurs', 'grappe']) expect(requete(`up{job="${job}"}`), job).toBe(1);
  });
});

describe('OBS-01 + OBS-02 + OBS-06 — alertes critiques provoquées sur le banc, reçues hors bande, guide rejoué', () => {
  const POST = (url: string, corps: string): string => {
    const r = spawnSync(
      'docker',
      [
        'exec',
        'sup-client',
        'wget',
        '-q',
        '-O-',
        '--header',
        'Content-Type: application/json',
        '--post-data',
        corps,
        url,
      ],
      { encoding: 'utf8', timeout: 60_000 },
    );
    if (r.status !== 0) throw new Error(`${url} : ${r.stderr.slice(0, 300)}`);
    return r.stdout;
  };

  it('OBS-01 : le tableau de bord Grafana est provisionné (tableau d’alertes, sources Prometheus et Alertmanager)', () => {
    const t = json('http://sup-grafana:3000/api/dashboards/uid/souverain-alertes') as {
      dashboard: { title: string; panels: { targets: { expr: string }[] }[] };
    };
    expect(t.dashboard.title).toMatch(/alertes/);
    expect(t.dashboard.panels.some((p) => p.targets.some((x) => x.expr.includes('ALERTS{alertstate="firing"}')))).toBe(
      true,
    );
    const sources = json('http://sup-grafana:3000/api/datasources') as { uid: string; type: string }[];
    expect(sources.map((x) => `${x.type}:${x.uid}`).sort()).toEqual([
      'alertmanager:alertmanager',
      'prometheus:prometheus',
    ]);
  });

  it('OBS-01 + OBS-02 + OBS-06 : eau détectée (capteur) — LocalEauDetectee critique, vue dans Grafana, reçue hors bande ; guide rejoué', async () => {
    const t0 = Date.now() / 1000;
    capteur('local_eau_detectee', 'local-1', 1);
    const a = await attendre(
      'LocalEauDetectee reçue',
      () => recuAlerte('sup-passerelle-sms', 'LocalEauDetectee', 'firing', t0),
      200_000,
    );
    expect(a.labels['severity']).toBe('critique');
    expect(a.annotations['ressource']).toBe('local-1');
    expect(a.annotations['procedure']).toBe('docs/exploitation/guides/local.md');
    // Tableau de bord : l'alerte et ses annotations (cause probable, ressource, procédure) sont lisibles via Grafana.
    const viaGrafana = (
      json('http://sup-grafana:3000/api/datasources/proxy/uid/alertmanager/api/v2/alerts') as AlerteAM[]
    ).find((x) => x.labels['alertname'] === 'LocalEauDetectee');
    expect(viaGrafana?.annotations['cause_probable']).toMatch(/Fuite/);
    expect(viaGrafana?.annotations['procedure']).toBe('docs/exploitation/guides/local.md');
    const q = JSON.parse(
      POST(
        'http://sup-grafana:3000/api/ds/query',
        JSON.stringify({
          from: 'now-5m',
          to: 'now',
          queries: [
            {
              refId: 'A',
              datasource: { uid: 'prometheus', type: 'prometheus' },
              expr: 'ALERTS{alertstate="firing",alertname="LocalEauDetectee"}',
              instant: true,
            },
          ],
        }),
      ),
    ) as { results: { A: { frames: { data: { values: unknown[][] }[] }[] } } };
    expect(q.results.A.frames.length).toBeGreaterThan(0);
    rejouer('LocalEauDetectee', 'local');
    await attendre(
      'LocalEauDetectee levée',
      () => recuAlerte('sup-passerelle-sms', 'LocalEauDetectee', 'resolved', t0),
      200_000,
    );
  }, 420_000);

  it('OBS-01 + OBS-02 + OBS-06 : fumée détectée (capteur) — LocalFumeeDetectee critique reçue hors bande ; guide rejoué', async () => {
    const t0 = Date.now() / 1000;
    capteur('local_fumee_detectee', 'local-1', 1);
    const a = await attendre(
      'LocalFumeeDetectee reçue',
      () => recuAlerte('sup-passerelle-sms', 'LocalFumeeDetectee', 'firing', t0),
      200_000,
    );
    expect(a.labels['severity']).toBe('critique');
    expect(a.annotations['procedure']).toBe('docs/exploitation/guides/local.md');
    rejouer('LocalFumeeDetectee', 'local');
    await attendre(
      'LocalFumeeDetectee levée',
      () => recuAlerte('sup-passerelle-sms', 'LocalFumeeDetectee', 'resolved', t0),
      200_000,
    );
  }, 420_000);

  it('OBS-01 + OBS-02 + OBS-06 : batterie à 35 % (haute) puis 15 % (critique) — reçues hors bande ; guide rejoué', async () => {
    const t0 = Date.now() / 1000;
    capteur('batterie_charge_pourcent', 'onduleur-1', 35);
    const h = await attendre(
      'BatterieSous40 reçue',
      () => recuAlerte('sup-passerelle-sms', 'BatterieSous40', 'firing', t0),
      200_000,
    );
    expect(h.labels['severity']).toBe('haute');
    expect(recuAlerte('sup-passerelle-sms', 'BatterieSous20', 'firing', t0)).toBeUndefined();
    capteur('batterie_charge_pourcent', 'onduleur-1', 15);
    const c = await attendre(
      'BatterieSous20 reçue',
      () => recuAlerte('sup-passerelle-sms', 'BatterieSous20', 'firing', t0),
      200_000,
    );
    expect(c.labels['severity']).toBe('critique');
    expect(c.annotations['ressource']).toBe('onduleur-1');
    expect(c.annotations['procedure']).toBe('docs/exploitation/guides/batterie.md');
    rejouer('BatterieSous20', 'batterie');
    await attendre(
      'BatterieSous20 levée',
      () => recuAlerte('sup-passerelle-sms', 'BatterieSous20', 'resolved', t0),
      200_000,
    );
  }, 600_000);

  it('OBS-01 + OBS-02 + OBS-06 : disjoncteur de remédiation ouvert — RemediationDisjoncteurDeclenche critique reçue hors bande ; guide rejoué', async () => {
    const t0 = Date.now() / 1000;
    capteur('remediation_disjoncteur_ouvert', 'region-1', 1);
    const a = await attendre(
      'RemediationDisjoncteurDeclenche reçue',
      () => recuAlerte('sup-passerelle-sms', 'RemediationDisjoncteurDeclenche', 'firing', t0),
      200_000,
    );
    expect(a.labels['severity']).toBe('critique');
    expect(a.annotations['procedure']).toBe('docs/exploitation/guides/remediation-disjoncteur.md');
    rejouer('RemediationDisjoncteurDeclenche', 'remediation-disjoncteur');
    await attendre(
      'RemediationDisjoncteurDeclenche levée',
      () => recuAlerte('sup-passerelle-sms', 'RemediationDisjoncteurDeclenche', 'resolved', t0),
      200_000,
    );
  }, 420_000);

  it('OBS-01 + OBS-02 + OBS-06 : un membre de grappe arrêté (QuorumMenace) puis un second (QuorumPerdu) — reçues hors bande ; guide rejoué', async () => {
    const t0 = Date.now() / 1000;
    try {
      docker('stop', 'sup-membre-1');
      const m = await attendre(
        'QuorumMenace reçue',
        () => recuAlerte('sup-passerelle-sms', 'QuorumMenace', 'firing', t0),
        200_000,
      );
      expect(m.labels['severity']).toBe('critique');
      expect(m.annotations['procedure']).toBe('docs/exploitation/guides/quorum.md');
      expect(recuAlerte('sup-passerelle-sms', 'QuorumPerdu', 'firing', t0)).toBeUndefined();
      docker('stop', 'sup-membre-2');
      const p = await attendre(
        'QuorumPerdu reçue',
        () => recuAlerte('sup-passerelle-sms', 'QuorumPerdu', 'firing', t0),
        200_000,
      );
      expect(p.labels['severity']).toBe('critique');
      expect(p.annotations['ressource']).toBe('grappe-1');
      rejouer('QuorumPerdu', 'quorum');
      rejouees.add('QuorumMenace');
    } finally {
      docker('start', 'sup-membre-1', 'sup-membre-2', 'sup-membre-3');
    }
    await attendre('QuorumPerdu levée', () => recuAlerte('sup-passerelle-sms', 'QuorumPerdu', 'resolved', t0), 200_000);
    await attendre(
      'QuorumMenace levée',
      () => recuAlerte('sup-passerelle-sms', 'QuorumMenace', 'resolved', t0),
      200_000,
    );
  }, 700_000);
});

describe('OBS-06 — un guide d’intervention par alerte critique, testé', () => {
  it('OBS-06 : toute alerte critique chargée a un guide complet ; chaque guide critique a été rejoué par un essai de ce fichier', () => {
    const critiques = toutesRegles.filter((r) => r.labels['severity'] === 'critique');
    // Une alerte critique chargée dont le guide n'a pas été rejoué plus haut (disque 87 %, supervision arrêtée, eau,
    // fumée, batterie, disjoncteur, quorum) fait échouer ce test : aucune exception.
    expect(critiques.map((r) => r.alert).sort()).toEqual([...rejouees].sort());
    expect(critiques.length).toBe(8);
    for (const r of critiques) {
      const t = readFileSync(join(GUIDES, (r.annotations['procedure'] ?? '').split('/').pop() ?? ''), 'utf8');
      for (const s of ['## Symptôme', '## Vérifications', '## Action', '## Retour à la normale', '## Compte rendu']) {
        expect(t, `${r.alert} ${s}`).toContain(s);
      }
      expect(t).toContain(`\`${r.alert}\``);
      expect(guideEssai((r.annotations['procedure'] ?? '').split('/').pop()?.replace(/\.md$/, '') ?? '')).not.toBe('');
    }
    const modele = readFileSync(join(R, 'docs/exploitation/compte-rendu-incident.md'), 'utf8');
    expect(modele).toMatch(/5 jours ouvrés/);
  });
});
