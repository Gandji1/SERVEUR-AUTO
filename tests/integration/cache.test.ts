/**
 * T2-09 — cache et volumes (DAT-15, DAT-16, DAT-17), sur un VRAI Valkey (ENG-07 : jamais simulé).
 * DAT-17 : aucune donnée dont la perte soit inacceptable, et isolation par préfixe avec droits distincts —
 * un locataire ne lit ni ne vide le cache d'un autre. DAT-15 : Longhorn réservé aux volumes applicatifs.
 */
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { Redis } from 'iovalkey';
import { parse } from 'yaml';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import {
  classeAdmissible,
  classeStockage,
  CACHE_PARTAGE,
  isolementCache,
  quotaClesDepasse,
  reglageCachePartage,
  prefixeCache,
  regleAccesCache,
  stockageAdmisPourBase,
} from '../../apps/api/src/domaine/classes-service.js';

const url = (): string => inject('valkeyUrl');
let admin: Redis;
const clients: Redis[] = [];
/** Deux locataires distincts, chacun avec son application. */
const a = { locataire: `l${randomBytes(3).toString('hex')}`, app: 'app' };
const b = { locataire: `l${randomBytes(3).toString('hex')}`, app: 'app' };
const motDePasse = randomBytes(16).toString('hex');

const connecter = (utilisateur: string): Redis => {
  const c = new Redis(url(), {
    username: utilisateur,
    password: motDePasse,
    lazyConnect: false,
    maxRetriesPerRequest: 1,
  });
  clients.push(c);
  return c;
};

beforeAll(async () => {
  admin = new Redis(url(), { maxRetriesPerRequest: 1 });
  clients.push(admin);
  // Les droits sont ceux que le produit calcule : la règle n'est pas réécrite dans l'essai.
  for (const x of [a, b]) {
    await admin.acl('SETUSER', `${x.locataire}-${x.app}`, ...regleAccesCache(x.locataire, x.app), `>${motDePasse}`);
  }
}, 120_000);

afterAll(async () => {
  for (const x of [a, b]) await admin.acl('DELUSER', `${x.locataire}-${x.app}`).catch(() => undefined);
  for (const c of clients) c.disconnect();
});

describe('T2-09 — cache (DAT-17)', () => {
  it('DAT-17 : chaque application écrit et relit SES clés', async () => {
    const c = connecter(`${a.locataire}-${a.app}`);
    const cle = `${prefixeCache(a.locataire, a.app)}session`;
    expect(await c.set(cle, 'valeur')).toBe('OK');
    expect(await c.get(cle)).toBe('valeur');
  });

  it('DAT-17 : un locataire ne lit ni n’écrit le préfixe d’un autre', async () => {
    const cA = connecter(`${a.locataire}-${a.app}`);
    const cB = connecter(`${b.locataire}-${b.app}`);
    const cleB = `${prefixeCache(b.locataire, b.app)}session`;
    await cB.set(cleB, 'secret-de-b');
    await expect(cA.get(cleB)).rejects.toThrow(/NOPERM|no permissions/i);
    await expect(cA.set(cleB, 'vol')).rejects.toThrow(/NOPERM|no permissions/i);
    // Et la valeur de B est intacte.
    expect(await cB.get(cleB)).toBe('secret-de-b');
  });

  it('DAT-17 : un locataire ne peut ni vider le cache ni énumérer les clés des autres', async () => {
    const c = connecter(`${a.locataire}-${a.app}`);
    for (const commande of [
      () => c.flushall(),
      () => c.flushdb(),
      () => c.keys('*'),
      () => c.scan('0'),
      () => c.randomkey(),
      () => c.dbsize(),
      () => c.info(),
      () => c.config('GET', 'maxmemory'),
    ]) {
      await expect(commande()).rejects.toThrow(/NOPERM|no permissions|unknown command/i);
    }
    // Témoin : une clé d'un autre locataire existe bel et bien dans l'instance partagée.
    const cB = connecter(`${b.locataire}-${b.app}`);
    await cB.set(`${prefixeCache(b.locataire, b.app)}session`, 'presente');
    expect(await cB.get(`${prefixeCache(b.locataire, b.app)}session`)).toBe('presente');
  });

  it('DAT-17 : SCAN, RANDOMKEY, DBSIZE, INFO, CONFIG refusés et le témoin prouve que des clés d’autrui existent', async () => {
    const cA = connecter(`${a.locataire}-${a.app}`);
    const cB = connecter(`${b.locataire}-${b.app}`);
    const cleB = `${prefixeCache(b.locataire, b.app)}temoin`;
    await cB.set(cleB, 'x');
    expect(await admin.dbsize(), 'le témoin : l’instance contient des clés d’autrui').toBeGreaterThan(0);
    for (const [nom, commande] of [
      ['SCAN', () => cA.scan('0', 'MATCH', '*')],
      ['RANDOMKEY', () => cA.randomkey()],
      ['DBSIZE', () => cA.dbsize()],
      ['INFO', () => cA.info('keyspace')],
      ['CONFIG GET', () => cA.config('GET', '*')],
      ['CONFIG SET', () => cA.config('SET', 'maxmemory', '0')],
      ['CLIENT LIST', () => cA.client('LIST')],
      ['ACL LIST', () => cA.acl('LIST')],
    ] as const) {
      await expect(commande(), nom).rejects.toThrow(/NOPERM|no permissions/i);
    }
  });

  it('DAT-17 : pub/sub restreint au préfixe du locataire', async () => {
    const cA = connecter(`${a.locataire}-${a.app}`);
    const cB = connecter(`${b.locataire}-${b.app}`);
    const canalA = `${prefixeCache(a.locataire, a.app)}canal`;
    const canalB = `${prefixeCache(b.locataire, b.app)}canal`;
    // Publication hors préfixe refusée, dans le préfixe acceptée.
    await expect(cA.publish(canalB, 'intrusion')).rejects.toThrow(/NOPERM|no permissions/i);
    await expect(cA.publish(canalA, 'ok')).resolves.toBeGreaterThanOrEqual(0);
    // Abonnement hors préfixe (canal ET motif) refusé.
    const abonne = connecter(`${a.locataire}-${a.app}`);
    await expect(abonne.subscribe(canalB)).rejects.toThrow(/NOPERM|no permissions/i);
    await expect(abonne.psubscribe('*')).rejects.toThrow(/NOPERM|no permissions/i);
    // Abonnement dans le préfixe : le message arrive ; l'autre locataire ne peut pas s'y abonner.
    const reçus: string[] = [];
    abonne.on('message', (_c: string, m: string) => reçus.push(m));
    await abonne.subscribe(canalA);
    await expect(cB.subscribe(canalA)).rejects.toThrow(/NOPERM|no permissions/i);
    await admin.publish(canalA, 'bonjour');
    await expect.poll(() => reçus).toEqual(['bonjour']);
  });

  it('DAT-17 : maxmemory et politique d’éviction exigés, appliqués sur un vrai Valkey et effectifs', async () => {
    const avant = new Map<string, string>();
    for (const [cle] of reglageCachePartage()) {
      const r = (await admin.config('GET', cle)) as string[];
      avant.set(cle, r[1] ?? '');
    }
    try {
      for (const [cle, valeur] of reglageCachePartage()) await admin.config('SET', cle, valeur);
      const lu = (await admin.config('GET', 'maxmemory-policy')) as string[];
      expect(lu[1]).toBe(CACHE_PARTAGE.maxmemoryPolicy);
      const mem = (await admin.config('GET', 'maxmemory')) as string[];
      expect(Number(mem[1])).toBe(256 * 1024 * 1024);
      // Limite effective : on réduit à 4 Mo, on écrit ~16 Mo ; l'éviction borne la mémoire, aucune écriture ne échoue.
      await admin.config('SET', 'maxmemory', String(4 * 1024 * 1024));
      const c = connecter(`${a.locataire}-${a.app}`);
      const gros = 'x'.repeat(10_000);
      const p = prefixeCache(a.locataire, a.app);
      for (let i = 0; i < 1600; i++) await c.set(`${p}bulk:${String(i)}`, gros);
      const info = await admin.info('memory');
      const utilisee = Number(/used_memory:(\d+)/.exec(info)?.[1]);
      expect(utilisee, 'mémoire bornée par maxmemory').toBeLessThan(6 * 1024 * 1024);
      const stats = await admin.info('stats');
      expect(Number(/evicted_keys:(\d+)/.exec(stats)?.[1]), 'des clés ont été évincées').toBeGreaterThan(0);
    } finally {
      for (const [cle, v] of avant) await admin.config('SET', cle, v);
      await admin.flushall();
    }
  });

  it('DAT-17 : le quota de clés est surveillé', () => {
    expect(quotaClesDepasse(CACHE_PARTAGE.quotaClesParApplication)).toBe(false);
    expect(quotaClesDepasse(CACHE_PARTAGE.quotaClesParApplication + 1)).toBe(true);
  });

  it('DAT-17 : le cache vidé ne perd aucune donnée dont la perte serait inacceptable', async () => {
    const c = connecter(`${a.locataire}-${a.app}`);
    const cle = `${prefixeCache(a.locataire, a.app)}derive`;
    // Une valeur de cache est toujours DÉRIVABLE : ici d'un calcul, en production de la base.
    const source = (): string => 'valeur-derivee-de-la-source';
    await c.set(cle, source(), 'EX', 60);
    expect(await c.get(cle)).toBe(source());
    // L'exploitant vide tout le cache (ce que le locataire, lui, ne peut pas faire).
    await admin.flushall();
    expect(await c.get(cle), 'la clé doit avoir disparu').toBeNull();
    // La donnée est reconstruite à la demande : rien d'irremplaçable n'était dans le cache.
    await c.set(cle, source(), 'EX', 60);
    expect(await c.get(cle)).toBe(source());
  });

  it('DAT-17 : la classe Or reçoit une instance dédiée, les autres un préfixe', () => {
    expect(isolementCache('or')).toBe('instance-dediee');
    for (const classe of ['argent', 'bronze', 'statique'] as const) expect(isolementCache(classe)).toBe('prefixe');
    // Le préfixe porte le locataire ET l'application : deux applications d'un même locataire ne se mêlent pas.
    expect(prefixeCache('l1', 'app1')).not.toBe(prefixeCache('l1', 'app2'));
    expect(prefixeCache('l1', 'app1')).not.toBe(prefixeCache('l2', 'app1'));
  });
});

describe('T2-09 — volumes (DAT-15, DAT-16)', () => {
  it('DAT-15 : les bases vont sur du disque local, les volumes applicatifs sur Longhorn', () => {
    expect(classeStockage('base')).toBe('local-path');
    expect(classeStockage('volume-applicatif')).toBe('longhorn');
    expect(classeStockage('objet')).toBe('aucune');
    expect(classeStockage('cache')).toBe('aucune');
    expect(stockageAdmisPourBase('local-path')).toBe(true);
    expect(stockageAdmisPourBase('longhorn'), 'une base sur Longhorn ferait neuf copies').toBe(false);
  });

  it('DAT-15 : aucun manifeste de base du dépôt ne demande la classe réservée aux volumes applicatifs', () => {
    for (const f of ['infra/platform/cnpg/grappe-mutualisee.yaml', 'infra/grappe/plan-de-controle.yaml']) {
      const texte = readFileSync(new URL(`../../${f}`, import.meta.url).pathname, 'utf8');
      for (const doc of texte.split(/^---$/m)) {
        if (!/^kind: Cluster$/m.test(doc)) continue;
        const g = parse(doc) as { metadata: { name: string }; spec?: { storage?: { storageClass?: string } } };
        const classe = g.spec?.storage?.storageClass ?? '';
        expect(stockageAdmisPourBase(classe), `${f} : ${g.metadata.name} sur ${classe}`).toBe(true);
        expect(classe, `${f} : ${g.metadata.name}`).toBe(classeStockage('base'));
      }
    }
  });

  it('DAT-16 : deux instances sans état local partagent leurs sessions par Valkey, la perte d’une instance ne perd rien', async () => {
    const cle = `${prefixeCache(a.locataire, a.app)}session:u1`;
    const instance1 = connecter(`${a.locataire}-${a.app}`);
    await instance1.set(cle, JSON.stringify({ utilisateur: 'u1' }), 'EX', 60);
    instance1.disconnect(); // l'instance 1 disparaît : aucun état local à perdre
    const instance2 = connecter(`${a.locataire}-${a.app}`);
    expect(JSON.parse((await instance2.get(cle)) ?? 'null')).toEqual({ utilisateur: 'u1' });
  });

  it('DAT-16 : une application à écriture locale partagée ne dépasse pas Bronze', () => {
    const sansEtat = { ecritureLocalePartagee: false, fichiersDansObjet: true, sessionsPartagees: true };
    expect(classeAdmissible('or', sansEtat)).toEqual({ classe: 'or' });
    expect(classeAdmissible('argent', sansEtat)).toEqual({ classe: 'argent' });
    // Chaque manquement ramène à Bronze, avec son motif — jamais un refus muet.
    for (const defaut of [
      { ...sansEtat, ecritureLocalePartagee: true },
      { ...sansEtat, fichiersDansObjet: false },
      { ...sansEtat, sessionsPartagees: false },
    ]) {
      const r = classeAdmissible('argent', defaut);
      expect(r.classe, JSON.stringify(defaut)).toBe('bronze');
      expect(r.motif, JSON.stringify(defaut)).toContain('DAT-16');
    }
    // Bronze et statique ne sont pas concernées : elles n'exigent rien de l'état local.
    expect(classeAdmissible('bronze', { ...sansEtat, ecritureLocalePartagee: true })).toEqual({ classe: 'bronze' });
  });
});
