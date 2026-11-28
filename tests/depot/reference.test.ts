/** T0-09 — application de référence : page de 1 Mo, sondes, API idempotente (INV-07), arrêt propre. */
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import * as m from '../../templates/reference/serveur.js';

let serveur: Server;
let base = '';

beforeAll(async () => {
  serveur = createServer(m.traiter);
  await new Promise<void>((ok) =>
    serveur.listen(0, '127.0.0.1', () => {
      ok();
    }),
  );
  base = `http://127.0.0.1:${String((serveur.address() as AddressInfo).port)}`;
});
afterAll(() => {
  serveur.close();
});

describe('T0-09 — application de référence', () => {
  it('sert une page d’environ 1 Mo (charge de référence §8.2)', async () => {
    const r = await fetch(`${base}/`);
    const taille = (await r.text()).length;
    expect(r.status).toBe(200);
    expect(taille).toBeGreaterThan(950_000);
    expect(taille).toBeLessThan(1_100_000);
  });

  it('sondes de vie et de disponibilité ; indisponible pendant l’arrêt propre', async () => {
    expect((await fetch(`${base}/health/live`)).status).toBe(200);
    expect((await fetch(`${base}/health/ready`)).status).toBe(200);
    m.definirPret(false);
    expect((await fetch(`${base}/health/ready`)).status).toBe(503);
    m.definirPret(true);
  });

  it('INV-07 : une écriture rejouée avec la même clé ne crée pas de doublon', async () => {
    const ecrire = (cle: string): Promise<Response> =>
      fetch(`${base}/api/articles`, { method: 'POST', headers: { 'Idempotency-Key': cle } });
    await Promise.all([ecrire('cle-00000001'), ecrire('cle-00000001'), ecrire('cle-00000002')]);
    expect(((await (await fetch(`${base}/api/articles`)).json()) as { total: number }).total).toBe(2);
    expect((await fetch(`${base}/api/articles`, { method: 'POST' })).status).toBe(400);
  });
});
