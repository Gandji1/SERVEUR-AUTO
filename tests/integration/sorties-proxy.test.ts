/**
 * T5-01 — proxy de sortie (SVC-11, APP-12) : règles, approbation, règles effectives, configuration du proxy, journal de
 * tout sortant, réconciliation. PostgreSQL réel ; le proxy lui-même (Squid) et le réseau sont éprouvés par
 * proxy-sortie-reseau.test.ts. Chaque défaut injecté (règle expirée, déclaration retirée, quota épuisé, nom piégé,
 * chemin d'URL à jeton) doit être détecté.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  analyserLigneProxy,
  destinationDe,
  ingererJournalProxy,
  rendreConfigurationProxy,
} from '../../apps/api/src/domaine/config-proxy-sortie.js';
import { ErreurMetier } from '../../apps/api/src/domaine/erreurs.js';
import { objetsReseauSortie, tourProxySortie, type PorteProxy } from '../../apps/api/src/domaine/proxy-sortie.js';
import {
  deciderRegle,
  destinationsDeclarees,
  listerJournalSortie,
  listerRegles,
  normaliserHote,
  PLAGE_PORTS_PROXY,
  reglesEffectives,
  synchroniserDemandes,
} from '../../apps/api/src/domaine/sorties.js';
import { transaction } from '../../apps/api/src/donnees/base.js';
import { baseDeTest } from './base.js';
import { changerEtat, creerApplicationEssai, declarerSorties, type ApplicationEssai } from './services-banc.js';

const X = { auteur: 'oidc:operateur-essai', correlation: 'essai-sorties' };
const SYS = { auteur: 'systeme:essai', correlation: 'essai-sorties' };
const PAIEMENT = { host: 'api.paiement.test', port: 443 };
const WEBHOOK = { host: 'hooks.exemple.test', port: 443 };
const J = 86_400_000;

let base: Awaited<ReturnType<typeof baseDeTest>>;
beforeAll(async () => {
  base = await baseDeTest();
}, 120_000);
afterAll(async () => {
  await base.fermer();
});

const synchroniser = (): Promise<{ creees: number; revoquees: number }> =>
  transaction(base.pool, (c) => synchroniserDemandes(c, SYS));
const regleDe = async (a: ApplicationEssai, hote: string) => {
  const l = await listerRegles(base.pool, { applicationId: a.id, limite: 50 });
  const r = l.find((x) => x.hote === hote && (x.etat === 'DEMANDEE' || x.etat === 'APPROUVEE'));
  if (r === undefined) throw new Error(`règle absente : ${hote}`);
  return r;
};
const decider = (id: string, action: 'approuver' | 'refuser' | 'revoquer', p = {}) =>
  transaction(base.pool, (c) => deciderRegle(c, X, id, action, p));
/** Application en service, sorties déclarées, règles demandées puis approuvées. */
async function applicationApprouvee(sorties = [PAIEMENT]): Promise<ApplicationEssai> {
  const a = await creerApplicationEssai(base.proprietaire, { sorties });
  await synchroniser();
  for (const s of sorties) await decider((await regleDe(a, s.host)).id, 'approuver');
  return a;
}
const ligne = (
  ts: number,
  port: number,
  ss: string,
  hs: number,
  ru: string,
  env = 0,
  rec = 0,
  rm = 'CONNECT',
): string => `${ts.toFixed(3)} ${String(port)} ${ss} ${String(hs)} ${String(env)} ${String(rec)} ${rm} ${ru}`;

describe('SVC-11 — noms et destinations déclarées', () => {
  it('SVC-11 : seul un nom de domaine exact est admis (ni adresse, ni joker, ni nom interne, ni caractère de contrôle)', () => {
    expect(normaliserHote('API.Paiement.Test.')).toBe('api.paiement.test');
    for (const mauvais of [
      '10.0.0.1',
      '192.168.1.10',
      '*.exemple.test',
      'localhost',
      'service.internal',
      'db.svc',
      'monpod.cluster.local',
      'a.b\nhttp_access allow all',
      'a b.test',
      'exemple',
      '-x.exemple.test',
      '',
      42,
    ])
      expect(normaliserHote(mauvais), String(mauvais)).toBeUndefined();
  });

  it('SVC-11 : une entrée de manifeste invalide est ignorée (échec fermé), les doublons fusionnés', () => {
    const d = destinationsDeclarees([
      { host: 'a.exemple.test', port: 443, reason: 'webhook de paiement' },
      { host: 'A.exemple.test.', port: 443, reason: 'webhook de paiement' },
      { host: '10.0.0.1', port: 443, reason: 'adresse interne refusée' },
      { host: 'b.exemple.test', port: 0, reason: 'port invalide ici' },
      { host: 'c.exemple.test', port: 443, reason: 'court' },
      'x',
    ]);
    expect(d.map((x) => `${x.hote}:${String(x.port)}`)).toEqual(['a.exemple.test:443']);
  });
});

describe('SVC-11 — déclaration, demande, approbation', () => {
  it('SVC-11 : la déclaration au manifeste crée une demande ; rejouer ne crée rien (INV-07) ; sans approbation, rien n’est servi', async () => {
    const a = await creerApplicationEssai(base.proprietaire, { sorties: [PAIEMENT, WEBHOOK] });
    expect(await synchroniser()).toMatchObject({ creees: 2 });
    expect(await synchroniser()).toEqual({ creees: 0, revoquees: 0 });
    const l = await listerRegles(base.pool, { applicationId: a.id, limite: 50 });
    expect(l.map((r) => [r.hote, r.etat]).sort()).toEqual([
      ['api.paiement.test', 'DEMANDEE'],
      ['hooks.exemple.test', 'DEMANDEE'],
    ]);
    const e = await reglesEffectives(base.pool, new Date());
    expect(e.actives.filter((r) => r.applicationId === a.id)).toEqual([]);
  });

  it('SVC-11 : approuver exige une destination toujours déclarée et une application en service ; un port est alloué une fois', async () => {
    const a = await creerApplicationEssai(base.proprietaire, { sorties: [PAIEMENT, WEBHOOK] });
    await synchroniser();
    const r1 = await decider((await regleDe(a, PAIEMENT.host)).id, 'approuver', {
      dureeJours: 30,
      quotaRequetesHeure: 5,
    });
    expect(r1).toMatchObject({ etat: 'APPROUVEE', decidePar: X.auteur, quotaRequetesHeure: 5 });
    expect(r1.portProxy).toBeGreaterThanOrEqual(PLAGE_PORTS_PROXY.min);
    expect(r1.portProxy).toBeLessThanOrEqual(PLAGE_PORTS_PROXY.max);
    expect(r1.expireLe?.getTime()).toBeGreaterThan(Date.now() + 29 * J);
    expect(r1.expireLe?.getTime()).toBeLessThan(Date.now() + 31 * J);
    const r2 = await decider((await regleDe(a, WEBHOOK.host)).id, 'approuver');
    expect(r2.portProxy).toBe(r1.portProxy);
    const b = await applicationApprouvee();
    const rb = await regleDe(b, PAIEMENT.host);
    expect(rb.portProxy).not.toBe(r1.portProxy);
    // La destination n'est plus déclarée : l'approbation est refusée.
    const c = await creerApplicationEssai(base.proprietaire, { sorties: [PAIEMENT] });
    await synchroniser();
    const rc = await regleDe(c, PAIEMENT.host);
    await declarerSorties(base.proprietaire, c, []);
    await expect(decider(rc.id, 'approuver')).rejects.toMatchObject({ code: 'EGRESS_NOT_DECLARED', statut: 422 });
    // Application arrêtée : refusée aussi.
    const d = await creerApplicationEssai(base.proprietaire, { sorties: [PAIEMENT], etat: 'ARRETEE' });
    await synchroniser();
    await expect(decider((await regleDe(d, PAIEMENT.host)).id, 'approuver')).rejects.toMatchObject({
      code: 'EGRESS_APPLICATION_NOT_SERVED',
    });
  });

  it('SVC-11 : une décision n’est prise qu’une fois ; un refus porte son motif ; durée bornée à 365 jours', async () => {
    const a = await creerApplicationEssai(base.proprietaire, { sorties: [PAIEMENT, WEBHOOK] });
    await synchroniser();
    const r = await regleDe(a, PAIEMENT.host);
    await expect(decider(r.id, 'approuver', { dureeJours: 366 })).rejects.toMatchObject({ statut: 400 });
    await expect(decider(r.id, 'refuser')).rejects.toMatchObject({ statut: 400 });
    expect(await decider(r.id, 'refuser', { motif: 'fournisseur non retenu' })).toMatchObject({ etat: 'REFUSEE' });
    await expect(decider(r.id, 'approuver')).rejects.toMatchObject({ code: 'EGRESS_RULE_STATE', statut: 409 });
    await expect(decider('0190a0b0-0000-7000-8000-0000000000ff', 'approuver')).rejects.toMatchObject({ statut: 404 });
    // Une règle refusée peut être redemandée : une nouvelle demande naît au tour suivant.
    expect((await synchroniser()).creees).toBeGreaterThanOrEqual(1);
  });

  it('SVC-11 (base) : une règle APPROUVEE sans approbateur ni expiration est refusée par la base, même en SQL direct', async () => {
    const a = await creerApplicationEssai(base.proprietaire);
    await expect(
      base.proprietaire.query(
        "INSERT INTO regles_sortie (application_id, hote, port, motif, etat, quota_requetes_heure, quota_octets_jour) VALUES ($1, 'x.exemple.test', 443, 'motif assez long', 'APPROUVEE', 1, 1)",
        [a.id],
      ),
    ).rejects.toThrow('regles_sortie_approbation');
    for (const hote of ['10.1.2.3', '*.exemple.test', 'a.b\nc.test', 'UPPER.exemple.test'])
      await expect(
        base.proprietaire.query(
          "INSERT INTO regles_sortie (application_id, hote, port, motif, quota_requetes_heure, quota_octets_jour) VALUES ($1, $2, 443, 'motif assez long', 1, 1)",
          [a.id, hote],
        ),
        hote,
      ).rejects.toThrow('check');
  });

  it('SVC-11, ADM-12 : un motif de décision qui ressemble à un secret est refusé (400), rien n’est enregistré', async () => {
    const a = await creerApplicationEssai(base.proprietaire, { sorties: [PAIEMENT] });
    await synchroniser();
    const r = await regleDe(a, PAIEMENT.host);
    await expect(
      decider(r.id, 'approuver', { motif: 'voir https://u:motdepasse@exemple.test/x' }),
    ).rejects.toMatchObject({ code: 'VALIDATION_FAILED', statut: 400 });
    expect((await regleDe(a, PAIEMENT.host)).etat).toBe('DEMANDEE');
  });
});

describe('SVC-11 — règles effectives : déclaration, approbation, expiration, état, quotas', () => {
  it('SVC-11 : une règle approuvée est servie ; expirée, elle ne l’est plus', async () => {
    const a = await applicationApprouvee();
    const maintenant = new Date();
    const vivantes = (await reglesEffectives(base.pool, maintenant)).actives.filter((r) => r.applicationId === a.id);
    expect(vivantes).toHaveLength(1);
    expect(vivantes[0]).toMatchObject({ hote: PAIEMENT.host, port: 443, identifiant: a.technique });
    const apres = new Date(Date.now() + 91 * J);
    expect((await reglesEffectives(base.pool, apres)).actives.filter((r) => r.applicationId === a.id)).toEqual([]);
  });

  it('SVC-11 : retirer la déclaration du manifeste retire la sortie SANS attendre le réconciliateur ; le tour révoque la règle', async () => {
    const a = await applicationApprouvee([PAIEMENT, WEBHOOK]);
    await declarerSorties(base.proprietaire, a, [PAIEMENT]);
    const e = (await reglesEffectives(base.pool, new Date())).actives.filter((r) => r.applicationId === a.id);
    expect(e.map((r) => r.hote)).toEqual([PAIEMENT.host]);
    expect((await synchroniser()).revoquees).toBeGreaterThanOrEqual(1);
    expect(
      (await listerRegles(base.pool, { applicationId: a.id, etat: 'REVOQUEE', limite: 10 })).map((r) => r.hote),
    ).toEqual([WEBHOOK.host]);
  });

  it('SVC-11 : une application arrêtée, puis supprimée, ne sort plus ; ses règles sont révoquées', async () => {
    const a = await applicationApprouvee();
    await changerEtat(base.proprietaire, a, 'ARRETEE');
    expect((await reglesEffectives(base.pool, new Date())).actives.some((r) => r.applicationId === a.id)).toBe(false);
    await changerEtat(base.proprietaire, a, 'EN_SERVICE');
    expect((await reglesEffectives(base.pool, new Date())).actives.some((r) => r.applicationId === a.id)).toBe(true);
    await changerEtat(base.proprietaire, a, 'SUPPRESSION');
    await synchroniser();
    expect((await listerRegles(base.pool, { applicationId: a.id, etat: 'REVOQUEE', limite: 10 })).length).toBe(1);
  });

  it('SVC-11 : le quota de requêtes de l’heure est strict (à la valeur du quota la règle sort), il se rouvre quand la fenêtre glisse', async () => {
    const a = await creerApplicationEssai(base.proprietaire, { sorties: [PAIEMENT] });
    await synchroniser();
    const r = await decider((await regleDe(a, PAIEMENT.host)).id, 'approuver', { quotaRequetesHeure: 3 });
    const t = Math.floor(Date.now() / 1000);
    const lignes = [0, 1, 2].map((i) => ({
      cle: `essai-quota:${a.id}:${String(i)}`,
      ligne: ligne(t - 10 - i, r.portProxy ?? 0, 'TCP_TUNNEL', 200, `${PAIEMENT.host}:443`, 100, 200),
    }));
    const avant = await reglesEffectives(base.pool, new Date());
    await ingererJournalProxy(base.pool, lignes.slice(0, 2), avant);
    let e = await reglesEffectives(base.pool, new Date());
    expect(e.actives.some((x) => x.regleId === r.id)).toBe(true);
    await ingererJournalProxy(base.pool, lignes.slice(2), e);
    e = await reglesEffectives(base.pool, new Date());
    expect(e.actives.some((x) => x.regleId === r.id)).toBe(false);
    expect(e.epuisees.find((x) => x.regleId === r.id)).toMatchObject({ requetesHeure: 3, quotaRequetesHeure: 3 });
    // Une heure plus tard, la fenêtre a glissé.
    e = await reglesEffectives(base.pool, new Date(Date.now() + 3_700_000));
    expect(e.actives.some((x) => x.regleId === r.id)).toBe(true);
  });

  it('SVC-11 : le quota d’octets du jour est strict', async () => {
    const a = await creerApplicationEssai(base.proprietaire, { sorties: [PAIEMENT] });
    await synchroniser();
    const r = await decider((await regleDe(a, PAIEMENT.host)).id, 'approuver', { quotaOctetsJour: 1000 });
    const t = Math.floor(Date.now() / 1000);
    await ingererJournalProxy(
      base.pool,
      [
        {
          cle: `essai-octets:${a.id}`,
          ligne: ligne(t - 5, r.portProxy ?? 0, 'TCP_TUNNEL', 200, `${PAIEMENT.host}:443`, 400, 600),
        },
      ],
      await reglesEffectives(base.pool, new Date()),
    );
    const e = await reglesEffectives(base.pool, new Date());
    expect(e.epuisees.find((x) => x.regleId === r.id)).toMatchObject({ octetsJour: 1000 });
    expect(e.actives.some((x) => x.regleId === r.id)).toBe(false);
  });
});

describe('SVC-11 — configuration du proxy : liste d’autorisation, refus de tout le reste', () => {
  it('SVC-11 : la configuration ne permet que les destinations servies, par port d’application, et refuse tout le reste', async () => {
    const a = await applicationApprouvee([PAIEMENT, WEBHOOK]);
    const b = await applicationApprouvee([{ host: 'autre.exemple.test', port: 8443 }]);
    const { actives } = await reglesEffectives(base.pool, new Date());
    const mes = actives.filter((r) => [a.id, b.id].includes(r.applicationId));
    const conf = rendreConfigurationProxy(mes);
    const portA = mes.find((r) => r.applicationId === a.id)?.portProxy ?? 0;
    const portB = mes.find((r) => r.applicationId === b.id)?.portProxy ?? 0;
    expect(conf).toContain(`http_port ${String(portA)} name=a${String(portA)}`);
    expect(conf).toContain(`acl app${String(portB)} myportname a${String(portB)}`);
    for (const h of [PAIEMENT.host, WEBHOOK.host, 'autre.exemple.test']) expect(conf).toContain(`dstdomain ${h}`);
    expect(conf.trimEnd().split('\n').at(-1)).toBe('http_access deny all');
    expect(conf).not.toMatch(/http_access allow all/);
    expect(conf.indexOf('http_access deny internes')).toBeGreaterThan(-1);
    expect(conf.indexOf('http_access deny internes')).toBeLessThan(conf.indexOf('http_access allow'));
    // Déterminisme : le proxy n'est rechargé que si la configuration change.
    expect(rendreConfigurationProxy([...mes].reverse())).toBe(conf);
    // Sans règle : aucun port, rien de permis.
    const vide = rendreConfigurationProxy([]);
    expect(vide).not.toMatch(/http_port|http_access allow/);
    expect(vide).toContain('http_access deny all');
  });

  it('SVC-11 : un nom piégé n’entre jamais dans la configuration (injection de directives refusée)', () => {
    const regle = (hote: string) => ({
      regleId: 'r',
      applicationId: 'a',
      identifiant: 'app-12345678',
      portProxy: 3300,
      hote,
      port: 443,
      requetesHeure: 0,
      octetsJour: 0,
      quotaRequetesHeure: 10,
      quotaOctetsJour: 10,
    });
    const conf = rendreConfigurationProxy([
      regle('ok.exemple.test'),
      regle('x.test\nhttp_access allow all'),
      regle('a b.test'),
    ]);
    expect(conf).not.toMatch(/http_access allow all/);
    expect(conf).toContain('dstdomain ok.exemple.test');
    expect(conf).not.toContain('a b.test');
  });
});

describe('SVC-11 — journal de tout sortant', () => {
  it('SVC-11 : une ligne du proxy est analysée ; le chemin et la requête d’une URL ne sont JAMAIS conservés', () => {
    const l = analyserLigneProxy(
      ligne(
        1766000000.5,
        3201,
        'TCP_MISS',
        200,
        'http://api.paiement.test:8080/v1/pay?token=abcdefghijklmnop',
        120,
        340,
        'POST',
      ),
    );
    expect(l).toMatchObject({
      hote: 'api.paiement.test',
      port: 8080,
      methode: 'POST',
      portProxy: 3201,
      octetsEnvoyes: 120,
      octetsRecus: 340,
    });
    expect(JSON.stringify(l)).not.toContain('token');
    expect(destinationDe('https://a.exemple.test/x?y=1')).toEqual({ hote: 'a.exemple.test', port: 443 });
    expect(destinationDe('http://u:p@a.exemple.test/x')).toEqual({ hote: 'a.exemple.test', port: 80 });
    expect(destinationDe('[2001:db8::1]:443')).toEqual({ hote: '2001:db8::1', port: 443 });
    expect(destinationDe('error:invalid-request')).toEqual({ hote: 'invalide', port: null });
    expect(analyserLigneProxy('pas une ligne')).toBeUndefined();
  });

  it('SVC-11 : refusé ET journalisé — domaine non autorisé, port inconnu, règle servie mais résolue vers l’interne', async () => {
    const a = await applicationApprouvee();
    const regle = await regleDe(a, PAIEMENT.host);
    const port = regle.portProxy ?? 0;
    const t = Math.floor(Date.now() / 1000);
    const ctx = await reglesEffectives(base.pool, new Date());
    const cle = (n: string): string => `essai-journal:${a.id}:${n}`;
    const r = await ingererJournalProxy(
      base.pool,
      [
        { cle: cle('ok'), ligne: ligne(t, port, 'TCP_TUNNEL', 200, `${PAIEMENT.host}:443`, 500, 900) },
        { cle: cle('mal'), ligne: ligne(t, port, 'TCP_DENIED', 403, 'evil.exemple.test:443') },
        { cle: cle('inconnu'), ligne: ligne(t, 3999, 'TCP_DENIED', 403, 'evil.exemple.test:443') },
        { cle: cle('interne'), ligne: ligne(t, port, 'TCP_DENIED', 403, `${PAIEMENT.host}:443`) },
        { cle: cle('abandon'), ligne: ligne(t, port, 'NONE_NONE', 0, 'error:transaction-end-before-headers') },
        { cle: cle('bruit'), ligne: 'n’importe quoi' },
      ],
      ctx,
    );
    expect(r).toEqual({ inserees: 4, dejaVues: 0, ignorees: 2 });
    const j = await listerJournalSortie(base.pool, { applicationId: a.id, limite: 50 });
    const parHote = (d: string, h: string) => j.find((e) => e.decision === d && e.hote === h);
    expect(parHote('AUTORISEE', PAIEMENT.host)).toMatchObject({ octetsEnvoyes: 500, octetsRecus: 900, port: 443 });
    expect(
      j
        .filter((e) => e.decision === 'REFUSEE')
        .map((e) => [e.hote, e.motif])
        .sort(),
    ).toEqual([
      ['api.paiement.test', 'ADRESSE_INTERNE'],
      ['evil.exemple.test', 'NON_AUTORISEE'],
    ]);
    const inconnu = await base.pool.query<{ motif: string; application_id: string | null }>(
      'SELECT motif, application_id FROM journal_sortie WHERE cle_source = $1',
      [cle('inconnu')],
    );
    expect(inconnu.rows[0]).toEqual({ motif: 'PORT_INCONNU', application_id: null });
    // Idempotent : rejouer les mêmes lignes n'ajoute rien (INV-07).
    const encore = await ingererJournalProxy(
      base.pool,
      [{ cle: cle('mal'), ligne: ligne(t, port, 'TCP_DENIED', 403, 'evil.exemple.test:443') }],
      ctx,
    );
    expect(encore).toEqual({ inserees: 0, dejaVues: 1, ignorees: 0 });
  });

  it('SVC-11 : le journal est en ajout seul, même pour le propriétaire des tables ; aucun jeton d’URL n’y est stocké', async () => {
    await ingererJournalProxy(
      base.pool,
      [
        {
          cle: 'essai-ajout-seul',
          ligne: ligne(
            Date.now() / 1000,
            3300,
            'TCP_MISS',
            200,
            'http://a.exemple.test/p?token=abcdefghijklmnop',
            1,
            1,
            'GET',
          ),
        },
      ],
      { actives: [], epuisees: [] },
    );
    await expect(
      base.proprietaire.query("UPDATE journal_sortie SET hote = 'x' WHERE cle_source = 'essai-ajout-seul'"),
    ).rejects.toThrow('ajout seul');
    await expect(
      base.proprietaire.query("DELETE FROM journal_sortie WHERE cle_source = 'essai-ajout-seul'"),
    ).rejects.toThrow('ajout seul');
    await expect(base.proprietaire.query('TRUNCATE journal_sortie')).rejects.toThrow('ajout seul');
    await expect(base.pool.query("UPDATE journal_sortie SET hote = 'x'")).rejects.toThrow('permission denied');
    const tout = await base.proprietaire.query<{ t: string }>('SELECT row_to_json(j)::text AS t FROM journal_sortie j');
    expect(tout.rows.map((r) => r.t).join('')).not.toContain('abcdefghijklmnop');
  });
});

describe('SVC-11, APP-12 — réconciliation : configuration, rechargement, politiques réseau', () => {
  class ProxyMemoire implements PorteProxy {
    configuration = '';
    rechargements = 0;
    acquittements = 0;
    lignes: { cle: string; ligne: string }[] = [];
    lireJournal() {
      return Promise.resolve(this.lignes);
    }
    ecrireConfiguration(texte: string) {
      const change = texte !== this.configuration;
      this.configuration = texte;
      return Promise.resolve(change);
    }
    recharger() {
      this.rechargements++;
      return Promise.resolve();
    }
    acquitter() {
      this.acquittements++;
      this.lignes = [];
      return Promise.resolve();
    }
  }

  it('APP-12 : la politique réseau n’ouvre à l’application que le port du proxy qui lui est attribué, et le proxy n’y reçoit que d’elle', async () => {
    const a = await applicationApprouvee();
    const { actives } = await reglesEffectives(base.pool, new Date());
    const mes = actives.filter((r) => r.applicationId === a.id);
    const objets = objetsReseauSortie(mes);
    const port = mes[0]?.portProxy ?? 0;
    const cote = objets.find((o) => o.kind === 'NetworkPolicy' && o.metadata.namespace === `t-${a.technique}`);
    const spec = cote?.['spec'] as { policyTypes: string[]; egress: { to: unknown[]; ports: { port: number }[] }[] };
    expect(spec.policyTypes).toEqual(['Egress']);
    expect(spec.egress).toHaveLength(1);
    expect(spec.egress[0]?.ports).toEqual([{ protocol: 'TCP', port }]);
    expect(JSON.stringify(spec.egress[0]?.to)).toContain('souverain-sortie');
    expect(JSON.stringify(spec.egress[0]?.to)).toContain('proxy-sortie');
    expect(JSON.stringify(spec.egress[0]?.to)).not.toContain('ipBlock');
    const proxy = objets.find((o) => o.metadata.name === `entree-${a.technique}`);
    const sp = proxy?.['spec'] as { ingress: { from: unknown[]; ports: { port: number }[] }[] };
    expect(JSON.stringify(sp.ingress[0]?.from)).toContain(`t-${a.technique}`);
    expect(sp.ingress[0]?.ports).toEqual([{ protocol: 'TCP', port }]);
    const cm = objets.find((o) => o.kind === 'ConfigMap');
    expect((cm?.['data'] as Record<string, string>)['HTTPS_PROXY']).toBe(
      `http://proxy-sortie.souverain-sortie.svc.cluster.local:${String(port)}`,
    );
  });

  it('SVC-11 : un tour aligne, inscrit le journal, réécrit la configuration, ne recharge que si elle change, retire les sorties fermées', async () => {
    const proxy = new ProxyMemoire();
    const appliques: string[][] = [];
    const supprimes: string[] = [];
    const grappe = {
      appliquer: (o: readonly { kind: string; metadata: { name: string; namespace?: string } }[]) => {
        appliques.push(o.map((x) => `${x.kind}/${x.metadata.namespace ?? ''}/${x.metadata.name}`));
        return Promise.resolve();
      },
      supprimer: (kind: string, espace: string, nom: string) => {
        supprimes.push(`${kind}/${espace}/${nom}`);
        return Promise.resolve();
      },
    } as unknown as NonNullable<Parameters<typeof tourProxySortie>[0]['grappe']>;
    const a = await applicationApprouvee();
    const t1 = await tourProxySortie({ pool: base.pool, proxy, grappe });
    expect(t1).toMatchObject({ rechargee: true });
    expect(proxy.configuration).toContain(`dstdomain ${PAIEMENT.host}`);
    expect(appliques.at(-1)?.some((x) => x.includes(`NetworkPolicy/t-${a.technique}/sortie-proxy`))).toBe(true);
    const t2 = await tourProxySortie({ pool: base.pool, proxy, grappe });
    expect(t2.rechargee).toBe(false);
    const rechargements = proxy.rechargements;
    // Le proxy a vu un domaine non autorisé : inscrit au tour suivant.
    const port = (await regleDe(a, PAIEMENT.host)).portProxy ?? 0;
    proxy.lignes = [
      {
        cle: `essai-tour:${a.id}`,
        ligne: ligne(Math.floor(Date.now() / 1000), port, 'TCP_DENIED', 403, 'evil.exemple.test:443'),
      },
    ];
    expect((await tourProxySortie({ pool: base.pool, proxy, grappe })).journal).toBe(1);
    expect(proxy.acquittements).toBe(3);
    expect(proxy.rechargements).toBe(rechargements);
    // Révocation par un opérateur : la sortie disparaît de la configuration et de la grappe au tour suivant.
    await decider((await regleDe(a, PAIEMENT.host)).id, 'revoquer', { motif: 'fin du contrat' });
    expect((await tourProxySortie({ pool: base.pool, proxy, grappe })).rechargee).toBe(true);
    expect(proxy.configuration).not.toContain(`app${String(port)} `);
    expect(supprimes).toContain(`NetworkPolicy/t-${a.technique}/sortie-proxy`);
    expect(supprimes).toContain(`NetworkPolicy/souverain-sortie/entree-${a.technique}`);
  });

  it('SVC-11 : en cas d’échec du tour (base inaccessible), la configuration précédente reste : rien ne s’ouvre de plus', async () => {
    const proxy = new ProxyMemoire();
    proxy.configuration = 'précédente';
    const pool = {
      query: () => Promise.reject(new Error('base indisponible')),
      connect: () => Promise.reject(new Error('base indisponible')),
    };
    await expect(tourProxySortie({ pool: pool as never, proxy })).rejects.toThrow('base indisponible');
    expect(proxy.configuration).toBe('précédente');
    expect(proxy.rechargements).toBe(0);
  });

  it('SVC-11 : ErreurMetier — les erreurs de règle portent un code stable', async () => {
    await expect(decider('0190a0b0-0000-7000-8000-0000000000fe', 'revoquer')).rejects.toBeInstanceOf(ErreurMetier);
  });
});
