/**
 * APP-03, SEC-13, DAT-10 — dépôt MULTIPARTIE reprenable sur un Garage RÉEL (une instance, docker local) : un ZIP64 de
 * plus de 2 Gio GÉNÉRÉ À LA VOLÉE (taille réelle, pas simulée) est envoyé part par part par URL présignée, REPRIS après
 * interruption, assemblé, puis vérifié EN FLUX (somme SHA-256, structure ZIP64, antivirus par fenêtres) sans jamais être mis
 * en mémoire. NON VÉRIFIÉ : 5 et 10 Gio (le disque de ce poste n'y suffit pas : voir docs/exploitation/depot-de-code.md) ;
 * clamd réel sur ce volume (l'analyseur est un double qui compte les octets reçus).
 */
import { createHash, randomBytes } from 'node:crypto';
import { statfsSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { AnalyseurFlux, SessionAnalyse } from '../../apps/api/src/domaine/analyse-flux.js';
import {
  declarerParts,
  demanderDepotSources,
  finaliserDepotSources,
  lireDepotSources,
  urlsDeParts,
  verifierDepotSources,
  type PorteDepots,
} from '../../apps/api/src/domaine/depots-sources.js';
import { REGLAGES_DEPOT_DEFAUT } from '../../apps/api/src/domaine/limites-depot.js';
import { creerOrganisation } from '../../apps/api/src/domaine/organisations.js';
import { GIO } from '../../apps/api/src/domaine/source-deploiement.js';
import { transaction } from '../../apps/api/src/donnees/base.js';
import { StockageSourcesS3 } from '../../apps/api/src/infra/stockage-sources-s3.js';
import { baseDeTest } from '../integration/base.js';
import { demarrerGarage, REGION_GARAGE, type GarageLocal } from '../sites/outils-garage.js';
import { enParts, fluxZipGros, NOM_GROS } from './outils-gros.js';

const libre = statfsSync('/').bavail * statfsSync('/').bsize;
const GROS = Number(process.env['H44_GROS_OCTETS'] ?? 2 * GIO + 200 * 1024 * 1024);
const PART = 64 * 1024 * 1024;
const assezDeDisque = libre > GROS + 2 * GIO;

let garage: GarageLocal;
let b: Awaited<ReturnType<typeof baseDeTest>>;
let p: PorteDepots;
let organisationId = '';
const ctx = { auteur: 'essai:h44', correlation: randomBytes(8).toString('hex') };
const T0 = new Date();
const compteur = { octets: 0, sessions: 0, maxSession: 0 };
const analyseur: AnalyseurFlux = {
  ouvrir(): SessionAnalyse {
    compteur.sessions++;
    let n = 0;
    return {
      ecrire: (m) => {
        n += m.length;
        compteur.octets += m.length;
        compteur.maxSession = Math.max(compteur.maxSession, n);
        return Promise.resolve();
      },
      terminer: () => Promise.resolve({ etat: 'sain' as const }),
      annuler: () => undefined,
    };
  },
};

beforeAll(async () => {
  if (!assezDeDisque) return;
  garage = await demarrerGarage('h44');
  const acces = garage.creer(`src${randomBytes(3).toString('hex')}`);
  b = await baseDeTest();
  organisationId = await transaction(b.pool, (c) => {
    const id = `org-${randomBytes(4).toString('hex')}`;
    return creerOrganisation(c, ctx, id, id);
  });
  p = {
    stockage: new StockageSourcesS3({
      baseInterne: garage.endpoint,
      basePublique: garage.endpoint,
      region: REGION_GARAGE,
      compartiment: acces.bucket,
      acces: { id: acces.accessKey, secret: acces.secretKey },
    }),
    reglages: { ...REGLAGES_DEPOT_DEFAUT, partOctets: PART },
    analyseur,
    fenetreAnalyse: 512 * 1024 * 1024,
  };
}, 300_000);
afterAll(async () => {
  if (!assezDeDisque) return;
  garage.arreter();
  await b.fermer();
});

async function envoyer(
  id: string,
  numeros: number[],
  parts: AsyncIterable<Buffer>,
  sommes: Map<number, string>,
): Promise<void> {
  const urls = new Map<number, string>();
  let n = 0;
  for await (const part of parts) {
    n++;
    if (!numeros.includes(n)) continue;
    if (!urls.has(n)) {
      const u = await urlsDeParts(b.pool, p, organisationId, id, [n], T0);
      urls.set(n, u[0]?.url ?? '');
    }
    const r = await fetch(urls.get(n) as string, {
      method: 'PUT',
      body: new Uint8Array(part.buffer, part.byteOffset, part.length) as unknown as BodyInit,
      headers: { 'content-length': String(part.length) },
    });
    expect(r.status, `PUT part ${String(n)}`).toBe(200);
    sommes.set(n, createHash('sha256').update(part).digest('hex'));
  }
}

describe.skipIf(!assezDeDisque)('APP-03 — dépôt multipartie sur Garage réel (plus de 2 Gio générés à la volée)', () => {
  it('APP-03 : envoi partiel, reprise, assemblage, vérification en flux — sans mettre l’archive en mémoire', async () => {
    // Passe 1 : le client calcule la taille et la somme SHA-256 qu'il annonce (flux, rien n'est conservé).
    const sha = createHash('sha256');
    let taille = 0;
    for await (const m of fluxZipGros(GROS)) {
      sha.update(m);
      taille += m.length;
    }
    if (GROS >= 2 * GIO) expect(taille).toBeGreaterThan(2 * GIO);
    const sha256 = sha.digest('hex');
    const demande = {
      organisationId,
      nature: 'code' as const,
      format: 'zip' as const,
      sha256,
      taille,
      maintenant: T0,
      quotaOctets: 100 * GIO,
    };
    const d = await transaction(b.pool, (c) => demanderDepotSources(c, ctx, p, demande));
    expect(d).toMatchObject({ etat: 'DEMANDE', parties: Math.ceil(taille / PART), partieOctets: PART });

    // Première tentative INTERROMPUE : les 5 premières parts seulement.
    const sommes = new Map<number, string>();
    await envoyer(d.id, [1, 2, 3, 4, 5], enParts(fluxZipGros(GROS), PART), sommes);
    const vue = await lireDepotSources(b.pool, p, organisationId, d.id, T0);
    expect(vue.partiesDeposees).toEqual([1, 2, 3, 4, 5]);
    // Finaliser avec des parts manquantes : refus qui les nomme, rien d'assemblé.
    await expect(finaliserDepotSources(b.pool, p, ctx, organisationId, d.id, T0)).rejects.toMatchObject({
      code: 'PARTS_MISSING',
      message: expect.stringContaining('6') as string,
    });
    expect(await p.stockage.taille(d.id)).toBeNull();

    // REPRISE : même demande, même ligne ; seules les parts manquantes sont envoyées.
    const reprise = await transaction(b.pool, (c) => demanderDepotSources(c, ctx, p, demande));
    expect(reprise.id).toBe(d.id);
    expect(reprise.partiesDeposees).toBeUndefined();
    const restantes = Array.from({ length: d.parties - 5 }, (_, i) => i + 6);
    await envoyer(d.id, restantes, enParts(fluxZipGros(GROS), PART), sommes);
    const decl = await declarerParts(
      b.pool,
      p,
      ctx,
      organisationId,
      d.id,
      [...sommes].map(([numero, s]) => ({
        numero,
        taille: numero < d.parties ? PART : taille - (d.parties - 1) * PART,
        sha256: s,
      })),
    );
    expect(decl).toEqual({ declarees: d.parties, manquantes: [] });
    const fin = await finaliserDepotSources(b.pool, p, ctx, organisationId, d.id, T0);
    expect(fin.etat).toBe('ENVOYE');
    expect(
      await p.stockage.taille(
        (await b.pool.query<{ cle: string }>('SELECT cle FROM depots_sources WHERE id = $1', [d.id])).rows[0]?.cle ??
          '',
      ),
    ).toBe(taille);

    // Vérification EN FLUX : la mémoire du processus ne suit pas la taille de l'archive.
    global.gc?.();
    const base = process.memoryUsage().rss;
    let pic = base;
    const t = setInterval(() => (pic = Math.max(pic, process.memoryUsage().rss)), 100);
    const v = await verifierDepotSources(b.pool, p, ctx, organisationId, d.id, T0);
    clearInterval(t);
    expect(v.etat).toBe('VERIFIE');
    expect(v.inventaire).toMatchObject({ format: 'zip', fichiers: 3, dockerfile: 'Dockerfile', racine: 'projet/' });
    expect((v.inventaire as { octets: number }).octets).toBeGreaterThan(GROS);
    expect(pic - base, `pic de mémoire ${String(Math.round((pic - base) / 1048576))} Mio`).toBeLessThan(
      700 * 1024 * 1024,
    );
    // L'antivirus a vu TOUS les octets du gros fichier, par fenêtres d'au plus 512 Mio (+ recouvrement).
    expect(compteur.octets).toBeGreaterThanOrEqual(GROS);
    expect(compteur.maxSession).toBeLessThanOrEqual(512 * 1024 * 1024 + 1024 * 1024);
    expect(compteur.sessions).toBeGreaterThanOrEqual(2 + Math.floor(GROS / (512 * 1024 * 1024)));
    expect(NOM_GROS).toContain('gros.bin');
    await p.stockage.supprimer(
      (await b.pool.query<{ cle: string }>('SELECT cle FROM depots_sources WHERE id = $1', [d.id])).rows[0]?.cle ?? '',
    );
  }, 1_500_000);
});
