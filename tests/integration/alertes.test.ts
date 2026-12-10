/**
 * SEC-07 — alerte à l'emploi du secours remise aux astreintes par un vrai canal HTTP (reprises bornées,
 * secrets masqués), et refus de démarrer en production sans adresse d'astreintes.
 */
import { randomUUID } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { alerteurHttp } from '../../apps/api/src/alertes.js';
import { ceremonie } from '../../apps/api/src/domaine/secours.js';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { remettreAlertesSecours } from '../../apps/api/src/alertes.js';
import { creerOrganisation } from '../../apps/api/src/domaine/organisations.js';
import { transaction } from '../../apps/api/src/donnees/base.js';
import { enregistrerEvenement, publier } from '../../apps/api/src/donnees/evenements.js';
import { adresseAstreintes, demarrer } from '../../apps/api/src/principal.js';
import { baseDeTest } from './base.js';
import { banc, requete } from './api-base.js';

let recepteur: Server;
let url = '';
const recus: Record<string, unknown>[] = [];
let echecsAvant = 0;
let delaiReponseMs = 0;

beforeAll(async () => {
  recepteur = createServer((req, rep) => {
    let corps = '';
    req.on('data', (m: Buffer) => (corps += m.toString()));
    req.on('end', () => {
      if (delaiReponseMs > 0) {
        setTimeout(() => {
          recus.push(JSON.parse(corps) as Record<string, unknown>);
          rep.writeHead(204).end();
        }, delaiReponseMs);
        return;
      }
      if (echecsAvant > 0) {
        echecsAvant--;
        rep.writeHead(500).end();
        return;
      }
      recus.push(JSON.parse(corps) as Record<string, unknown>);
      rep.writeHead(204).end();
    });
  });
  await new Promise<void>((ok) =>
    recepteur.listen(0, '127.0.0.1', () => {
      ok();
    }),
  );
  url = `http://127.0.0.1:${String((recepteur.address() as AddressInfo).port)}/astreintes`;
});
afterAll(() => {
  recepteur.close();
});

describe('SEC-07 — canal d’alerte vers les astreintes', () => {
  it('SEC-07 : reprise après une panne du récepteur ; secrets masqués ; les informations ne partent pas', async () => {
    recus.length = 0;
    echecsAvant = 2;
    const a = alerteurHttp(url, { delaiInitialMs: 10 });
    a.envoyer('info', 'routine');
    a.envoyer('alerte', 'compte de secours ACTIVÉ', { motDePasse: 'ne-doit-pas-partir', adresse: '192.0.2.1' });
    await a.vider();
    expect(recus).toHaveLength(1);
    expect(recus[0]).toMatchObject({
      niveau: 'alerte',
      message: 'compte de secours ACTIVÉ',
      source: 'souverainnet-api',
    });
    expect(JSON.stringify(recus[0])).not.toContain('ne-doit-pas-partir');
  });

  it('SEC-07 : toutes les tentatives échouées — l’échec est signalé localement', async () => {
    echecsAvant = 10;
    const echecs: string[] = [];
    const a = alerteurHttp(url, { delaiInitialMs: 5, tentatives: 3, echec: (m) => echecs.push(m) });
    a.envoyer('erreur', 'publication en échec');
    await a.vider();
    expect(echecs).toEqual(['publication en échec']);
    echecsAvant = 0;
  });

  it('SEC-07 : l’activation réelle du compte de secours est remise aux astreintes', async () => {
    recus.length = 0;
    const a = alerteurHttp(url, { delaiInitialMs: 10 });
    const b = await banc({ config: { journal: a.envoyer } });
    try {
      const parts: string[] = [];
      await ceremonie(b.proprietaire, ['A a', 'B b', 'C c', 'D d', 'E e'], (_d, p) => {
        parts.push(p);
        return Promise.resolve();
      });
      const r = await requete(b.serveur, 'POST', '/api/v1/secours/activation', {
        corps: { parts: parts.slice(0, 3) },
        cle: randomUUID(),
      });
      expect(r.statut).toBe(201);
      await a.vider();
      expect(recus.map((x) => x['message'])).toContainEqual(expect.stringContaining('compte de secours ACTIVÉ'));
    } finally {
      await b.fermer();
    }
  }, 120_000);

  it('SEC-07 : en production, pas de démarrage sans adresse d’astreintes ; en dev, facultative', () => {
    expect(() => adresseAstreintes({}, 'prod')).toThrow('SOUVERAIN_ALERTES_URL requise');
    expect(adresseAstreintes({}, 'dev')).toBeUndefined();
    expect(adresseAstreintes({ SOUVERAIN_ALERTES_URL: url }, 'prod')).toBe(url);
    expect(() => alerteurHttp('ftp://x')).toThrow('adresse des astreintes invalide');
  });

  it('SEC-07 : astreintes en panne — la file d’événements n’est pas bloquée ; rétablies — alerte remise une fois', async () => {
    recus.length = 0;
    const b = await banc();
    try {
      const parts: string[] = [];
      await ceremonie(b.proprietaire, ['A a', 'B b', 'C c', 'D d', 'E e'], (_d, p) => {
        parts.push(p);
        return Promise.resolve();
      });
      expect(
        (
          await requete(b.serveur, 'POST', '/api/v1/secours/activation', {
            corps: { parts: parts.slice(0, 3) },
            cle: randomUUID(),
          })
        ).statut,
      ).toBe(201);
      echecsAvant = 1_000_000; // astreintes injoignables
      await expect(remettreAlertesSecours(b.pool, url)).rejects.toThrow('alerte refusée');
      // Un événement sans rapport est publié normalement, une seule fois.
      await transaction(b.pool, (c) =>
        creerOrganisation(c, { auteur: 'essai', correlation: 'x' }, 'file-libre', 'file-libre'),
      );
      const vus: string[] = [];
      while ((await publier(b.pool, (e) => Promise.resolve(void vus.push(e.type)))) > 0);
      expect(vus.filter((t) => t === 'organisation.creee')).toHaveLength(1);
      echecsAvant = 0; // rétablies
      // Deux tours simultanés (deux instances) : remise UNIQUE par le consommateur.
      const [a1, a2] = await Promise.all([remettreAlertesSecours(b.pool, url), remettreAlertesSecours(b.pool, url)]);
      expect(a1 + a2).toBe(1);
      expect(await remettreAlertesSecours(b.pool, url)).toBe(0);
      expect(recus.filter((x) => String(x['message']).includes('compte de secours ACTIVÉ'))).toHaveLength(1);
    } finally {
      echecsAvant = 0;
      await b.fermer();
    }
  }, 120_000);

  it('SEC-07, ADM-06 et DNS-15 : serveur démarré (demarrer) — activation et ancre amputée alertent les astreintes', async () => {
    recus.length = 0;
    const base = await baseDeTest();
    const dossier = mkdtempSync(join(tmpdir(), 'ancre-demarrer-'));
    const s = await demarrer(
      {
        SOUVERAIN_PROFIL: 'dev',
        SOUVERAIN_PG_MIGRATION: base.url,
        SOUVERAIN_PG_APP: base.urlApp,
        SOUVERAIN_ECOUTE: '127.0.0.1:0',
        SOUVERAIN_ALERTES_URL: url,
        SOUVERAIN_ANCRE_AUDIT: dossier,
        // DNS-15 : accès PowerDNS volontairement injoignable — la surveillance lancée par demarrer doit alerter.
        SOUVERAIN_DNS_PRIMAIRE_API: 'http://127.0.0.1:9',
        SOUVERAIN_DNS_PRIMAIRE_ADRESSE: '127.0.0.1',
        SOUVERAIN_DNS_SECONDAIRES_API: 'http://127.0.0.1:9',
        SOUVERAIN_DNS_CLE_API: 'essai',
        SOUVERAIN_DNS_CLE_TSIG: 'transfert.',
      },
      { surveillanceMs: 100, alertesMs: 100, seriesMs: 100 },
    );
    try {
      const parts: string[] = [];
      await ceremonie(base.proprietaire, ['A a', 'B b', 'C c', 'D d', 'E e'], (_d, p) => {
        parts.push(p);
        return Promise.resolve();
      });
      // Astreintes EN PANNE pendant l'activation : la file avance quand même (vrai publieur de demarrer).
      echecsAvant = 1_000_000;
      const r = await fetch(`${s.adresse}/api/v1/secours/activation`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'idempotency-key': randomUUID() },
        body: JSON.stringify({ parts: parts.slice(0, 3) }),
      });
      expect(r.status).toBe(201);
      await expect
        .poll(
          async () =>
            (
              await base.pool.query<{ n: string }>(
                "SELECT count(*) AS n FROM evenements_sortants WHERE type = 'secours.active' AND publie_le IS NOT NULL",
              )
            ).rows[0]?.n,
          { timeout: 15_000 },
        )
        .toBe('1');
      expect((await base.pool.query('SELECT 1 FROM alertes_remises')).rowCount).toBe(0);
      // Rétablies : l'alerte du CONSOMMATEUR (marquée par l'événement) arrive, une fois.
      echecsAvant = 0;
      await expect
        .poll(
          () =>
            recus.filter((x) => (x['champs'] as Record<string, unknown> | undefined)?.['type'] === 'secours.active')
              .length,
          { timeout: 15_000 },
        )
        .toBe(1);
      // Le récepteur reçoit avant la validation du marquage : on attend la ligne (sans délai arbitraire).
      await expect
        .poll(async () => (await base.pool.query('SELECT 1 FROM alertes_remises')).rowCount, { timeout: 15_000 })
        .toBe(1);
      // DNS-15 : la surveillance des séries tourne dans le serveur démarré ; son relevé en échec est alerté.
      await expect
        .poll(() => recus.map((x) => String(x['message'])), { timeout: 15_000 })
        .toContainEqual('surveillance des numéros de série en échec (DNS-15)');
      // Ancre : attendre un segment, puis l'amputer sur le « site de sauvegarde » → alerte.
      await expect.poll(() => readdirSync(dossier).length, { timeout: 15_000 }).toBeGreaterThan(0);
      for (const f of readdirSync(dossier)) rmSync(join(dossier, f));
      await expect
        .poll(() => recus.map((x) => String(x['message'])), { timeout: 15_000 })
        .toContainEqual(expect.stringContaining('ancre hors site'));
    } finally {
      echecsAvant = 0;
      await s.fermer();
      await base.fermer();
      rmSync(dossier, { recursive: true, force: true });
    }
  }, 120_000);

  it('SEC-07 : tours décalés et récepteur lent — chaque alerte remise une seule fois (revérification avant envoi)', async () => {
    recus.length = 0;
    const b = await banc();
    try {
      const ids: string[] = [];
      for (let i = 0; i < 30; i++)
        ids.push(
          await transaction(b.pool, (c) =>
            enregistrerEvenement(c, {
              agregatType: 'secours',
              agregatId: randomUUID().replace(/^(.{14})./, '$17'),
              version: 1,
              type: 'secours.essai',
              donnees: { rang: i },
              correlation: 'essai',
            }),
          ),
        );
      delaiReponseMs = 20;
      const tours: Promise<number>[] = [];
      for (let t = 0; t < 12; t++) {
        tours.push(remettreAlertesSecours(b.pool, url));
        await new Promise((ok) => setTimeout(ok, 20));
      }
      expect((await Promise.all(tours)).reduce((a, x) => a + x, 0)).toBe(30);
      const parEvenement = new Map<string, number>();
      for (const x of recus) {
        const id = String((x['champs'] as Record<string, unknown>)['evenement']);
        parEvenement.set(id, (parEvenement.get(id) ?? 0) + 1);
      }
      for (const id of ids) expect(parEvenement.get(id), id).toBe(1);
      expect((await b.pool.query('SELECT 1 FROM alertes_remises')).rowCount).toBe(30);
    } finally {
      delaiReponseMs = 0;
      await b.fermer();
    }
  }, 120_000);
});
