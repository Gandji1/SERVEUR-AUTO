/**
 * T3-05 — OBS-01 : une règle d'alerte par ligne du tableau du TDR §17.1, éprouvée par `promtool test rules`
 * exécuté dans l'image Prometheus du banc (même digest que infra/supervision/banc/banc.sh). Pour chaque règle :
 * une série qui franchit le seuil déclenche l'alerte avec la bonne gravité ; une série juste en dessous n'en
 * déclenche aucune. Aucun banc sup-* n'est démarré.
 *
 * Limite, « non vérifié » : les métriques injectées sont celles que la règle ATTEND (infra/supervision/README.md) ;
 * aucun exporteur réel ne les produit encore. Seule l'évaluation des règles est prouvée.
 * Les 6 alertes critiques dont le guide n'est pas rejoué sur le banc (OBS-06) sont dans
 * infra/supervision/prometheus/en-attente/, NON chargé par Prometheus : promtool seulement, non vérifié.
 * OBS01_REGLES / OBS01_ATTENTE : répertoires des règles chargées / en attente, pour les essais d'injection de défaut.
 */
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { parse } from 'yaml';

const R = new URL('../../', import.meta.url).pathname;
const REGLES = process.env['OBS01_REGLES'] ?? join(R, 'infra/supervision/prometheus/regles');
const ATTENTE = process.env['OBS01_ATTENTE'] ?? join(R, 'infra/supervision/prometheus/en-attente');
const FICHIER_ATTENTE = 'critiques-en-attente-de-rejeu.yml';
const EN_ATTENTE = [
  'BatterieSous20',
  'LocalEauDetectee',
  'LocalFumeeDetectee',
  'QuorumMenace',
  'QuorumPerdu',
  'RemediationDisjoncteurDeclenche',
];
const banc = readFileSync(join(R, 'infra/supervision/banc/banc.sh'), 'utf8');
const PROM = /^PROM=(\S+)/m.exec(banc)?.[1] ?? '';

type Serie = [selecteur: string, valeurs: string];
interface Cas {
  series: Serie[];
  /** Étiquettes attendues sur l'alerte, en plus de la gravité. */
  labels: Record<string, string>;
  /** Valeur de l'expression (gabarit `$value` des annotations). */
  valeur: number;
  /** Instant d'évaluation (défaut 25m) et pas des séries (défaut 1m). */
  a?: string;
  pas?: string;
}
interface Essai {
  alerte: string;
  gravite: 'moyenne' | 'haute' | 'critique';
  feux: Cas[];
  calmes: Cas[];
}

const n = (metrique: string, etiq: string, v: number | string): Serie => [`${metrique}{${etiq}}`, `${String(v)}x30`];
const noeud = 'job="noeuds",ressource="n1"';
const L = { job: 'noeuds', ressource: 'n1' };
const R1 = 'ressource="g1"';
const L1 = { ressource: 'g1' };
const H = 3600;
const JOUR = 86400;
const site = (c200: number, c500: number): Serie[] => [
  ['http_requests_total{job="sites",ressource="s1",classe="A",code="200"}', `0+${String(c200)}x30`],
  ['http_requests_total{job="sites",ressource="s1",classe="A",code="500"}', `0+${String(c500)}x30`],
];
const SITE = { ressource: 's1', classe: 'A' };
const pile = (v: number): Cas => ({ series: [n('batterie_charge_pourcent', R1, v)], labels: L1, valeur: v });
const simple = (metrique: string, v: number, etiq = R1, labels: Record<string, string> = L1): Cas => ({
  series: [n(metrique, etiq, v)],
  labels,
  valeur: v,
});
const duo = (m1: string, v1: number, m2: string, v2: number): Cas => ({
  series: [n(m1, R1, v1), n(m2, R1, v2)],
  labels: L1,
  valeur: v1,
});
const mem = (dispo: number): Cas => ({
  series: [n('node_memory_MemTotal_bytes', noeud, 1000), n('node_memory_MemAvailable_bytes', noeud, dispo)],
  labels: L,
  valeur: 100 * (1 - dispo / 1000),
});
const temp = (t: number, metrique: string, seuil: string, etiq: string, labels: Record<string, string>): Cas => ({
  series: [n(metrique, etiq, t), n(seuil, etiq, 80)],
  labels,
  valeur: t,
});
const capteur = `${noeud},capteur="cpu"`;
const Lcap = { ressource: 'n1', capteur: 'cpu' }; // « on (ressource, capteur) » écarte « job »
// Les horodatages d'expiration sont comparés à time() à l'instant d'évaluation (25 min = 1500 s).
const expire = (metrique: string, jours: number): Cas => ({
  series: [n(metrique, R1, 1500 + jours * JOUR)],
  labels: L1,
  valeur: jours,
});

const ESSAIS: Essai[] = [
  {
    alerte: 'TauxErreurs5xx',
    gravite: 'moyenne',
    feux: [{ series: site(975, 25), labels: SITE, valeur: 2.5, a: '15m' }], // 2,5 %
    calmes: [{ series: site(981, 19), labels: SITE, valeur: 1.9, a: '15m' }], // 1,9 %
  },
  {
    alerte: 'QuorumPerdu',
    gravite: 'critique',
    feux: [duo('quorum_membres_vivants', 2, 'quorum_membres_requis', 3)],
    calmes: [duo('quorum_membres_vivants', 3, 'quorum_membres_requis', 3)],
  },
  {
    alerte: 'QuorumMenace',
    gravite: 'critique',
    feux: [duo('quorum_membres_vivants', 3, 'quorum_membres_requis', 3)],
    calmes: [duo('quorum_membres_vivants', 4, 'quorum_membres_requis', 3)],
  },
  {
    alerte: 'ReplicationEnRetard',
    gravite: 'haute',
    feux: [simple('replication_retard_secondes', 31)],
    calmes: [simple('replication_retard_secondes', 30)],
  },
  {
    alerte: 'ReplicaSynchroneAbsente',
    gravite: 'haute',
    feux: [simple('replication_replicas_synchrones', 0)],
    calmes: [simple('replication_replicas_synchrones', 1)],
  },
  {
    alerte: 'MemoireNoeud',
    gravite: 'moyenne',
    feux: [{ ...mem(94), a: '15m' }], // 90,6 % depuis plus de 10 min
    calmes: [
      { ...mem(105), a: '15m' }, // 89,5 %
      // Dépassement en cours depuis 8 min seulement (< 10 min) : pas d'alerte (« pendant 10 min »).
      {
        series: [
          ['node_memory_MemTotal_bytes{job="noeuds",ressource="n1"}', '1000x30'],
          ['node_memory_MemAvailable_bytes{job="noeuds",ressource="n1"}', '94x12 200x18'],
        ],
        labels: L,
        valeur: 90.6,
        a: '8m',
      },
    ],
  },
  {
    alerte: 'TemperatureMateriel',
    gravite: 'haute',
    feux: [temp(71, 'temperature_materiel_celsius', 'temperature_materiel_seuil_constructeur_celsius', capteur, Lcap)],
    calmes: [
      temp(70, 'temperature_materiel_celsius', 'temperature_materiel_seuil_constructeur_celsius', capteur, Lcap),
    ],
  },
  {
    alerte: 'DnsEchecResolution',
    gravite: 'haute',
    feux: [simple('dns_resolution_succes', 0, `${R1},nom="amorcage"`, { ...L1, nom: 'amorcage' })],
    calmes: [simple('dns_resolution_succes', 1, `${R1},nom="amorcage"`, { ...L1, nom: 'amorcage' })],
  },
  {
    alerte: 'DnsSeriesDivergentes',
    gravite: 'haute',
    feux: [simple('dns_series_divergentes', 1)],
    calmes: [simple('dns_series_divergentes', 0)],
  },
  { alerte: 'BatterieSous40', gravite: 'haute', feux: [pile(39), pile(20)], calmes: [pile(40), pile(19)] },
  { alerte: 'BatterieSous20', gravite: 'critique', feux: [pile(19)], calmes: [pile(20), pile(39)] },
  {
    alerte: 'LocalTemperatureHaute',
    gravite: 'haute',
    feux: [temp(71, 'local_temperature_celsius', 'local_temperature_seuil_constructeur_celsius', R1, L1)],
    calmes: [temp(70, 'local_temperature_celsius', 'local_temperature_seuil_constructeur_celsius', R1, L1)],
  },
  {
    alerte: 'LocalHumiditeHorsPlage',
    gravite: 'haute',
    feux: [simple('local_humidite_pourcent', 19), simple('local_humidite_pourcent', 81)],
    calmes: [simple('local_humidite_pourcent', 20), simple('local_humidite_pourcent', 80)],
  },
  {
    alerte: 'LocalEauDetectee',
    gravite: 'critique',
    feux: [simple('local_eau_detectee', 1)],
    calmes: [simple('local_eau_detectee', 0)],
  },
  {
    alerte: 'LocalFumeeDetectee',
    gravite: 'critique',
    feux: [simple('local_fumee_detectee', 1)],
    calmes: [simple('local_fumee_detectee', 0)],
  },
  {
    alerte: 'GroupeElectrogeneEssaiEchoue',
    gravite: 'haute',
    feux: [simple('groupe_electrogene_dernier_essai_mensuel_succes', 0)],
    calmes: [simple('groupe_electrogene_dernier_essai_mensuel_succes', 1)],
  },
  {
    alerte: 'GroupeElectrogeneCarburantBas',
    gravite: 'haute',
    feux: [simple('groupe_electrogene_autonomie_carburant_heures', 23)],
    calmes: [simple('groupe_electrogene_autonomie_carburant_heures', 24)],
  },
  {
    alerte: 'SauvegardeEchec',
    gravite: 'haute',
    feux: [simple('sauvegarde_dernier_statut', 0)],
    calmes: [simple('sauvegarde_dernier_statut', 1)],
  },
  {
    // Évaluation à 30 h, séries au pas d'une heure : dernière réussite il y a 26 h + 1 min, puis exactement 26 h.
    alerte: 'SauvegardeAbsente26h',
    gravite: 'haute',
    feux: [{ ...simple('sauvegarde_derniere_reussite_timestamp_secondes', 30 * H - 26 * H - 60), a: '30h', pas: '1h' }],
    calmes: [{ ...simple('sauvegarde_derniere_reussite_timestamp_secondes', 30 * H - 26 * H), a: '30h', pas: '1h' }],
  },
  {
    alerte: 'ArchivageJournauxEnRetard',
    gravite: 'haute',
    feux: [simple('archivage_journaux_retard_secondes', 901)],
    calmes: [simple('archivage_journaux_retard_secondes', 900)],
  },
  {
    alerte: 'DomaineAmorcageExpirationProche',
    gravite: 'haute',
    feux: [expire('domaine_amorcage_expiration_timestamp_secondes', 89)],
    calmes: [expire('domaine_amorcage_expiration_timestamp_secondes', 90)],
  },
  {
    alerte: 'CertificatAmorcageExpirationProche',
    gravite: 'haute',
    feux: [expire('certificat_amorcage_expiration_timestamp_secondes', 29)],
    calmes: [expire('certificat_amorcage_expiration_timestamp_secondes', 30)],
  },
  {
    alerte: 'RemediationDisjoncteurDeclenche',
    gravite: 'critique',
    feux: [simple('remediation_disjoncteur_ouvert', 1)],
    calmes: [simple('remediation_disjoncteur_ouvert', 0)],
  },
];

const tmp = mkdtempSync(join(tmpdir(), 'obs01-'));
chmodSync(tmp, 0o755); // lisible par l'utilisateur non privilégié de l'image
afterAll(() => {
  rmSync(tmp, { recursive: true, force: true });
});

const fichierDe = (alerte: string): string =>
  EN_ATTENTE.includes(alerte) ? join(ATTENTE, FICHIER_ATTENTE) : join(REGLES, 'alertes.yml');
const regleDe = (alerte: string): { annotations: Record<string, string> } => {
  const r = (
    parse(readFileSync(fichierDe(alerte), 'utf8')) as {
      groups: { rules: { alert: string; annotations: Record<string, string> }[] }[];
    }
  ).groups
    .flatMap((g) => g.rules)
    .find((x) => x.alert === alerte);
  if (r === undefined) throw new Error(`règle absente : ${alerte}`);
  return r;
};
// Rend les gabarits `{{ $labels.k }}`, `{{ $value }}` et `{{ $value | printf "%.Nf" }}` des annotations.
const rendre = (tpl: string, c: Cas): string =>
  tpl
    .replace(/\{\{ \$labels\.(\w+) \}\}/g, (_m, k: string) => c.labels[k] ?? '')
    .replace(/\{\{ \$value \| printf "%\.(\d)f" \}\}/g, (_m, d: string) => c.valeur.toFixed(Number(d)))
    .replace(/\{\{ \$value \}\}/g, String(c.valeur));
const annotations = (alerte: string, c: Cas): Record<string, string> =>
  Object.fromEntries(Object.entries(regleDe(alerte).annotations).map(([k, v]) => [k, rendre(v, c)]));

function promtool(e: Essai): { code: number; sortie: string } {
  const groupe = (c: Cas, attendu: boolean) => ({
    interval: c.pas ?? '1m',
    input_series: c.series.map(([series, values]) => ({ series, values })),
    alert_rule_test: [
      {
        eval_time: c.a ?? '25m',
        alertname: e.alerte,
        exp_alerts: attendu
          ? [{ exp_labels: { severity: e.gravite, ...c.labels }, exp_annotations: annotations(e.alerte, c) }]
          : [],
      },
    ],
  });
  const fichier = {
    rule_files: [EN_ATTENTE.includes(e.alerte) ? `/attente/${FICHIER_ATTENTE}` : '/regles/alertes.yml'],
    evaluation_interval: '1m',
    tests: [...e.feux.map((c) => groupe(c, true)), ...e.calmes.map((c) => groupe(c, false))],
  };
  const f = join(tmp, `${e.alerte}.test.yml`); // JSON est du YAML valide
  writeFileSync(f, JSON.stringify(fichier), { mode: 0o644 });
  const r = spawnSync(
    'docker',
    [
      'run',
      '--rm',
      '--network=none',
      '-v',
      `${REGLES}:/regles:ro`,
      '-v',
      `${ATTENTE}:/attente:ro`,
      '-v',
      `${tmp}:/t:ro`,
      '--entrypoint',
      'promtool',
      PROM,
      'test',
      'rules',
      `/t/${e.alerte}.test.yml`,
    ],
    { encoding: 'utf8', timeout: 120_000 },
  );
  return { code: r.status ?? -1, sortie: `${r.stdout}${r.stderr}` };
}

describe('OBS-01 — promtool test rules : une règle par ligne du TDR §17.1', () => {
  it('OBS-01 : l’image Prometheus est celle du banc (digest figé)', () => {
    expect(PROM).toMatch(/^mirror\.gcr\.io\/prom\/prometheus:v[\d.]+@sha256:[0-9a-f]{64}$/);
  });

  it('OBS-01 : chaque règle du fichier a son essai, et chaque essai vise la gravité de la règle', () => {
    const lire = (f: string) =>
      (
        parse(readFileSync(f, 'utf8')) as {
          groups: { rules: { alert: string; labels: { severity: string } }[] }[];
        }
      ).groups.flatMap((g) => g.rules);
    const regles = [...lire(join(REGLES, 'alertes.yml')), ...lire(join(ATTENTE, FICHIER_ATTENTE))];
    const manquantes = [
      'TauxErreurs5xx',
      'QuorumPerdu',
      'QuorumMenace',
      'ReplicationEnRetard',
      'ReplicaSynchroneAbsente',
      'MemoireNoeud',
      'TemperatureMateriel',
      'DnsEchecResolution',
      'DnsSeriesDivergentes',
      'BatterieSous40',
      'BatterieSous20',
      'LocalTemperatureHaute',
      'LocalHumiditeHorsPlage',
      'LocalEauDetectee',
      'LocalFumeeDetectee',
      'GroupeElectrogeneEssaiEchoue',
      'GroupeElectrogeneCarburantBas',
      'SauvegardeEchec',
      'SauvegardeAbsente26h',
      'ArchivageJournauxEnRetard',
      'DomaineAmorcageExpirationProche',
      'CertificatAmorcageExpirationProche',
      'RemediationDisjoncteurDeclenche',
    ];
    expect(ESSAIS.map((e) => e.alerte).sort()).toEqual([...manquantes].sort());
    for (const e of ESSAIS) {
      expect(regles.find((r) => r.alert === e.alerte)?.labels.severity, e.alerte).toBe(e.gravite);
    }
  });

  it('OBS-01 / OBS-06 : les 6 critiques en attente ne sont PAS dans les règles chargées, et OBS-06 n’a aucune exception', () => {
    const chargees: string[] = [];
    for (const f of readdirSync(REGLES).filter((x) => x.endsWith('.yml'))) {
      const d = parse(readFileSync(join(REGLES, f), 'utf8')) as { groups: { rules: { alert: string }[] }[] };
      chargees.push(...d.groups.flatMap((g) => g.rules.map((r) => r.alert)));
    }
    for (const a of EN_ATTENTE) expect(chargees, a).not.toContain(a);
    // Le fichier en attente n'est référencé par aucun rule_files, et aucun glob des règles ne le couvre.
    for (const c of [
      'infra/supervision/prometheus/prometheus.yml',
      'infra/supervision/observateur/prometheus.yml',
      'infra/supervision/banc/banc.sh',
    ]) {
      expect(readFileSync(join(R, c), 'utf8'), c).not.toContain('en-attente');
    }
    const attente = (
      parse(readFileSync(join(ATTENTE, FICHIER_ATTENTE), 'utf8')) as { groups: { rules: { alert: string }[] }[] }
    ).groups.flatMap((g) => g.rules.map((r) => r.alert));
    expect(attente.sort()).toEqual([...EN_ATTENTE].sort());
    // Parmi les alertes chargées, seules les critiques DisqueSeuil85 et SupervisionInjoignable (OBS-06 d'origine).
    const sup = readFileSync(join(R, 'tests/infra/supervision.test.ts'), 'utf8');
    expect(sup).toContain("const rejoues = ['DisqueSeuil85', 'SupervisionInjoignable'];");
    expect(sup).not.toMatch(/nonRejoues|non rejoués|T3-05 \/ OBS-01/);
    expect(sup).toContain('expect(critiques.map((r) => r.alert).sort()).toEqual([...rejoues].sort());');
  });

  it.each(ESSAIS.map((e) => [e.alerte, e] as const))(
    'OBS-01 : %s — série au-dessus du seuil : alerte avec la bonne gravité ; série juste en dessous : aucune alerte',
    (_nom, e) => {
      const r = promtool(e);
      expect(r.sortie, r.sortie).toMatch(/SUCCESS/);
      expect(r.code).toBe(0);
    },
    120_000,
  );
});
