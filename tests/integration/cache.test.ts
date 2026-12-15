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
import {
  appliquerQuotaCache,
  mesurerCache,
  nouveauSuiviCache,
  tourQuotaCache,
  type CibleCache,
} from '../../apps/api/src/domaine/quota-cache.js';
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

/** Paires clé/valeur d'une réponse Valkey « à plat » (COMMAND DOCS) : [k1, v1, k2, v2, …]. */
const enObjet = (plat: unknown): Record<string, unknown> => {
  const o: Record<string, unknown> = {};
  if (Array.isArray(plat)) for (let i = 0; i + 1 < plat.length; i += 2) o[String(plat[i])] = plat[i + 1];
  return o;
};
/** Vrai si un argument (ou un sous-argument) de la commande est un numéro de base (COPY … DB n, MOVE key db, SWAPDB ; SELECT est vérifiée par son nom). */
const aUnNumeroDeBase = (args: unknown): boolean =>
  Array.isArray(args) &&
  args.some((a) => {
    const x = enObjet(a);
    return (
      (x['type'] === 'integer' && /^(db|destination-db|index[12])$/i.test(String(x['name']))) ||
      String(x['token']).toUpperCase() === 'DB' ||
      aUnNumeroDeBase(x['arguments'])
    );
  });

describe('T2-09 — cache : isolation inter-bases et hors préfixe (DAT-17, inventaire sur Valkey 9.2.1 réel)', () => {
  const utilA = `${a.locataire}-${a.app}`;
  const pA = prefixeCache(a.locataire, a.app);
  const pB = prefixeCache(b.locataire, b.app);
  const semer = async (): Promise<void> => {
    await admin.flushall();
    for (const p of [pA, pB]) {
      await admin.set(`${p}s`, 'valeur');
      await admin.rpush(`${p}l`, '1', '2');
      await admin.sadd(`${p}st`, '1', '2');
      await admin.zadd(`${p}z`, 1, 'm');
      await admin.xadd(`${p}x`, '*', 'c', 'v');
    }
  };
  const REFUS = /NOPERM|no permissions|not allowed|unknown command/i;

  it('DAT-17 : COPY … DB n, MOVE, SELECT et SWAPDB sont refusés ; aucune clé ne sort de la base 0', async () => {
    await semer();
    const c = connecter(utilA);
    for (const [nom, commande] of [
      ['COPY DB 1', ['COPY', `${pA}s`, `${pA}copie`, 'DB', '1']],
      ['COPY DB 15 REPLACE', ['COPY', `${pA}s`, `${pA}copie`, 'DB', '15', 'REPLACE']],
      ['MOVE 1', ['MOVE', `${pA}s`, '1']],
      ['SELECT 1', ['SELECT', '1']],
      ['SWAPDB 0 1', ['SWAPDB', '0', '1']],
    ] as const) {
      await expect(c.call(commande[0], ...commande.slice(1)), nom).rejects.toThrow(REFUS);
    }
    // COPY est refusée aussi sans « DB » : une règle d'ACL ne voit pas les arguments, elle ne peut pas la limiter à
    // la base 0. Témoin : l'usage courant (SET, GET, RENAME dans le préfixe) reste permis.
    await expect(c.call('COPY', `${pA}s`, `${pA}copie`), 'COPY même base').rejects.toThrow(REFUS);
    expect(await c.call('RENAME', `${pA}s`, `${pA}renomme`)).toBe('OK');
    expect(await basesNonVides(), 'toutes les clés sont dans la base 0').toEqual([0]);
  });

  const basesNonVides = async (): Promise<number[]> =>
    [...(await admin.info('keyspace')).matchAll(/^db(\d+):keys=([1-9]\d*)/gm)].map((m) => Number(m[1]));

  it('DAT-17 : inventaire des commandes accordées — toutes agissent sur des clés vérifiées par l’ACL, aucune ne prend de numéro de base', async () => {
    const utilisateur = `inv${randomBytes(3).toString('hex')}`;
    await admin.acl('SETUSER', utilisateur, ...regleAccesCache(a.locataire, a.app), `>${motDePasse}`);
    try {
      const infos = (await admin.call('COMMAND', 'INFO')) as unknown[][];
      const docs = enObjet(await admin.call('COMMAND', 'DOCS'));
      const argumentsDe = new Map<string, unknown>();
      for (const [nom, d] of Object.entries(docs)) {
        const doc = enObjet(d);
        argumentsDe.set(nom, doc['arguments']);
        for (const [sous, ds] of Object.entries(enObjet(doc['subcommands'])))
          argumentsDe.set(sous, enObjet(ds)['arguments']);
      }
      const accordees: { nom: string; specs: Record<string, unknown>[] }[] = [];
      let examinees = 0;
      for (const info of infos) {
        const sous = (info[9] ?? []) as unknown[][];
        for (const e of sous.length > 0 ? sous : [info]) {
          const nom = String(e[0]);
          examinees++;
          const parties = nom.split('|');
          const manque = Math.max(0, Math.abs(Number(e[1])) - parties.length);
          const args = [...parties, ...Array.from({ length: manque }, (_, k) => (k % 2 === 0 ? `${pA}k` : '1'))];
          const r = await admin.call('ACL', 'DRYRUN', utilisateur, ...args).catch((err: unknown) => String(err));
          if (/no permissions to run/.test(String(r))) continue;
          accordees.push({ nom, specs: ((e[8] ?? []) as unknown[]).map(enObjet) });
        }
      }
      expect(examinees, 'l’inventaire couvre la table des commandes de l’instance').toBeGreaterThan(300);
      const noms = new Set(accordees.map((x) => x.nom));
      // Témoins : l'usage légitime est accordé ; ce qui sort du préfixe ou de la base 0 ne l'est pas.
      for (const ok of ['get', 'set', 'hset', 'lpush', 'del', 'expire', 'publish', 'subscribe', 'memory|usage'])
        expect(noms.has(ok), `${ok} accordée`).toBe(true);
      for (const ko of [
        'copy',
        'move',
        'select',
        'swapdb',
        'sort',
        'sort_ro',
        'keys',
        'scan',
        'clusterscan',
        'flushall',
        'eval',
        'function|load',
        'function|flush',
        'fcall',
        'object|help',
        'lolwut',
        'migrate',
        'restore',
        'debug',
      ])
        expect(noms.has(ko), `${ko} refusée`).toBe(false);
      // Hors préfixe sans passer par une clé : seules ces commandes n'ont aucune clé, et leurs canaux sont bornés
      // par « resetchannels &préfixe* » (essais ci-dessus) ; une nouvelle commande sans clé fait échouer ce test.
      const SANS_CLE = new Set([
        'auth',
        'hello',
        'quit',
        'reset',
        'publish',
        'spublish',
        'subscribe',
        'ssubscribe',
        'psubscribe',
        'unsubscribe',
        'sunsubscribe',
        'punsubscribe',
      ]);
      const sansCle = accordees.filter((x) => x.specs.length === 0 && !SANS_CLE.has(x.nom)).map((x) => x.nom);
      expect(sansCle, 'commandes accordées sans clé ni canal : atteindraient l’instance entière').toEqual([]);
      // Clés que l'ACL ne peut pas vérifier (SORT … BY/GET, STORE) : begin_search « unknown ».
      const inverifiables = accordees
        .filter((x) => x.specs.some((s) => enObjet(s['begin_search'])['type'] === 'unknown'))
        .map((x) => x.nom);
      expect(inverifiables, 'commandes accordées dont des clés échappent à l’ACL').toEqual([]);
      // Numéro de base : aucune commande accordée n'en prend un.
      const avecBase = accordees.filter((x) => aUnNumeroDeBase(argumentsDe.get(x.nom))).map((x) => x.nom);
      expect(avecBase, 'commandes accordées qui prennent un numéro de base').toEqual([]);
      // Le détecteur détecte : il trouve COPY et MOVE dans la table brute (sinon le test ne prouverait rien).
      expect(aUnNumeroDeBase(argumentsDe.get('copy')) && aUnNumeroDeBase(argumentsDe.get('move'))).toBe(true);
    } finally {
      await admin.acl('DELUSER', utilisateur);
    }
  });

  type Sonde = { nom: string; commande: (x: string) => string[]; ok?: true };
  const SONDES: Sonde[] = [
    { nom: 'RENAME', ok: true, commande: (x) => ['RENAME', `${pA}s`, `${x}dest`] },
    { nom: 'RENAMENX', ok: true, commande: (x) => ['RENAMENX', `${pA}s`, `${x}dest`] },
    { nom: 'COPY', commande: (x) => ['COPY', `${pA}s`, `${x}dest`] },
    { nom: 'LMOVE', ok: true, commande: (x) => ['LMOVE', `${pA}l`, `${x}dest`, 'LEFT', 'RIGHT'] },
    { nom: 'RPOPLPUSH', ok: true, commande: (x) => ['RPOPLPUSH', `${pA}l`, `${x}dest`] },
    { nom: 'BLMOVE', ok: true, commande: (x) => ['BLMOVE', `${pA}l`, `${x}dest`, 'LEFT', 'RIGHT', '0.1'] },
    { nom: 'BRPOPLPUSH', ok: true, commande: (x) => ['BRPOPLPUSH', `${pA}l`, `${x}dest`, '0.1'] },
    { nom: 'SINTERSTORE', ok: true, commande: (x) => ['SINTERSTORE', `${x}dest`, `${pA}st`, `${pA}st`] },
    { nom: 'SUNIONSTORE', ok: true, commande: (x) => ['SUNIONSTORE', `${x}dest`, `${pA}st`] },
    { nom: 'SDIFFSTORE', ok: true, commande: (x) => ['SDIFFSTORE', `${x}dest`, `${pA}st`] },
    { nom: 'SMOVE', ok: true, commande: (x) => ['SMOVE', `${pA}st`, `${x}dest`, '1'] },
    { nom: 'ZUNIONSTORE', ok: true, commande: (x) => ['ZUNIONSTORE', `${x}dest`, '1', `${pA}z`] },
    { nom: 'ZINTERSTORE', ok: true, commande: (x) => ['ZINTERSTORE', `${x}dest`, '1', `${pA}z`] },
    { nom: 'ZDIFFSTORE', ok: true, commande: (x) => ['ZDIFFSTORE', `${x}dest`, '1', `${pA}z`] },
    { nom: 'ZRANGESTORE', ok: true, commande: (x) => ['ZRANGESTORE', `${x}dest`, `${pA}z`, '0', '-1'] },
    { nom: 'BITOP', ok: true, commande: (x) => ['BITOP', 'AND', `${x}dest`, `${pA}s`] },
    { nom: 'PFMERGE', commande: (x) => ['PFMERGE', `${x}dest`, `${pA}s`] },
    {
      nom: 'GEOSEARCHSTORE',
      commande: (x) => ['GEOSEARCHSTORE', `${x}dest`, `${pA}geo`, 'FROMLONLAT', '0', '0', 'BYRADIUS', '1', 'km'],
    },
    { nom: 'LCS', ok: true, commande: (x) => ['LCS', `${pA}s`, `${x}s`] },
    { nom: 'MGET', ok: true, commande: (x) => ['MGET', `${pA}s`, `${x}s`] },
    { nom: 'DEL mixte', ok: true, commande: (x) => ['DEL', `${pA}absente`, `${x}s`] },
    { nom: 'UNLINK mixte', ok: true, commande: (x) => ['UNLINK', `${pA}absente`, `${x}s`] },
    { nom: 'TOUCH mixte', ok: true, commande: (x) => ['TOUCH', `${pA}s`, `${x}s`] },
    { nom: 'EXISTS', ok: true, commande: (x) => ['EXISTS', `${x}s`] },
    { nom: 'TYPE', ok: true, commande: (x) => ['TYPE', `${x}s`] },
    { nom: 'TTL', ok: true, commande: (x) => ['TTL', `${x}s`] },
    { nom: 'GET', ok: true, commande: (x) => ['GET', `${x}s`] },
    { nom: 'GETDEL', ok: true, commande: (x) => ['GETDEL', `${x}s`] },
    { nom: 'GETEX', ok: true, commande: (x) => ['GETEX', `${x}s`, 'PERSIST'] },
    { nom: 'DUMP', ok: true, commande: (x) => ['DUMP', `${x}s`] },
    { nom: 'OBJECT ENCODING', ok: true, commande: (x) => ['OBJECT', 'ENCODING', `${x}s`] },
    { nom: 'OBJECT FREQ', ok: true, commande: (x) => ['OBJECT', 'IDLETIME', `${x}s`] },
    { nom: 'MEMORY USAGE', ok: true, commande: (x) => ['MEMORY', 'USAGE', `${x}s`] },
    { nom: 'XREAD', ok: true, commande: (x) => ['XREAD', 'COUNT', '1', 'STREAMS', `${x}x`, '0'] },
    { nom: 'XRANGE', ok: true, commande: (x) => ['XRANGE', `${x}x`, '-', '+'] },
    { nom: 'SSCAN', ok: true, commande: (x) => ['SSCAN', `${x}st`, '0'] },
    { nom: 'SINTERCARD', ok: true, commande: (x) => ['SINTERCARD', '2', `${pA}st`, `${x}st`] },
    // Refusées pour tous (la même commande sur ses propres clés est refusée aussi) :
    { nom: 'SORT BY', commande: (x) => ['SORT', `${pA}l`, 'BY', `${x}w`] },
    { nom: 'SORT GET', commande: (x) => ['SORT', `${pA}l`, 'GET', `${x}*`] },
    { nom: 'SORT STORE', commande: (x) => ['SORT', `${pA}l`, 'STORE', `${x}dest`] },
    { nom: 'SORT_RO GET', commande: (x) => ['SORT_RO', `${pA}l`, 'GET', `${x}*`] },
    { nom: 'KEYS', commande: () => ['KEYS', '*'] },
    { nom: 'CLUSTERSCAN', commande: () => ['CLUSTERSCAN', '0'] },
    {
      nom: 'FUNCTION LOAD',
      commande: () => ['FUNCTION', 'LOAD', '#!lua name=d3\nredis.register_function("f", function() return 1 end)'],
    },
    { nom: 'FUNCTION FLUSH', commande: () => ['FUNCTION', 'FLUSH'] },
    { nom: 'FUNCTION DELETE', commande: () => ['FUNCTION', 'DELETE', 'd3'] },
    { nom: 'FCALL', commande: (x) => ['FCALL', 'f', '1', `${x}s`] },
    { nom: 'EVAL', commande: (x) => ['EVAL', 'return redis.call("get", KEYS[1])', '1', `${x}s`] },
    { nom: 'SCRIPT FLUSH', commande: () => ['SCRIPT', 'FLUSH'] },
    { nom: 'RESTORE', commande: (x) => ['RESTORE', `${x}dest`, '0', 'x'] },
    { nom: 'MIGRATE', commande: (x) => ['MIGRATE', '127.0.0.1', '1', `${x}s`, '0', '100'] },
    { nom: 'DEBUG', commande: (x) => ['DEBUG', 'OBJECT', `${x}s`] },
    { nom: 'OBJECT HELP', commande: () => ['OBJECT', 'HELP'] },
    { nom: 'LOLWUT', commande: () => ['LOLWUT'] },
  ];

  it('DAT-17 : sonde adverse par commande, deux locataires — chaque commande qui vise le préfixe d’autrui est refusée, la même sur son propre préfixe passe', async () => {
    const c = connecter(utilA);
    const refusees: string[] = [];
    for (const s of SONDES) {
      await semer();
      if (s.ok === true) {
        const propre = await c.call(s.commande(pA)[0] ?? '', ...s.commande(pA).slice(1)).catch((e: unknown) => e);
        expect(propre instanceof Error ? propre.message : '', `${s.nom} sur son propre préfixe`).not.toMatch(REFUS);
      }
      await semer();
      const [nom = '', ...args] = s.commande(pB);
      await expect(c.call(nom, ...args), `${s.nom} vers le préfixe d’autrui`).rejects.toThrow(REFUS);
      refusees.push(s.nom);
      // Rien n'a bougé chez B, rien n'est apparu dans le préfixe de B ni dans une autre base.
      expect((await admin.keys(`${pB}*`)).sort(), `${s.nom} : clés de B`).toEqual(
        [`${pB}l`, `${pB}s`, `${pB}st`, `${pB}x`, `${pB}z`].sort(),
      );
      expect(await admin.get(`${pB}s`), `${s.nom} : valeur de B`).toBe('valeur');
      expect(await admin.lrange(`${pB}l`, 0, -1), `${s.nom} : liste de B`).toEqual(['1', '2']);
    }
    expect(refusees.length).toBe(SONDES.length);
    expect(await basesNonVides()).toEqual([0]);
    // Témoin SORT : sans refus, SORT … GET lirait la valeur de B ; la valeur existe bel et bien.
    expect(await admin.sort(`${pB}l`, 'GET', `${pB}*`)).toBeDefined();
  });

  it('DAT-17 : mesurerCache parcourt TOUTES les bases — des clés recopiées hors base 0 sont comptées, le quota tient', async () => {
    await semer();
    const c = connecter(utilA);
    // Défense en profondeur : même si la règle laissait passer COPY … DB n (ici, un compte SANS ces refus),
    // la mesure du quota voit les clés des bases 1 à 15.
    const sansInterdiction = regleAccesCache(a.locataire, a.app).filter((r) => r !== '-copy' && r !== '-move');
    expect(sansInterdiction.length).toBe(regleAccesCache(a.locataire, a.app).length - 2);
    await admin.acl('SETUSER', utilA, ...sansInterdiction, `>${motDePasse}`);
    const avant = ((await admin.config('GET', 'maxmemory')) as string[])[1] ?? '0';
    try {
      const quota = 2 * 1024 * 1024;
      await c.set(`${pA}gros`, 'x'.repeat(10_000));
      let controle = await appliquerQuotaCache(
        admin,
        { locataire: a.locataire, application: a.app, utilisateur: utilA },
        quota,
      );
      expect(controle.etat).toBe('normal');
      for (let lot = 0; lot < 4 && controle.etat === 'normal'; lot++) {
        for (let i = 0; i < 100; i++)
          await c.call('COPY', `${pA}gros`, `${pA}c${String(lot)}:${String(i)}`, 'DB', String(1 + (i % 15)));
        controle = await appliquerQuotaCache(
          admin,
          { locataire: a.locataire, application: a.app, utilisateur: utilA },
          quota,
          controle.etat,
        );
      }
      expect(await basesNonVides(), 'les copies sont bien dans d’autres bases').toContain(1);
      expect(controle.octets, 'la mesure voit les clés des bases 1 à 15').toBeGreaterThan(quota);
      expect(controle.etat).toBe('lecture-seule');
      expect(controle.alerte).toBe(true);
      expect(controle.bases).toEqual(expect.arrayContaining([0, 1, 15]));
      // Une fois en lecture seule, plus aucune recopie, et l'ACL a retrouvé ses refus.
      await expect(c.call('COPY', `${pA}gros`, `${pA}encore`, 'DB', '1')).rejects.toThrow(REFUS);
      // Mesure d'un autre préfixe : n'est pas mélangée avec les copies.
      expect((await mesurerCache(admin, pB)).cles).toBe(5);
    } finally {
      await admin.config('SET', 'maxmemory', avant);
      await admin.acl('SETUSER', utilA, ...regleAccesCache(a.locataire, a.app), `>${motDePasse}`);
      await admin.flushall();
    }
  });

  it('DAT-17 : le quota ne laisse plus évincer les clés d’un autre locataire par recopie dans les bases 1 à 15 (reprise de la sonde)', async () => {
    await admin.flushall();
    const avant = ((await admin.config('GET', 'maxmemory')) as string[])[1] ?? '0';
    const politique = ((await admin.config('GET', 'maxmemory-policy')) as string[])[1] ?? '';
    const utilB = `${b.locataire}-${b.app}`;
    try {
      for (const [cle, valeur] of reglageCachePartage()) await admin.config('SET', cle, valeur);
      await admin.config('SET', 'maxmemory', String(8 * 1024 * 1024));
      const cA = connecter(utilA);
      const cB = connecter(utilB);
      for (let i = 0; i < 51; i++) await cA.set(`${pA}k${String(i)}`, 'valeur-de-a');
      const evincesAvant = Number(/evicted_keys:(\d+)/.exec(await admin.info('stats'))?.[1]);
      await cB.set(`${pB}gros`, 'x'.repeat(10_000));
      const quotaB = 2 * 1024 * 1024;
      let etat: 'normal' | 'lecture-seule' = 'normal';
      let refus = 0;
      for (let lot = 0; lot < 20; lot++) {
        for (let i = 0; i < 100; i++)
          await cB
            .call('COPY', `${pB}gros`, `${pB}c${String(lot)}:${String(i)}`, 'DB', String(1 + (i % 15)))
            .catch(() => refus++);
        etat = (
          await appliquerQuotaCache(
            admin,
            { locataire: b.locataire, application: b.app, utilisateur: utilB },
            quotaB,
            etat,
          )
        ).etat;
      }
      expect(refus, 'toutes les recopies vers une autre base sont refusées').toBe(2000);
      expect(await basesNonVides()).toEqual([0]);
      expect((await mesurerCache(admin, pA)).cles, 'les 51 clés de A survivent').toBe(51);
      expect(Number(/evicted_keys:(\d+)/.exec(await admin.info('stats'))?.[1]) - evincesAvant, 'aucune éviction').toBe(
        0,
      );
    } finally {
      await admin.config('SET', 'maxmemory', avant);
      await admin.config('SET', 'maxmemory-policy', politique);
      await admin.flushall();
    }
  });

  it('DAT-17 : tour de contrôle périodique — alerte au passage en lecture seule, clés hors base 0, éviction d’autrui, utilisateur absent ; un échec n’arrête pas les autres', async () => {
    await admin.flushall();
    const utilB = `${b.locataire}-${b.app}`;
    const alertes: { message: string; champs: Record<string, unknown> }[] = [];
    const alerter = (message: string, champs: Record<string, unknown>): void => void alertes.push({ message, champs });
    const cibles: CibleCache[] = [
      { locataire: 'inconnu', application: 'app', utilisateur: 'inconnu-app', quotaOctets: 1 },
      { locataire: b.locataire, application: b.app, utilisateur: utilB, quotaOctets: 20_000 },
      { locataire: a.locataire, application: a.app, utilisateur: utilA, quotaOctets: 1024 * 1024 },
    ];
    const suivi = nouveauSuiviCache();
    const cB = connecter(utilB);
    await cB.set(`${pB}gros`, 'x'.repeat(30_000));
    // Une clé du préfixe de A dans la base 3 (ce qu'un locataire ne peut pas faire seul) : anomalie signalée.
    const base3 = admin.duplicate({ db: 3 });
    await base3.set(`${pA}intrus`, 'v');
    base3.disconnect();
    const premier = await tourQuotaCache(admin, () => cibles, suivi, alerter);
    expect(premier).not.toBeNull();
    const messages = alertes.map((x) => x.message);
    expect(messages).toContain('Cache : contrôle du quota en échec'); // l'utilisateur inexistant
    expect(alertes.find((x) => x.message.includes('quota dépassé'))?.champs).toMatchObject({ application: b.app });
    expect(alertes.find((x) => x.message.includes('hors de la base 0'))?.champs).toMatchObject({ bases: [3] });
    // L'échec de la première cible n'a pas empêché le contrôle des suivantes ; B est bien passée en lecture seule.
    await expect(cB.set(`${pB}autre`, 'x')).rejects.toThrow(REFUS);
    // Deuxième tour : plus de nouvelle alerte de quota (une seule au passage).
    const avantSecond = alertes.filter((x) => x.message.includes('quota dépassé')).length;
    await tourQuotaCache(admin, () => cibles, suivi, alerter);
    expect(alertes.filter((x) => x.message.includes('quota dépassé')).length).toBe(avantSecond);
    // Éviction : maxmemory très bas et écritures de l'exploitant -> evicted_keys augmente -> alerte.
    const avant = ((await admin.config('GET', 'maxmemory')) as string[])[1] ?? '0';
    const politique = ((await admin.config('GET', 'maxmemory-policy')) as string[])[1] ?? '';
    try {
      await admin.config('SET', 'maxmemory-policy', 'allkeys-lru');
      await admin.config('SET', 'maxmemory', String(4 * 1024 * 1024));
      for (let i = 0; i < 700; i++) await admin.set(`autre:${String(i)}`, 'x'.repeat(10_000));
      await tourQuotaCache(admin, () => cibles, suivi, alerter);
      expect(alertes.some((x) => x.message.includes('évincées'))).toBe(true);
    } finally {
      await admin.config('SET', 'maxmemory', avant);
      await admin.config('SET', 'maxmemory-policy', politique);
      await admin.acl('SETUSER', utilB, ...regleAccesCache(b.locataire, b.app), `>${motDePasse}`);
      await admin.flushall();
    }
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
