/**
 * T5-01 — socle des services transverses (SVC-12, SVC-13) et point d'extension du Bridge (D33, E-36). PostgreSQL réel.
 * SVC-12 : classe Argent au minimum, sauvegarde quotidienne, limites ; une panne ou un arrêt de service est sans effet
 * ailleurs. SVC-13 : activation seulement après réussite des essais de la région ; désactivation sans effet sur les
 * sites. Bridge : refusé tant que le MOA n'a pas fourni ses modalités (échec fermé, aussi dans la base).
 */
import { createHash } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { rendreConfigurationProxy } from '../../apps/api/src/domaine/config-proxy-sortie.js';
import { ErreurMetier } from '../../apps/api/src/domaine/erreurs.js';
import {
  activerService,
  CATALOGUE_SERVICES,
  desactiverService,
  enregistrerEssais,
  enregistrerService,
  essaisRequis,
  listerServices,
  modalitesBridgeManquantes,
  type ContexteServices,
  type PorteCycleService,
} from '../../apps/api/src/domaine/services-transverses.js';
import { deciderRegle, reglesEffectives, synchroniserDemandes } from '../../apps/api/src/domaine/sorties.js';
import { transaction } from '../../apps/api/src/donnees/base.js';
import { baseDeTest } from './base.js';
import { creerApplicationEssai } from './services-banc.js';

const X = { auteur: 'oidc:operateur-essai', correlation: 'essai-services' };
const HOTE = { host: 'api.paiement.test', port: 443 };
const empreinte = (t: string): string => createHash('sha256').update(t).digest('hex');

let base: Awaited<ReturnType<typeof baseDeTest>>;
let ctx: ContexteServices;
const appels: string[] = [];
const cycle: PorteCycleService = {
  activer: (_c, _x, id) => {
    appels.push(`activer:${id}`);
    return Promise.resolve();
  },
  desactiver: (_c, _x, id) => {
    appels.push(`desactiver:${id}`);
    return Promise.resolve();
  },
};
beforeAll(async () => {
  base = await baseDeTest();
  const r = await base.pool.query<{ region: string }>('SELECT region_locale() AS region');
  ctx = { region: r.rows[0]?.region ?? '', cycle };
}, 120_000);
afterAll(async () => {
  await base.fermer();
});

const tx = <T>(f: Parameters<typeof transaction<T>>[1]): Promise<T> => transaction(base.pool, f);
const enregistrer = async (code: string, a: { id: string }, c = ctx) =>
  tx((cl) => enregistrerService(cl, X, c, { code, region: c.region, applicationId: a.id }));
const essais = (code: string, o: { resultat?: 'REUSSI' | 'ECHEC'; couverts?: readonly string[] } = {}, c = ctx) => {
  const d = CATALOGUE_SERVICES.find((s) => s.code === code);
  return tx((cl) =>
    enregistrerEssais(cl, X, c, {
      code,
      region: c.region,
      rapport: {
        resultat: o.resultat ?? 'REUSSI',
        couverts: o.couverts ?? (d !== undefined ? essaisRequis(d) : []),
        reference: `rapport-${code}`,
        empreinte: empreinte(code),
      },
    }),
  );
};
const activer = (code: string, c = ctx) => tx((cl) => activerService(cl, X, c, { code, region: c.region }));
const desactiver = (code: string, c = ctx) =>
  tx((cl) => desactiverService(cl, X, c, { code, region: c.region, motif: 'essai' }));
const service = async (code: string) => (await listerServices(base.pool, ctx.region)).find((v) => v.code === code);

describe('SVC-12 — un service est une application de l’écosystème', () => {
  it('SVC-12 : le catalogue du chapitre 18 est complet, le Bridge y figure, et chaque service exige TST-46 et ses exigences', async () => {
    const codes = CATALOGUE_SERVICES.map((s) => s.code);
    expect(codes).toEqual(
      expect.arrayContaining([
        'annuaire',
        'identite',
        'messagerie',
        'courriel',
        'appels',
        'notifications',
        'sms',
        'proxy-sortie',
        'bridge',
      ]),
    );
    expect(new Set(codes).size).toBe(codes.length);
    expect(essaisRequis(CATALOGUE_SERVICES.find((s) => s.code === 'messagerie') as never)).toEqual([
      'SVC-06',
      'TST-46',
    ]);
    const vue = await listerServices(base.pool, ctx.region);
    expect(vue).toHaveLength(codes.length);
    expect(vue.every((v) => v.etat === 'NON_ENREGISTRE')).toBe(true);
  });

  it('SVC-12 : classe Argent au minimum, sauvegarde quotidienne et limites déclarées — sinon refus', async () => {
    const refus = async (o: Parameters<typeof creerApplicationEssai>[1], code: string) => {
      const a = await creerApplicationEssai(base.proprietaire, o);
      await expect(enregistrer('annuaire', a)).rejects.toMatchObject({ code, statut: 422 });
    };
    await refus({ classe: 'bronze' }, 'SERVICE_CLASS_TOO_LOW');
    await refus({ sauvegarde: null }, 'SERVICE_BACKUP_MISSING');
    await refus({ limites: false }, 'SERVICE_QUOTAS_MISSING');
    await expect(
      tx((c) =>
        enregistrerService(c, X, ctx, {
          code: 'inconnu',
          region: ctx.region,
          applicationId: '0190a0b0-0000-7000-8000-0000000000ff',
        }),
      ),
    ).rejects.toMatchObject({ code: 'SERVICE_UNKNOWN', statut: 404 });
    const ok = await creerApplicationEssai(base.proprietaire, { classe: 'or', sauvegarde: 'hourly' });
    expect(await enregistrer('annuaire', ok)).toMatchObject({
      code: 'annuaire',
      etat: 'INACTIF',
      applicationId: ok.id,
    });
    // Idempotent pour le même couple ; une autre application sur le même service, ou l'inverse, est refusée.
    expect(await enregistrer('annuaire', ok)).toMatchObject({ etat: 'INACTIF' });
    const autre = await creerApplicationEssai(base.proprietaire, {});
    await expect(enregistrer('annuaire', autre)).rejects.toMatchObject({
      code: 'SERVICE_ALREADY_REGISTERED',
      statut: 409,
    });
    await expect(enregistrer('messagerie', ok)).rejects.toMatchObject({ code: 'SERVICE_ALREADY_REGISTERED' });
  });

  it('SVC-12 : une application fermée ne porte pas de service ; une région n’enregistre que ses propres services', async () => {
    const fermee = await creerApplicationEssai(base.proprietaire, { etat: 'SUPPRIMEE' });
    await expect(enregistrer('sms', fermee)).rejects.toMatchObject({ code: 'APPLICATION_NOT_FOUND' });
    const a = await creerApplicationEssai(base.proprietaire, {});
    const etrangere = 'region-etrangere';
    await expect(
      tx((c) => enregistrerService(c, X, ctx, { code: 'sms', region: etrangere, applicationId: a.id })),
    ).rejects.toMatchObject({ code: 'SERVICE_REGION_FOREIGN', statut: 422 });
    await expect(tx((c) => activerService(c, X, ctx, { code: 'sms', region: etrangere }))).rejects.toMatchObject({
      code: 'SERVICE_REGION_FOREIGN',
    });
    await expect(tx((c) => desactiverService(c, X, ctx, { code: 'sms', region: etrangere }))).rejects.toMatchObject({
      code: 'SERVICE_REGION_FOREIGN',
    });
    expect((await service('sms'))?.etat).toBe('NON_ENREGISTRE');
  });
});

describe('SVC-13 — activé après réussite des essais, désactivable sans effet sur les sites', () => {
  it('SVC-13 : sans essais réussis dans la région, l’activation est refusée ; la base le refuse aussi en SQL direct', async () => {
    const a = await creerApplicationEssai(base.proprietaire, {});
    await enregistrer('messagerie', a);
    await expect(activer('messagerie')).rejects.toMatchObject({ code: 'SERVICE_TESTS_REQUIRED', statut: 409 });
    await expect(
      base.proprietaire.query("UPDATE services_transverses SET etat = 'ACTIF' WHERE code = 'messagerie'"),
    ).rejects.toThrow('services_actif_apres_tests');
    expect((await service('messagerie'))?.etat).toBe('INACTIF');
    expect(appels).not.toContain(`activer:${a.id}`);
  });

  it('SVC-13 : des essais échoués, ou qui ne couvrent pas TST-46 et les exigences du service, n’activent rien', async () => {
    await expect(essais('messagerie', { couverts: ['SVC-06'] })).rejects.toMatchObject({
      code: 'SERVICE_TESTS_INCOMPLETE',
      statut: 422,
    });
    await expect(essais('messagerie', { couverts: ['TST-46'] })).rejects.toMatchObject({
      code: 'SERVICE_TESTS_INCOMPLETE',
    });
    await essais('messagerie', { resultat: 'ECHEC', couverts: [] });
    expect((await service('messagerie'))?.service?.resultatTests).toBe('ECHEC');
    await expect(activer('messagerie')).rejects.toMatchObject({ code: 'SERVICE_TESTS_REQUIRED' });
    await expect(
      tx((c) =>
        enregistrerEssais(c, X, ctx, {
          code: 'messagerie',
          region: ctx.region,
          rapport: {
            resultat: 'REUSSI',
            couverts: ['SVC-06', 'TST-46'],
            reference: 'r',
            empreinte: 'pas-une-empreinte',
          },
        }),
      ),
    ).rejects.toMatchObject({ statut: 400 });
  });

  it('SVC-13 : essais réussis dans la région → activation ; seule l’application du service est touchée', async () => {
    const a = await creerApplicationEssai(base.proprietaire, {});
    const site = await creerApplicationEssai(base.proprietaire, { classe: 'bronze' });
    await enregistrer('courriel', a);
    await essais('courriel');
    const avantSite = await base.proprietaire.query('SELECT version, etat FROM applications WHERE id = $1', [site.id]);
    const s = await activer('courriel');
    expect(s).toMatchObject({ etat: 'ACTIF', resultatTests: 'REUSSI', testsReference: 'rapport-courriel' });
    expect(s.testsCouverts).toEqual(['SVC-07', 'TST-46']);
    expect(appels).toContain(`activer:${a.id}`);
    expect(appels.filter((x) => x.includes(site.id))).toEqual([]);
    expect(
      (await base.proprietaire.query('SELECT version, etat FROM applications WHERE id = $1', [site.id])).rows,
    ).toEqual(avantSite.rows);
    expect((await activer('courriel')).etat).toBe('ACTIF');
  });

  it('SVC-13 : désactiver n’a d’autre effet que l’arrêt du service ; les autres services, leurs sorties et les sites restent intacts', async () => {
    const a1 = await creerApplicationEssai(base.proprietaire, { sorties: [HOTE] });
    const a2 = await creerApplicationEssai(base.proprietaire, { sorties: [{ host: 'hooks.exemple.test', port: 443 }] });
    const site = await creerApplicationEssai(base.proprietaire, { classe: 'bronze' });
    await enregistrer('appels', a1);
    await enregistrer('notifications', a2);
    for (const c of ['appels', 'notifications']) {
      await essais(c);
      await activer(c);
    }
    await tx((c) => synchroniserDemandes(c, X));
    for (const a of [a1, a2]) {
      const r = (
        await base.pool.query<{ id: string }>('SELECT id FROM regles_sortie WHERE application_id = $1', [a.id])
      ).rows[0];
      await tx((c) => deciderRegle(c, X, r?.id ?? '', 'approuver'));
    }
    const avant = await reglesEffectives(base.pool, new Date());
    const confB = rendreConfigurationProxy(avant.actives.filter((r) => r.applicationId === a2.id));
    const instantane = async () =>
      (
        await base.proprietaire.query<{ id: string; etat: string; version: number }>(
          'SELECT id, etat, version FROM applications WHERE id = ANY($1) ORDER BY id',
          [[a2.id, site.id]],
        )
      ).rows;
    const etatsAvant = await instantane();
    expect((await desactiver('appels')).etat).toBe('INACTIF');
    expect(appels).toContain(`desactiver:${a1.id}`);
    expect((await service('notifications'))?.etat).toBe('ACTIF');
    expect(appels).not.toContain(`desactiver:${a2.id}`);
    expect(await instantane()).toEqual(etatsAvant);
    // La sortie de l'autre service est inchangée, à l'octet près.
    const apres = await reglesEffectives(base.pool, new Date());
    expect(rendreConfigurationProxy(apres.actives.filter((r) => r.applicationId === a2.id))).toBe(confB);
    expect((await desactiver('appels')).etat).toBe('INACTIF');
    // Une fois désactivé, il se réactive sans nouvel essai tant que le dernier résultat est réussi (même rapport conservé).
    expect((await activer('appels')).etat).toBe('ACTIF');
  });

  it('SVC-13 : le moteur d’applications est la seule voie d’arrêt — par défaut, une tâche « application.agir » est créée pour la seule application du service', async () => {
    const a = await creerApplicationEssai(base.proprietaire, {});
    const site = await creerApplicationEssai(base.proprietaire, { classe: 'bronze' });
    await enregistrer('sms', a);
    await essais('sms');
    const parDefaut: ContexteServices = { region: ctx.region };
    await activer('sms', parDefaut);
    await desactiver('sms', parDefaut);
    const t = await base.proprietaire.query<{ ressource_id: string; parametres: { action: string } }>(
      "SELECT ressource_id, parametres FROM taches WHERE type = 'application.agir' AND ressource_id = ANY($1) ORDER BY ressource_id",
      [[a.id, site.id]],
    );
    expect(t.rows.map((r) => [r.ressource_id, r.parametres.action])).toEqual([[a.id, 'desactiver']]);
  });
});

describe('D33, E-36 — Bridge : désactivé par défaut, refusé tant que le MOA n’a pas fourni ses modalités', () => {
  it('D33 : les modalités manquantes sont toutes nommées ; incomplètes ou mal formées, elles restent refusées', () => {
    expect(modalitesBridgeManquantes(undefined)).toEqual([
      'domaineRelais',
      'machineRelais',
      'relaisMedia',
      'adrComposants',
    ]);
    expect(
      modalitesBridgeManquantes({
        domaineRelais: 'relais.exemple.test',
        machineRelais: ' ',
        relaisMedia: 'm1',
        adrComposants: ['ADR-55', 'ADR-56'],
      }),
    ).toEqual(['machineRelais', 'adrComposants']);
    expect(
      modalitesBridgeManquantes({
        domaineRelais: 'relais.exemple.test',
        machineRelais: 'm',
        relaisMedia: 'r',
        adrComposants: ['ADR-55', 'ADR-56', 'ADR-57'],
      }),
    ).toEqual([]);
  });

  it('D33 : le Bridge s’enregistre INACTIF, mais son activation est refusée (409 BRIDGE_MODALITIES_MISSING) même avec des essais réussis', async () => {
    const a = await creerApplicationEssai(base.proprietaire, {});
    expect(await enregistrer('bridge', a)).toMatchObject({ etat: 'INACTIF' });
    await essais('bridge');
    await expect(activer('bridge')).rejects.toMatchObject({ code: 'BRIDGE_MODALITIES_MISSING', statut: 409 });
    expect((await service('bridge'))?.etat).toBe('INACTIF');
    expect(appels).not.toContain(`activer:${a.id}`);
  });

  it('D33 : même avec des modalités complètes, le verrou reste — seule une migration décidée par le MOA le lève ; la base refuse aussi', async () => {
    const complet: ContexteServices = {
      ...ctx,
      modalitesBridge: {
        domaineRelais: 'relais.exemple.test',
        machineRelais: 'machine-moa-1',
        relaisMedia: 'relais-media-1',
        adrComposants: ['ADR-55', 'ADR-56', 'ADR-57'],
      },
    };
    await expect(activer('bridge', complet)).rejects.toMatchObject({ code: 'BRIDGE_LOCKED', statut: 409 });
    await expect(
      base.proprietaire.query(
        "UPDATE services_transverses SET etat = 'ACTIF', active_par = 'x', active_le = now() WHERE code = 'bridge'",
      ),
    ).rejects.toThrow('services_bridge_ferme');
    expect(await service('bridge')).toMatchObject({ etat: 'INACTIF' });
  });

  it('D33 : aucun relais n’existe dans cette livraison — le descripteur du Bridge est désactivé, sans domaine, sans machine, sans sortie', async () => {
    const { readFileSync } = await import('node:fs');
    const { parse } = await import('yaml');
    const d = parse(readFileSync(new URL('../../infra/services/bridge.service.yaml', import.meta.url), 'utf8')) as {
      code: string;
      etat: string;
      modalites: Record<string, unknown>;
      sorties: unknown[];
    };
    expect(d).toMatchObject({ code: 'bridge', etat: 'desactive', sorties: [] });
    expect(Object.values(d.modalites).every((v) => v === null)).toBe(true);
  });

  it('SVC-12 : ErreurMetier porte les codes stables', () => {
    expect(new ErreurMetier('SERVICE_UNKNOWN', 404, 'x').code).toBe('SERVICE_UNKNOWN');
  });
});
