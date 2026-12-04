/**
 * T2-02 — service de résolution sur conteneurs RÉELS (infra/dns/banc.sh) : registre PostgreSQL →
 * réconciliateur → PowerDNS primaire masqué → deux secondaires (transferts TSIG) → deux frontaux dnsdist.
 * Rien n'est simulé : les questions partent de l'hôte par UDP, TCP, DoT et DoH ; une passerelle « tombe »
 * parce que son conteneur est arrêté ; un secondaire est « isolé » parce qu'il est débranché du réseau.
 *
 * Deux origines réelles : l'adresse « usagers » d'un frontal reçoit les questions de 172.31.54.1 (réseau
 * local de la région A), son adresse « publique » celles de 172.31.53.1 (client distant, rattaché à la
 * région B pour essayer l'orientation vers la région proche).
 */
import { randomBytes } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type pg from 'pg';
import { parse } from 'yaml';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { transaction } from '../../apps/api/src/donnees/base.js';
import { enregistrerEvenement } from '../../apps/api/src/donnees/evenements.js';
import { configurationDnsdist } from '../../apps/api/src/domaine/dns-frontal.js';
import { ajouterEnregistrement, attribuer, changerNom, reserver } from '../../apps/api/src/domaine/noms.js';
import { creerOrganisation, type Contexte } from '../../apps/api/src/domaine/organisations.js';
import {
  reconcilierDns,
  tourServiceDns,
  type Bilan,
  type ConfigurationDns,
  type EtatServiceDns,
} from '../../apps/api/src/domaine/reconciliation-dns.js';
import {
  controlerPointsResolution,
  type PointResolution,
  type RegionPasserelles,
} from '../../apps/api/src/domaine/zones-dns.js';
import { powerDns } from '../../apps/api/src/infra/powerdns.js';
import { baseDeTest } from './base.js';
import { adresses, doh, dot, RCODE, tcpDns, udp, type Question, type Reponse } from './client-dns.js';

const R = new URL('../../', import.meta.url).pathname;
const BANC = join(R, 'infra/dns/banc.sh');
const SECRETS = join(R, '.outils/dns');
const PRIMAIRE = '172.31.53.10';
const SECONDAIRES = { a1: '172.31.53.11', a2: '172.31.53.12' } as const;
const SECONDAIRE_A2_USAGERS = '172.31.54.12';
const FRONTAL = {
  a1: { public: '172.31.53.21', local: '172.31.54.21' },
  a2: { public: '172.31.53.22', local: '172.31.54.22' },
} as const;
const AMORCAGE = 'amorcage.essai';

const REGIONS: readonly RegionPasserelles[] = [
  {
    nom: 'a',
    reseauxLocaux: ['172.31.54.0/24'],
    reseauxProches: [],
    adressesLocales: ['172.31.54.31', '172.31.54.32'],
    adressesPubliques: ['172.31.53.31', '172.31.53.32'],
  },
  // Les clients du réseau « public » de l'essai sont rattachés à la région B : ils y sont orientés d'abord.
  {
    nom: 'b',
    reseauxLocaux: [],
    reseauxProches: ['172.31.53.0/24'],
    adressesLocales: [],
    adressesPubliques: ['172.31.53.41'],
  },
];

let b: Awaited<ReturnType<typeof baseDeTest>>;
let pool: pg.Pool;
let extension = '';
let titulaireId = '';
let ca: Buffer;
const noms: Record<'site' | 'perso' | 'pause' | 'reserve', { id: string; fqdn: string }> = {
  site: { id: '', fqdn: '' },
  perso: { id: '', fqdn: '' },
  pause: { id: '', fqdn: '' },
  reserve: { id: '', fqdn: '' },
};
let bilanInitial: Bilan;
const ctx = (): Contexte => ({ auteur: 'essai:dns', correlation: randomBytes(6).toString('hex') });
const docker = (...a: string[]): string =>
  execFileSync('docker', a, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
const banc = (...a: string[]): string => execFileSync(BANC, a, { encoding: 'utf8', timeout: 300_000 });

const porte = (): ReturnType<typeof powerDns> => {
  const cle = readFileSync(join(SECRETS, 'cle-api'), 'utf8').trim();
  return powerDns({
    primaire: { api: `http://${PRIMAIRE}:8081`, cle, adresse: PRIMAIRE },
    secondaires: Object.values(SECONDAIRES).map((ip) => ({ api: `http://${ip}:8081`, cle })),
    cleTsig: 'transfert.',
  });
};
const configuration = (): ConfigurationDns => ({
  parametres: {
    serveursNoms: ['ns1.essai.invalid', 'ns2.essai.invalid'],
    responsable: 'hostmaster.essai.invalid',
    regions: REGIONS,
  },
  zoneAmorcage: AMORCAGE,
  amorcage: [{ name: `${AMORCAGE}.`, type: 'A', ttl: 300, records: [{ content: '203.0.113.7' }] }],
  heberges: new Set([noms.site.fqdn, `app.${noms.site.fqdn}`]),
});
const reconcilier = (): Promise<Bilan> => reconcilierDns(pool, porte(), configuration());

/** Mesures relevées sur le banc, gardées pour le compte rendu (build/, non commité). */
const consigner = (exigence: string, mesures: Record<string, number>): void => {
  mkdirSync(join(R, 'build'), { recursive: true });
  appendFileSync(
    join(R, 'build/dns-mesures.jsonl'),
    `${JSON.stringify({ date: new Date().toISOString(), exigence, mesures_ms: mesures })}\n`,
  );
};

/** Interroge jusqu'à ce que la condition tienne ; rend la dernière réponse et le temps écoulé. */
async function attendre(
  question: () => Promise<Reponse>,
  condition: (r: Reponse) => boolean,
  delaiMs: number,
): Promise<{ r: Reponse; ms: number }> {
  const debut = Date.now();
  let derniere: Reponse | undefined;
  let erreur: unknown;
  while (Date.now() - debut < delaiMs) {
    try {
      derniere = await question();
      if (condition(derniere)) return { r: derniere, ms: Date.now() - debut };
    } catch (e) {
      erreur = e;
    }
    await new Promise((ok) => setTimeout(ok, 500));
  }
  throw new Error(
    `condition non atteinte en ${String(delaiMs)} ms ; dernière réponse ${JSON.stringify(derniere)} ${String(erreur)}`,
  );
}

const serie = async (ip: string, zone: string): Promise<number | null> => {
  try {
    const r = await udp(ip, { nom: zone, type: 'SOA' }, 1500);
    const s = r.reponses.find((x) => x.type === 'SOA')?.donnee.split(' ')[2];
    return s === undefined ? null : Number(s);
  } catch {
    return null;
  }
};

beforeAll(async () => {
  // Banc neuf à chaque exécution : aucune zone ni réglage hérité d'un essai précédent.
  banc('arreter');
  banc('demarrer');
  ca = readFileSync(join(SECRETS, 'cert.pem'));
  b = await baseDeTest();
  pool = b.pool;
  // E-14 : un A/AAAA de titulaire ne vise qu'une plage publique déclarée du MOA (table administrée).
  await b.proprietaire.query("INSERT INTO plages_moa (plage, motif) VALUES ('100.1.2.0/24', 'essai')");
  extension = `x${randomBytes(4).toString('hex')}`;
  await transaction(pool, async (c) => {
    const ident = `essai-dns-${randomBytes(4).toString('hex')}`;
    const u = await c.query<{ id: string }>(
      "INSERT INTO utilisateurs (sujet_oidc, realm) VALUES ($1, 'plateforme') RETURNING id",
      [ident],
    );
    const utilisateurId = u.rows[0]?.id ?? '';
    await enregistrerEvenement(c, {
      agregatType: 'utilisateur',
      agregatId: utilisateurId,
      version: 1,
      type: 'utilisateur.cree',
      donnees: {},
      correlation: ident,
    });
    const e = await c.query<{ id: string }>('INSERT INTO extensions (nom, cree_par) VALUES ($1, $2) RETURNING id', [
      extension,
      utilisateurId,
    ]);
    await enregistrerEvenement(c, {
      agregatType: 'extension',
      agregatId: e.rows[0]?.id ?? '',
      version: 1,
      type: 'extension.creee',
      donnees: {},
      correlation: ident,
    });
  });
  const extensionId =
    (await pool.query<{ id: string }>('SELECT id FROM extensions WHERE nom = $1', [extension])).rows[0]?.id ?? '';
  titulaireId = await transaction(pool, (c) =>
    creerOrganisation(c, ctx(), `o${randomBytes(5).toString('hex')}`, 'Org'),
  );
  for (const k of Object.keys(noms) as (keyof typeof noms)[]) {
    const etiquette = `${k}${randomBytes(3).toString('hex')}`;
    const n = await transaction(pool, (c) => reserver(c, ctx(), etiquette, extensionId));
    noms[k] = { id: n.id, fqdn: `${etiquette}.${extension}.` };
    if (k !== 'reserve') await transaction(pool, (c) => attribuer(c, ctx(), n.id, titulaireId));
  }
  const enr = (nomId: string, e: Parameters<typeof ajouterEnregistrement>[3]): Promise<unknown> =>
    transaction(pool, (c) => ajouterEnregistrement(c, ctx(), titulaireId, { ...e, nomId }));
  // L'apex est géré par la plateforme (E-14) : les adresses du titulaire vont sur un sous-domaine.
  await enr(noms.perso.id, { nomId: '', sousDomaine: 'h', type: 'A', valeur: '100.1.2.10', ttl: 120 });
  await enr(noms.perso.id, { nomId: '', sousDomaine: 'www', type: 'CNAME', valeur: `h.${noms.perso.fqdn}` });
  // E-15 : CNAME vers un nom de l'organisation qui sera suspendu — désactivé à la projection.
  await enr(noms.perso.id, { nomId: '', sousDomaine: 'lien', type: 'CNAME', valeur: noms.pause.fqdn });
  await enr(noms.perso.id, { nomId: '', type: 'MX', valeur: `mx.${noms.perso.fqdn}`, priorite: 10 });
  await enr(noms.perso.id, { nomId: '', type: 'TXT', valeur: 'v=essai été\t; fin' });
  // Valeur que PowerDNS ne sait pas restituer : écartée avec son motif, sans bloquer la zone.
  await enr(noms.perso.id, { nomId: '', sousDomaine: 'q', type: 'TXT', valeur: 'avec "guillemets"' });
  // Le titulaire pose un A sur un sous-domaine lié à une application : la plateforme en reste l'unique source.
  await enr(noms.site.id, { nomId: '', sousDomaine: 'app', type: 'A', valeur: '100.1.2.99' });
  await enr(noms.site.id, { nomId: '', sousDomaine: 'api', type: 'A', valeur: '100.1.2.20' });
  await enr(noms.pause.id, { nomId: '', sousDomaine: 'x', type: 'A', valeur: '100.1.2.30' });
  await transaction(pool, (c) => changerNom(c, ctx(), noms.pause.id, 'suspendre'));

  bilanInitial = await reconcilier();
  const conf = join(SECRETS, 'dnsdist-essai.conf');
  writeFileSync(
    conf,
    configurationDnsdist({
      zonesSouveraines: [extension],
      zoneAmorcage: AMORCAGE,
      reseauxLocaux: ['172.31.54.0/24'],
      secondaires: Object.values(SECONDAIRES).map((ip) => `${ip}:53`),
      certificat: '/etc/dnsdist/cert.pem',
      cle: '/etc/dnsdist/cle.pem',
      debitParSource: 20,
      ipv6: false,
    }),
  );
  banc('frontaux', conf);
  // Les frontaux sont prêts quand ils répondent pour la zone d'amorçage (leurs secondaires sont « up »).
  for (const f of Object.values(FRONTAL))
    await attendre(
      () => udp(f.public, { nom: AMORCAGE, type: 'A' }),
      (r) => r.rcode === RCODE.NOERROR,
      60_000,
    );
  // Les deux secondaires ont reçu la zone de l'extension.
  for (const ip of Object.values(SECONDAIRES))
    await attendre(
      () => udp(ip, { nom: `h.${noms.perso.fqdn}`, type: 'A' }),
      (r) => r.reponses.length > 0,
      60_000,
    );
}, 600_000);

afterAll(async () => {
  // Remise en état du banc si un essai s'est arrêté au milieu d'une panne provoquée.
  for (const n of ['souverain-dns-gw-a1', 'souverain-dns-gw-b1', 'souverain-dns-primaire', 'souverain-dns-frontal-a1'])
    try {
      docker('start', n);
    } catch {
      // conteneur absent : le banc n'a pas démarré jusque-là
    }
  await b.fermer();
});

describe('T2-02 — service de résolution', () => {
  it('INV-05, INV-07 : le réconciliateur projette le registre et un second passage n’écrit rien', async () => {
    expect(bilanInitial.creees).toEqual(expect.arrayContaining([`${extension}.`, `${AMORCAGE}.`]));
    expect(bilanInitial.declareesSurSecondaires).toHaveLength(2 * bilanInitial.creees.length);
    expect([...bilanInitial.ecartes].sort()).toEqual(
      [
        `q.${noms.perso.fqdn} TXT avec "guillemets" : guillemet ou barre oblique inverse non représentable dans un TXT`,
        `lien.${noms.perso.fqdn} CNAME ${noms.pause.fqdn} : CNAME désactivé : cible hors des noms publiés de l’organisation (E-15)`,
        `app.${noms.site.fqdn} A 100.1.2.99 : adresse gérée par la plateforme (E-14)`,
      ].sort(),
    );
    const avant = await serie(PRIMAIRE, `${extension}.`);
    const second = await reconcilier();
    expect(second).toMatchObject({
      creees: [],
      modifiees: [],
      declareesSurSecondaires: [],
      secondairesInjoignables: [],
      orphelines: [],
    });
    expect(await serie(PRIMAIRE, `${extension}.`), 'aucune écriture : le numéro de série n’avance pas').toBe(avant);

    // Contenu servi par un secondaire, depuis le réseau local : les enregistrements du registre, tels quels.
    const q = (nom: string, type: Question['type']): Promise<Reponse> => udp(FRONTAL.a1.local, { nom, type });
    expect(adresses(await q(`h.${noms.perso.fqdn}`, 'A'))).toEqual(['100.1.2.10']);
    expect((await q(`h.${noms.perso.fqdn}`, 'A')).reponses[0]?.ttl).toBe(120);
    expect((await q(`www.${noms.perso.fqdn}`, 'A')).reponses.map((r) => r.type)).toEqual(['CNAME', 'A']);
    // E-14 : l'apex d'un nom publié, hébergé ou non, mène aux passerelles de la plateforme.
    expect(adresses(await q(noms.perso.fqdn, 'A'))).toEqual(['172.31.54.31', '172.31.54.32']);
    // E-15 : le CNAME vers un nom suspendu n'est pas publié.
    expect((await q(`lien.${noms.perso.fqdn}`, 'A')).rcode).toBe(RCODE.NXDOMAIN);
    expect((await q(noms.perso.fqdn, 'MX')).reponses[0]?.donnee).toBe(`10 mx.${noms.perso.fqdn}`);
    expect((await q(noms.perso.fqdn, 'TXT')).reponses[0]?.donnee).toBe('v=essai été\t; fin');
    // Un nom seulement réservé ne résout pas (§9.3).
    expect((await q(noms.reserve.fqdn, 'A')).rcode).toBe(RCODE.NXDOMAIN);
    // Un nom suspendu ne mène qu'à la page d'information (passerelles), pas à ses enregistrements.
    const pause = await q(noms.pause.fqdn, 'A');
    expect(adresses(pause)).toEqual(['172.31.54.31', '172.31.54.32']);
    expect((await q(`x.${noms.pause.fqdn}`, 'A')).rcode).toBe(RCODE.NXDOMAIN);
  });

  it('DNS-11 : port 53 public — zone d’amorçage seule ; aucune récursion ; toute autre question refusée', async () => {
    const pub = FRONTAL.a1.public;
    const amorce = await udp(pub, { nom: AMORCAGE, type: 'A', recursion: true });
    expect(amorce).toMatchObject({ rcode: RCODE.NOERROR, aa: true, ra: false });
    expect(adresses(amorce)).toEqual(['203.0.113.7']);
    // Zones souveraines : jamais sur le port 53 public (INF-05), ni en UDP ni en TCP.
    for (const t of [udp, tcpDns]) {
      expect((await t(pub, { nom: noms.perso.fqdn, type: 'A' })).rcode).toBe(RCODE.REFUSED);
      const ailleurs = await t(pub, { nom: 'exemple.com', type: 'A', recursion: true });
      expect(ailleurs).toMatchObject({ rcode: RCODE.REFUSED, ra: false, reponses: [] });
    }
    // Les serveurs faisant autorité eux-mêmes ne font aucune récursion.
    for (const ip of [PRIMAIRE, ...Object.values(SECONDAIRES)])
      expect(await udp(ip, { nom: 'exemple.com', type: 'A', recursion: true })).toMatchObject({
        rcode: RCODE.REFUSED,
        ra: false,
        reponses: [],
      });
    // Réseau local : zones souveraines servies sur 53 ; le reste refusé, là aussi.
    expect(await udp(FRONTAL.a1.local, { nom: `h.${noms.perso.fqdn}`, type: 'A' })).toMatchObject({
      rcode: RCODE.NOERROR,
      aa: true,
    });
    expect((await udp(FRONTAL.a1.local, { nom: 'exemple.com', type: 'A', recursion: true })).rcode).toBe(RCODE.REFUSED);
    // DNS chiffré (DoT 853, DoH 443), certificat vérifié : zones souveraines servies, le reste refusé.
    expect(adresses(await dot(pub, { nom: `h.${noms.perso.fqdn}`, type: 'A' }, ca))).toEqual(['100.1.2.10']);
    expect(adresses(await doh(pub, { nom: `h.${noms.perso.fqdn}`, type: 'A' }, ca))).toEqual(['100.1.2.10']);
    expect((await dot(pub, { nom: 'exemple.com', type: 'A', recursion: true }, ca)).rcode).toBe(RCODE.REFUSED);
    expect((await doh(pub, { nom: 'exemple.com', type: 'A', recursion: true }, ca)).rcode).toBe(RCODE.REFUSED);
  });

  it('DNS-11 (§9.5) : primaire masqué — absent des NS et des frontaux ; transfert refusé sans TSIG', async () => {
    const ns = await udp(FRONTAL.a1.local, { nom: `${extension}.`, type: 'NS' });
    expect(ns.reponses.map((r) => r.donnee).sort()).toEqual(['ns1.essai.invalid.', 'ns2.essai.invalid.']);
    expect(readFileSync(join(SECRETS, 'dnsdist.conf'), 'utf8')).not.toContain(PRIMAIRE);
    // Transfert de zone demandé sans signature : refusé par le primaire comme par les secondaires.
    for (const ip of [PRIMAIRE, ...Object.values(SECONDAIRES)]) {
      const axfr = await tcpDns(ip, { nom: `${extension}.`, type: 'AXFR' });
      expect([RCODE.REFUSED, RCODE.NOTAUTH], `${ip} : rcode ${String(axfr.rcode)}`).toContain(axfr.rcode);
      expect(axfr.reponses).toEqual([]);
    }
  });

  it('DNS-14 : vue différenciée — adresses locales au réseau local, publiques aux autres, sans usurpation', async () => {
    // Les contrôles de santé des passerelles (ifportup) s'établissent après le chargement de la zone : on attend
    // leur premier verdict ; les valeurs exigées ensuite sont exactes, sans tolérance.
    const local = (
      await attendre(
        () => udp(FRONTAL.a1.local, { nom: noms.site.fqdn, type: 'A' }),
        (r) => adresses(r).join() === '172.31.54.31,172.31.54.32',
        30_000,
      )
    ).r;
    expect(adresses(local)).toEqual(['172.31.54.31', '172.31.54.32']);
    // Le client distant (DNS chiffré, la zone lui est refusée sur 53) est orienté vers sa région (B).
    const distant = (
      await attendre(
        () => dot(FRONTAL.a1.public, { nom: noms.site.fqdn, type: 'A' }, ca),
        (r) => adresses(r).join() === '172.31.53.41',
        30_000,
      )
    ).r;
    expect(adresses(distant)).toEqual(['172.31.53.41']);
    // Un client distant qui se dit du réseau local (sous-réseau client forgé) n'obtient pas les adresses locales.
    const forge = await dot(FRONTAL.a1.public, { nom: noms.site.fqdn, type: 'A', sousReseau: '172.31.54.9/32' }, ca);
    expect(adresses(forge)).toEqual(['172.31.53.41']);
    // Un client rattaché à aucune région suit l'ordre déclaré (région A d'abord) — question directe au
    // secondaire, qui lit le sous-réseau client comme le lui transmet un frontal.
    const ailleurs = await udp(SECONDAIRES.a1, { nom: noms.site.fqdn, type: 'A', sousReseau: '198.51.100.7/32' });
    expect(adresses(ailleurs)).toEqual(['172.31.53.31', '172.31.53.32']);
    // Les sous-domaines du titulaire restent les siens, dans les deux vues.
    expect(adresses(await udp(FRONTAL.a1.local, { nom: `api.${noms.site.fqdn}`, type: 'A' }))).toEqual(['100.1.2.20']);
    // Un sous-domaine lié à une application mène aux passerelles, pas à l'adresse posée par le titulaire.
    // Question directe à CHAQUE secondaire, sans attente : nom jamais demandé jusque-là, ses contrôles de
    // santé sont pourtant déjà établis (zone de santé interrogée par les frontaux).
    for (const ip of Object.values(SECONDAIRES))
      expect(
        adresses(await udp(ip, { nom: `app.${noms.site.fqdn}`, type: 'A', sousReseau: '172.31.54.9/32' })),
        ip,
      ).toEqual(['172.31.54.31', '172.31.54.32']);
  });

  it('DNS-13 (TST-25) : durée de vie 60 s ; passerelle puis région défaillantes écartées, puis rétablies', async () => {
    const local = (): Promise<Reponse> => udp(FRONTAL.a1.local, { nom: noms.site.fqdn, type: 'A' });
    const distant = (): Promise<Reponse> => dot(FRONTAL.a1.public, { nom: noms.site.fqdn, type: 'A' }, ca);
    for (const r of [await local(), await distant()])
      for (const x of r.reponses) expect(x.ttl, 'DNS-13 : 60 s').toBe(60);
    const mesures: Record<string, number> = {};
    // Panne d'une passerelle de la région A : écartée de la vue locale.
    docker('stop', '-t', '0', 'souverain-dns-gw-a1');
    mesures['passerelle écartée'] = (await attendre(local, (r) => adresses(r).join() === '172.31.54.32', 60_000)).ms;
    // Panne de la région B (sa seule passerelle) : le client distant est orienté vers la région A restante.
    docker('stop', '-t', '0', 'souverain-dns-gw-b1');
    mesures['région écartée'] = (await attendre(distant, (r) => adresses(r).join() === '172.31.53.32', 60_000)).ms;
    docker('start', 'souverain-dns-gw-a1');
    docker('start', 'souverain-dns-gw-b1');
    mesures['passerelle rétablie'] = (await attendre(local, (r) => adresses(r).length === 2, 60_000)).ms;
    mesures['région rétablie'] = (await attendre(distant, (r) => adresses(r).join() === '172.31.53.41', 60_000)).ms;
    // Détection + durée de vie : une passerelle défaillante n'est plus servie au-delà du délai DNS (TST-25).
    for (const [quoi, ms] of Object.entries(mesures)) expect(ms + 60_000, quoi).toBeLessThan(120_000);
    consigner('DNS-13', mesures);
  }, 300_000);

  it('DNS-15 : propagation vers TOUS les secondaires en moins de 60 s ; expiration ≥ 60 jours (E-23)', async () => {
    const valeur = `propagation-${randomBytes(4).toString('hex')}`;
    const debut = Date.now();
    await transaction(pool, (c) =>
      ajouterEnregistrement(c, ctx(), titulaireId, { nomId: noms.perso.id, sousDomaine: 'p', type: 'TXT', valeur }),
    );
    expect((await reconcilier()).modifiees).toHaveLength(1);
    for (const ip of Object.values(SECONDAIRES)) {
      await attendre(
        () => udp(ip, { nom: `p.${noms.perso.fqdn}`, type: 'TXT' }),
        (r) => r.reponses.some((x) => x.donnee === valeur),
        60_000,
      );
    }
    const ms = Date.now() - debut;
    expect(ms).toBeLessThan(60_000);
    // Marge : la notification est explicite ; une propagation lente signale une notification perdue.
    expect(ms, 'propagation par notification').toBeLessThan(15_000);
    consigner('DNS-15', { 'propagation registre → deux secondaires': ms });
    for (const ip of Object.values(SECONDAIRES)) {
      const soa = (await udp(ip, { nom: `${extension}.`, type: 'SOA' })).reponses[0]?.donnee.split(' ') ?? [];
      // Valeur EXIGÉE (DNS-15 modifiée par E-23 : 60 jours), jamais la constante du code qu'on essaie.
      expect(Number(soa[5]), `${ip} : expiration du SOA`).toBeGreaterThanOrEqual(60 * 86_400);
    }
  }, 120_000);

  it('DNS-15 : secondaire isolé — il sert encore ; la divergence alerte après 5 min ; il rattrape', async () => {
    const zone = `${extension}.`;
    // Primaire arrêté : les secondaires servent toujours (INV-08).
    docker('stop', '-t', '0', 'souverain-dns-primaire');
    try {
      for (const ip of Object.values(SECONDAIRES))
        expect(await udp(ip, { nom: `h.${noms.perso.fqdn}`, type: 'A' })).toMatchObject({
          rcode: RCODE.NOERROR,
          aa: true,
        });
    } finally {
      docker('start', 'souverain-dns-primaire');
    }
    await attendre(
      () => udp(PRIMAIRE, { nom: zone, type: 'SOA' }),
      (r) => r.rcode === RCODE.NOERROR,
      60_000,
    );
    // Secondaire A2 débranché du réseau du primaire : il ne reçoit plus rien, mais sert sur l'autre réseau.
    docker('network', 'disconnect', 'souverain-dns-public', 'souverain-dns-sec-a2');
    try {
      await transaction(pool, (c) =>
        ajouterEnregistrement(c, ctx(), titulaireId, {
          nomId: noms.perso.id,
          sousDomaine: 'isole',
          type: 'A',
          valeur: '100.1.2.40',
        }),
      );
      // Le service de fond tel que lancé par l'API (principal.ts), horloge injectée, alertes recueillies.
      const alertes: { message: string; champs: Record<string, unknown> }[] = [];
      const alerter = (message: string, champs: Record<string, unknown>): void => {
        alertes.push({ message, champs });
      };
      const t0 = new Date();
      const tour = (etat: EtatServiceDns, ms: number): ReturnType<typeof tourServiceDns> =>
        tourServiceDns(pool, porte(), configuration(), etat, new Date(t0.getTime() + ms), alerter);
      const a2 = `http://${SECONDAIRES.a2}:8081`;
      const divergence = (): unknown[] =>
        alertes
          .filter((a) => a.message.includes('DNS-15') && a.champs['zone'] === zone)
          .map((a) => a.champs['enRetard']);
      const premier = await tour(new Map(), 0);
      // Le secondaire injoignable est signalé ; il ne bloque ni le primaire ni l'autre secondaire.
      expect(premier.bilan?.modifiees).toHaveLength(1);
      expect(premier.bilan?.secondairesInjoignables.map((x) => x.secondaire)).toEqual([a2]);
      expect(alertes.some((a) => a.message === 'DNS : secondaire injoignable' && a.champs['secondaire'] === a2)).toBe(
        true,
      );
      await attendre(
        () => udp(SECONDAIRES.a1, { nom: `isole.${noms.perso.fqdn}`, type: 'A' }),
        (r) => r.reponses.length > 0,
        60_000,
      );
      // Isolé, A2 sert encore la version reçue (ses usagers ne voient pas le nouvel enregistrement).
      const isole = await udp(SECONDAIRE_A2_USAGERS, { nom: `h.${noms.perso.fqdn}`, type: 'A' });
      expect(isole).toMatchObject({ rcode: RCODE.NOERROR, aa: true });
      expect((await udp(SECONDAIRE_A2_USAGERS, { nom: `isole.${noms.perso.fqdn}`, type: 'A' })).reponses).toEqual([]);
      expect((await serie(SECONDAIRE_A2_USAGERS, zone)) ?? 0).toBeLessThan((await serie(PRIMAIRE, zone)) ?? 0);
      const a5 = await tour(premier.etat, 300_000);
      expect(divergence(), 'exactement 5 min : pas encore d’alerte').toEqual([]);
      const apres = await tour(a5.etat, 301_000);
      expect(divergence(), 'divergence de plus de 5 min : alerte').toEqual([[a2]]);
      docker('network', 'connect', '--ip', SECONDAIRES.a2, 'souverain-dns-public', 'souverain-dns-sec-a2');
      // Rattrapage : le primaire renotifie (procédure d'exploitation, infra/dns/README.md).
      docker('exec', 'souverain-dns-primaire', 'pdns_control', 'notify', zone);
      await attendre(
        () => udp(SECONDAIRES.a2, { nom: `isole.${noms.perso.fqdn}`, type: 'A' }),
        (r) => r.reponses.length > 0,
        60_000,
      );
      await attendre(
        () => udp(SECONDAIRE_A2_USAGERS, { nom: `isole.${noms.perso.fqdn}`, type: 'A' }),
        (r) => r.reponses.length > 0,
        60_000,
      );
      const avant = alertes.length;
      const fin = await tour(apres.etat, 302_000);
      expect(fin.etat.get(zone), 'convergence : le suivi repart de zéro').toEqual({ divergeDepuis: null });
      // Une fois rattrapé : plus de divergence ni de secondaire injoignable ; seules restent les valeurs écartées.
      expect(
        alertes.slice(avant).map((a) => a.message),
        'plus aucune alerte de divergence une fois rattrapé',
      ).toEqual(['DNS : enregistrements écartés']);
    } finally {
      try {
        docker('network', 'connect', '--ip', SECONDAIRES.a2, 'souverain-dns-public', 'souverain-dns-sec-a2');
      } catch {
        // déjà reconnecté
      }
    }
  }, 300_000);

  it('DNS-12 : deux points de résolution par région, sur deux passerelles ; la perte d’un point est absorbée', async () => {
    const service = parse(readFileSync(join(R, 'infra/dns/service.yaml'), 'utf8')) as {
      regions: {
        nom: string;
        reseaux_locaux: string[];
        points_resolution: { passerelle: string; adresse?: string }[];
      }[];
    };
    const points: PointResolution[] = service.regions.flatMap((r) =>
      r.points_resolution.map((p) => ({
        region: r.nom,
        passerelle: p.passerelle,
        ...(p.adresse === undefined ? {} : { adresse: p.adresse }),
      })),
    );
    // Rapprochement avec l'inventaire dès que les passerelles y sont inscrites (matériel non acquis : liste vide).
    const inventaire = parse(readFileSync(join(R, 'infra/materiel/inventaire.yaml'), 'utf8')) as {
      machines: { nom: string; site: string; role: string }[];
    };
    const plan = parse(readFileSync(join(R, 'infra/reseau/plan-adressage.yaml'), 'utf8')) as {
      sites: { nom: string; region: string; prefixe4: string }[];
    };
    const passerelles = inventaire.machines.filter((m) => /passerelle/i.test(m.role));
    const regionDe = new Map(plan.sites.map((s) => [s.nom, s.region]));
    const carte =
      passerelles.length === 0 ? undefined : new Map(passerelles.map((m) => [m.nom, regionDe.get(m.site) ?? '?']));
    expect(
      controlerPointsResolution(
        service.regions.map((r) => r.nom),
        points,
        carte,
      ),
    ).toEqual([]);
    // DNS-14 : le réseau local déclaré est bien celui des usagers des sites de la région (10.X.8.0/22).
    for (const r of service.regions)
      expect(r.reseaux_locaux.sort()).toEqual(
        plan.sites
          .filter((s) => s.region === r.nom && s.nom !== 'sauvegarde-1')
          .map((s) => s.prefixe4.replace(/\.0\.0\/16$/, '.8.0/22')),
      );

    // Sur le banc : un point tombe, l'autre répond.
    docker('stop', '-t', '0', 'souverain-dns-frontal-a1');
    try {
      const h = `h.${noms.perso.fqdn}`;
      await expect(dot(FRONTAL.a1.public, { nom: h, type: 'A' }, ca, 1500)).rejects.toThrow();
      expect(adresses(await dot(FRONTAL.a2.public, { nom: h, type: 'A' }, ca))).toEqual(['100.1.2.10']);
      expect(adresses(await udp(FRONTAL.a2.local, { nom: h, type: 'A' }))).toEqual(['100.1.2.10']);
    } finally {
      docker('start', 'souverain-dns-frontal-a1');
    }
  });

  it('DNS-11 (E-35) : débit limité par source sur le port public ; jamais pour le réseau local', async () => {
    await new Promise((ok) => setTimeout(ok, 2000));
    const rafale = async (ip: string): Promise<number> => {
      const r = await Promise.allSettled(
        Array.from({ length: 200 }, () => udp(ip, { nom: AMORCAGE, type: 'A' }, 2000)),
      );
      return r.filter((x) => x.status === 'fulfilled').length;
    };
    const publiques = await rafale(FRONTAL.a2.public);
    expect(publiques, 'au-delà du débit admis, les questions publiques sont écartées').toBeLessThan(100);
    expect(publiques).toBeGreaterThan(0);
    expect(await rafale(FRONTAL.a2.local), 'le réseau local n’est jamais limité').toBe(200);
  });
});
