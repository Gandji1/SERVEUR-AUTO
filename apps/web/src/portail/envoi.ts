/**
 * Envoi d'un paquet vers la plateforme (APP-03, API-04) : demande de dépôt, URL de parts présignées, envoi PARALLÈLE des parts
 * manquantes avec reprise (la même demande rend le même dépôt et la liste des parts déjà là), déclaration, assemblage, vérification.
 * Aucun plafond de taille ici : le garde-fou est le quota de disque de l'organisation (côté serveur).
 */
import type { ClientApi } from '../donnees/api.js';
import { sha256Blob } from './sha256.js';
import type { FormatDepot } from './paquet.js';

export interface DepotVue {
  readonly id: string;
  readonly etat: string;
  readonly parties: number;
  readonly partieOctets: number;
  readonly partiesDeposees?: number[];
  readonly refus?: { readonly code: string; readonly partie?: number };
}

export interface Progres {
  readonly phase: 'empreinte' | 'envoi' | 'assemblage' | 'verification';
  readonly octets: number;
  readonly total: number;
}

export class ErreurEnvoi extends Error {
  constructor(
    readonly code: 'PART_REFUSEE' | 'PARTS_MANQUANTES' | 'ANNULE' | 'DEPOT_REFUSE',
    readonly detail: string,
  ) {
    super(code);
  }
}

const sha256Part = async (b: Blob): Promise<string> => {
  const h = new Uint8Array(await crypto.subtle.digest('SHA-256', await b.arrayBuffer()));
  return Array.from(h, (x) => x.toString(16).padStart(2, '0')).join('');
};

export interface OptionsEnvoi {
  readonly api: ClientApi;
  readonly organisationId: string;
  readonly nature: 'code' | 'base';
  readonly format: FormatDepot;
  readonly blob: Blob;
  readonly applicationId?: string;
  readonly parallele?: number;
  readonly essais?: number;
  readonly progres: (p: Progres) => void;
  readonly signal?: AbortSignal;
  /** Pour les essais : remplace fetch (PUT présigné). */
  readonly put?: (url: string, corps: Blob, signal?: AbortSignal) => Promise<{ ok: boolean; status: number }>;
  readonly pause?: (ms: number) => Promise<void>;
}

const putParDefaut: NonNullable<OptionsEnvoi['put']> = async (url, corps, signal) => {
  const r = await fetch(url, { method: 'PUT', body: corps, ...(signal !== undefined ? { signal } : {}) });
  return { ok: r.ok, status: r.status };
};

export async function envoyer(o: OptionsEnvoi): Promise<DepotVue> {
  const total = o.blob.size;
  const sha256 = await sha256Blob(o.blob, (n) => {
    o.progres({ phase: 'empreinte', octets: n, total });
  });
  const base = '/depots-sources';
  let d = await o.api.ecrire<DepotVue>(base, {
    organisationId: o.organisationId,
    nature: o.nature,
    format: o.format,
    sha256,
    taille: total,
    ...(o.applicationId !== undefined ? { applicationId: o.applicationId } : {}),
  });
  if (d.etat === 'DEMANDE') {
    await envoyerParts(o, d);
    d = await o.api.ecrire<DepotVue>(`${base}/${d.id}/actions/finaliser`);
    o.progres({ phase: 'assemblage', octets: total, total });
  }
  if (d.etat === 'ENVOYE') {
    o.progres({ phase: 'verification', octets: total, total });
    d = await o.api.ecrire<DepotVue>(`${base}/${d.id}/actions/verifier`);
  }
  if (d.etat === 'REFUSE') throw new ErreurEnvoi('DEPOT_REFUSE', d.refus?.code ?? '');
  return d;
}

async function envoyerParts(o: OptionsEnvoi, d: DepotVue): Promise<void> {
  const total = o.blob.size;
  const deja = new Set(d.partiesDeposees ?? []);
  const taillePart = (n: number): number => Math.min(d.partieOctets, total - (n - 1) * d.partieOctets);
  const manquantes: number[] = [];
  for (let n = 1; n <= d.parties; n++) if (!deja.has(n)) manquantes.push(n);
  let faits = [...deja].reduce((s, n) => s + taillePart(n), 0);
  o.progres({ phase: 'envoi', octets: faits, total });
  const sommes = new Map<number, string>();
  const put = o.put ?? putParDefaut;
  const pause = o.pause ?? ((ms: number) => new Promise<void>((ok) => setTimeout(ok, ms)));
  const annule = (): boolean => o.signal?.aborted === true;
  const essais = o.essais ?? 5;
  const parallele = o.parallele ?? 4;
  for (let i = 0; i < manquantes.length; i += 200) {
    const lot = manquantes.slice(i, i + 200);
    const u = await o.api.ecrire<{ parts: { numero: number; taille: number; url: string }[] }>(
      `/depots-sources/${d.id}/parts/urls`,
      { numeros: lot },
    );
    const file = [...u.parts];
    let echec: unknown;
    const ouvrier = async (): Promise<void> => {
      try {
        await travail();
      } catch (e) {
        echec = e;
        throw e;
      }
    };
    const travail = async (): Promise<void> => {
      for (let p = file.shift(); p !== undefined && echec === undefined; p = file.shift()) {
        const debut = (p.numero - 1) * d.partieOctets;
        const morceau = o.blob.slice(debut, debut + p.taille);
        sommes.set(p.numero, await sha256Part(morceau));
        let ok = false;
        for (let essai = 1; essai <= essais && !ok; essai++) {
          if (annule()) throw new ErreurEnvoi('ANNULE', '');
          try {
            const r = await put(p.url, morceau, o.signal);
            if (r.ok) ok = true;
            else if (r.status < 500 && r.status !== 429 && r.status !== 408)
              throw new ErreurEnvoi('PART_REFUSEE', `${String(p.numero)}:${String(r.status)}`);
          } catch (e) {
            if (e instanceof ErreurEnvoi) throw e;
            if (annule()) throw new ErreurEnvoi('ANNULE', '');
          }
          if (!ok && essai < essais) await pause(essai * 1500);
        }
        if (!ok) throw new ErreurEnvoi('PART_REFUSEE', `${String(p.numero)}:reseau`);
        faits += p.taille;
        o.progres({ phase: 'envoi', octets: faits, total });
      }
    };
    const res = await Promise.allSettled(Array.from({ length: Math.min(parallele, file.length) }, ouvrier));
    const rejet = res.find((r): r is PromiseRejectedResult => r.status === 'rejected');
    if (rejet !== undefined) {
      echec = rejet.reason;
      throw rejet.reason;
    }
  }
  const declarees = Array.from({ length: d.parties }, (_, k) => {
    const n = k + 1;
    const s = sommes.get(n);
    return { numero: n, taille: taillePart(n), ...(s !== undefined ? { sha256: s } : {}) };
  });
  const r = await o.api.ecrire<{ manquantes: number[] }>(`/depots-sources/${d.id}/parts`, { parts: declarees });
  if (r.manquantes.length > 0) throw new ErreurEnvoi('PARTS_MANQUANTES', r.manquantes.join(','));
}
