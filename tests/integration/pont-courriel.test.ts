/**
 * D33, E-36 (SVC-07, SVC-11, SVC-12, SVC-13, INV-04, INV-07) — pont de courriel contre PostgreSQL réel, un FAUX RELAIS
 * SMTP LOCAL (vrai protocole, STARTTLS) et un faux proxy de sortie à tunnel CONNECT. Rien ne touche Internet : tout ce
 * qui concerne Internet réel, Gmail ou Outlook, un DKIM publié dans une zone réelle et la réputation d'IP est
 * NON VÉRIFIÉ (ENG-07).
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ErreurPont, signerDkim } from '../../apps/api/src/domaine/pont-courriel-message.js';
import {
  activerOrganisation,
  arreter,
  associerAlias,
  attenteApres,
  deposer,
  desactiverOrganisation,
  lever,
  lireEtat,
  listerJournalPont,
  routerEntrant,
  TENTATIVES_MAX,
  traiterFile,
  type ConfigurationPont,
  type ContextePont,
  type DependancesFile,
  type PorteRelais,
} from '../../apps/api/src/domaine/pont-courriel.js';
import { transaction } from '../../apps/api/src/donnees/base.js';
import { lireCleDkim } from '../../apps/api/src/infra/pont-courriel-env.js';
import { relaisSmtp } from '../../apps/api/src/infra/pont-courriel-smtp.js';
import { produireDns, tourPont } from '../../apps/api/src/outils/pont-courriel.js';
import { baseDeTest } from './base.js';
import {
  cleDkimEphemere,
  fauxProxy,
  fauxRelais,
  fichierCle,
  messageInterne,
  type FauxProxy,
  type FauxRelais,
} from './pont-courriel-banc.js';
import { creerApplicationEssai } from './services-banc.js';

const X = { auteur: 'oidc:operateur-essai', correlation: 'essai-pont' };
const CLE = cleDkimEphemere();
let base: Awaited<ReturnType<typeof baseDeTest>>;
let relais: FauxRelais;
let proxy: FauxProxy;
let region = '';
let fichier: ReturnType<typeof fichierCle>;
let config: ConfigurationPont;
let ctx: ContextePont;
let n = 0;

beforeAll(async () => {
  base = await baseDeTest();
  relais = await fauxRelais({ starttls: true });
  proxy = await fauxProxy({ 'relais.moa.test:2525': relais.port });
  fichier = fichierCle(CLE.privee);
  region = (await base.pool.query<{ region: string }>('SELECT region_locale() AS region')).rows[0]?.region ?? '';
  config = {
    domaineRelais: 'relais.moa.test',
    machineRelais: 'relais.moa.test:2525',
    relaisMedia: 'media-essai',
    dkimSelecteur: 'sel1',
    dkimCle: fichier.chemin,
    proxy: `127.0.0.1:${String(proxy.port)}`,
  };
  // Le verrou du service « bridge » (D33) reste en place dans la base : le service est déclaré actif par le contexte.
  ctx = { region, config, serviceActif: () => Promise.resolve(true) };
}, 120_000);
afterAll(async () => {
  await proxy.fermer();
  await relais.fermer();
  fichier.nettoyer();
  await base.fermer();
});

const tx = <T>(f: Parameters<typeof transaction<T>>[1]): Promise<T> => transaction(base.pool, f);
const relaisReel = (): PorteRelais =>
  relaisSmtp({
    hote: 'relais.moa.test',
    port: 2525,
    proxy: { hote: '127.0.0.1', port: proxy.port },
    tls: 'starttls',
    ca: relais.ca,
    nomLocal: 'relais.moa.test',
    delaiMs: 5000,
  });
const signer = (m: Buffer): Buffer =>
  signerDkim(m, { domaine: 'relais.moa.test', selecteur: 'sel1', cle: CLE.privee, maintenant: new Date() });
const dep = (relaisUtilise: PorteRelais = relaisReel(), o: Partial<DependancesFile> = {}): DependancesFile => ({
  relais: relaisUtilise,
  signer,
  ...o,
});

/** Organisation, boîte, alias et activation (quota posé par l'opérateur). */
async function preparer(quota = 100, activer = true): Promise<{ org: string; boite: string; alias: string }> {
  const a = await creerApplicationEssai(base.proprietaire, {});
  const boite = `awa@soc${String(++n)}x${a.id.slice(-6)}.interne`;
  const al = await tx((c) => associerAlias(c, X, { organisationId: a.organisationId, boiteInterne: boite }));
  if (activer) await tx((c) => activerOrganisation(c, X, { organisationId: a.organisationId, quotaJour: quota }));
  return { org: a.organisationId, boite, alias: al.alias.aliasLocal };
}
const cleMsg = (): string => `essai-${String(++n)}-${Math.random().toString(16).slice(2)}`;
const depot = (
  p: { org: string; boite: string },
  o: { a?: string[]; cle?: string; msg?: Buffer; ctx?: ContextePont } = {},
) =>
  deposer(base.pool, o.ctx ?? ctx, {
    organisationId: p.org,
    boiteInterne: p.boite,
    destinataires: o.a ?? ['bob@exemple.test'],
    message: o.msg ?? messageInterne({ de: p.boite, a: o.a ?? ['bob@exemple.test'] }),
    cleIdempotence: o.cle ?? cleMsg(),
  });
const etatDe = async (id: string): Promise<{ etat: string; message: Buffer | null; tentatives: number }> =>
  (
    await base.pool.query<{ etat: string; message: Buffer | null; tentatives: number }>(
      'SELECT etat, message, tentatives FROM pont_sortants WHERE id = $1',
      [id],
    )
  ).rows[0] as { etat: string; message: Buffer | null; tentatives: number };
const journal = (decision?: string, organisationId?: string) =>
  listerJournalPont(base.pool, {
    limite: 200,
    ...(decision !== undefined ? { decision } : {}),
    ...(organisationId !== undefined ? { organisationId } : {}),
  });
const sortant = (r: Awaited<ReturnType<typeof depot>>): string => {
  if (r.issue === 'REFUSE') throw new Error(`refusé : ${r.motif}`);
  return r.sortant.id;
};
const vide = (): void => {
  relais.messages.length = 0;
};
const echeance = (id: string): Promise<unknown> =>
  base.proprietaire.query('UPDATE pont_sortants SET prochaine_tentative = now() WHERE id = $1', [id]);

describe('D33 — le pont ÉCHOUE FERMÉ (SVC-07, SVC-13)', () => {
  it('D33 : configuration vide — dépôt refusé et journalisé, rien en file, et le tour du réconciliateur ne touche ni la file ni le relais', async () => {
    const p = await preparer();
    const vide0: ContextePont = { region, config: {}, serviceActif: () => Promise.resolve(true) };
    const r = await depot(p, { ctx: vide0 });
    expect(r).toMatchObject({ issue: 'REFUSE', motif: 'CONFIG_ABSENTE' });
    expect((await base.pool.query('SELECT 1 FROM pont_sortants WHERE organisation_id = $1', [p.org])).rowCount).toBe(0);
    expect((await journal('REFUSE', p.org))[0]).toMatchObject({ motif: 'CONFIG_ABSENTE', direction: 'SORTANT' });
    // Un message déjà en file (déposé quand la configuration existait) reste en file quand elle disparaît.
    const id = sortant(await depot(p));
    const avant = relais.connexions();
    const bilan = await traiterFile(base.pool, vide0, dep());
    expect(bilan).toEqual({ envoyes: 0, reportes: 0, echecs: 0, retenus: 0, ferme: 'CONFIG_ABSENTE' });
    expect(relais.connexions()).toBe(avant);
    expect((await etatDe(id)).etat).toBe('EN_ATTENTE');
    // Le tour de l'outil, environnement vide : fermé sans construire de relais.
    expect(await tourPont(base.pool, {})).toMatchObject({ envoyes: 0, ferme: 'CONFIG_ABSENTE' });
    await traiterFile(base.pool, ctx, dep()); // vidage de la file pour les essais suivants
  });

  it('D33 : chaque élément de configuration retiré ferme le pont (domaine, machine, relais média, sélecteur, clé, proxy)', async () => {
    const p = await preparer();
    for (const k of Object.keys(config) as (keyof ConfigurationPont)[]) {
      const reste: ConfigurationPont = { ...config };
      delete (reste as Record<string, unknown>)[k];
      const r = await depot(p, { ctx: { region, config: reste, serviceActif: () => Promise.resolve(true) } });
      expect(r, k).toMatchObject({ issue: 'REFUSE', motif: 'CONFIG_ABSENTE' });
    }
  });

  it('D33, SVC-13 : configuration complète MAIS service « bridge » non actif (verrou D33 de la base) — refusé ; l’état le dit', async () => {
    const p = await preparer();
    const sansInjection: ContextePont = { region, config };
    expect(await depot(p, { ctx: sansInjection })).toMatchObject({ issue: 'REFUSE', motif: 'SERVICE_INACTIF' });
    const e = await lireEtat(base.pool, sansInjection);
    expect(e).toMatchObject({ ouvert: false, motifFermeture: 'SERVICE_INACTIF', configurationManquante: [] });
    const vu = await lireEtat(base.pool, { region, config: {} });
    expect(vu.motifFermeture).toBe('CONFIG_ABSENTE');
    expect(vu.configurationManquante).toHaveLength(6);
    expect(JSON.stringify(vu)).not.toContain('relais.moa.test');
  });

  it('D33 : organisation non activée — refus ORGANISATION_INACTIVE ; activation sans quota valide refusée (aucune valeur par défaut)', async () => {
    const p = await preparer(100, false);
    expect(await depot(p)).toMatchObject({ issue: 'REFUSE', motif: 'ORGANISATION_INACTIVE' });
    for (const q of [0, -1, 1.5, Number.NaN])
      await expect(tx((c) => activerOrganisation(c, X, { organisationId: p.org, quotaJour: q }))).rejects.toThrow();
    await expect(
      base.proprietaire.query('INSERT INTO pont_courriel_organisations (organisation_id, decide_par) VALUES ($1, $2)', [
        p.org,
        'x',
      ]),
    ).rejects.toThrow(/quota_jour/);
  });
});

describe('E-36 n° 2, 8 — dépôt, réécriture, journal (SVC-07, SVC-11)', () => {
  it('SVC-07 : le message mis en file est réécrit — aucune adresse interne ; le corps reste ; Message-ID du relais', async () => {
    const p = await preparer();
    const id = sortant(await depot(p));
    const m = ((await etatDe(id)).message as Buffer).toString('latin1');
    expect(m).not.toContain(p.boite);
    expect(m).not.toContain('interne');
    expect(m).not.toContain('10.0.0.12');
    expect(m).toContain(`From: "Awa Diop" <${p.alias}@relais.moa.test>`);
    expect(m).toMatch(/Message-ID: <[0-9a-f-]{36}@relais\.moa\.test>/);
    expect(m).toContain(`X-Souverain-Origin: region=${region}; alias=${p.alias}`);
    expect(m.endsWith('Corps du message.\r\nDeuxième ligne.\r\n')).toBe(true);
  });

  it('SVC-11 : le journal d’un dépôt ne porte NI corps, NI objet, NI adresse de destinataire, NI adresse interne ; domaines et volume seulement', async () => {
    const p = await preparer();
    const a = ['bob@exemple.test', 'carole@autre.test'];
    sortant(await depot(p, { a, msg: messageInterne({ de: p.boite, a, objet: 'Objet secret 4242' }) }));
    const ligne = (await journal('ACCEPTE', p.org))[0];
    expect(ligne).toMatchObject({ domaines: ['autre.test', 'exemple.test'], nbDestinataires: 2, direction: 'SORTANT' });
    const brut = JSON.stringify(
      (await base.pool.query('SELECT * FROM pont_courriel_journal WHERE organisation_id = $1', [p.org])).rows,
    );
    for (const interdit of ['bob@', 'carole@', 'Objet secret', 'Corps du message', p.boite, 'interne', '@exemple'])
      expect(brut, interdit).not.toContain(interdit);
  });

  it('SVC-07 : une fuite d’adresse interne (Cc interne) refuse le dépôt — échec fermé, journalisé, rien en file', async () => {
    const p = await preparer();
    const r = await depot(p, {
      msg: messageInterne({
        de: p.boite,
        a: ['bob@exemple.test'],
        extra: [`Cc: collegue@${p.boite.split('@')[1] as string}`],
      }),
    });
    expect(r).toMatchObject({ issue: 'REFUSE', motif: 'FUITE_ADRESSE_INTERNE' });
    expect((await base.pool.query('SELECT 1 FROM pont_sortants WHERE organisation_id = $1', [p.org])).rowCount).toBe(0);
    expect((await journal('REFUSE', p.org))[0]).toMatchObject({ motif: 'FUITE_ADRESSE_INTERNE' });
  });

  it('SVC-07 : destinataire interne, invalide ou absent, boîte sans alias, message vide ou démesuré — refusés avec leur motif', async () => {
    const p = await preparer();
    const domaineInterne = p.boite.split('@')[1] as string;
    expect(await depot(p, { a: [`x@${domaineInterne}`] })).toMatchObject({ motif: 'DESTINATAIRE_INTERNE' });
    expect(await depot(p, { a: ['pas-une-adresse'] })).toMatchObject({ motif: 'DESTINATAIRE_INVALIDE' });
    expect(await depot(p, { a: [] })).toMatchObject({ motif: 'DESTINATAIRE_INVALIDE' });
    expect(await depot(p, { a: ['x@relais.moa.test'] })).toMatchObject({ motif: 'DESTINATAIRE_INTERNE' });
    expect(await depot({ org: p.org, boite: 'inconnue@autre.interne' })).toMatchObject({ motif: 'ALIAS_INCONNU' });
    expect(await depot(p, { msg: Buffer.alloc(0) })).toMatchObject({ motif: 'TAILLE' });
    expect(await depot(p, { msg: Buffer.alloc(1_000_001, 65) })).toMatchObject({ motif: 'TAILLE' });
    expect(await depot(p, { msg: Buffer.from('Subject: sans From\r\n\r\nx') })).toMatchObject({
      motif: 'MESSAGE_INVALIDE',
    });
  });

  it('SVC-11 : le journal est en ajout seul — ni modification, ni suppression, ni vidage, même pour le propriétaire', async () => {
    await expect(base.proprietaire.query("UPDATE pont_courriel_journal SET decision = 'ENVOYE'")).rejects.toThrow(
      /ajout seul/,
    );
    await expect(base.proprietaire.query('DELETE FROM pont_courriel_journal')).rejects.toThrow(/ajout seul/);
    await expect(base.proprietaire.query('TRUNCATE pont_courriel_journal')).rejects.toThrow(/ajout seul/);
    await expect(base.pool.query('DELETE FROM pont_courriel_journal')).rejects.toThrow();
  });
});

describe('E-36 n° 8 — quotas par organisation et par jour (SVC-11)', () => {
  it('SVC-11 : au-delà du quota quotidien, refus journalisé ; une autre organisation n’est pas touchée', async () => {
    const p = await preparer(3);
    const q = await preparer(3);
    sortant(await depot(p, { a: ['a@exemple.test', 'b@exemple.test'] }));
    expect(await depot(p, { a: ['c@exemple.test', 'd@exemple.test'] })).toMatchObject({
      issue: 'REFUSE',
      motif: 'QUOTA_JOUR',
    });
    expect((await journal('REFUSE', p.org))[0]).toMatchObject({ motif: 'QUOTA_JOUR', nbDestinataires: 2 });
    expect((await depot(p, { a: ['c@exemple.test'] })).issue).toBe('ACCEPTE');
    expect(await depot(p, { a: ['e@exemple.test'] })).toMatchObject({ motif: 'QUOTA_JOUR' });
    expect((await depot(q, { a: ['a@exemple.test', 'b@exemple.test', 'c@exemple.test'] })).issue).toBe('ACCEPTE');
  });

  it('SVC-11 : le quota est PAR JOUR — les messages d’hier ne comptent plus ; des dépôts concurrents ne le dépassent jamais', async () => {
    const p = await preparer(2);
    sortant(await depot(p, { a: ['a@exemple.test', 'b@exemple.test'] }));
    expect(await depot(p, { a: ['c@exemple.test'] })).toMatchObject({ motif: 'QUOTA_JOUR' });
    await base.proprietaire.query(
      "UPDATE pont_sortants SET depose_le = now() - interval '2 days' WHERE organisation_id = $1",
      [p.org],
    );
    expect((await depot(p, { a: ['c@exemple.test'] })).issue).toBe('ACCEPTE');
    const c = await preparer(3);
    const rs = await Promise.all(Array.from({ length: 8 }, (_, i) => depot(c, { a: [`x${String(i)}@exemple.test`] })));
    expect(rs.filter((r) => r.issue === 'ACCEPTE')).toHaveLength(3);
    expect(rs.filter((r) => r.issue === 'REFUSE')).toHaveLength(5);
  });
});

describe('E-36 n° 4 — file persistante, envoi par le proxy, reprise, idempotence (INV-04, INV-07, SVC-11)', () => {
  it('SVC-07, SVC-11 : l’envoi traverse le PROXY (tunnel CONNECT vers la machine du relais), en STARTTLS, signé DKIM, From = alias', async () => {
    await traiterFile(base.pool, ctx, dep()); // vide ce que les essais précédents ont laissé en file
    vide();
    const p = await preparer();
    const id = sortant(await depot(p));
    const avant = proxy.connects.length;
    const b = await traiterFile(base.pool, ctx, dep());
    expect(b).toMatchObject({ envoyes: 1, ferme: null });
    expect(proxy.connects.slice(avant)).toEqual(['relais.moa.test:2525']);
    const m = relais.messages.at(-1);
    expect(m?.de).toBe(`${p.alias}@relais.moa.test`);
    expect(m?.a).toEqual(['bob@exemple.test']);
    expect(m?.data.startsWith('DKIM-Signature:')).toBe(true);
    expect(m?.data).not.toContain(p.boite);
    const e = await etatDe(id);
    expect(e).toMatchObject({ etat: 'ENVOYE', message: null });
    expect((await journal('ENVOYE', p.org))[0]).toMatchObject({ motif: null, nbDestinataires: 1 });
  });

  it('SVC-11 : proxy qui refuse la destination (403) — rien n’est envoyé, le message reste en file (jamais de connexion directe)', async () => {
    const p = await preparer();
    const id = sortant(await depot(p));
    const mauvais = relaisSmtp({
      hote: 'autre.exemple.test',
      port: 25,
      proxy: { hote: '127.0.0.1', port: proxy.port },
      tls: 'starttls',
      nomLocal: 'x.test',
      delaiMs: 3000,
    });
    const b = await traiterFile(base.pool, ctx, dep(mauvais));
    expect(b).toMatchObject({ envoyes: 0, reportes: 1 });
    expect(proxy.connects.at(-1)).toBe('autre.exemple.test:25');
    expect(await etatDe(id)).toMatchObject({ etat: 'EN_ATTENTE' });
    await echeance(id);
    await traiterFile(base.pool, ctx, dep());
    expect((await etatDe(id)).etat).toBe('ENVOYE');
  });

  it('INV-07 : rejeu d’un message déjà envoyé — le même dépôt rend le même message, un second tour ne renvoie rien', async () => {
    vide();
    const p = await preparer();
    const cle = cleMsg();
    const id = sortant(await depot(p, { cle }));
    await traiterFile(base.pool, ctx, dep());
    expect(relais.messages).toHaveLength(1);
    const r2 = await depot(p, { cle });
    expect(r2).toMatchObject({ issue: 'REJEU', sortant: { id, etat: 'ENVOYE' } });
    await traiterFile(base.pool, ctx, dep());
    await traiterFile(base.pool, ctx, dep());
    expect(relais.messages).toHaveLength(1);
    expect((await base.pool.query('SELECT 1 FROM pont_sortants WHERE organisation_id = $1', [p.org])).rowCount).toBe(1);
    expect(await journal('REJEU', p.org)).toHaveLength(1);
  });

  it('INV-07 : deux réconciliateurs en même temps n’envoient qu’une fois chaque message (réclamation avec bail)', async () => {
    vide();
    const p = await preparer();
    for (let i = 0; i < 5; i++) sortant(await depot(p, { a: [`d${String(i)}@exemple.test`] }));
    await Promise.all([traiterFile(base.pool, ctx, dep()), traiterFile(base.pool, ctx, dep())]);
    expect(relais.messages.map((m) => m.a[0]).sort()).toEqual([
      'd0@exemple.test',
      'd1@exemple.test',
      'd2@exemple.test',
      'd3@exemple.test',
      'd4@exemple.test',
    ]);
  });

  it('INV-04 : coupure externe — le message reste en file (tentative reportée, corps conservé), puis part à la reprise ; rien n’est perdu', async () => {
    vide();
    const p = await preparer();
    const id = sortant(await depot(p));
    relais.forcer['data'] = 451;
    const b = await traiterFile(base.pool, ctx, dep());
    expect(b).toMatchObject({ envoyes: 0, reportes: 1, echecs: 0 });
    let e = await etatDe(id);
    expect(e.etat).toBe('EN_ATTENTE');
    expect(e.message).not.toBeNull();
    expect((await journal('REPORTE', p.org))[0]).toMatchObject({ motif: 'RELAIS_INDISPONIBLE' });
    const d = (
      await base.pool.query<{ ok: boolean }>(
        'SELECT prochaine_tentative > now() AS ok FROM pont_sortants WHERE id = $1',
        [id],
      )
    ).rows[0];
    expect(d?.ok).toBe(true);
    // pas encore dû : ce tour ne tente rien
    expect(await traiterFile(base.pool, ctx, dep())).toMatchObject({ envoyes: 0, reportes: 0 });
    delete relais.forcer['data'];
    await echeance(id);
    expect(await traiterFile(base.pool, ctx, dep())).toMatchObject({ envoyes: 1 });
    e = await etatDe(id);
    expect(e.etat).toBe('ENVOYE');
    expect(relais.messages).toHaveLength(1);
  });

  it('INV-04 : relais injoignable (proxy fermé) — même reprise ; les attentes croissent de 60 s à 1 h', async () => {
    vide();
    const p = await preparer();
    const id = sortant(await depot(p));
    const hors = relaisSmtp({
      hote: 'relais.moa.test',
      port: 2525,
      proxy: { hote: '127.0.0.1', port: 1 },
      tls: 'starttls',
      nomLocal: 'x.test',
      delaiMs: 2000,
    });
    expect(await traiterFile(base.pool, ctx, dep(hors))).toMatchObject({ reportes: 1 });
    expect((await etatDe(id)).etat).toBe('EN_ATTENTE');
    expect([1, 2, 3, 8, 12].map(attenteApres)).toEqual([60, 120, 240, 3600, 3600]);
    await echeance(id);
    await traiterFile(base.pool, ctx, dep());
  });

  it('INV-04 : arrêt brutal du réconciliateur — le message EN_COURS dont le bail a expiré est repris, un bail valide n’est pas volé', async () => {
    vide();
    const p = await preparer();
    const id = sortant(await depot(p));
    await base.proprietaire.query(
      "UPDATE pont_sortants SET etat = 'EN_COURS', bail_jusqua = now() + interval '5 minutes' WHERE id = $1",
      [id],
    );
    expect(await traiterFile(base.pool, ctx, dep())).toMatchObject({ envoyes: 0 });
    expect(relais.messages).toHaveLength(0);
    await base.proprietaire.query("UPDATE pont_sortants SET bail_jusqua = now() - interval '1 second' WHERE id = $1", [
      id,
    ]);
    expect(await traiterFile(base.pool, ctx, dep())).toMatchObject({ envoyes: 1 });
    expect(relais.messages).toHaveLength(1);
  });

  it('INV-04 : refus définitif du relais (5xx) — ECHEC journalisé et corps effacé ; tentatives épuisées — TENTATIVES_EPUISEES', async () => {
    const p = await preparer();
    const id = sortant(await depot(p));
    relais.forcer['rcpt'] = 550;
    expect(await traiterFile(base.pool, ctx, dep())).toMatchObject({ echecs: 1 });
    expect(await etatDe(id)).toMatchObject({ etat: 'ECHEC', message: null });
    expect((await journal('ECHEC', p.org))[0]).toMatchObject({ motif: 'RELAIS_REFUSE' });
    delete relais.forcer['rcpt'];
    const id2 = sortant(await depot(p));
    await base.proprietaire.query('UPDATE pont_sortants SET tentatives = $2 WHERE id = $1', [id2, TENTATIVES_MAX - 1]);
    relais.forcer['mail'] = 451;
    expect(await traiterFile(base.pool, ctx, dep())).toMatchObject({ echecs: 1 });
    delete relais.forcer['mail'];
    expect(await etatDe(id2)).toMatchObject({ etat: 'ECHEC', message: null });
    expect((await journal('ECHEC', p.org))[0]).toMatchObject({ motif: 'TENTATIVES_EPUISEES' });
  });

  it('SVC-07 : clé DKIM absente ou faible au moment d’envoyer — le message est retenu, rien ne part non signé', async () => {
    vide();
    const p = await preparer();
    const id = sortant(await depot(p));
    const b = await traiterFile(
      base.pool,
      ctx,
      dep(relaisReel(), {
        signer: () => {
          throw new ErreurPont('CLE_DKIM_INVALIDE', 'x');
        },
      }),
    );
    expect(b).toMatchObject({ envoyes: 0, retenus: 1, ferme: 'CLE_DKIM_INVALIDE' });
    expect(relais.messages).toHaveLength(0);
    expect((await etatDe(id)).etat).toBe('EN_ATTENTE');
    expect(() => lireCleDkim('/inexistant/dkim.pem')).toThrow(ErreurPont);
    await echeance(id);
    await traiterFile(base.pool, ctx, dep());
  });
});

describe('E-36 n° 7, 8 — arrêt immédiat, abus, désactivation par organisation (SVC-12, SVC-13)', () => {
  it('SVC-13 : arrêt global — dépôts refusés, tour fermé, file retenue (pas perdue) ; la reprise la libère', async () => {
    vide();
    const p = await preparer();
    const id = sortant(await depot(p));
    await expect(tx((c) => arreter(c, X, ctx, { motif: 'court' }))).rejects.toThrow();
    const a = await tx((c) => arreter(c, X, ctx, { motif: 'abus constaté sur le débit sortant' }));
    expect(a.annules).toBe(0);
    expect(await depot(p)).toMatchObject({ issue: 'REFUSE', motif: 'ARRET_URGENCE' });
    expect(await traiterFile(base.pool, ctx, dep())).toMatchObject({ envoyes: 0, ferme: 'ARRET_URGENCE' });
    expect(relais.messages).toHaveLength(0);
    expect((await etatDe(id)).etat).toBe('EN_ATTENTE');
    expect((await lireEtat(base.pool, ctx)).arrets).toHaveLength(1);
    expect((await tx((c) => arreter(c, X, ctx, { motif: 'abus constaté sur le débit sortant' }))).arret.id).toBe(
      a.arret.id,
    );
    expect(await tx((c) => lever(c, X, ctx, {}))).toEqual({ leve: true });
    expect(await tx((c) => lever(c, X, ctx, {}))).toEqual({ leve: false });
    expect(await traiterFile(base.pool, ctx, dep())).toMatchObject({ envoyes: 1 });
  });

  it('SVC-13 : arrêt IMMÉDIAT — posé pendant un tour, le message suivant du lot ne part pas', async () => {
    vide();
    const p = await preparer();
    const ids = [
      sortant(await depot(p, { a: ['un@exemple.test'] })),
      sortant(await depot(p, { a: ['deux@exemple.test'] })),
    ];
    const reel = relaisReel();
    let appels = 0;
    const piege: PorteRelais = {
      async envoyer(m) {
        appels++;
        const r = await reel.envoyer(m);
        if (appels === 1) await tx((c) => arreter(c, X, ctx, { motif: 'abus constaté pendant le tour' }));
        return r;
      },
    };
    const b = await traiterFile(base.pool, ctx, dep(piege));
    expect(appels).toBe(1);
    expect(b).toMatchObject({ envoyes: 1, retenus: 1, ferme: 'ARRET_URGENCE' });
    expect(relais.messages).toHaveLength(1);
    expect((await Promise.all(ids.map(etatDe))).map((e) => e.etat).sort()).toEqual(['ENVOYE', 'EN_ATTENTE']);
    await tx((c) => lever(c, X, ctx, {}));
    await base.proprietaire.query('UPDATE pont_sortants SET prochaine_tentative = now() WHERE organisation_id = $1', [
      p.org,
    ]);
    await traiterFile(base.pool, ctx, dep());
  });

  it('SVC-13 : abus d’une organisation — son pont est fermé, ses messages à envoyer ANNULÉS et effacés, journalisés ; une autre organisation continue', async () => {
    vide();
    const p = await preparer();
    const q = await preparer();
    const ids = [sortant(await depot(p)), sortant(await depot(p, { a: ['x@exemple.test'] }))];
    const idq = sortant(await depot(q));
    const a = await tx((c) => arreter(c, X, ctx, { organisationId: p.org, motif: 'courrier en masse non sollicité' }));
    expect(a.annules).toBe(2);
    for (const id of ids) expect(await etatDe(id)).toMatchObject({ etat: 'ANNULE', message: null });
    expect(await journal('ANNULE', p.org)).toHaveLength(2);
    expect((await journal('ANNULE', p.org))[0]).toMatchObject({ motif: 'ABUS' });
    expect(await depot(p)).toMatchObject({ motif: 'ARRET_ORGANISATION' });
    expect(await traiterFile(base.pool, ctx, dep())).toMatchObject({ envoyes: 1 });
    expect(relais.messages).toHaveLength(1);
    expect((await etatDe(idq)).etat).toBe('ENVOYE');
    expect(await tx((c) => lever(c, X, ctx, { organisationId: p.org }))).toEqual({ leve: true });
    expect((await depot(p)).issue).toBe('ACCEPTE');
    await traiterFile(base.pool, ctx, dep());
  });

  it('SVC-12 : désactivation par organisation — dépôts refusés, ses messages en file retenus (pas perdus, pas envoyés) ; réactivation libre', async () => {
    vide();
    const p = await preparer();
    const id = sortant(await depot(p));
    const d = await tx((c) =>
      desactiverOrganisation(c, X, { organisationId: p.org, motif: 'à la demande du locataire' }),
    );
    expect(d).toMatchObject({ actif: false });
    expect(await depot(p)).toMatchObject({ motif: 'ORGANISATION_INACTIVE' });
    const b = await traiterFile(base.pool, ctx, dep());
    expect(b.envoyes).toBe(0);
    expect(relais.messages).toHaveLength(0);
    expect((await etatDe(id)).etat).toBe('EN_ATTENTE');
    await tx((c) => activerOrganisation(c, X, { organisationId: p.org, quotaJour: 10 }));
    await echeance(id);
    expect(await traiterFile(base.pool, ctx, dep())).toMatchObject({ envoyes: 1 });
    await expect(
      tx((c) => desactiverOrganisation(c, X, { organisationId: '0190a0b0-0000-7000-8000-0000000000ff' })),
    ).rejects.toMatchObject({ code: 'BRIDGE_ORG_NOT_ENABLED' });
  });

  it('SVC-12 : la panne du pont est sans effet sur le reste — relais mort, aucune exception ne remonte, le dépôt fonctionne toujours', async () => {
    const p = await preparer();
    const mort: PorteRelais = { envoyer: () => Promise.reject(new Error('relais mort')) };
    const id = sortant(await depot(p));
    expect(await traiterFile(base.pool, ctx, dep(mort))).toMatchObject({ reportes: 1 });
    expect((await depot(p)).issue).toBe('ACCEPTE');
    expect((await etatDe(id)).etat).toBe('EN_ATTENTE');
  });
});

describe('E-36 n° 1, 3 — alias et réponses externes', () => {
  it('SVC-07 : l’association d’alias est idempotente ; boîte ou alias déjà pris, autre organisation ou organisation inconnue : refus', async () => {
    const p = await preparer(10, false);
    const encore = await tx((c) => associerAlias(c, X, { organisationId: p.org, boiteInterne: p.boite.toUpperCase() }));
    expect(encore).toMatchObject({ cree: false, alias: { aliasLocal: p.alias } });
    const autre = await creerApplicationEssai(base.proprietaire, {});
    await expect(
      tx((c) => associerAlias(c, X, { organisationId: autre.organisationId, boiteInterne: p.boite })),
    ).rejects.toMatchObject({ code: 'ALIAS_CONFLICT' });
    const [loc, dom] = p.boite.split('@') as [string, string];
    await expect(
      tx((c) =>
        associerAlias(c, X, {
          organisationId: autre.organisationId,
          boiteInterne: `${loc}@${dom.replace(/\.[a-z]+$/, '.autre')}`,
        }),
      ),
    ).rejects.toMatchObject({ code: 'ALIAS_CONFLICT' });
    await expect(
      tx((c) =>
        associerAlias(c, X, {
          organisationId: '0190a0b0-0000-7000-8000-0000000000ff',
          boiteInterne: 'zoe@autredomaine.interne',
        }),
      ),
    ).rejects.toMatchObject({ code: 'ORGANISATION_NOT_FOUND' });
  });

  it('SVC-07 : une réponse externe à l’alias est remise dans la boîte interne d’origine, X-Souverain-* usurpé retiré, journalisée sans corps', async () => {
    const p = await preparer();
    const remis: { boiteInterne: string; message: Buffer }[] = [];
    const livraison = {
      livrer: (m: { boiteInterne: string; message: Buffer }) => {
        remis.push(m);
        return Promise.resolve();
      },
    };
    const brut = Buffer.from(
      `From: bob@exemple.test\r\nTo: ${p.alias}@relais.moa.test\r\nX-Souverain-Origin: usurpé\r\nSubject: Re: Bonjour\r\n\r\nMerci Awa.\r\n`,
    );
    const r = await routerEntrant(base.pool, ctx, livraison, {
      destinataire: `${p.alias}@relais.moa.test`,
      expediteur: 'bob@exemple.test',
      message: brut,
    });
    expect(r).toEqual({ issue: 'LIVRE', organisationId: p.org });
    expect(remis).toHaveLength(1);
    expect(remis[0]?.boiteInterne).toBe(p.boite);
    const t = remis[0]?.message.toString('latin1') ?? '';
    expect(t).toContain(`To: ${p.boite}`);
    expect(t).not.toContain('usurpé');
    const l = (await journal('LIVRE', p.org))[0];
    expect(l).toMatchObject({ direction: 'ENTRANT', domaines: ['exemple.test'] });
    expect(JSON.stringify(l)).not.toContain('Merci');
  });

  it('SVC-07 : réponse refusée et journalisée — alias inconnu, mauvais domaine, organisation désactivée, abus, configuration vide ; rien n’est remis', async () => {
    const p = await preparer();
    const remis: unknown[] = [];
    const livraison = {
      livrer: (m: unknown) => {
        remis.push(m);
        return Promise.resolve();
      },
    };
    const msg = Buffer.from('From: bob@exemple.test\r\nSubject: x\r\n\r\ny\r\n');
    const essai = (dest: string, c = ctx) =>
      routerEntrant(base.pool, c, livraison, { destinataire: dest, expediteur: 'bob@exemple.test', message: msg });
    expect(await essai('inconnu.alias@relais.moa.test')).toEqual({ issue: 'REFUSE', motif: 'ALIAS_INCONNU' });
    expect(await essai(`${p.alias}@autre.test`)).toEqual({ issue: 'REFUSE', motif: 'ALIAS_INCONNU' });
    expect(
      await essai(`${p.alias}@relais.moa.test`, { region, config: {}, serviceActif: () => Promise.resolve(true) }),
    ).toEqual({ issue: 'REFUSE', motif: 'CONFIG_ABSENTE' });
    await tx((c) => desactiverOrganisation(c, X, { organisationId: p.org }));
    expect(await essai(`${p.alias}@relais.moa.test`)).toEqual({ issue: 'REFUSE', motif: 'ORGANISATION_INACTIVE' });
    await tx((c) => activerOrganisation(c, X, { organisationId: p.org, quotaJour: 5 }));
    await tx((c) => arreter(c, X, ctx, { organisationId: p.org, motif: 'courrier en masse non sollicité' }));
    expect(await essai(`${p.alias}@relais.moa.test`)).toEqual({ issue: 'REFUSE', motif: 'ARRET_ORGANISATION' });
    expect(remis).toHaveLength(0);
    expect((await journal('REFUSE')).filter((e) => e.direction === 'ENTRANT').length).toBeGreaterThanOrEqual(5);
  });
});

describe('D33, E-36 n° 1 — outil du pont : enregistrements DNS générés', () => {
  it('SVC-07 : `dns` produit MX, SPF, DKIM et DMARC depuis l’environnement et la clé (référence) ; sans configuration complète, il refuse', () => {
    const env = {
      SOUVERAIN_PONT_DOMAINE_RELAIS: 'relais.moa.test',
      SOUVERAIN_PONT_MACHINE_RELAIS: 'mx.moa.test:465',
      SOUVERAIN_PONT_RELAIS_MEDIA: 'media-essai',
      SOUVERAIN_PONT_DKIM_SELECTEUR: 'sel1',
      SOUVERAIN_PONT_DKIM_CLE: fichier.chemin,
      SOUVERAIN_PONT_PROXY: 'proxy.sortie.test:3200',
      SOUVERAIN_PONT_DMARC_RAPPORTS: 'dmarc@relais.moa.test',
    };
    const { enregistrements, zone } = produireDns(env);
    expect(enregistrements.map((r) => r.role)).toEqual(['MX', 'SPF', 'DKIM', 'DMARC']);
    expect(zone).toContain('relais.moa.test. IN MX 10 mx.moa.test.');
    expect(zone).toContain('v=spf1 a:mx.moa.test -all');
    expect(zone).not.toMatch(/PRIVATE/);
    expect(() => produireDns({})).toThrow(/incomplète/);
    expect(() => produireDns({ ...env, SOUVERAIN_PONT_DKIM_CLE: '/inexistant.pem' })).toThrow();
    expect(() => produireDns({ ...env, SOUVERAIN_PONT_DMARC_POLITIQUE: 'permissive' })).toThrow(
      /none, quarantine ou reject/,
    );
  });
});
