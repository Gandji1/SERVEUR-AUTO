/**
 * T2-08 — routes HTTP des médias sur le serveur NestJS réel du dépôt (PostgreSQL et Valkey réels) : envoi
 * présigné → quarantaine → promotion → service (DAT-10, DAT-11, DAT-12). Le dépôt d'objets est en mémoire ici ;
 * la même chaîne sur Garage réel est dans tests/grappe/objets.test.ts. Droits, limites de débit et cloisonnement
 * sont ceux des autres routes (Garde) : portées `applications:ecrire` et `applications:lire`.
 */
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { RegistreUsagePg, type RegistreUsage } from '../../apps/api/src/donnees/usage-stockage.js';
import type { ConfigMedias, DepotQuarantaine, PortesApplication } from '../../apps/api/src/domaine/envoi-presigne.js';
import { banc, requete, type Banc, type Locataire } from './api-base.js';
import { creerApplication } from './application-essai.js';

const PNG = (n: number, remplissage = 0): Uint8Array => {
  const o = new Uint8Array(n).fill(remplissage);
  o.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  return o;
};
const depot = (): DepotQuarantaine & { m: Map<string, Uint8Array> } => {
  const m = new Map<string, Uint8Array>();
  return {
    m,
    deposer: (c, o) => {
      m.set(c, o);
      return Promise.resolve();
    },
    lire: (c) => Promise.resolve(m.get(c) ?? null),
    taille: (c) => Promise.resolve(m.get(c)?.length ?? null),
    supprimer: (c) => {
      m.delete(c);
      return Promise.resolve();
    },
  };
};

let b: Banc;
let registre: RegistreUsagePg;
const depots = new Map<string, { quarantaine: ReturnType<typeof depot>; servi: ReturnType<typeof depot> }>();
const depotsDe = (application: string) => {
  let d = depots.get(application);
  if (d === undefined) {
    d = { quarantaine: depot(), servi: depot() };
    depots.set(application, d);
  }
  return d;
};

/** Le registre n'existe qu'une fois le banc monté : la configuration le désigne par délégation. */
const delegueVers = (get: () => RegistreUsagePg): RegistreUsage => ({
  reserver: (...a) => get().reserver(...a),
  lire: (r) => get().lire(r),
  lireConfirmee: (...a) => get().lireConfirmee(...a),
  confirmer: (...a) => get().confirmer(...a),
  lierUpload: (...a) => get().lierUpload(...a),
  liberer: (...a) => get().liberer(...a),
  purgerExpirees: (...a) => get().purgerExpirees(...a),
  publierSousVerrou: (...a) => get().publierSousVerrou(...a),
  marquerPubliee: (...a) => get().marquerPubliee(...a),
  publicationsEnAttente: (...a) => get().publicationsEnAttente(...a),
  signalerEchecPublication: (...a) => get().signalerEchecPublication(...a),
  autrePublicationEnCours: (...a) => get().autrePublicationEnCours(...a),
});
const delegue = delegueVers(() => registre);
const medias: ConfigMedias = {
  registre: delegue,
  portes: ({ application }): PortesApplication => ({
    acces: {
      base: 'http://127.0.0.1:1',
      region: 'souverain',
      compartimentQuarantaine: `q-${application}`,
      cleQuarantaine: { id: 'GK1', secret: 's'.repeat(64) },
    },
    ...depotsDe(application),
  }),
  analyseur: { analyser: () => Promise.resolve({ etat: 'sain' }) },
  plafonds: { application: 100_000, locataire: 100_000 },
  fichierOctets: 50_000,
  purgeMs: 100,
  attentePublicationMs: 400,
};

beforeAll(async () => {
  b = await banc({ config: { medias } });
  registre = new RegistreUsagePg(b.pool);
}, 180_000);
afterAll(async () => {
  await b.fermer();
});

const usage = async (organisationId: string): Promise<number> =>
  Number(
    (
      await b.proprietaire.query<{ octets: string }>('SELECT octets FROM usage_locataire WHERE organisation_id = $1', [
        organisationId,
      ])
    ).rows[0]?.octets ?? 0,
  );

const envoyer = async (
  l: Locataire,
  appId: string,
  o: { cle: string; type: string; taille: number; fractionne?: boolean },
) => requete(b.serveur, 'POST', `/api/v1/applications/${appId}/media/uploads`, { jeton: l.jeton, corps: o });

const lireBrut = async (jeton: string, url: string) => {
  const r = await b.serveur.app
    .getHttpAdapter()
    .getInstance()
    .inject({ method: 'GET', url, headers: { authorization: `Bearer ${jeton}` } });
  return { statut: r.statusCode, entetes: r.headers, corps: r.rawPayload };
};

describe('DAT-10, DAT-11, DAT-12 — routes HTTP des médias (serveur réel)', () => {
  it('DAT-11 : envoi présigné → dépôt en quarantaine → promotion → service ; en-têtes attachment, nosniff, sandbox ; l’affichage intégré est réservé aux images de la liste blanche', async () => {
    const l = await b.locataire();
    const a = await creerApplication(b, l);
    const e = await envoyer(l, a.id, { cle: 'media/photo.png', type: 'image/png', taille: 1000 });
    expect(e.statut, JSON.stringify(e.corps)).toBe(201);
    const url = new URL(String(e.corps['url']));
    expect(url.pathname).toBe(`/q-${a.technique}/q/${String(e.corps['reservation'])}`);
    expect(url.searchParams.get('X-Amz-SignedHeaders')).toBe('content-length;content-type;host');
    // Le client dépose directement sur le stockage (ici : la quarantaine en mémoire).
    const d = depotsDe(a.technique);
    d.quarantaine.m.set(`q/${String(e.corps['reservation'])}`, PNG(1000, 5));
    expect(await lireBrut(l.jeton, `/api/v1/applications/${a.id}/media?cle=media/photo.png`)).toMatchObject({
      statut: 404,
    });
    const p = await requete(
      b.serveur,
      'POST',
      `/api/v1/applications/${a.id}/media/uploads/${String(e.corps['reservation'])}/actions/promouvoir`,
      { jeton: l.jeton },
    );
    expect(p.statut, JSON.stringify(p.corps)).toBe(200);
    expect(p.corps).toEqual({ type: 'image/png', chiffre: false });
    const r = await lireBrut(l.jeton, `/api/v1/applications/${a.id}/media?cle=media/photo.png`);
    expect(r.statut).toBe(200);
    expect(r.entetes['content-disposition']).toMatch(/^attachment; filename="photo\.png"/);
    expect(r.entetes['x-content-type-options']).toBe('nosniff');
    expect(r.entetes['content-security-policy']).toBe("default-src 'none'; sandbox");
    expect(r.entetes['content-type']).toBe('image/png');
    expect(r.corps.length).toBe(1000);
    const integre = await lireBrut(l.jeton, `/api/v1/applications/${a.id}/media?cle=media/photo.png&affichage=integre`);
    expect(integre.entetes['content-disposition']).toMatch(/^inline;/);
    expect(integre.entetes['x-content-type-options']).toBe('nosniff');
    // Promotion rejouée, avec un dépôt rejoué en quarantaine : même résultat, objet servi et quota intacts.
    d.quarantaine.m.set(`q/${String(e.corps['reservation'])}`, PNG(1000, 9));
    const rejeu = await requete(
      b.serveur,
      'POST',
      `/api/v1/applications/${a.id}/media/uploads/${String(e.corps['reservation'])}/actions/promouvoir`,
      { jeton: l.jeton },
    );
    expect(rejeu.corps).toEqual({ type: 'image/png', chiffre: false });
    expect(d.servi.m.get('media/photo.png')?.[9]).toBe(5);
    expect(d.quarantaine.m.size).toBe(0);
    expect(await usage(l.organisationId)).toBe(1000);
  });

  it('DAT-11 : textes qui contournent l’heuristique (alert(1), self["ale"+"rt"](1), location=…) : acceptés comme texte, servis INERTES, jamais inline même demandé', async () => {
    const l = await b.locataire();
    const a = await creerApplication(b, l);
    for (const [i, texte] of [
      'alert(1)',
      'self["ale"+"rt"](1)',
      'location="//x.example"',
      'fetch("//x"+localStorage.t)',
    ].entries()) {
      const octets = new TextEncoder().encode(texte);
      const cle = `notes/n${String(i)}.txt`;
      const e = await envoyer(l, a.id, { cle, type: 'text/plain', taille: octets.length });
      expect(e.statut, JSON.stringify(e.corps)).toBe(201);
      depotsDe(a.technique).quarantaine.m.set(`q/${String(e.corps['reservation'])}`, octets);
      const p = await requete(
        b.serveur,
        'POST',
        `/api/v1/applications/${a.id}/media/uploads/${String(e.corps['reservation'])}/actions/promouvoir`,
        { jeton: l.jeton },
      );
      expect(p.statut, JSON.stringify(p.corps)).toBe(200);
      const r = await lireBrut(l.jeton, `/api/v1/applications/${a.id}/media?cle=${cle}&affichage=integre`);
      expect(r.statut).toBe(200);
      expect(['text/plain; charset=utf-8', 'application/octet-stream']).toContain(r.entetes['content-type']);
      expect(r.entetes['content-disposition'], texte).toMatch(/^attachment;/);
      expect(r.entetes['x-content-type-options']).toBe('nosniff');
      expect(r.entetes['content-security-policy']).toContain('sandbox');
    }
  });

  it('DAT-11 : une promotion ne peut pas viser une autre clé — la réservation fixe la clé servie', async () => {
    const l = await b.locataire();
    const a = await creerApplication(b, l);
    const d = depotsDe(a.technique);
    d.servi.m.set('media/victime.png', PNG(500, 7));
    const e = await envoyer(l, a.id, { cle: 'media/mien.png', type: 'image/png', taille: 1000 });
    d.quarantaine.m.set(`q/${String(e.corps['reservation'])}`, PNG(1000, 3));
    // La route n'accepte aucun champ de destination : un corps qui en porte un est refusé ou ignoré.
    const p = await requete(
      b.serveur,
      'POST',
      `/api/v1/applications/${a.id}/media/uploads/${String(e.corps['reservation'])}/actions/promouvoir`,
      { jeton: l.jeton, corps: { cle: 'media/victime.png' } },
    );
    expect(p.statut).toBe(200);
    expect(d.servi.m.get('media/victime.png')?.[9], 'la victime a été écrasée').toBe(7);
    expect(d.servi.m.get('media/mien.png')?.[9]).toBe(3);
  });

  it('DAT-12 : droits et cloisonnement — sans jeton 401, sans portée 403, autre organisation ou autre application 404, clé invalide 422', async () => {
    const l = await b.locataire();
    const autre = await b.locataire();
    const a = await creerApplication(b, l);
    const autreApp = await creerApplication(b, l);
    expect((await requete(b.serveur, 'POST', `/api/v1/applications/${a.id}/media/uploads`, { corps: {} })).statut).toBe(
      401,
    );
    const lecteur = await b.jetonDe(l, ['organisations:lire']);
    const sansDroit = await requete(b.serveur, 'POST', `/api/v1/applications/${a.id}/media/uploads`, {
      jeton: lecteur,
      corps: { cle: 'x.png', type: 'image/png', taille: 10 },
    });
    expect(sansDroit.statut).toBe(403);
    expect((await lireBrut(lecteur, `/api/v1/applications/${a.id}/media?cle=x.png`)).statut).toBe(403);
    // Une autre organisation ne voit pas l'application.
    expect((await envoyer(autre, a.id, { cle: 'x.png', type: 'image/png', taille: 10 })).statut).toBe(404);
    // Réservation d'une application promue par une autre application de la même organisation : introuvable.
    const e = await envoyer(l, a.id, { cle: 'x.png', type: 'image/png', taille: 10 });
    const croise = await requete(
      b.serveur,
      'POST',
      `/api/v1/applications/${autreApp.id}/media/uploads/${String(e.corps['reservation'])}/actions/promouvoir`,
      { jeton: l.jeton },
    );
    expect(croise.statut).toBe(404);
    for (const cle of ['../x.png', '/x.png', 'a//b', 'a/./b', 'a b'])
      expect((await envoyer(l, a.id, { cle, type: 'image/png', taille: 10 })).statut, cle).toBe(422);
    expect((await envoyer(l, a.id, { cle: 'x.png', type: 'text/html', taille: 10 })).statut).toBe(422);
    expect((await envoyer(l, a.id, { cle: 'x.png', type: 'image/png', taille: 60_000 })).statut).toBe(413);
    expect((await envoyer(l, a.id, { cle: 'x.png', type: 'image/png', taille: 0 })).statut).toBe(400);
  });

  it('DAT-12 : un envoi fractionné signe seulement les parties de la réservation, à la taille imposée', async () => {
    const l = await b.locataire();
    const a = await creerApplication(b, l);
    const e = await envoyer(l, a.id, { cle: 'media/p.png', type: 'image/png', taille: 100, fractionne: true });
    expect(e.statut, JSON.stringify(e.corps)).toBe(201);
    expect(e.corps['fractionne']).toMatchObject({ taillePartie: 5 * 1024 * 1024, nombreParties: 1 });
    const route = `/api/v1/applications/${a.id}/media/uploads/${String(e.corps['reservation'])}/parts`;
    for (const corps of [
      { identifiant: 'ID', numero: 10000, taille: 5 * 1024 ** 3 },
      { identifiant: 'ID', numero: 2, taille: 100 },
      { identifiant: 'ID', numero: 1, taille: 6 * 1024 * 1024 },
      { identifiant: 'ID', numero: 1, taille: 101 },
    ]) {
      const r = await requete(b.serveur, 'POST', route, { jeton: l.jeton, corps });
      expect(r.statut, JSON.stringify([corps, r.corps])).toBe(422);
    }
    const ok = await requete(b.serveur, 'POST', route, {
      jeton: l.jeton,
      corps: { identifiant: 'ID', numero: 1, taille: 100 },
    });
    expect(ok.statut, JSON.stringify(ok.corps)).toBe(200);
    expect(new URL(String(ok.corps['url'])).searchParams.get('partNumber')).toBe('1');
    // L'URL d'achèvement est signée pour l'envoi demandé, dans la quarantaine de CETTE réservation.
    const fin = await requete(
      b.serveur,
      'POST',
      `/api/v1/applications/${a.id}/media/uploads/${String(e.corps['reservation'])}/completion`,
      {
        jeton: l.jeton,
        corps: { identifiant: 'ID' },
      },
    );
    expect(fin.statut, JSON.stringify(fin.corps)).toBe(200);
    const uf = new URL(String(fin.corps['url']));
    expect(uf.searchParams.get('uploadId')).toBe('ID');
    expect(uf.pathname).toBe(`/q-${a.technique}/q/${String(e.corps['reservation'])}`);
  });

  it('DAT-12 : une demande d’envoi rejouée avec la même Idempotency-Key rend la MÊME réservation — le quota n’est compté qu’une fois', async () => {
    const l = await b.locataire();
    const a = await creerApplication(b, l);
    const route = `/api/v1/applications/${a.id}/media/uploads`;
    const corps = { cle: 'media/idem.png', type: 'image/png', taille: 3000 };
    const premier = await requete(b.serveur, 'POST', route, {
      jeton: l.jeton,
      corps,
      cle: '0190a1b2-0000-7000-8000-000000000001',
    });
    expect(premier.statut, JSON.stringify(premier.corps)).toBe(201);
    const rejeu = await requete(b.serveur, 'POST', route, {
      jeton: l.jeton,
      corps,
      cle: '0190a1b2-0000-7000-8000-000000000001',
    });
    expect(rejeu.statut, JSON.stringify(rejeu.corps)).toBe(201);
    expect(rejeu.entetes['idempotent-replayed']).toBe('true');
    expect(rejeu.corps['reservation']).toBe(premier.corps['reservation']);
    expect(String(rejeu.corps['url'])).toContain(`/q-${a.technique}/q/${String(premier.corps['reservation'])}`);
    expect(await usage(l.organisationId), 'le rejeu a doublé le quota').toBe(3000);
    // Une autre clé d'idempotence est bien une autre demande.
    const autre = await requete(b.serveur, 'POST', route, {
      jeton: l.jeton,
      corps,
      cle: '0190a1b2-0000-7000-8000-000000000002',
    });
    expect(autre.corps['reservation']).not.toBe(premier.corps['reservation']);
    expect(await usage(l.organisationId)).toBe(6000);
  });

  it('DAT-12 : quota du locataire appliqué sur la route (507) ; réservation abandonnée purgée par le tour périodique du serveur', async () => {
    const l = await b.locataire();
    const a = await creerApplication(b, l);
    const pleins = await envoyer(l, a.id, { cle: 'media/a.png', type: 'image/png', taille: 40_000 });
    expect(pleins.statut).toBe(201);
    const pleins2 = await envoyer(l, a.id, { cle: 'media/b.png', type: 'image/png', taille: 40_000 });
    expect(pleins2.statut).toBe(201);
    expect((await envoyer(l, a.id, { cle: 'media/c.png', type: 'image/png', taille: 40_000 })).statut).toBe(507);
    expect(await usage(l.organisationId)).toBe(80_000);
    // Échéance d'une heure par défaut : on force l'échéance en base (horloge de la base) puis le tour du serveur purge.
    await b.proprietaire.query(
      "UPDATE reservations_stockage SET echeance = now() - interval '1 minute' WHERE organisation_id = $1",
      [l.organisationId],
    );
    for (let i = 0; i < 50 && (await usage(l.organisationId)) > 0; i++) await new Promise((ok) => setTimeout(ok, 100));
    expect(await usage(l.organisationId), 'le tour de purge du serveur n’a rien libéré').toBe(0);
  });

  it('DAT-12 : le tour de purge du serveur reçoit le dépôt de la zone servie — la publication `_publication/<id>` d’une réservation abandonnée est effacée', async () => {
    const l = await b.locataire();
    const a = await creerApplication(b, l);
    const e = await envoyer(l, a.id, { cle: 'media/abandon.png', type: 'image/png', taille: 1000 });
    expect(e.statut, JSON.stringify(e.corps)).toBe(201);
    const id = String(e.corps['reservation']);
    const d = depotsDe(a.technique);
    d.servi.m.set(`_publication/${id}`, PNG(1000, 4)); // laissée par une promotion interrompue avant sa confirmation
    await b.proprietaire.query(
      "UPDATE reservations_stockage SET echeance = now() - interval '1 minute' WHERE id = $1",
      [id],
    );
    for (let i = 0; i < 50 && d.servi.m.has(`_publication/${id}`); i++) await new Promise((ok) => setTimeout(ok, 100));
    expect(d.servi.m.has(`_publication/${id}`), 'la purge du serveur ne reçoit pas le dépôt servi').toBe(false);
  });

  it('INV-04 / DAT-12 : arrêt entre la confirmation et la copie — la route répond en erreur, le tour de fond du serveur rend ensuite l’objet servi (réconciliation)', async () => {
    const l = await b.locataire();
    const a = await creerApplication(b, l);
    const e = await envoyer(l, a.id, { cle: 'media/reconcilie.png', type: 'image/png', taille: 1000 });
    expect(e.statut, JSON.stringify(e.corps)).toBe(201);
    const id = String(e.corps['reservation']);
    const d = depotsDe(a.technique);
    d.quarantaine.m.set(`q/${id}`, PNG(1000, 8));
    const deposer = d.servi.deposer.bind(d.servi);
    d.servi.deposer = (c, o, t) =>
      c === 'media/reconcilie.png' ? Promise.reject(new Error('processus arrêté')) : deposer(c, o, t);
    const p = await requete(b.serveur, 'POST', `/api/v1/applications/${a.id}/media/uploads/${id}/actions/promouvoir`, {
      jeton: l.jeton,
    });
    d.servi.deposer = deposer;
    expect(p.statut).toBeGreaterThanOrEqual(500);
    expect(await lireBrut(l.jeton, `/api/v1/applications/${a.id}/media?cle=media/reconcilie.png`)).toMatchObject({
      statut: 404,
    });
    // Le délai de grâce (5 min) est écoulé : le tour périodique du serveur achève la publication.
    await b.proprietaire.query(
      "UPDATE reservations_stockage SET a_publier_depuis = now() - interval '10 minutes' WHERE id = $1",
      [id],
    );
    for (let i = 0; i < 50 && !d.servi.m.has('media/reconcilie.png'); i++)
      await new Promise((ok) => setTimeout(ok, 100));
    const r = await lireBrut(l.jeton, `/api/v1/applications/${a.id}/media?cle=media/reconcilie.png`);
    expect(r.statut, 'le tour de fond n’a pas rendu l’objet servi').toBe(200);
    expect(r.corps[9]).toBe(8);
    expect([...d.servi.m.keys()].filter((k) => k.startsWith('_publication/'))).toEqual([]);
  });

  it('DAT-12 (R3) : une promotion qui attend plus longtemps que la borne la publication précédente de la même clé répond 503 PUBLICATION_BUSY avec Retry-After (jamais une erreur brute de la base) ; la confirmation subsiste et le rejeu rend 200', async () => {
    const l = await b.locataire();
    const a = await creerApplication(b, l);
    const d = depotsDe(a.technique);
    const reserver = async (rempli: number) => {
      const e = await envoyer(l, a.id, { cle: 'media/occupee.png', type: 'image/png', taille: 1000 });
      expect(e.statut, JSON.stringify(e.corps)).toBe(201);
      const id = String(e.corps['reservation']);
      d.quarantaine.m.set(`q/${id}`, PNG(1000, rempli));
      return id;
    };
    const promouvoirRoute = (id: string) =>
      requete(b.serveur, 'POST', `/api/v1/applications/${a.id}/media/uploads/${id}/actions/promouvoir`, {
        jeton: l.jeton,
      });
    const premiere = await reserver(2);
    const seconde = await reserver(3);
    const deposer = d.servi.deposer.bind(d.servi);
    let liberer: () => void = () => undefined;
    const porte = new Promise<void>((ok) => (liberer = ok));
    const etat = { atteint: false };
    d.servi.deposer = async (c, o, t) => {
      if (c === 'media/occupee.png' && o[9] === 2) {
        etat.atteint = true;
        await porte;
      }
      await deposer(c, o, t);
    };
    try {
      const p1 = promouvoirRoute(premiere);
      for (let i = 0; i < 100 && !etat.atteint; i++) await new Promise((ok) => setTimeout(ok, 20));
      expect(etat.atteint).toBe(true);
      const p2 = await promouvoirRoute(seconde);
      expect(p2.statut, JSON.stringify(p2.corps)).toBe(503);
      expect(p2.corps['code']).toBe('PUBLICATION_BUSY');
      expect(p2.entetes['retry-after']).toBe('5');
      liberer();
      expect((await p1).statut).toBe(200);
    } finally {
      d.servi.deposer = deposer;
      liberer();
    }
    const rejeu = await promouvoirRoute(seconde);
    expect(rejeu.statut, JSON.stringify(rejeu.corps)).toBe(200);
    const r = await lireBrut(l.jeton, `/api/v1/applications/${a.id}/media?cle=media/occupee.png`);
    expect(r.statut).toBe(200);
    expect(r.corps[9], 'la clé servie n’est pas la dernière confirmée').toBe(3);
    expect([...d.servi.m.keys()].filter((k) => k.startsWith('_publication/'))).toEqual([]);
  });

  it('DAT-12 : un SEUL envoi fractionné par réservation — 3 identifiants de 5 Mio ne passent pas pour 6 Mio réservés', async () => {
    let registre2: RegistreUsagePg | undefined;
    const gros = await banc({
      config: {
        medias: {
          ...medias,
          registre: delegueVers(() => registre2 as RegistreUsagePg),
          fichierOctets: 10 * 1024 * 1024,
          plafonds: { application: 100 * 1024 * 1024, locataire: 100 * 1024 * 1024 },
          purgeMs: 0,
        },
      },
    });
    try {
      registre2 = new RegistreUsagePg(gros.pool);
      const l = await gros.locataire();
      const a = await creerApplication(gros, l);
      const e = await requete(gros.serveur, 'POST', `/api/v1/applications/${a.id}/media/uploads`, {
        jeton: l.jeton,
        corps: { cle: 'media/gros.png', type: 'image/png', taille: 6 * 1024 * 1024, fractionne: true },
      });
      expect(e.statut, JSON.stringify(e.corps)).toBe(201);
      expect(e.corps['fractionne']).toMatchObject({ taillePartie: 5 * 1024 * 1024, nombreParties: 2 });
      const base = `/api/v1/applications/${a.id}/media/uploads/${String(e.corps['reservation'])}`;
      const partie = (identifiant: string, numero: number, taille: number) =>
        requete(gros.serveur, 'POST', `${base}/parts`, { jeton: l.jeton, corps: { identifiant, numero, taille } });
      const fin = (identifiant: string) =>
        requete(gros.serveur, 'POST', `${base}/completion`, { jeton: l.jeton, corps: { identifiant } });
      // Aucun identifiant n'est encore lié : un achèvement est refusé.
      expect((await fin('ID1')).statut).toBe(422);
      expect((await partie('ID1', 1, 5 * 1024 * 1024)).statut).toBe(200);
      // Deux autres envois ouverts côté stockage : aucune URL de partie ni d'achèvement ne leur est délivrée.
      for (const autre of ['ID2', 'ID3']) {
        const r = await partie(autre, 1, 5 * 1024 * 1024);
        expect(r.statut, `${autre} : ${JSON.stringify(r.corps)}`).toBe(422);
        expect((await fin(autre)).statut).toBe(422);
      }
      // Le seul envoi lié va au bout.
      expect((await partie('ID1', 2, 1024 * 1024)).statut).toBe(200);
      expect((await partie('ID1', 1, 5 * 1024 * 1024)).statut, 'URL re-signable pour le même envoi').toBe(200);
      const ok = await fin('ID1');
      expect(ok.statut, JSON.stringify(ok.corps)).toBe(200);
      expect(new URL(String(ok.corps['url'])).searchParams.get('uploadId')).toBe('ID1');
    } finally {
      await gros.fermer();
    }
  });

  it('DAT-11 : sans configuration du stockage, les routes répondent 503 (échec fermé)', async () => {
    const sans = await banc();
    try {
      const l = await sans.locataire();
      const r = await requete(
        sans.serveur,
        'POST',
        `/api/v1/applications/${randomBytes(1).toString('hex')}/media/uploads`,
        {
          jeton: l.jeton,
          corps: { cle: 'x.png', type: 'image/png', taille: 1 },
        },
      );
      expect(r.statut).toBe(503);
    } finally {
      await sans.fermer();
    }
  });
});
