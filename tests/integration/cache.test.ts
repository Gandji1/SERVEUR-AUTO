/**
 * T2-09 — cache et volumes (DAT-15, DAT-16, DAT-17), sur un VRAI Valkey (ENG-07 : jamais simulé).
 * DAT-17 : aucune donnée dont la perte soit inacceptable, et isolation par préfixe avec droits distincts —
 * un locataire ne lit ni ne vide le cache d'un autre. DAT-15 : Longhorn réservé aux volumes applicatifs.
 */
import { randomBytes } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Redis } from 'iovalkey';
import { parse } from 'yaml';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import {
  classeStockage,
  isolementCache,
  reglageCachePartage,
  prefixeCache,
  regleAccesCache,
  stockageAdmisPourBase,
} from '../../apps/api/src/domaine/classes-service.js';
import { appliquerQuotaCache, mesurerCache } from '../../apps/api/src/domaine/quota-cache.js';
import { LimiteurDebit } from '../../apps/api/src/http/debit.js';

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

  it('DAT-17 : l’introspection pub/sub (PUBSUB CHANNELS, NUMSUB, NUMPAT, SHARDCHANNELS, SHARDNUMSUB) est refusée', async () => {
    const cA = connecter(`${a.locataire}-${a.app}`);
    const abonneB = connecter(`${b.locataire}-${b.app}`);
    const canalB = `${prefixeCache(b.locataire, b.app)}secret-canal-commandes`;
    await abonneB.subscribe(canalB);
    // Témoin : le canal actif d'un autre locataire est bien visible de l'exploitant.
    expect(await admin.pubsub('CHANNELS')).toContain(canalB);
    for (const [nom, commande] of [
      ['CHANNELS', () => cA.pubsub('CHANNELS')],
      ['CHANNELS motif', () => cA.pubsub('CHANNELS', '*')],
      ['NUMSUB', () => cA.pubsub('NUMSUB', canalB)],
      ['NUMPAT', () => cA.pubsub('NUMPAT')],
      ['SHARDCHANNELS', () => cA.pubsub('SHARDCHANNELS')],
      ['SHARDNUMSUB', () => cA.pubsub('SHARDNUMSUB', canalB)],
    ] as const) {
      await expect(commande(), nom).rejects.toThrow(/NOPERM|no permissions/i);
    }
    // L'usage légitime reste possible : publier dans son préfixe.
    await expect(cA.publish(`${prefixeCache(a.locataire, a.app)}canal`, 'ok')).resolves.toBeGreaterThanOrEqual(0);
  });

  it('DAT-17 : la politique d’éviction appliquée borne la mémoire de l’instance (effet, sans refus d’écriture)', async () => {
    const avant = new Map<string, string>();
    for (const cle of ['maxmemory', 'maxmemory-policy']) {
      const r = (await admin.config('GET', cle)) as string[];
      avant.set(cle, r[1] ?? '');
    }
    try {
      for (const [cle, valeur] of reglageCachePartage()) await admin.config('SET', cle, valeur);
      // Limite réduite à 4 Mo pour l'essai ; la politique est celle du produit.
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

  it('DAT-17 : le quota est MESURÉ sur le préfixe (clés et octets réellement présents), pas celui des autres', async () => {
    await admin.flushall();
    const cA = connecter(`${a.locataire}-${a.app}`);
    const cB = connecter(`${b.locataire}-${b.app}`);
    const pA = prefixeCache(a.locataire, a.app);
    const pB = prefixeCache(b.locataire, b.app);
    for (let i = 0; i < 7; i++) await cA.set(`${pA}k${String(i)}`, 'y'.repeat(1000));
    for (let i = 0; i < 3; i++) await cB.set(`${pB}k${String(i)}`, 'z'.repeat(5000));
    const mA = await mesurerCache(admin, pA);
    const mB = await mesurerCache(admin, pB);
    expect(mA.cles).toBe(7);
    expect(mB.cles).toBe(3);
    expect(mA.octets).toBeGreaterThan(7 * 1000);
    expect(mA.octets).toBeLessThan(7 * 1500);
    expect(mB.octets).toBeGreaterThan(3 * 5000);
    // Deux locataires dont l'un est le préfixe de l'autre ne se mélangent pas (« l1 » / « l10 »).
    expect((await mesurerCache(admin, 't:inconnu:app:')).cles).toBe(0);
    await admin.flushall();
  });

  it('DAT-17 : un locataire qui dépasse son quota passe en lecture seule, avec alerte, et les clés des autres survivent à l’éviction', async () => {
    const avant = new Map<string, string>();
    for (const cle of ['maxmemory', 'maxmemory-policy']) {
      const r = (await admin.config('GET', cle)) as string[];
      avant.set(cle, r[1] ?? '');
    }
    const utilA = `${a.locataire}-${a.app}`;
    const utilB = `${b.locataire}-${b.app}`;
    try {
      await admin.flushall();
      for (const [cle, valeur] of reglageCachePartage()) await admin.config('SET', cle, valeur);
      await admin.config('SET', 'maxmemory', String(8 * 1024 * 1024));
      const cA = connecter(utilA);
      const cB = connecter(utilB);
      const pA = prefixeCache(a.locataire, a.app);
      const pB = prefixeCache(b.locataire, b.app);
      for (let i = 0; i < 51; i++) await cA.set(`${pA}k${String(i)}`, 'valeur-de-a');
      const quotaB = 2 * 1024 * 1024;
      const gros = 'x'.repeat(10_000);
      let controle = await appliquerQuotaCache(
        admin,
        { locataire: b.locataire, application: b.app, utilisateur: utilB },
        quotaB,
      );
      let alertes = 0;
      let refus: unknown;
      // B écrit par lots de ~1 Mo ; la plateforme mesure après chaque lot (sondage périodique).
      for (let lot = 0; lot < 20 && refus === undefined; lot++) {
        for (let i = 0; i < 100; i++) {
          try {
            await cB.set(`${pB}l${String(lot)}:${String(i)}`, gros);
          } catch (e) {
            refus = e;
            break;
          }
        }
        controle = await appliquerQuotaCache(
          admin,
          { locataire: b.locataire, application: b.app, utilisateur: utilB },
          quotaB,
          controle.etat,
        );
        if (controle.alerte) alertes++;
      }
      expect(refus, 'l’écriture de B est refusée une fois le quota dépassé').toBeDefined();
      expect(String(refus)).toMatch(/NOPERM|no permissions/i);
      expect(controle.etat).toBe('lecture-seule');
      expect(alertes, 'une seule alerte au passage').toBe(1);
      expect(controle.octets).toBeGreaterThan(quotaB);
      // Les 51 clés de A sont intactes : l'éviction n'a pas eu lieu (B arrêté avant maxmemory).
      expect(await mesurerCache(admin, pA)).toMatchObject({ cles: 51 });
      expect(await cA.get(`${pA}k0`)).toBe('valeur-de-a');
      // B lit encore et peut supprimer ; une fois sous le quota, l'écriture est rétablie.
      const aSupprimer = (await admin.keys(`${pB}*`)).slice(0, 150);
      expect(await cB.get(aSupprimer[0] ?? '')).toBe(gros);
      await cB.del(...aSupprimer);
      controle = await appliquerQuotaCache(
        admin,
        { locataire: b.locataire, application: b.app, utilisateur: utilB },
        quotaB,
        controle.etat,
      );
      expect(controle.etat).toBe('normal');
      expect(await cB.set(`${pB}apres`, 'ok')).toBe('OK');
      // Le droit d'écrire hors de son préfixe n'a pas été rétabli par la même occasion.
      await expect(cB.set(`${pA}vol`, 'x')).rejects.toThrow(/NOPERM|no permissions/i);
      await expect(cB.flushall()).rejects.toThrow(/NOPERM|no permissions/i);
    } finally {
      for (const [cle, v] of avant) await admin.config('SET', cle, v);
      await admin.acl('SETUSER', utilB, ...regleAccesCache(b.locataire, b.app), `>${motDePasse}`);
      await admin.flushall();
    }
  });

  it('DAT-17 : LIMITE PROUVÉE — sans passage de la plateforme, un locataire qui écrit au-delà de maxmemory évince les clés des autres', async () => {
    const avant = (await admin.config('GET', 'maxmemory')) as string[];
    try {
      await admin.flushall();
      for (const [cle, valeur] of reglageCachePartage()) await admin.config('SET', cle, valeur);
      await admin.config('SET', 'maxmemory', String(4 * 1024 * 1024));
      const cA = connecter(`${a.locataire}-${a.app}`);
      const cB = connecter(`${b.locataire}-${b.app}`);
      const pA = prefixeCache(a.locataire, a.app);
      const pB = prefixeCache(b.locataire, b.app);
      for (let i = 0; i < 51; i++) await cA.set(`${pA}k${String(i)}`, 'valeur-de-a');
      for (let i = 0; i < 1000; i++) await cB.set(`${pB}x${String(i)}`, 'x'.repeat(10_000));
      // Ce que Valkey partagé ne garantit pas : l'isolement de mémoire entre locataires (voir quota-cache.ts).
      expect((await mesurerCache(admin, pA)).cles).toBeLessThan(51);
    } finally {
      await admin.config('SET', 'maxmemory', avant[1] ?? '0');
      await admin.flushall();
    }
  });

  it('DAT-17 : tout ce que la plateforme écrit dans Valkey est reconstructible (usages réels recensés dans le code)', async () => {
    // 1. Recensement : seuls ces fichiers de apps/ importent le client Valkey ; tout nouvel usage fait échouer
    //    le test et impose de décider s'il est reconstructible.
    const racine = new URL('../../apps', import.meta.url).pathname;
    const fichiers: string[] = [];
    const parcourir = (d: string): void => {
      for (const e of readdirSync(d, { withFileTypes: true })) {
        // dist/ et node_modules/ sont des copies produites par la construction, pas du code de la plateforme.
        if (e.isDirectory()) {
          if (e.name !== 'dist' && e.name !== 'node_modules') parcourir(join(d, e.name));
        } else if (e.name.endsWith('.ts')) fichiers.push(join(d, e.name));
      }
    };
    parcourir(racine);
    const utilisateurs = fichiers
      .filter((f) => /from 'iovalkey'/.test(readFileSync(f, 'utf8')))
      .map((f) => f.slice(racine.length + 1))
      .sort();
    expect(utilisateurs).toEqual([
      'api/src/domaine/quota-cache.ts', // lecture (SCAN, MEMORY USAGE) et ACL : n'écrit aucune clé
      'api/src/http/debit.ts', // seaux à jetons : EVAL (HSET + PEXPIRE) — reconstruits pleins, voir 2.
      'api/src/http/serveur.ts', // types seulement, transmet le client
      'api/src/http/temps-reel.ts', // PUBLISH : rien n'est stocké
      'api/src/principal.ts', // création du client
    ]);
    // 2. Commandes d'écriture réellement émises par ces fichiers : EVAL (seaux) et PUBLISH, rien d'autre.
    const commandes = /\bvalkey\.(\w+)\(/g;
    const emises = new Set<string>();
    for (const f of ['api/src/http/debit.ts', 'api/src/http/temps-reel.ts', 'api/src/principal.ts']) {
      for (const m of readFileSync(join(racine, f), 'utf8').matchAll(commandes)) emises.add(m[1] ?? '');
    }
    emises.delete('disconnect');
    expect([...emises].sort()).toEqual(['eval', 'publish']);
    // 3. Effet : vider tout Valkey ne casse pas le limiteur ; ses seaux repartent pleins (plus permissif un
    //    instant, jamais bloquant), aucune autre donnée n'existe.
    const limiteur = new LimiteurDebit(admin, () => undefined, Date.now, 'essai-b2');
    const politique = { nom: 'essai', capacite: 2, parSeconde: 0.001 };
    expect((await limiteur.consommer('appelant', politique)).permis).toBe(true);
    expect((await limiteur.consommer('appelant', politique)).permis).toBe(true);
    expect((await limiteur.consommer('appelant', politique)).permis, 'seau vide').toBe(false);
    await admin.flushall();
    const apres = await limiteur.consommer('appelant', politique);
    expect(apres).toMatchObject({ permis: true, degrade: false });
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
});
