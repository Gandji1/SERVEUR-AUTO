/**
 * T3-03 (câblage h4) — routes HTTP des sauvegardes sur le serveur NestJS réel (PostgreSQL et Valkey réels) :
 * lister, restaurer, télécharger CHIFFRÉ, demander la suppression selon la rétention (BAK-02, BAK-04), gardées par
 * les droits `sauvegarde.restaurer` et `sauvegarde.telecharger` de la table (ADM-01) et cloisonnées par
 * organisation. Dépôt du site de sauvegarde en mémoire (le dépôt réel est Garage) ; chiffrement par le binaire
 * `age` réel, clés d'essai générées à la volée.
 */
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ChiffreurAge } from '../../apps/api/src/domaine/sauvegardes-chiffrement.js';
import { sauvegarder, type MoteurSauvegardes } from '../../apps/api/src/domaine/sauvegardes.js';
import { ouvrirSession } from '../../apps/api/src/domaine/sessions.js';
import { transaction } from '../../apps/api/src/donnees/base.js';
import { enregistrerEvenement } from '../../apps/api/src/donnees/evenements.js';
import { banc, requete, type Banc, type Locataire } from './api-base.js';
import { creerApplication } from './application-essai.js';
import { provisionnerCompte } from './comptes-plateforme.js';
import { executerExercice, sauvegardeValidee } from '../../apps/api/src/domaine/sauvegardes-exercices.js';
import type { SourceVerifiable } from '../../apps/api/src/domaine/sauvegardes-restauration.js';
import { DepotMemoire, genererCles, octets, SourceMemoire, SourcesMemoire } from './sauvegardes-banc.js';

const cles = genererCles();
const depot = new DepotMemoire();
const sources = new SourcesMemoire();
let horloge = new Date();
let b: Banc;
let moteur: MoteurSauvegardes;
const ORIGINE = 'https://admin.souverain.invalid';

const TEXTE = 'contenu-secret-de-la-base-A';
interface Jeu {
  readonly l: Locataire;
  readonly app: { id: string; technique: string };
  readonly source: SourceMemoire;
}
async function jeu(): Promise<Jeu> {
  const l = await b.locataire();
  const app = await creerApplication(b, l);
  const source = new SourceMemoire(new Map([['base_a', octets(TEXTE)]]));
  sources.parSujet.set(`application:${app.id}`, source);
  return { l, app, source };
}
const sauvegarderManuelle = (j: Jeu): Promise<string> =>
  sauvegarder(moteur, `application:${j.app.id}`, { declencheur: 'manuelle', auteur: 'essai:http' }).then((r) => r.id);
const base = (j: Jeu): string => `/api/v1/applications/${j.app.id}/backups`;
const audits = async (action: string): Promise<{ ressource: string; auteur: string }[]> =>
  (
    await b.proprietaire.query<{ ressource: string; auteur: string }>(
      'SELECT ressource, auteur FROM journal_audit WHERE action = $1 ORDER BY date',
      [action],
    )
  ).rows;

beforeAll(async () => {
  b = await banc({
    config: {
      connexion: { issuer: `${ORIGINE}/realms/p`, client: 'panneau', redirection: `${ORIGINE}/r`, origine: ORIGINE },
    },
  });
  moteur = {
    pool: b.pool,
    depot,
    chiffreur: new ChiffreurAge(),
    destinataire: cles.destinataire,
    identite: () => Promise.resolve(cles.identite),
    sources,
    maintenant: () => horloge,
  };
  (b.config as { sauvegardes?: MoteurSauvegardes }).sauvegardes = moteur;
}, 180_000);
afterAll(async () => b.fermer(), 60_000);

describe('BAK-02, ADM-01 — lister : une organisation ne voit que ses sauvegardes', () => {
  it('BAK-02 : le propriétaire liste les sauvegardes de son application (éléments, rétention) ; une autre organisation ne la voit pas', async () => {
    const a = await jeu();
    const z = await jeu();
    const id = await sauvegarderManuelle(a);
    await sauvegarderManuelle(z);
    const r = await requete(b.serveur, 'GET', base(a), { jeton: a.l.jeton });
    expect(r.statut, JSON.stringify(r.corps)).toBe(200);
    const items = r.corps['elements'] as {
      id: string;
      etat: string;
      elements: { nom: string }[];
      retentionJusquA: string;
    }[];
    expect(items.map((i) => i.id)).toEqual([id]);
    expect(items[0]).toMatchObject({ etat: 'REUSSIE', elements: [{ nom: 'base_a' }] });
    expect(items[0]?.retentionJusquA).toMatch(/^\d{4}-/);
    // ADM-01 : l'application d'une autre organisation est introuvable, pas interdite (aucune fuite d'existence).
    const croise = await requete(b.serveur, 'GET', base(z), { jeton: a.l.jeton });
    expect(croise).toMatchObject({ statut: 404, corps: { code: 'APPLICATION_NOT_FOUND' } });
    expect(JSON.stringify(croise.corps)).not.toContain(z.app.id.slice(0, 8) + 'zz');
  });

  it('BAK-06 : une sauvegarde jamais restaurée n’est pas déclarée valide (validee=false) ; elle l’est après un exercice réussi', async () => {
    const a = await jeu();
    const id = await sauvegarderManuelle(a);
    const lire = async (): Promise<boolean | undefined> =>
      ((await requete(b.serveur, 'GET', base(a), { jeton: a.l.jeton })).corps['elements'] as { validee: boolean }[])[0]
        ?.validee;
    expect(await lire()).toBe(false);
    const v: SourceVerifiable = {
      lister: () => a.source.lister(),
      exporter: (e) => a.source.exporter(e),
      restaurer: (e, o, c) => a.source.restaurer(e, o, c),
      verifier: (e) => Promise.resolve({ element: e.nom, conforme: true, detail: 'identique' }),
    };
    const r = await executerExercice(
      { ...moteur, verifiables: { pour: () => Promise.resolve(v) } },
      { type: 'echantillon_hebdomadaire', periode: '2026-W01', sujet: `application:${a.app.id}`, sauvegardeId: id },
    );
    expect(r.etat).toBe('REUSSI');
    expect(await lire()).toBe(true);
    expect(await sauvegardeValidee(moteur, id)).toBe(true);
  });

  it('ADM-01 : sans la portée sauvegardes:restaurer, lister, restaurer et supprimer sont refusés (403)', async () => {
    const a = await jeu();
    const id = await sauvegarderManuelle(a);
    const sans = await b.jetonDe(a.l, ['applications:lire', 'sauvegardes:telecharger']);
    for (const [m, url, corps] of [
      ['GET', base(a), undefined],
      ['POST', `${base(a)}/${id}/actions/restaurer`, { cible: { lieu: 'origine' } }],
      ['POST', `${base(a)}/${id}/actions/supprimer`, {}],
    ] as const)
      expect(
        await requete(b.serveur, m, url, { jeton: sans, ...(corps !== undefined ? { corps } : {}) }),
        url,
      ).toMatchObject({
        statut: 403,
        corps: { code: 'SCOPE_INSUFFICIENT' },
      });
  });

  it('ADM-01 : sans la portée sauvegardes:telecharger, le téléchargement est refusé (403)', async () => {
    const a = await jeu();
    const id = await sauvegarderManuelle(a);
    const sans = await b.jetonDe(a.l, ['sauvegardes:restaurer']);
    expect(await requete(b.serveur, 'GET', `${base(a)}/${id}/elements/base_a/download`, { jeton: sans })).toMatchObject(
      { statut: 403, corps: { code: 'SCOPE_INSUFFICIENT' } },
    );
  });

  it('ADM-01 : un développeur n’obtient aucune des deux portées (le jeton ne vaut jamais plus que le rôle de son créateur)', async () => {
    const a = await jeu();
    const ident = `dev-${randomBytes(4).toString('hex')}`;
    const dev = await transaction(b.pool, async (c) => {
      const u = await c.query<{ id: string }>(
        "INSERT INTO utilisateurs (sujet_oidc, realm) VALUES ($1, 'locataires') RETURNING id",
        [ident],
      );
      const id = u.rows[0]?.id ?? '';
      await enregistrerEvenement(c, {
        agregatType: 'utilisateur',
        agregatId: id,
        version: 1,
        type: 'utilisateur.cree',
        donnees: {},
        correlation: 'essai',
      });
      await c.query(
        "INSERT INTO appartenances (utilisateur_id, organisation_id, role) VALUES ($1, $2, 'developpeur')",
        [id, a.l.organisationId],
      );
      return id;
    });
    for (const p of ['sauvegardes:restaurer', 'sauvegardes:telecharger'] as const)
      await expect(b.jetonDe({ ...a.l, utilisateurId: dev }, [p])).rejects.toMatchObject({
        code: 'SCOPE_INSUFFICIENT',
        statut: 403,
      });
  });
});

describe('BAK-02 — restaurer', () => {
  it('BAK-02 : restauration d’UN élément vers un espace isolé, auditée ; la même clé d’idempotence ne restaure pas deux fois', async () => {
    const a = await jeu();
    const id = await sauvegarderManuelle(a);
    const cle = crypto.randomUUID();
    const url = `${base(a)}/${id}/actions/restaurer`;
    const corps = { elements: ['base_a'], cible: { lieu: 'isole', espace: 'essai1' } };
    const r = await requete(b.serveur, 'POST', url, { jeton: a.l.jeton, corps, cle });
    expect(r.statut, JSON.stringify(r.corps)).toBe(200);
    expect(r.corps).toEqual({ restaures: ['base_a'] });
    expect(a.source.restaurations).toHaveLength(1);
    expect(a.source.restaurations[0]).toMatchObject({ nom: 'base_a', cible: { lieu: 'isole', espace: 'essai1' } });
    expect(new TextDecoder().decode(a.source.restaurations[0]?.octets)).toBe(TEXTE);
    expect((await audits('sauvegarde.restaurer')).map((x) => x.ressource)).toContain(`sauvegarde/${id}`);
    const rejeu = await requete(b.serveur, 'POST', url, { jeton: a.l.jeton, corps, cle });
    expect(rejeu.statut).toBe(200);
    expect(a.source.restaurations).toHaveLength(1);
  });

  it('ADM-01 : un locataire ne restaure pas la sauvegarde d’un autre — 404, aucune restauration, aucun audit', async () => {
    const a = await jeu();
    const z = await jeu();
    const idA = await sauvegarderManuelle(a);
    const avant = (await audits('sauvegarde.restaurer')).length;
    const corps = { cible: { lieu: 'origine' } };
    // Par l'application de A.
    expect(
      await requete(b.serveur, 'POST', `${base(a)}/${idA}/actions/restaurer`, { jeton: z.l.jeton, corps }),
    ).toMatchObject({ statut: 404, corps: { code: 'APPLICATION_NOT_FOUND' } });
    // Par SA propre application, avec l'identifiant de la sauvegarde de A.
    expect(
      await requete(b.serveur, 'POST', `${base(z)}/${idA}/actions/restaurer`, { jeton: z.l.jeton, corps }),
    ).toMatchObject({ statut: 404, corps: { code: 'BACKUP_NOT_FOUND' } });
    expect(a.source.restaurations).toHaveLength(0);
    expect(z.source.restaurations).toHaveLength(0);
    expect((await audits('sauvegarde.restaurer')).length).toBe(avant);
  });

  it('BAK-02 : la cible est obligatoire (jamais d’écrasement implicite de l’origine) ; un élément inconnu est refusé', async () => {
    const a = await jeu();
    const id = await sauvegarderManuelle(a);
    const url = `${base(a)}/${id}/actions/restaurer`;
    expect((await requete(b.serveur, 'POST', url, { jeton: a.l.jeton, corps: {} })).statut).toBe(400);
    expect(
      await requete(b.serveur, 'POST', url, {
        jeton: a.l.jeton,
        corps: { cible: { lieu: 'origine' }, elements: ['inconnu'] },
      }),
    ).toMatchObject({ statut: 404, corps: { code: 'BACKUP_ELEMENT_NOT_FOUND' } });
    expect(a.source.restaurations).toHaveLength(0);
  });

  it('BAK-04 : sans identité de restauration fournie par le site de sauvegarde, la restauration est refusée (503), sans effet', async () => {
    const a = await jeu();
    const id = await sauvegarderManuelle(a);
    (b.config as { sauvegardes?: MoteurSauvegardes }).sauvegardes = { ...moteur, identite: undefined };
    try {
      expect(
        await requete(b.serveur, 'POST', `${base(a)}/${id}/actions/restaurer`, {
          jeton: a.l.jeton,
          corps: { cible: { lieu: 'origine' } },
        }),
      ).toMatchObject({ statut: 503, corps: { code: 'RESTORE_KEY_UNAVAILABLE' } });
    } finally {
      (b.config as { sauvegardes?: MoteurSauvegardes }).sauvegardes = moteur;
    }
    expect(a.source.restaurations).toHaveLength(0);
  });
});

describe('BAK-03 — restaurer l’application complète par la route de restauration', () => {
  const verifiable = (s: SourceMemoire, conforme = true): SourceVerifiable => ({
    lister: () => s.lister(),
    exporter: (e) => s.exporter(e),
    restaurer: (e, o, c) => s.restaurer(e, o, c),
    verifier: (e) => Promise.resolve({ element: e.nom, conforme, detail: conforme ? 'identique' : 'écart' }),
  });
  const complet = (a: Jeu, id: string): string => `${base(a)}/${id}/actions/restaurer`;

  it('BAK-03 : « application: true » restaure tous les éléments, contrôle chacun, rend le rapport et audite', async () => {
    const a = await jeu();
    sources.parSujet.set(`application:${a.app.id}`, verifiable(a.source));
    const id = await sauvegarderManuelle(a);
    const r = await requete(b.serveur, 'POST', complet(a, id), {
      jeton: a.l.jeton,
      corps: { application: true, cible: { lieu: 'isole', espace: 'app1' } },
    });
    expect(r.statut, JSON.stringify(r.corps)).toBe(200);
    expect(r.corps).toMatchObject({
      restaures: ['base_a'],
      conforme: true,
      verifications: [{ element: 'base_a', conforme: true }],
    });
    expect(a.source.restaurations).toHaveLength(1);
    expect((await audits('sauvegarde.restaurer_application')).map((x) => x.ressource)).toContain(`sauvegarde/${id}`);
  });

  it('BAK-03 : un contrôle en écart rend conforme=false (jamais un succès affirmé)', async () => {
    const a = await jeu();
    sources.parSujet.set(`application:${a.app.id}`, verifiable(a.source, false));
    const id = await sauvegarderManuelle(a);
    const r = await requete(b.serveur, 'POST', complet(a, id), {
      jeton: a.l.jeton,
      corps: { application: true, cible: { lieu: 'isole', espace: 'app2' } },
    });
    expect(r.corps).toMatchObject({ conforme: false, verifications: [{ conforme: false }] });
  });

  it('ADM-01 BAK-03 : un locataire ne restaure pas l’application d’un autre — 404, aucune restauration, aucun audit', async () => {
    const a = await jeu();
    const z = await jeu();
    sources.parSujet.set(`application:${a.app.id}`, verifiable(a.source));
    sources.parSujet.set(`application:${z.app.id}`, verifiable(z.source));
    const idA = await sauvegarderManuelle(a);
    const avant = (await audits('sauvegarde.restaurer_application')).length;
    const corps = { application: true, cible: { lieu: 'isole', espace: 'app3' } };
    expect(await requete(b.serveur, 'POST', complet(a, idA), { jeton: z.l.jeton, corps })).toMatchObject({
      statut: 404,
      corps: { code: 'APPLICATION_NOT_FOUND' },
    });
    expect(await requete(b.serveur, 'POST', complet(z, idA), { jeton: z.l.jeton, corps })).toMatchObject({
      statut: 404,
      corps: { code: 'BACKUP_NOT_FOUND' },
    });
    expect(a.source.restaurations).toHaveLength(0);
    expect(z.source.restaurations).toHaveLength(0);
    expect((await audits('sauvegarde.restaurer_application')).length).toBe(avant);
  });

  it('ADM-01 BAK-03 : sans la portée sauvegardes:restaurer, la restauration d’application est refusée (403)', async () => {
    const a = await jeu();
    sources.parSujet.set(`application:${a.app.id}`, verifiable(a.source));
    const id = await sauvegarderManuelle(a);
    const sans = await b.jetonDe(a.l, ['applications:lire', 'sauvegardes:telecharger']);
    expect(
      await requete(b.serveur, 'POST', complet(a, id), {
        jeton: sans,
        corps: { application: true, cible: { lieu: 'origine' } },
      }),
    ).toMatchObject({ statut: 403, corps: { code: 'SCOPE_INSUFFICIENT' } });
    expect(a.source.restaurations).toHaveLength(0);
  });

  it('BAK-03 : « application » et « elements » s’excluent (422) ; une source non contrôlable est refusée (422), sans effet', async () => {
    const a = await jeu(); // source en mémoire sans contrôle
    const id = await sauvegarderManuelle(a);
    expect(
      await requete(b.serveur, 'POST', complet(a, id), {
        jeton: a.l.jeton,
        corps: { application: true, elements: ['base_a'], cible: { lieu: 'origine' } },
      }),
    ).toMatchObject({ statut: 422 });
    expect(
      await requete(b.serveur, 'POST', complet(a, id), {
        jeton: a.l.jeton,
        corps: { application: true, cible: { lieu: 'isole', espace: 'app4' } },
      }),
    ).toMatchObject({ statut: 422, corps: { code: 'BACKUP_SOURCE_NOT_VERIFIABLE' } });
    expect(a.source.restaurations).toHaveLength(0);
  });
});

describe('BAK-04, BAK-02 — télécharger CHIFFRÉ', () => {
  it('BAK-04 : l’objet remis est le chiffré du dépôt (jamais le clair), avec sa somme ; l’accès est audité', async () => {
    const a = await jeu();
    const id = await sauvegarderManuelle(a);
    const r = await b.serveur.app
      .getHttpAdapter()
      .getInstance()
      .inject({
        method: 'GET',
        url: `${base(a)}/${id}/elements/base_a/download`,
        headers: { authorization: `Bearer ${a.l.jeton}` },
      });
    expect(r.statusCode).toBe(200);
    expect(r.headers['content-type']).toBe('application/octet-stream');
    expect(r.headers['content-disposition']).toMatch(/^attachment; filename="base_a\.age"/);
    const ligne = await b.proprietaire.query<{ cle_depot: string; sha256_chiffre: string }>(
      'SELECT cle_depot, sha256_chiffre FROM elements_sauvegarde WHERE sauvegarde_id = $1',
      [id],
    );
    const stocke = depot.objets.get(ligne.rows[0]?.cle_depot ?? '');
    expect(stocke).toBeDefined();
    expect(Buffer.compare(r.rawPayload, Buffer.from(stocke ?? new Uint8Array()))).toBe(0);
    expect(r.rawPayload.toString('latin1')).not.toContain(TEXTE);
    expect(r.headers['x-content-sha256']).toBe(ligne.rows[0]?.sha256_chiffre);
    expect((await audits('sauvegarde.telecharger')).map((x) => x.ressource)).toContain(`sauvegarde/${id}`);
  });

  it('ADM-01 : un locataire ne télécharge pas la sauvegarde d’un autre — 404, rien n’est remis ni audité', async () => {
    const a = await jeu();
    const z = await jeu();
    const idA = await sauvegarderManuelle(a);
    const avant = (await audits('sauvegarde.telecharger')).length;
    for (const url of [`${base(a)}/${idA}/elements/base_a/download`, `${base(z)}/${idA}/elements/base_a/download`]) {
      const r = await requete(b.serveur, 'GET', url, { jeton: z.l.jeton });
      expect([r.statut, r.corps['code']], url).toEqual([404, expect.stringMatching(/NOT_FOUND$/) as unknown]);
    }
    expect((await audits('sauvegarde.telecharger')).length).toBe(avant);
  });

  it('BAK-04 : un objet altéré dans le dépôt n’est pas remis (422 BACKUP_CORRUPTED)', async () => {
    const a = await jeu();
    const id = await sauvegarderManuelle(a);
    const l = await b.proprietaire.query<{ cle_depot: string }>(
      'SELECT cle_depot FROM elements_sauvegarde WHERE sauvegarde_id = $1',
      [id],
    );
    depot.objets.set(l.rows[0]?.cle_depot ?? '', octets('altere'));
    expect(
      await requete(b.serveur, 'GET', `${base(a)}/${id}/elements/base_a/download`, { jeton: a.l.jeton }),
    ).toMatchObject({ statut: 422, corps: { code: 'BACKUP_CORRUPTED' } });
  });
});

describe('BAK-02 — demander la suppression selon la rétention', () => {
  it('BAK-02 : refusée avant l’échéance (409 RETENTION_ACTIVE) ; après l’échéance, refusée pour la dernière sauvegarde, acceptée pour une plus ancienne (purge demandée, rien de détruit)', async () => {
    const a = await jeu();
    const premiere = await sauvegarderManuelle(a);
    const url = (id: string): string => `${base(a)}/${id}/actions/supprimer`;
    expect(await requete(b.serveur, 'POST', url(premiere), { jeton: a.l.jeton, corps: {} })).toMatchObject({
      statut: 409,
      corps: { code: 'RETENTION_ACTIVE' },
    });
    const avant = horloge;
    try {
      horloge = new Date(avant.getTime() + 100 * 86_400_000);
      expect(await requete(b.serveur, 'POST', url(premiere), { jeton: a.l.jeton, corps: {} })).toMatchObject({
        statut: 409,
        corps: { code: 'LAST_BACKUP' },
      });
      const seconde = await sauvegarderManuelle(a);
      const ok = await requete(b.serveur, 'POST', url(premiere), { jeton: a.l.jeton, corps: {} });
      expect(ok.statut, JSON.stringify(ok.corps)).toBe(200);
      expect(ok.corps).toMatchObject({ id: premiere, etat: 'EXPIREE' });
      const etat = await b.proprietaire.query<{ id: string; etat: string }>(
        'SELECT id, etat FROM sauvegardes WHERE id = ANY($1)',
        [[premiere, seconde]],
      );
      expect(Object.fromEntries(etat.rows.map((l) => [l.id, l.etat]))).toEqual({
        [premiere]: 'EXPIREE',
        [seconde]: 'REUSSIE',
      });
      // L'objet déposé n'est jamais détruit par la grappe (BAK-05) : la purge relève du site de sauvegarde.
      const objets = await b.proprietaire.query<{ cle_depot: string }>(
        'SELECT cle_depot FROM elements_sauvegarde WHERE sauvegarde_id = $1',
        [premiere],
      );
      expect(depot.objets.has(objets.rows[0]?.cle_depot ?? '')).toBe(true);
      expect((await audits('sauvegarde.supprimer')).map((x) => x.ressource)).toContain(`sauvegarde/${premiere}`);
    } finally {
      horloge = avant;
    }
  });

  it('ADM-01 : un locataire ne demande pas la suppression de la sauvegarde d’un autre (404, état inchangé)', async () => {
    const a = await jeu();
    const z = await jeu();
    const idA = await sauvegarderManuelle(a);
    expect(
      await requete(b.serveur, 'POST', `${base(z)}/${idA}/actions/supprimer`, { jeton: z.l.jeton, corps: {} }),
    ).toMatchObject({ statut: 404 });
    expect(
      (await b.proprietaire.query<{ etat: string }>('SELECT etat FROM sauvegardes WHERE id = $1', [idA])).rows[0]?.etat,
    ).toBe('REUSSIE');
  });
});

describe('BAK-01 — service non configuré : refus explicite, jamais de faux succès', () => {
  it('BAK-01 : sans service de sauvegarde, restaurer, télécharger et supprimer répondent 503 BACKUP_SERVICE_NOT_CONFIGURED', async () => {
    const a = await jeu();
    const id = await sauvegarderManuelle(a);
    (b.config as { sauvegardes?: MoteurSauvegardes | undefined }).sauvegardes = undefined;
    try {
      for (const [m, url, corps] of [
        ['POST', `${base(a)}/${id}/actions/restaurer`, { cible: { lieu: 'origine' } }],
        ['POST', `${base(a)}/${id}/actions/supprimer`, {}],
        ['GET', `${base(a)}/${id}/elements/base_a/download`, undefined],
        ['GET', base(a), undefined],
      ] as const)
        expect(
          await requete(b.serveur, m, url, { jeton: a.l.jeton, ...(corps !== undefined ? { corps } : {}) }),
          url,
        ).toMatchObject({ statut: 503, corps: { code: 'BACKUP_SERVICE_NOT_CONFIGURED' } });
    } finally {
      (b.config as { sauvegardes?: MoteurSauvegardes }).sauvegardes = moteur;
    }
    expect(a.source.restaurations).toHaveLength(0);
  });
});

describe('ADM-01 — comptes de la plateforme (session du panneau) : le droit de la table, rôle par rôle', () => {
  const temoin = async (roles: readonly string[]): Promise<string> => {
    const sujet = `pf-${randomBytes(5).toString('hex')}`;
    const id = await provisionnerCompte(b.pool, sujet, roles);
    return ouvrirSession(b.pool, id, sujet, '127.0.0.1', undefined, new Date());
  };
  const avec = (t: string): { entetes: Record<string, string> } => ({
    entetes: { cookie: `__Host-souverain-session=${t}`, origin: ORIGINE },
  });

  it('ADM-01 : un super-administrateur liste, télécharge et restaure la sauvegarde de n’importe quelle organisation', async () => {
    const a = await jeu();
    const id = await sauvegarderManuelle(a);
    const sa = avec(await temoin(['super_administrateur']));
    const l = await requete(b.serveur, 'GET', base(a), sa);
    expect(l.statut, JSON.stringify(l.corps)).toBe(200);
    expect((l.corps['elements'] as { id: string }[]).map((i) => i.id)).toEqual([id]);
    expect((await requete(b.serveur, 'GET', `${base(a)}/${id}/elements/base_a/download`, sa)).statut).toBe(200);
    const r = await requete(b.serveur, 'POST', `${base(a)}/${id}/actions/restaurer`, {
      ...sa,
      corps: { cible: { lieu: 'isole', espace: 'pf1' } },
    });
    expect(r.statut, JSON.stringify(r.corps)).toBe(200);
    expect(a.source.restaurations).toHaveLength(1);
    const aud = (await audits('sauvegarde.restaurer')).filter((x) => x.ressource === `sauvegarde/${id}`);
    expect(aud.at(-1)?.auteur).toMatch(/^oidc:pf-/);
  });

  it('ADM-01 : un opérateur restaure mais ne télécharge pas sans approbation distincte (403 APPROVAL_REQUIRED) ; un support et un auditeur sont refusés (403 FORBIDDEN)', async () => {
    const a = await jeu();
    const id = await sauvegarderManuelle(a);
    const op = avec(await temoin(['operateur']));
    expect((await requete(b.serveur, 'GET', base(a), op)).statut).toBe(200);
    expect(await requete(b.serveur, 'GET', `${base(a)}/${id}/elements/base_a/download`, op)).toMatchObject({
      statut: 403,
      corps: { code: 'APPROVAL_REQUIRED' },
    });
    for (const role of ['support', 'auditeur']) {
      const s = avec(await temoin([role]));
      for (const url of [base(a), `${base(a)}/${id}/elements/base_a/download`])
        expect(await requete(b.serveur, 'GET', url, s), `${role} ${url}`).toMatchObject({
          statut: 403,
          corps: { code: 'FORBIDDEN' },
        });
      expect(
        await requete(b.serveur, 'POST', `${base(a)}/${id}/actions/restaurer`, {
          ...s,
          corps: { cible: { lieu: 'origine' } },
        }),
      ).toMatchObject({ statut: 403, corps: { code: 'FORBIDDEN' } });
    }
    expect(a.source.restaurations).toHaveLength(0);
  });

  const corpsPerte = (o: Record<string, unknown> = {}): Record<string, unknown> => ({
    site: 'paris',
    debut: '2026-09-03T08:00:00Z',
    fin: '2026-09-03T20:00:00Z',
    rtoSecondes: 86_400,
    preuve: 'preuves/exercice-paris-2026-s2.sig',
    reussi: true,
    ...o,
  });

  it('BAK-06 : l’exercice de perte de site est enregistré par la route (RTO et preuve fournis) ; hors RTO, échec ; sans RTO ni preuve, refusé', async () => {
    const sa = avec(await temoin(['super_administrateur']));
    const url = '/api/v1/exercices/perte-de-site';
    const ok = await requete(b.serveur, 'POST', url, { ...sa, corps: corpsPerte() });
    expect(ok, JSON.stringify(ok.corps)).toMatchObject({ statut: 200, corps: { etat: 'REUSSI' } });
    const ligne = await b.pool.query<{ resultat: { rto_secondes: number; preuve: string } }>(
      'SELECT resultat FROM exercices_restauration WHERE id = $1',
      [ok.corps['id']],
    );
    expect(ligne.rows[0]?.resultat).toMatchObject({
      rto_secondes: 86_400,
      preuve: 'preuves/exercice-paris-2026-s2.sig',
    });
    const trop = await requete(b.serveur, 'POST', url, {
      ...sa,
      corps: corpsPerte({ site: 'lyon', fin: '2026-09-05T20:00:00Z' }),
    });
    expect(trop.corps).toMatchObject({ etat: 'ECHEC' });
    // Un seul exercice non échoué par site et par semestre : le doublon est un conflit, pas une erreur interne.
    expect(await requete(b.serveur, 'POST', url, { ...sa, corps: corpsPerte() })).toMatchObject({
      statut: 409,
      corps: { code: 'EXERCICE_DEJA_ENREGISTRE' },
    });
    for (const retire of ['rtoSecondes', 'preuve']) {
      const corps = Object.fromEntries(Object.entries(corpsPerte()).filter(([k]) => k !== retire));
      expect((await requete(b.serveur, 'POST', url, { ...sa, corps })).statut, retire).toBe(400);
    }
    expect((await requete(b.serveur, 'POST', url, { ...sa, corps: corpsPerte({ rtoSecondes: 0 }) })).statut).toBe(400);
  });

  it('BAK-06 : un support et un auditeur n’enregistrent pas d’exercice de perte de site (403)', async () => {
    for (const role of ['support', 'auditeur']) {
      const s = avec(await temoin([role]));
      const r = await requete(b.serveur, 'POST', '/api/v1/exercices/perte-de-site', { ...s, corps: corpsPerte() });
      expect(r.statut, role).toBe(403);
    }
  });
});
