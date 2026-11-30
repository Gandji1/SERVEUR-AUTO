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
import { adresseAstreintes } from '../../apps/api/src/principal.js';
import { banc, requete } from './api-base.js';

let recepteur: Server;
let url = '';
const recus: Record<string, unknown>[] = [];
let echecsAvant = 0;

beforeAll(async () => {
  recepteur = createServer((req, rep) => {
    let corps = '';
    req.on('data', (m: Buffer) => (corps += m.toString()));
    req.on('end', () => {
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
});
