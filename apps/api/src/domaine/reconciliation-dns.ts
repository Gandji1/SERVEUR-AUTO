/**
 * T2-02 — réconciliateur DNS (§9.5) : le registre (PostgreSQL) est la SEULE source de vérité (INV-05) ; le
 * primaire masqué en est une projection, recalculée et corrigée à chaque passage. Idempotent (INV-07) : un
 * second passage sans changement au registre n'écrit rien — le numéro de série n'avance donc pas et les
 * secondaires ne retransfèrent rien.
 */
import type pg from 'pg';
import {
  absolu,
  ETATS_RESOLUS,
  suivreSeries,
  type SuiviSeries,
  avecSerieServie,
  ecartZone,
  soa,
  zoneExtension,
  zoneSante,
  ZONE_SANTE,
  type Enregistrement,
  type NomRegistre,
  type ParametresZone,
} from './zones-dns.js';

type Client = pg.Pool | pg.PoolClient;

/** Accès aux serveurs faisant autorité. L'adaptateur réel parle à l'API de PowerDNS (infra/powerdns.ts). */
export interface PorteDns {
  readonly secondaires: readonly string[];
  zonePrimaire(zone: string): Promise<Enregistrement[] | null>;
  creerZonePrimaire(zone: string, rrsets: readonly Enregistrement[]): Promise<void>;
  modifierZonePrimaire(
    zone: string,
    remplacer: readonly Enregistrement[],
    supprimer: readonly { readonly name: string; readonly type: string }[],
  ): Promise<void>;
  zonesPrimaire(): Promise<string[]>;
  zonesSecondaire(secondaire: string): Promise<string[]>;
  /** Déclare la zone sur le secondaire (transfert signé depuis le primaire) et demande le premier transfert. */
  creerZoneSecondaire(secondaire: string, zone: string): Promise<void>;
  /**
   * DNS-15 : numéro de série de la zone sur le primaire (clé `primaire`) et sur chaque secondaire (clé : son
   * API) ; `null` si le serveur est injoignable ou n'a pas la zone.
   */
  series(zone: string): Promise<Map<string, number | null>>;
}

export interface ConfigurationDns {
  readonly parametres: ParametresZone;
  readonly zoneAmorcage: string;
  /** Enregistrements de la zone d'amorçage (activation, téléchargements, configuration signée — CLI-02). */
  readonly amorcage: readonly Enregistrement[];
  /** Noms servis par les passerelles de la plateforme (déploiements, T2-11). */
  readonly heberges: ReadonlySet<string>;
}

export interface Bilan {
  readonly creees: readonly string[];
  readonly modifiees: readonly { readonly zone: string; readonly remplaces: number; readonly supprimes: number }[];
  readonly declareesSurSecondaires: readonly { readonly secondaire: string; readonly zone: string }[];
  /** A et AAAA d'apex de noms hébergés : la plateforme en est l'unique source. */
  readonly ecartes: readonly string[];
  /** Zones du primaire qui ne viennent plus du registre (extension retirée) : signalées, jamais effacées seules. */
  readonly orphelines: readonly string[];
  /**
   * Secondaires injoignables à ce passage : signalés, sans bloquer le primaire ni les autres secondaires. Le
   * secondaire isolé continue de servir ; il rattrape par notification ou au rafraîchissement (DNS-15).
   */
  readonly secondairesInjoignables: readonly { readonly secondaire: string; readonly erreur: string }[];
}

const ETATS_PUBLIES = [
  'ACTIF',
  'EXPIRATION_PROCHE',
  'GRACE',
  'TRANSFERT_EN_ATTENTE',
  'SUSPENDU',
  'GRACE_SUSPENDUE',
] as const;

/** Lecture du registre : extensions actives, noms publiés et leurs enregistrements, en une transaction. */
export async function lireRegistre(c: Client): Promise<Map<string, NomRegistre[]>> {
  const ext = await c.query<{ nom: string }>("SELECT nom FROM extensions WHERE etat = 'ACTIVE' ORDER BY nom");
  const zones = new Map<string, NomRegistre[]>(ext.rows.map((r) => [r.nom, []]));
  const r = await c.query<{
    extension: string;
    etiquette: string;
    etat: string;
    titulaire: string | null;
    enregistrements: NomRegistre['enregistrements'];
  }>(
    `SELECT x.nom AS extension, n.etiquette, n.etat, n.titulaire_id::text AS titulaire,
            coalesce(jsonb_agg(jsonb_build_object('sousDomaine', e.sous_domaine, 'type', e.type, 'valeur', e.valeur,
                                                  'priorite', e.priorite, 'ttl', e.ttl)
                               ORDER BY e.sous_domaine, e.type, e.valeur) FILTER (WHERE e.id IS NOT NULL),
                     '[]'::jsonb) AS enregistrements
       FROM noms n
       JOIN extensions x ON x.id = n.extension_id AND x.etat = 'ACTIVE'
       LEFT JOIN enregistrements_dns e ON e.nom_id = n.id AND e.desactive_le IS NULL
      WHERE n.etat = ANY($1::text[])
      GROUP BY x.nom, n.etiquette, n.etat, n.titulaire_id
      ORDER BY x.nom, n.etiquette`,
    [ETATS_PUBLIES],
  );
  for (const l of r.rows) zones.get(l.extension)?.push(l);
  return zones;
}

export async function reconcilierDns(c: Client, porte: PorteDns, cfg: ConfigurationDns): Promise<Bilan> {
  const registre = await lireRegistre(c);
  // E-15 : titulaire de chaque nom RÉSOLU (§9.3), toutes extensions — seule cible admise d'un CNAME.
  const titulaires = new Map<string, string>();
  for (const [extension, noms] of registre)
    for (const n of noms)
      if (n.titulaire !== null && ETATS_RESOLUS.has(n.etat))
        titulaires.set(absolu(`${n.etiquette}.${extension}`), n.titulaire);
  const voulues = new Map<string, Enregistrement[]>();
  const ecartes: string[] = [];
  for (const [extension, noms] of registre) {
    const z = zoneExtension(extension, noms, cfg.heberges, cfg.parametres, titulaires);
    voulues.set(z.zone, z.rrsets);
    ecartes.push(...z.ecartes);
  }
  const amorcage = absolu(cfg.zoneAmorcage);
  voulues.set(amorcage, [
    { name: amorcage, type: 'SOA', ttl: 3600, records: [{ content: soa(cfg.parametres) }] },
    {
      name: amorcage,
      type: 'NS',
      ttl: 3600,
      records: cfg.parametres.serveursNoms.map((n) => ({ content: absolu(n) })),
    },
    ...cfg.amorcage.filter((r) => r.type !== 'SOA' && r.type !== 'NS'),
  ]);

  voulues.set(ZONE_SANTE, zoneSante(cfg.parametres));

  const creees: string[] = [];
  const modifiees: { zone: string; remplaces: number; supprimes: number }[] = [];
  for (const [zone, rrsets] of voulues) {
    const servie = await porte.zonePrimaire(zone);
    if (servie === null) {
      await porte.creerZonePrimaire(zone, rrsets);
      creees.push(zone);
      continue;
    }
    const soaServi = servie.find((r) => r.type === 'SOA');
    const { remplacer, supprimer } = ecartZone(
      rrsets.map((r) => avecSerieServie(r, soaServi)),
      servie,
    );
    if (remplacer.length > 0 || supprimer.length > 0) {
      await porte.modifierZonePrimaire(zone, remplacer, supprimer);
      modifiees.push({ zone, remplaces: remplacer.length, supprimes: supprimer.length });
    }
  }

  // Chaque secondaire porte TOUTES les zones servies : une zone absente d'un secondaire n'y serait jamais
  // transférée.
  const declareesSurSecondaires: { secondaire: string; zone: string }[] = [];
  const secondairesInjoignables: { secondaire: string; erreur: string }[] = [];
  for (const s of porte.secondaires) {
    try {
      const presentes = new Set((await porte.zonesSecondaire(s)).map((z) => z.toLowerCase()));
      for (const zone of voulues.keys())
        if (!presentes.has(zone)) {
          await porte.creerZoneSecondaire(s, zone);
          declareesSurSecondaires.push({ secondaire: s, zone });
        }
    } catch (e) {
      secondairesInjoignables.push({ secondaire: s, erreur: e instanceof Error ? e.message : String(e) });
    }
  }
  const orphelines = (await porte.zonesPrimaire()).filter((z) => !voulues.has(z.toLowerCase())).sort();
  return { creees, modifiees, declareesSurSecondaires, ecartes, orphelines, secondairesInjoignables };
}

/**
 * Tour de réconciliation du service de résolution (T2-02) : toute anomalie part en alerte — secondaire
 * injoignable, valeur écartée, zone orpheline, échec. Ne lève jamais : le tour suivant réessaie. La surveillance
 * des numéros de série (DNS-15) est un service distinct (`surveillerSeries`), indépendant de celui-ci.
 */
export async function tourReconciliationDns(
  c: Client,
  porte: PorteDns,
  cfg: ConfigurationDns,
  alerter: (message: string, champs: Record<string, unknown>) => void,
): Promise<Bilan | null> {
  try {
    const bilan = await reconcilierDns(c, porte, cfg);
    for (const s of bilan.secondairesInjoignables) alerter('DNS : secondaire injoignable', { ...s });
    if (bilan.ecartes.length > 0) alerter('DNS : enregistrements écartés', { ecartes: bilan.ecartes });
    if (bilan.orphelines.length > 0) alerter('DNS : zones orphelines sur le primaire', { zones: bilan.orphelines });
    return bilan;
  } catch (e) {
    alerter('DNS : réconciliation en échec', { erreur: e instanceof Error ? e.message : String(e) });
    return null;
  }
}

/** Réconciliation de fond : un tour toutes les `intervalleMs` (30 s par défaut), jamais deux à la fois. */
export function demarrerReconciliationDns(
  c: Client,
  porte: PorteDns,
  cfg: ConfigurationDns,
  alerter: (message: string, champs: Record<string, unknown>) => void,
  intervalleMs = 30_000,
): () => Promise<void> {
  let enCours: Promise<unknown> = Promise.resolve();
  const minuterie = setInterval(() => {
    enCours = enCours.then(() => tourReconciliationDns(c, porte, cfg, alerter));
  }, intervalleMs);
  minuterie.unref();
  return async () => {
    clearInterval(minuterie);
    await enCours;
  };
}

/** Zone dont les serveurs divergent depuis plus de 5 minutes (DNS-15). */
export interface DivergenceSeries {
  readonly zone: string;
  readonly enRetard: readonly string[];
}

/**
 * DNS-15 : surveillance de toutes les zones du primaire. `suivis` garde, d'un passage à l'autre, le début de
 * divergence de chaque zone ; une zone disparue du primaire en est retirée. Rend les zones en alerte.
 */
export async function surveillerSeries(
  porte: PorteDns,
  suivis: Map<string, SuiviSeries>,
  maintenant: Date,
): Promise<DivergenceSeries[]> {
  const zones = await porte.zonesPrimaire();
  for (const z of [...suivis.keys()]) if (!zones.includes(z)) suivis.delete(z);
  const alertes: DivergenceSeries[] = [];
  for (const zone of zones) {
    const r = suivreSeries(suivis.get(zone) ?? { divergeDepuis: null }, await porte.series(zone), maintenant);
    suivis.set(zone, r.suivi);
    if (r.alerte) alertes.push({ zone, enRetard: r.enRetard });
  }
  return alertes;
}
