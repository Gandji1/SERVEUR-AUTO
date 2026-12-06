import type { Enregistrement } from '../domaine/zones-dns.js';
import type { PorteDns } from '../domaine/reconciliation-dns.js';

/**
 * PorteDns par l'API HTTP de PowerDNS Authoritative (ADR-10). L'API n'écoute que sur le réseau
 * d'administration (`webserver-allow-from`) ; la clé vient du coffre (ADR-40).
 *
 * Transferts authentifiés (§9.5) : chaque zone du primaire n'autorise le transfert qu'avec la clé TSIG
 * `cleTsig` ; chaque zone d'un secondaire transfère depuis le primaire avec cette même clé. Le catalogue de
 * zones de PowerDNS n'est PAS utilisé : les zones qu'il crée sur un secondaire n'héritent pas de la clé TSIG
 * et leur transfert est refusé (constaté sur PowerDNS 5.1.7).
 */
export interface AccesPowerDns {
  readonly primaire: { readonly api: string; readonly cle: string; readonly adresse: string };
  /** Secondaires, désignés par l'URL de leur API. */
  readonly secondaires: readonly { readonly api: string; readonly cle: string }[];
  readonly cleTsig: string;
}

interface ZoneApi {
  readonly name: string;
  readonly serial?: number;
  readonly rrsets?: readonly {
    readonly name: string;
    readonly type: string;
    readonly ttl: number;
    readonly records: readonly { readonly content: string; readonly disabled: boolean }[];
  }[];
}

async function appel(api: string, cle: string, methode: string, chemin: string, corps?: unknown): Promise<unknown> {
  const r = await fetch(`${api.replace(/\/$/, '')}/api/v1/servers/localhost${chemin}`, {
    method: methode,
    headers: { 'X-API-Key': cle, 'Content-Type': 'application/json' },
    ...(corps === undefined ? {} : { body: JSON.stringify(corps) }),
    signal: AbortSignal.timeout(5_000),
  });
  const texte = await r.text();
  if (r.status === 404 && methode === 'GET') return null;
  if (!r.ok) throw new Error(`PowerDNS ${methode} ${chemin} : ${String(r.status)} ${texte.slice(0, 300)}`);
  return texte === '' ? undefined : (JSON.parse(texte) as unknown);
}

const enApi = (r: Enregistrement): object => ({
  name: r.name,
  type: r.type,
  ttl: r.ttl,
  records: r.records.map((x) => ({ content: x.content, disabled: false })),
});

export function powerDns(a: AccesPowerDns): PorteDns {
  const p = a.primaire;
  const secondaire = (s: string): { api: string; cle: string } => {
    const t = a.secondaires.find((x) => x.api === s);
    if (t === undefined) throw new Error(`secondaire inconnu : ${s}`);
    return t;
  };
  return {
    secondaires: a.secondaires.map((s) => s.api),
    async zonePrimaire(zone) {
      const z = (await appel(p.api, p.cle, 'GET', `/zones/${encodeURIComponent(zone)}`)) as ZoneApi | null;
      if (z === null) return null;
      return (z.rrsets ?? []).map((r) => ({
        name: r.name,
        type: r.type,
        ttl: r.ttl,
        records: r.records.filter((x) => !x.disabled).map((x) => ({ content: x.content })),
      }));
    },
    async creerZonePrimaire(zone, rrsets) {
      await appel(p.api, p.cle, 'POST', '/zones', {
        name: zone,
        kind: 'Primary',
        // Le primaire avance lui-même le numéro de série à chaque modification par l'API, puis notifie.
        soa_edit_api: 'DEFAULT',
        master_tsig_key_ids: [a.cleTsig],
        rrsets: rrsets.map(enApi),
      });
    },
    async modifierZonePrimaire(zone, remplacer, supprimer) {
      await appel(p.api, p.cle, 'PATCH', `/zones/${encodeURIComponent(zone)}`, {
        rrsets: [
          ...remplacer.map((r) => ({ ...enApi(r), changetype: 'REPLACE' })),
          ...supprimer.map((r) => ({ name: r.name, type: r.type, changetype: 'DELETE' })),
        ],
      });
      // Notification immédiate des secondaires : sans elle, le primaire attend son cycle de vérification des
      // séries (jusqu'à 60 s, propagation mesurée à 36 s) — DNS-15 exige moins de 60 s de bout en bout.
      await appel(p.api, p.cle, 'PUT', `/zones/${encodeURIComponent(zone)}/notify`);
    },
    async zonesPrimaire() {
      const z = (await appel(p.api, p.cle, 'GET', '/zones')) as ZoneApi[];
      return z.map((x) => x.name);
    },
    async zonesSecondaire(s) {
      const t = secondaire(s);
      const z = (await appel(t.api, t.cle, 'GET', '/zones')) as ZoneApi[];
      return z.map((x) => x.name);
    },
    async creerZoneSecondaire(s, zone) {
      const t = secondaire(s);
      await appel(t.api, t.cle, 'POST', '/zones', {
        name: zone,
        kind: 'Secondary',
        masters: [p.adresse],
        slave_tsig_key_ids: [a.cleTsig],
      });
      // Premier transfert tout de suite, sans attendre le cycle de vérification du secondaire.
      await appel(t.api, t.cle, 'PUT', `/zones/${encodeURIComponent(zone)}/axfr-retrieve`);
    },
    async series(zone) {
      const lire = async (api: string, cle: string): Promise<number | null> => {
        try {
          const z = (await appel(api, cle, 'GET', `/zones/${encodeURIComponent(zone)}?rrsets=false`)) as ZoneApi | null;
          return typeof z?.serial === 'number' ? z.serial : null;
        } catch {
          return null;
        }
      };
      const r = new Map<string, number | null>([['primaire', await lire(p.api, p.cle)]]);
      for (const t of a.secondaires) r.set(t.api, await lire(t.api, t.cle));
      return r;
    },
  };
}
