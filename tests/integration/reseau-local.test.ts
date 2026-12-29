/**
 * T4-09 — région isolée (CLU-03, INV-08), côté API, sur PostgreSQL et serveur NestJS RÉELS : coupée du registre d'écriture,
 * la région continue de servir ses applications et ses noms connus ; toute création ou modification de nom est refusée
 * proprement (503 stable) tant que le registre n'est pas joignable en écriture ; au retour, la création réussit. Une GARDE DE
 * SORTIE (aucune connexion hors de la machine ou des réseaux privés) accompagne tout le fichier : rien de ce qui est exercé ici
 * ne dépend d'Internet. Le redémarrage complet Internet débranché (DNS) est éprouvé par tests/integration/reseau-local-isole.test.ts.
 */
import net from 'node:net';
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { banc, requete, type Banc, type Locataire } from './api-base.js';
import { creerSite, type SiteEssai } from './hors-connexion-banc.js';

let b: Banc;
let l: Locataire;
let site: SiteEssai;
let grappe = '';
const H = '/api/v1/hors-connexion';
const sorties: string[] = [];
const connectOrigine: typeof net.Socket.prototype.connect = Reflect.get(net.Socket.prototype, 'connect');

/** Vrai pour la machine elle-même et les réseaux privés (RFC 1918, liaison locale, ULA) : jamais Internet. */
export const adressePrivee = (h: string): boolean =>
  h === 'localhost' ||
  /^127\./.test(h) ||
  h === '::1' ||
  /^10\./.test(h) ||
  /^192\.168\./.test(h) ||
  /^172\.(1[6-9]|2\d|3[01])\./.test(h) ||
  /^169\.254\./.test(h) ||
  /^f[cd][0-9a-f]{2}:/i.test(h) ||
  /^fe80:/i.test(h);

beforeAll(async () => {
  // Garde de sortie : toute connexion TCP vers une adresse publique est enregistrée ET refusée.
  net.Socket.prototype.connect = function (this: net.Socket, ...args: unknown[]): net.Socket {
    const a = args[0];
    const hote = typeof a === 'object' && a !== null ? (a as { host?: string; path?: string }).host : undefined;
    if (typeof hote === 'string' && !adressePrivee(hote)) {
      sorties.push(hote);
      throw new Error(`sortie vers ${hote} interdite (INV-08)`);
    }
    return (connectOrigine as (...x: unknown[]) => net.Socket).apply(this, args);
  };
  b = await banc();
  l = await b.locataire();
  site = await creerSite(b, l, { level: 'A', routes: ['/', '/catalogue'], syncSdk: 'souverain-sync/v1' });
  grappe = (await b.proprietaire.query<{ g: string }>("SELECT current_setting('cluster_name') AS g")).rows[0]?.g ?? '';
}, 120_000);
afterAll(async () => {
  net.Socket.prototype.connect = connectOrigine;
  await b.proprietaire.query(
    "INSERT INTO grappes_region (grappe, region) VALUES ($1, 'mere') ON CONFLICT (grappe) DO UPDATE SET region = 'mere'",
    [grappe],
  );
  await b.fermer();
});

const api = async (methode: 'GET' | 'POST', url: string, corps?: unknown): ReturnType<typeof requete> => {
  await b.viderDebit();
  return requete(b.serveur, methode, url, { jeton: l.jeton, ...(corps !== undefined ? { corps } : {}) });
};
const reserver = (): ReturnType<typeof requete> =>
  api('POST', '/api/v1/domains', {
    organisationId: l.organisationId,
    etiquette: `n${randomBytes(4).toString('hex')}`,
    extension: site.extension,
  });

describe('CLU-03 INV-08 : région isolée du registre d’écriture', () => {
  it('CLU-03 : en région mère, la création d’un nom réussit (point de comparaison)', async () => {
    const r = await reserver();
    expect(r.statut, JSON.stringify(r.corps)).toBe(201);
  });

  it('CLU-03 : isolée, la région refuse les créations de noms (503 REGISTRY_READ_ONLY) et sert encore tout ce qu’elle connaît', async () => {
    const connu = await api('GET', '/api/v1/domains');
    expect(connu.statut).toBe(200);
    const avant =
      (connu.corps['elements'] as unknown[] | undefined)?.length ??
      (connu.corps['items'] as unknown[] | undefined)?.length;
    // Isolement : cette instance n'est plus dans la région d'écriture du registre (copie en lecture, CLU-02).
    await b.proprietaire.query("UPDATE grappes_region SET region = 'fille-1' WHERE grappe = $1", [grappe]);
    try {
      const refus = await reserver();
      expect(refus.statut).toBe(503);
      expect(refus.corps['code']).toBe('REGISTRY_READ_ONLY');
      expect(String(refus.corps['detail'])).toContain('CLU-03');
      // Les noms connus restent lisibles, comptés à l'identique.
      const encore = await api('GET', '/api/v1/domains');
      expect(encore.statut).toBe(200);
      expect(
        (encore.corps['elements'] as unknown[] | undefined)?.length ??
          (encore.corps['items'] as unknown[] | undefined)?.length,
      ).toBe(avant);
      // Les applications continuent d'être servies : politique, service worker et écritures différées du site.
      const pol = await requete(b.serveur, 'GET', `${H}/sites/${site.nom}/politique`, {});
      expect(pol.statut, JSON.stringify(pol.corps)).toBe(200);
      expect(pol.corps['niveau']).toBe('A');
      await b.viderDebit();
      const sw = await b.serveur.app
        .getHttpAdapter()
        .getInstance()
        .inject({ method: 'GET', url: `${H}/sites/${site.nom}/sw.js` });
      expect(sw.statusCode).toBe(200);
      const ecr = await api('POST', `${H}/sites/${site.nom}/actions`, {
        type: 'document.ecrire',
        cible: 'isole/1',
        base: null,
        charge: { ok: true },
        creeLe: new Date().toISOString(),
      });
      expect(ecr.corps).toMatchObject({ statut: 'appliquee', version: 1 });
    } finally {
      await b.proprietaire.query("UPDATE grappes_region SET region = 'mere' WHERE grappe = $1", [grappe]);
    }
    // Registre de nouveau joignable en écriture : la création réussit, sans autre intervention.
    expect((await reserver()).statut).toBe(201);
  });

  it('CLU-03 : une instance non inscrite (échec fermé) refuse aussi, avec le même refus stable', async () => {
    await b.proprietaire.query('DELETE FROM grappes_region WHERE grappe = $1', [grappe]);
    try {
      const r = await reserver();
      expect(r.statut).toBe(503);
      expect(r.corps['code']).toBe('REGISTRY_READ_ONLY');
    } finally {
      await b.proprietaire.query(
        "INSERT INTO grappes_region (grappe, region) VALUES ($1, 'mere') ON CONFLICT (grappe) DO UPDATE SET region = 'mere'",
        [grappe],
      );
    }
  });

  it('INV-08 : redémarrage de l’API (nouvelle instance, mêmes données) : sites servis, écritures différées rejouées sans second effet', async () => {
    const cle = crypto.randomUUID();
    const corps = {
      type: 'document.ecrire',
      cible: 'redemarrage/1',
      base: null,
      charge: 1,
      creeLe: new Date().toISOString(),
    };
    await b.viderDebit();
    const un = await requete(b.serveur, 'POST', `${H}/sites/${site.nom}/actions`, { jeton: l.jeton, corps, cle });
    expect(un.corps['statut'], JSON.stringify(un.corps)).toBe('appliquee');
    // Arrêt complet de l'API puis démarrage d'une nouvelle instance sur la même base.
    await b.serveur.fermer();
    const { creerServeur } = await import('../../apps/api/src/http/serveur.js');
    const neuf = await creerServeur(b.config);
    try {
      await b.viderDebit();
      const deux = await requete(neuf, 'POST', `${H}/sites/${site.nom}/actions`, { jeton: l.jeton, corps, cle });
      expect(deux.corps).toMatchObject({ statut: 'deja_appliquee', version: 1 });
      expect((await requete(neuf, 'GET', `${H}/sites/${site.nom}/politique`, {})).corps['niveau']).toBe('A');
    } finally {
      await neuf.fermer();
    }
  });

  it('INV-08 : rien de ce fichier n’a tenté de joindre Internet (garde de sortie)', () => {
    expect(sorties).toEqual([]);
    expect(adressePrivee('8.8.8.8')).toBe(false);
    expect(adressePrivee('172.32.0.1')).toBe(false);
    expect(adressePrivee('172.31.54.1')).toBe(true);
    expect(adressePrivee('127.0.0.1')).toBe(true);
  });
});
