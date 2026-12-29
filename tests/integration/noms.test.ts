/**
 * T2-01 — registre des noms sur la VRAIE base : unicité garantie par la base (DNS-03), réservation atomique
 * sous concurrence réelle (DNS-06), fonctions du cycle de vie (DNS-04), durées paramétrables et transitions
 * journalisées (DNS-05), et instance unique en écriture dans la région mère (CLU-02).
 */
import { createHash, generateKeyPairSync, randomBytes, sign, type KeyObject } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MACHINES, NOMS_RESERVES_AMORCAGE } from '../../contracts/src/index.js';
import { transaction } from '../../apps/api/src/donnees/base.js';
import { enregistrerEvenement } from '../../apps/api/src/donnees/evenements.js';
import { creerTache, transitionner } from '../../apps/api/src/domaine/taches.js';
import {
  ajouterNomReserve,
  accepterTransfert,
  ajouterEnregistrement,
  attribuer,
  cloreRevue,
  demanderTransfert,
  transfererDOffice,
  TYPES_PLATEFORME,
  avancerEcheances,
  changerNom,
  disponible,
  refuserTransfert,
  renouveler,
  reserver,
  type Nom,
} from '../../apps/api/src/domaine/noms.js';
import { creerOrganisation, type Contexte } from '../../apps/api/src/domaine/organisations.js';
import { politiqueSortie } from '../../apps/api/src/http/sortie.js';
import { lireRegistre } from '../../apps/api/src/domaine/reconciliation-dns.js';

/** E-14 : plages publiques déclarées du MOA (exemple d'essai) ; plages internes de la grappe et de la gestion. */
const PLAGES = {
  publiquesMoa: ['41.79.0.0/16', '2c0f:f7a8::/32'],
  refus: politiqueSortie(['10.70.0.0/16', '10.42.0.0/16']),
};
import { baseDeTest } from './base.js';
import { clesDeConfiance } from '../../apps/api/src/domaine/configuration-signee.js';
import { chargerListeExtensions } from '../../apps/api/src/domaine/extensions.js';

let b: Awaited<ReturnType<typeof baseDeTest>>;
let pool: pg.Pool;
let extensionId = '';
let titulaireId = '';
const ctx = (): Contexte => ({ auteur: 'essai:registre', correlation: randomBytes(6).toString('hex') });
const etiquette = (): string => `n${randomBytes(5).toString('hex')}`;

beforeAll(async () => {
  b = await baseDeTest();
  pool = b.pool;
  // Une extension et un titulaire réels : le registre ne les invente pas (clés étrangères).
  extensionId = await transaction(pool, async (c) => {
    const ident = `essai-${randomBytes(4).toString('hex')}`;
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
      `x${randomBytes(4).toString('hex')}`,
      utilisateurId,
    ]);
    const id = e.rows[0]?.id ?? '';
    await enregistrerEvenement(c, {
      agregatType: 'extension',
      agregatId: id,
      version: 1,
      type: 'extension.creee',
      donnees: {},
      correlation: ident,
    });
    return id;
  });
  titulaireId = await transaction(pool, (c) =>
    creerOrganisation(c, ctx(), `o${randomBytes(5).toString('hex')}`, 'Org'),
  );
}, 180_000);
afterAll(async () => {
  await b.fermer();
});

describe('T2-01 — registre des noms', () => {
  it('DNS-03 : l’unicité d’un nom est garantie par la BASE, pas par le code appelant', async () => {
    const e = etiquette();
    await transaction(pool, (c) => reserver(c, ctx(), e, extensionId));
    // Insertion directe, sans passer par le domaine : la contrainte doit refuser.
    await expect(
      pool.query('INSERT INTO noms (etiquette, extension_id) VALUES ($1, $2)', [e, extensionId]),
    ).rejects.toMatchObject({ constraint: 'noms_unicite' });
  });

  it('DNS-06 : 1 000 réservations concurrentes du même nom — un seul gagnant, les autres en conflit', async () => {
    const e = etiquette();
    const tentatives = Array.from({ length: 1000 }, () =>
      transaction(pool, (c) => reserver(c, ctx(), e, extensionId)).then(
        (n) => ({ ok: true as const, n }),
        (err: unknown) => ({ ok: false as const, err }),
      ),
    );
    const r = await Promise.all(tentatives);
    const gagnants = r.filter((x) => x.ok);
    expect(gagnants, 'une réservation et une seule doit réussir').toHaveLength(1);
    // Les perdants reçoivent un conflit métier, jamais une erreur technique ni un succès silencieux.
    for (const x of r) {
      if (x.ok) continue;
      const err = x.err as { code?: string; statut?: number };
      expect([err.code, err.statut], JSON.stringify(err)).toEqual(['NAME_TAKEN', 409]);
    }
    const lignes = await pool.query('SELECT 1 FROM noms WHERE etiquette = $1 AND extension_id = $2', [e, extensionId]);
    expect(lignes.rowCount).toBe(1);
  }, 180_000);

  it('DNS-04 : disponibilité, réservation, attribution, renouvellement — et la génération change à l’attribution (E-15)', async () => {
    const e = etiquette();
    expect(await transaction(pool, (c) => disponible(c, e, extensionId))).toBe(true);
    const n = await transaction(pool, (c) => reserver(c, ctx(), e, extensionId));
    expect(n.etat).toBe('RESERVE');
    expect(n.generation).toBe(0);
    expect(await transaction(pool, (c) => disponible(c, e, extensionId))).toBe(false);
    const actif = await transaction(pool, (c) => attribuer(c, ctx(), n.id, titulaireId));
    expect(actif.etat).toBe('ACTIF');
    expect(actif.titulaire_id).toBe(titulaireId);
    expect(actif.generation, 'la génération doit changer à l’attribution (E-15)').toBe(1);
    // Échéance ramenée à 10 jours : le renouvellement la repousse d'une année entière (duree_active), pas d'un instant.
    await b.proprietaire.query("UPDATE noms SET echeance = now() + interval '10 days' WHERE id = $1", [n.id]);
    const renouvele = await transaction(pool, (c) => renouveler(c, ctx(), n.id));
    expect(renouvele.etat).toBe('ACTIF');
    const jours = ((renouvele.echeance?.getTime() ?? 0) - Date.now()) / 86_400_000;
    expect(jours, 'le renouvellement repousse l’échéance d’une année').toBeGreaterThan(364);
    expect(jours).toBeLessThan(367);
  });

  it('DNS-05 : les durées viennent des paramètres, et chaque transition est horodatée, attribuée et journalisée', async () => {
    // Les valeurs par défaut sont celles de la machine : la base ne diverge pas du contrat.
    const p = await pool.query<{ cle: string; valeur: string }>(
      "SELECT cle, valeur::text AS valeur FROM parametres_registre WHERE cle IN ('duree_reservation','duree_active')",
    );
    const valeurs = Object.fromEntries(p.rows.map((r) => [r.cle, r.valeur]));
    expect(MACHINES.nom.etats['RESERVE']?.['duree']).toBe('P3D');
    expect(valeurs['duree_reservation']).toContain('3 days');
    expect(MACHINES.nom.etats['ACTIF']?.['duree']).toBe('P1Y');
    expect(valeurs['duree_active']).toContain('1 year');

    // Une durée changée s'applique sans redéploiement : la réservation suivante la prend.
    await b.proprietaire.query(
      "UPDATE parametres_registre SET valeur = interval 'P1D' WHERE cle = 'duree_reservation'",
    );
    const n = await transaction(pool, (c) => reserver(c, ctx(), etiquette(), extensionId));
    const jours = ((n.echeance?.getTime() ?? 0) - Date.now()) / 86_400_000;
    expect(jours, 'la durée paramétrée n’est pas appliquée').toBeGreaterThan(0.5);
    expect(jours).toBeLessThan(1.5);
    await b.proprietaire.query(
      "UPDATE parametres_registre SET valeur = interval 'P3D' WHERE cle = 'duree_reservation'",
    );

    const journal = await pool.query<{ evenement: string; etat_avant: string; etat_apres: string; auteur: string }>(
      'SELECT evenement, etat_avant, etat_apres, auteur FROM journal_noms WHERE nom_id = $1 ORDER BY date',
      [n.id],
    );
    expect(journal.rows).toEqual([
      { evenement: 'reserver', etat_avant: 'DISPONIBLE', etat_apres: 'RESERVE', auteur: 'essai:registre' },
    ]);
  });

  it('DNS-04 et E-15 : un nom expiré traverse grâce, rétention et quarantaine avant de redevenir disponible', async () => {
    const e = etiquette();
    const n = await transaction(pool, (c) => reserver(c, ctx(), e, extensionId));
    await transaction(pool, (c) => attribuer(c, ctx(), n.id, titulaireId));
    const etats: string[] = [];
    for (const attendu of ['EXPIRATION_PROCHE', 'GRACE', 'RETENTION', 'QUARANTAINE', 'DISPONIBLE']) {
      // L'échéance est ramenée dans le passé : le réconciliateur fait avancer le nom d'un seul état par cycle.
      await b.proprietaire.query("UPDATE noms SET echeance = now() - interval '1 second' WHERE id = $1", [n.id]);
      await transaction(pool, (c) => avancerEcheances(c, ctx()));
      const r = await pool.query<{ etat: string }>('SELECT etat FROM noms WHERE id = $1', [n.id]);
      etats.push(r.rows[0]?.etat ?? '');
      expect(etats.at(-1), `attendu ${attendu}`).toBe(attendu);
    }
    // Aucune suppression : la ligne existe toujours, et le nom est de nouveau réservable.
    expect(await transaction(pool, (c) => disponible(c, e, extensionId))).toBe(true);
    const repris = await transaction(pool, (c) => reserver(c, ctx(), e, extensionId));
    expect(repris.id, 'le nom repris garde sa ligne et son histoire').toBe(n.id);
  });

  it('DNS-04 : une transition hors machine est refusée (409), sans toucher l’état', async () => {
    const n = await transaction(pool, (c) => reserver(c, ctx(), etiquette(), extensionId));
    await expect(transaction(pool, (c) => changerNom(c, ctx(), n.id, 'renouveler'))).rejects.toMatchObject({
      code: 'TRANSITION_FORBIDDEN',
      statut: 409,
    });
    const r = await pool.query<{ etat: string }>('SELECT etat FROM noms WHERE id = $1', [n.id]);
    expect(r.rows[0]?.etat).toBe('RESERVE');
  });

  it('CLU-02 : hors de la région d’écriture, la BASE refuse toute écriture du registre (copie en lecture)', async () => {
    const e = etiquette();
    const grappe = (await b.proprietaire.query<{ g: string }>("SELECT current_setting('cluster_name') AS g")).rows[0]
      ?.g;
    const ecrire = (): Promise<unknown> =>
      pool.query('INSERT INTO noms (etiquette, extension_id) VALUES ($1, $2)', [etiquette(), extensionId]);
    // L'application ne peut ni se déclarer dans la région mère, ni changer sa région, ni promouvoir.
    const c = await pool.connect();
    try {
      await expect(c.query("UPDATE grappes_region SET region = 'mere'")).rejects.toThrow('permission denied');
      await expect(c.query("UPDATE registre_region SET region_ecriture = 'x'")).rejects.toThrow('permission denied');
      await expect(c.query("SELECT promouvoir_region_ecriture('x', 'motif suffisant')")).rejects.toThrow(
        'permission denied',
      );
      await expect(c.query("SET cluster_name = 'autre'")).rejects.toThrow(/cannot be changed|ne peut pas/);
    } finally {
      c.release();
    }
    // Instance inscrite dans une région fille (copie régionale) : écriture refusée, lecture possible.
    await b.proprietaire.query("UPDATE grappes_region SET region = 'fille-1' WHERE grappe = $1", [grappe]);
    try {
      await expect(ecrire()).rejects.toMatchObject({ code: '25006' });
      // Les autres tables du registre sont protégées de même.
      await expect(
        pool.query("UPDATE quotas_registre SET valeur = 3 WHERE cle = 'sous_domaines'"),
      ).rejects.toMatchObject({
        code: '25006',
      });
      const lu = await pool.query<{ n: number }>('SELECT count(*)::int AS n FROM noms');
      expect(lu.rows[0]?.n).toBeGreaterThan(0);
      // Échec FERMÉ : une instance non inscrite n'écrit pas.
      await b.proprietaire.query('DELETE FROM grappes_region WHERE grappe = $1', [grappe]);
      await expect(ecrire()).rejects.toMatchObject({ code: '25006' });
    } finally {
      await b.proprietaire.query(
        "INSERT INTO grappes_region (grappe, region) VALUES ($1, 'mere') ON CONFLICT (grappe) DO UPDATE SET region = 'mere'",
        [grappe],
      );
    }
    // Promotion manuelle, motivée et journalisée : la région fille devient la région d'écriture, à deux
    // conditions (CLU-02) : région INSCRITE, et isolement de l'ancienne région CONSTATÉ avant.
    await b.proprietaire.query("UPDATE grappes_region SET region = 'fille-1' WHERE grappe = $1", [grappe]);
    const motif = 'région mère isolée, essai CLU-02';
    try {
      await expect(b.proprietaire.query("SELECT promouvoir_region_ecriture('fille-1', 'court')")).rejects.toThrow();
      // Sans isolement constaté de l'ancienne région : refus.
      await expect(
        b.proprietaire.query('SELECT promouvoir_region_ecriture($1, $2)', ['fille-1', motif]),
      ).rejects.toThrow(/isolement de la région mere non constaté/);
      // Région que personne n'a inscrite : refus, même isolement constaté.
      await b.proprietaire.query('SELECT constater_isolement_region($1)', [motif]);
      await expect(
        b.proprietaire.query('SELECT promouvoir_region_ecriture($1, $2)', ['inconnue', motif]),
      ).rejects.toThrow(/non inscrite/);
      await expect(
        b.proprietaire.query('SELECT promouvoir_region_ecriture($1, $2)', ['isolee', motif]),
      ).rejects.toThrow();
      await expect(pool.query('SELECT constater_isolement_region($1)', [motif])).rejects.toThrow('permission denied');
      await b.proprietaire.query('SELECT promouvoir_region_ecriture($1, $2)', ['fille-1', motif]);
      await expect(ecrire()).resolves.toBeDefined();
      const j = await pool.query<{ region_avant: string; region_apres: string }>(
        'SELECT region_avant, region_apres FROM journal_region ORDER BY id DESC LIMIT 1',
      );
      expect(j.rows[0]).toEqual({ region_avant: 'mere', region_apres: 'fille-1' });
      // L'isolement constaté ne vaut que pour UNE promotion : revenir à la mère en exige un nouveau.
      await b.proprietaire.query("INSERT INTO grappes_region (grappe, region) VALUES ('grappe-mere-essai', 'mere')");
      await expect(
        b.proprietaire.query("SELECT promouvoir_region_ecriture('mere', 'retour après essai CLU-02')"),
      ).rejects.toThrow(/isolement de la région fille-1 non constaté/);
    } finally {
      await b.proprietaire.query("DELETE FROM grappes_region WHERE grappe = 'grappe-mere-essai'");
      await b.proprietaire.query("SELECT constater_isolement_region('fille-1 isolée, fin de l''essai CLU-02')");
      await b.proprietaire.query("UPDATE grappes_region SET region = 'mere' WHERE grappe = $1", [grappe]);
      await b.proprietaire.query("SELECT promouvoir_region_ecriture('mere', 'retour après essai CLU-02')");
    }
    // Et dans la région mère, l'écriture passe.
    const n: Nom = await transaction(pool, (x) => reserver(x, ctx(), e, extensionId));
    expect(n.etat).toBe('RESERVE');
  });
});

const fqdnDe = async (nomId: string): Promise<string> =>
  (
    await pool.query<{ nom: string }>(
      "SELECT n.etiquette || '.' || x.nom AS nom FROM noms n JOIN extensions x ON x.id = n.extension_id WHERE n.id = $1",
      [nomId],
    )
  ).rows[0]?.nom ?? '';

describe('T2-01 — sous-domaines, enregistrements et transferts', () => {
  const actifPourTitulaire = async (titulaire = titulaireId): Promise<Nom> =>
    transaction(pool, async (c) => {
      const n = await reserver(c, ctx(), etiquette(), extensionId);
      return attribuer(c, ctx(), n.id, titulaire);
    });

  it('DNS-08 : types A, AAAA, CNAME, MX, TXT acceptés ; SOA et NS sont refusés, la plateforme les gère', async () => {
    const n = await actifPourTitulaire();
    const apex = await fqdnDe(n.id);
    const ajouts: [string, Record<string, unknown>][] = [
      ['A', { sousDomaine: 'a', type: 'A', valeur: '41.79.1.11' }],
      ['AAAA', { sousDomaine: 'b', type: 'AAAA', valeur: '2c0f:f7a8:70::1' }],
      ['CNAME', { sousDomaine: 'c', type: 'CNAME', valeur: apex }],
      ['MX', { sousDomaine: '', type: 'MX', valeur: 'courriel.exemple.bni', priorite: 10 }],
      ['TXT', { sousDomaine: '', type: 'TXT', valeur: 'v=spf1 -all' }],
    ];
    for (const [nomType, e] of ajouts) {
      const r = await transaction(pool, (c) =>
        ajouterEnregistrement(c, ctx(), titulaireId, { nomId: n.id, ...e } as never, PLAGES),
      );
      expect(r.type, nomType).toBe(nomType);
    }
    for (const type of TYPES_PLATEFORME) {
      await expect(
        transaction(pool, (c) =>
          ajouterEnregistrement(
            c,
            ctx(),
            titulaireId,
            { nomId: n.id, sousDomaine: 'z', type, valeur: 'x' } as never,
            PLAGES,
          ),
        ),
      ).rejects.toMatchObject({ code: 'RECORD_TYPE_RESERVED' });
    }
  });

  it('DNS-09 : adresse invalide, CNAME à l’apex, MX vers une adresse, durée de vie hors bornes — tous refusés', async () => {
    const n = await actifPourTitulaire();
    const refus: [string, Record<string, unknown>][] = [
      ['adresse A invalide', { sousDomaine: 'x1', type: 'A', valeur: '999.1.1.1' }],
      ['adresse AAAA invalide', { sousDomaine: 'x2', type: 'AAAA', valeur: 'pas-une-adresse' }],
      ['CNAME à l’apex', { sousDomaine: '', type: 'CNAME', valeur: 'ailleurs.exemple.bni' }],
      ['MX vers une adresse', { sousDomaine: 'x3', type: 'MX', valeur: '41.79.1.11', priorite: 10 }],
      ['MX sans priorité', { sousDomaine: 'x4', type: 'MX', valeur: 'courriel.exemple.bni' }],
      ['durée de vie trop courte', { sousDomaine: 'x5', type: 'A', valeur: '41.79.1.11', ttl: 10 }],
      ['durée de vie trop longue', { sousDomaine: 'x6', type: 'A', valeur: '41.79.1.11', ttl: 90_000 }],
    ];
    for (const [quoi, e] of refus) {
      await expect(
        transaction(pool, (c) => ajouterEnregistrement(c, ctx(), titulaireId, { nomId: n.id, ...e } as never, PLAGES)),
        quoi,
      ).rejects.toMatchObject({ code: 'RECORD_INVALID', statut: 422 });
    }
  });

  it('DNS-09 et E-14 : un A/AAAA vers une adresse interne, réservée ou hors des plages du MOA est refusé', async () => {
    const n = await actifPourTitulaire();
    const refus: [string, string, string][] = [
      ['grappe', 'A', '10.42.0.5'],
      ['gestion', 'A', '10.70.1.11'],
      ['boucle locale', 'A', '127.0.0.1'],
      ['métadonnées de nuage', 'A', '169.254.169.254'],
      ['privée', 'A', '192.168.1.1'],
      ['publique hors MOA', 'A', '8.8.8.8'],
      ['ULA', 'AAAA', 'fd70:5a1b:c3d4:70::1'],
      ['IPv4 projetée interne', 'AAAA', '::ffff:10.70.1.11'],
      ['IPv6 hors MOA', 'AAAA', '2001:4860:4860::8888'],
    ];
    for (const [quoi, type, valeur] of refus)
      await expect(
        transaction(pool, (c) =>
          ajouterEnregistrement(
            c,
            ctx(),
            titulaireId,
            { nomId: n.id, sousDomaine: 'e14', type: type as 'A', valeur },
            PLAGES,
          ),
        ),
        quoi,
      ).rejects.toMatchObject({ code: 'RECORD_INVALID', statut: 422 });
    const ok = await transaction(pool, (c) =>
      ajouterEnregistrement(
        c,
        ctx(),
        titulaireId,
        { nomId: n.id, sousDomaine: 'e14', type: 'A', valeur: '41.79.1.12' },
        PLAGES,
      ),
    );
    expect(ok.valeur).toBe('41.79.1.12');
  });

  it('DNS-09 : le CNAME est exclusif sur son sous-domaine, dans les deux sens', async () => {
    const n = await actifPourTitulaire();
    const cible = await fqdnDe(n.id);
    await transaction(pool, (c) =>
      ajouterEnregistrement(
        c,
        ctx(),
        titulaireId,
        {
          nomId: n.id,
          sousDomaine: 'w',
          type: 'CNAME',
          valeur: cible,
        },
        PLAGES,
      ),
    );
    await expect(
      transaction(pool, (c) =>
        ajouterEnregistrement(
          c,
          ctx(),
          titulaireId,
          {
            nomId: n.id,
            sousDomaine: 'w',
            type: 'A',
            valeur: '41.79.1.11',
          },
          PLAGES,
        ),
      ),
    ).rejects.toMatchObject({ code: 'RECORD_INVALID' });
    const m = await actifPourTitulaire();
    await transaction(pool, (c) =>
      ajouterEnregistrement(
        c,
        ctx(),
        titulaireId,
        { nomId: m.id, sousDomaine: 'w', type: 'A', valeur: '41.79.1.11' },
        PLAGES,
      ),
    );
    await expect(
      transaction(pool, (c) =>
        ajouterEnregistrement(
          c,
          ctx(),
          titulaireId,
          {
            nomId: m.id,
            sousDomaine: 'w',
            type: 'CNAME',
            valeur: cible,
          },
          PLAGES,
        ),
      ),
    ).rejects.toMatchObject({ code: 'RECORD_INVALID' });
  });

  it('DNS-09 : aucune boucle — un CNAME qui se désigne lui-même est refusé', async () => {
    const n = await actifPourTitulaire();
    const x = await pool.query<{ nom: string }>(
      'SELECT n.etiquette || $2 || x.nom AS nom FROM noms n JOIN extensions x ON x.id = n.extension_id WHERE n.id = $1',
      [n.id, '.'],
    );
    const fqdn = `boucle.${x.rows[0]?.nom ?? ''}`;
    await expect(
      transaction(pool, (c) =>
        ajouterEnregistrement(
          c,
          ctx(),
          titulaireId,
          {
            nomId: n.id,
            sousDomaine: 'boucle',
            type: 'CNAME',
            valeur: fqdn,
          },
          PLAGES,
        ),
      ),
    ).rejects.toMatchObject({ code: 'RECORD_INVALID' });
  });

  it('DNS-09 : aucune boucle, quelle qu’en soit la longueur — a → b → c → a est refusé, la chaîne ouverte est admise', async () => {
    const n = await actifPourTitulaire();
    const x = await pool.query<{ nom: string }>(
      'SELECT n.etiquette || $2 || x.nom AS nom FROM noms n JOIN extensions x ON x.id = n.extension_id WHERE n.id = $1',
      [n.id, '.'],
    );
    const base = x.rows[0]?.nom ?? '';
    const cname = (sousDomaine: string, cible: string): Promise<unknown> =>
      transaction(pool, (c) =>
        ajouterEnregistrement(
          c,
          ctx(),
          titulaireId,
          { nomId: n.id, sousDomaine, type: 'CNAME', valeur: `${cible}.${base}` },
          PLAGES,
        ),
      );
    // Chaîne ouverte a → b → c : admise (c ne porte encore rien).
    await cname('a', 'b');
    await cname('b', 'c');
    // Fermer la chaîne en trois maillons : refusé. Le contrôle d'avant ne voyait que les cycles à un ou deux.
    await expect(cname('c', 'a')).rejects.toMatchObject({ code: 'RECORD_INVALID' });
    // Témoin : prolonger la chaîne sans la fermer reste admis.
    await cname('c', 'd');
  });

  it('DNS-09 : un locataire n’écrit que sous SES noms', async () => {
    const autre = await transaction(pool, (c) =>
      creerOrganisation(c, ctx(), `o${randomBytes(5).toString('hex')}`, 'Autre'),
    );
    const n = await actifPourTitulaire();
    await expect(
      transaction(pool, (c) =>
        ajouterEnregistrement(
          c,
          ctx(),
          autre,
          { nomId: n.id, sousDomaine: 'vol', type: 'A', valeur: '41.79.1.11' },
          PLAGES,
        ),
      ),
    ).rejects.toMatchObject({ code: 'NAME_NOT_OWNED', statut: 403 });
  });

  it('DNS-09 (E-14 §2) : apex géré par la plateforme ; la BASE refuse aussi une adresse fausse, sans le domaine', async () => {
    const n = await actifPourTitulaire();
    // L'apex est géré par la plateforme, même vers une plage déclarée du MOA.
    for (const [type, valeur] of [
      ['A', '41.79.1.9'],
      ['AAAA', '2c0f:f7a8::9'],
    ] as const)
      await expect(
        transaction(pool, (c) => ajouterEnregistrement(c, ctx(), titulaireId, { nomId: n.id, type, valeur }, PLAGES)),
        `${type} à l’apex`,
      ).rejects.toMatchObject({ code: 'RECORD_INVALID', statut: 422 });
    // Insertion directe, sans le domaine (écriture qui contournerait le code) : la base refuse l'apex, une
    // adresse de la mauvaise famille, un réseau au lieu d'une adresse, une valeur qui n'est pas une adresse.
    const direct = (sous: string, type: string, valeur: string): Promise<unknown> =>
      pool.query('INSERT INTO enregistrements_dns (nom_id, sous_domaine, type, valeur) VALUES ($1, $2, $3, $4)', [
        n.id,
        sous,
        type,
        valeur,
      ]);
    for (const [quoi, sous, type, valeur] of [
      ['apex', '', 'A', '41.79.1.9'],
      ['IPv4 dans un AAAA', 'd1', 'AAAA', '41.79.1.9'],
      ['IPv6 dans un A', 'd2', 'A', '2c0f:f7a8::9'],
      ['réseau', 'd3', 'A', '41.79.1.0/24'],
      ['pas une adresse', 'd4', 'AAAA', '::::'],
    ] as const)
      await expect(direct(sous, type, valeur), quoi).rejects.toSatisfy(
        (e: { code?: string }) => e.code === '23000' || e.code === '23514',
      );
    await expect(direct('d5', 'A', '41.79.1.9')).resolves.toBeDefined();
  });

  it('DNS-09 (E-21, E-18) : « _ » réservé au TXT ; _acme-challenge réservé à la plateforme', async () => {
    const n = await actifPourTitulaire();
    const ajout = (sousDomaine: string, type: 'A' | 'TXT', valeur: string): Promise<unknown> =>
      transaction(pool, (c) =>
        ajouterEnregistrement(c, ctx(), titulaireId, { nomId: n.id, sousDomaine, type, valeur }, PLAGES),
      );
    await expect(ajout('_acme-challenge', 'TXT', 'jeton')).rejects.toMatchObject({ code: 'RECORD_INVALID' });
    await expect(ajout('_acme-challenge.www', 'TXT', 'jeton')).rejects.toMatchObject({ code: 'RECORD_INVALID' });
    await expect(ajout('_service', 'A', '41.79.1.9')).rejects.toMatchObject({ code: 'RECORD_INVALID' });
    await expect(ajout('_dmarc', 'TXT', 'v=DMARC1; p=reject')).resolves.toBeDefined();
  });

  it('DNS-09 (E-14) : CNAME dans l’écosystème et dans la même organisation ; boucles de toute longueur', async () => {
    const n = await actifPourTitulaire();
    const apex = await fqdnDe(n.id);
    const autre = await transaction(pool, (c) =>
      creerOrganisation(c, ctx(), `o${randomBytes(5).toString('hex')}`, 'Autre'),
    );
    const etranger = await actifPourTitulaire(autre);
    const cname = (sousDomaine: string, valeur: string): Promise<unknown> =>
      transaction(pool, (c) =>
        ajouterEnregistrement(c, ctx(), titulaireId, { nomId: n.id, sousDomaine, type: 'CNAME', valeur }, PLAGES),
      );
    await expect(cname('x', 'exemple.com'), 'hors écosystème').rejects.toMatchObject({ code: 'RECORD_INVALID' });
    await expect(cname('y', await fqdnDe(etranger.id)), 'autre organisation').rejects.toMatchObject({
      code: 'RECORD_INVALID',
    });
    // Chaîne a → b → c, puis c → a : boucle de trois maillons refusée.
    await cname('a', `b.${apex}`);
    await cname('b', `c.${apex}`);
    await expect(cname('c', `a.${apex}`)).rejects.toMatchObject({ code: 'RECORD_INVALID' });
    await expect(cname('c', apex)).resolves.toBeDefined();
  });

  it('DNS-09 (E-21 §4) : 1 000 écritures concurrentes sur un même sous-domaine — jamais CNAME et autre chose', async () => {
    const n = await actifPourTitulaire();
    const apex = await fqdnDe(n.id);
    const r = await Promise.allSettled(
      Array.from({ length: 1000 }, (_, i) =>
        transaction(pool, (c) =>
          ajouterEnregistrement(
            c,
            ctx(),
            titulaireId,
            {
              nomId: n.id,
              sousDomaine: 'course',
              ...(i % 2 === 0
                ? { type: 'CNAME' as const, valeur: apex }
                : { type: 'A' as const, valeur: `41.79.1.${String(1 + (i % 200))}` }),
            },
            PLAGES,
          ),
        ),
      ),
    );
    // Un rejet est soit un refus métier (DNS-09), soit un conflit de sérialisation explicite (40001) rendu
    // après les reprises : réessayable, jamais une écriture incohérente ni une erreur muette.
    for (const x of r)
      if (x.status === 'rejected')
        expect(['RECORD_INVALID', '40001'], String(x.reason)).toContain((x.reason as { code?: string }).code);
    expect(r.some((x) => x.status === 'fulfilled')).toBe(true);
    const types = await pool.query<{ type: string; n: number }>(
      "SELECT type, count(*)::int AS n FROM enregistrements_dns WHERE nom_id = $1 AND sous_domaine = 'course' GROUP BY type",
      [n.id],
    );
    const vus = types.rows.map((t) => t.type);
    expect(vus.length, JSON.stringify(types.rows)).toBe(1);
    if (vus[0] === 'CNAME') expect(types.rows[0]?.n).toBe(1);
  }, 180_000);

  it('DNS-09 : un enregistrement supprimé disparaît vraiment (aucun déclencheur ne l’annule en silence)', async () => {
    const n = await actifPourTitulaire();
    const e = await transaction(pool, (c) =>
      ajouterEnregistrement(
        c,
        ctx(),
        titulaireId,
        { nomId: n.id, sousDomaine: 'sup', type: 'TXT', valeur: 'v' },
        PLAGES,
      ),
    );
    const d = await pool.query('DELETE FROM enregistrements_dns WHERE id = $1', [e.id]);
    expect(d.rowCount).toBe(1);
    expect((await pool.query('SELECT 1 FROM enregistrements_dns WHERE id = $1', [e.id])).rowCount).toBe(0);
  });

  it('DNS-08 : le quota de sous-domaines est appliqué, et il est paramétrable', async () => {
    const n = await actifPourTitulaire();
    await b.proprietaire.query("UPDATE quotas_registre SET valeur = 2 WHERE cle = 'sous_domaines'");
    try {
      for (const s of ['q1', 'q2']) {
        await transaction(pool, (c) =>
          ajouterEnregistrement(
            c,
            ctx(),
            titulaireId,
            {
              nomId: n.id,
              sousDomaine: s,
              type: 'A',
              valeur: '41.79.1.11',
            },
            PLAGES,
          ),
        );
      }
      await expect(
        transaction(pool, (c) =>
          ajouterEnregistrement(
            c,
            ctx(),
            titulaireId,
            {
              nomId: n.id,
              sousDomaine: 'q3',
              type: 'A',
              valeur: '41.79.1.11',
            },
            PLAGES,
          ),
        ),
      ).rejects.toMatchObject({ code: 'RECORD_INVALID' });
    } finally {
      await b.proprietaire.query("UPDATE quotas_registre SET valeur = 500 WHERE cle = 'sous_domaines'");
    }
  });

  it('DNS-10 : un MX est un enregistrement, pas une boîte — aucune messagerie n’est créée', async () => {
    const n = await actifPourTitulaire();
    await transaction(pool, (c) =>
      ajouterEnregistrement(
        c,
        ctx(),
        titulaireId,
        {
          nomId: n.id,
          sousDomaine: '',
          type: 'MX',
          valeur: 'relais.exemple.bni',
          priorite: 10,
        },
        PLAGES,
      ),
    );
    // Le registre ne porte aucune table de boîtes : l'hébergement de courriel est hors périmètre (§2.3).
    // Seules exceptions, exactes et sans joker : les trois tables du pont de courriel vers l'extérieur (D33, E-36,
    // migrations 0110-0113), qui relaie des messages sans jamais les héberger ni créer de boîte. Toute autre table
    // « boîte » ou « courriel » fait échouer l'essai.
    const PONT = ['pont_courriel_arrets', 'pont_courriel_journal', 'pont_courriel_organisations'];
    const tables = await pool.query<{ t: string }>(
      `SELECT table_name AS t FROM information_schema.tables WHERE table_schema = 'public'
         AND (table_name LIKE '%boite%' OR table_name LIKE '%mailbox%' OR table_name LIKE '%courriel%')
         AND table_name <> ALL($1::text[])`,
      [PONT],
    );
    expect(tables.rows.map((r) => r.t)).toEqual([]);
  });

  it('DNS-07 : un transfert exige l’accord des deux parties ; la partie cédante ne décide pas seule', async () => {
    const receveur = await transaction(pool, (c) =>
      creerOrganisation(c, ctx(), `o${randomBytes(5).toString('hex')}`, 'Receveur'),
    );
    const n = await actifPourTitulaire();
    const t = await transaction(pool, (c) => demanderTransfert(c, ctx(), n.id, titulaireId, receveur));
    const enAttente = await pool.query<{ etat: string; titulaire_id: string }>(
      'SELECT etat, titulaire_id FROM noms WHERE id = $1',
      [n.id],
    );
    // La demande ne transfère rien : le nom reste au cédant tant que l'autre partie n'a pas accepté.
    expect(enAttente.rows[0]?.etat).toBe('TRANSFERT_EN_ATTENTE');
    expect(enAttente.rows[0]?.titulaire_id).toBe(titulaireId);
    // Le cédant ne peut pas accepter à la place du receveur.
    await expect(transaction(pool, (c) => accepterTransfert(c, ctx(), t, titulaireId))).rejects.toMatchObject({
      code: 'TRANSFER_OTHER_PARTY',
      statut: 403,
    });
    const apres = await transaction(pool, (c) => accepterTransfert(c, ctx(), t, receveur));
    expect(apres.titulaire_id).toBe(receveur);
    expect(apres.etat).toBe('ACTIF');
    // E-15 : la génération change, donc certificats et accès émis avant ne valent plus rien.
    expect(apres.generation).toBe(2);
  });

  it('DNS-07 : l’acte d’office du super-administrateur exige un rôle ET un motif écrit', async () => {
    const receveur = await transaction(pool, (c) =>
      creerOrganisation(c, ctx(), `o${randomBytes(5).toString('hex')}`, 'Office'),
    );
    const n = await actifPourTitulaire();
    await expect(
      transaction(pool, (c) =>
        transfererDOffice(c, ctx(), n.id, receveur, 'décision de justice du 2026-12-02', 'administrateur'),
      ),
    ).rejects.toMatchObject({ code: 'ROLE_REQUIRED', statut: 403 });
    await expect(
      transaction(pool, (c) => transfererDOffice(c, ctx(), n.id, receveur, 'court', 'super_administrateur')),
    ).rejects.toMatchObject({ code: 'TRANSFER_REASON_REQUIRED' });
    const apres = await transaction(pool, (c) =>
      transfererDOffice(c, ctx(), n.id, receveur, 'décision de justice du 2026-12-02', 'super_administrateur'),
    );
    expect(apres.titulaire_id).toBe(receveur);
    expect(apres.generation).toBe(2);
    const t = await pool.query<{ etat: string; motif: string }>(
      'SELECT etat, motif FROM transferts_noms WHERE nom_id = $1',
      [n.id],
    );
    expect(t.rows[0]).toEqual({ etat: 'OFFICE', motif: 'décision de justice du 2026-12-02' });
  });

  it('DNS-01 : la liste des extensions n’est acceptée que signée par une clé de confiance ; rotation possible', async () => {
    // Clés d'essai générées à la volée (jamais stockées) : l'actuelle, la suivante (rotation), une étrangère.
    const paire = (): { pub: string; priv: KeyObject } => {
      const k = generateKeyPairSync('ed25519');
      return { pub: k.publicKey.export({ type: 'spki', format: 'pem' }), priv: k.privateKey };
    };
    const [actuelle, suivante, etrangere] = [paire(), paire(), paire()];
    const confiance = clesDeConfiance([actuelle.pub, suivante.pub]);
    const signer = (contenu: Buffer, priv: KeyObject): string => sign(null, contenu, priv).toString('base64');
    const extensions = [`y${randomBytes(4).toString('hex')}`, `y${randomBytes(4).toString('hex')}`];
    const contenu = Buffer.from(JSON.stringify({ version: 1, extensions }));
    const charger = (c: Buffer, signature: string): Promise<{ empreinte: string; extensions: readonly string[] }> =>
      transaction(pool, (t) => chargerListeExtensions(t, ctx(), { contenu: c, signature, cles: confiance }));
    const tracee = async (): Promise<{ empreinte: string; extensions: string[] } | undefined> =>
      (
        await pool.query<{ empreinte: string; extensions: string[] }>(
          'SELECT empreinte, extensions FROM configuration_extensions',
        )
      ).rows[0];
    const avant = await tracee();
    // Liste altérée APRÈS signature (une extension ajoutée) : refusée, même si l'appelant fournit sa nouvelle empreinte.
    const alteree = Buffer.from(JSON.stringify({ version: 1, extensions: [...extensions, 'zzpirate'] }));
    await expect(charger(alteree, signer(contenu, actuelle.priv))).rejects.toMatchObject({
      code: 'CONFIG_SIGNATURE_INVALID',
    });
    // Signée par une clé hors de la liste de confiance : refusée. Signature absente ou mal formée : refusée.
    await expect(charger(contenu, signer(contenu, etrangere.priv))).rejects.toMatchObject({
      code: 'CONFIG_SIGNATURE_INVALID',
    });
    await expect(charger(contenu, '')).rejects.toMatchObject({ code: 'CONFIG_SIGNATURE_INVALID' });
    // Bien signée mais mal formée (étiquette invalide, champ inconnu) : refusée.
    for (const doc of [
      { version: 1, extensions: ['Pas-Valide!'] },
      { version: 1, extensions, autre: true },
      { version: 2, extensions },
    ]) {
      const c = Buffer.from(JSON.stringify(doc));
      await expect(charger(c, signer(c, actuelle.priv))).rejects.toMatchObject({ code: 'CONFIG_INVALID' });
    }
    // Aucun refus n'a changé la liste tracée.
    expect(await tracee()).toEqual(avant);
    // Signée par la clé SUIVANTE (rotation) : acceptée ; l'empreinte tracée est recalculée sur les octets reçus.
    const empreinte = createHash('sha256').update(contenu).digest('hex');
    expect(await charger(contenu, signer(contenu, suivante.priv))).toEqual({ empreinte, extensions });
    expect(await tracee()).toEqual({ empreinte, extensions });
    // D34 : le chargement autorise, il ne crée rien — la création reste l'unique voie (creerExtension).
    expect((await pool.query('SELECT 1 FROM extensions WHERE nom = ANY($1)', [extensions])).rowCount).toBe(0);
    // Rechargée par la clé actuelle : idempotent (INV-07), un seul acte d'audit pour cette empreinte.
    expect(await charger(contenu, signer(contenu, actuelle.priv))).toEqual({ empreinte, extensions });
    const audits = await pool.query(
      "SELECT 1 FROM journal_audit WHERE action = 'extension.liste_chargee' AND apres->>'empreinte' = $1",
      [empreinte],
    );
    expect(audits.rowCount).toBe(1);
  });

  it('DNS-01 : une clé de confiance qui n’est pas Ed25519 est refusée', () => {
    const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 }).publicKey.export({ type: 'spki', format: 'pem' });
    expect(() => clesDeConfiance([rsa])).toThrow('Ed25519');
    expect(() => clesDeConfiance([])).toThrow('aucune clé');
  });

  it('DNS-01 : aucune extension n’est codée en dur dans le produit', () => {
    // Le périmètre est le code qui DÉCIDE : l'API et les contrats. Les jeux de démonstration de l'interface
    // montrent des noms d'exemple, ils ne servent jamais de liste d'extensions.
    const source = execFileSync('git', ['ls-files', 'apps/api/src', 'contracts/src'], {
      cwd: new URL('../../', import.meta.url).pathname,
      encoding: 'utf8',
    })
      .split('\n')
      .filter((f) => f.endsWith('.ts') || f.endsWith('.tsx'));
    const fautifs: string[] = [];
    for (const f of source) {
      const lignes = readFileSync(new URL(`../../${f}`, import.meta.url).pathname, 'utf8').split('\n');
      for (const [i, brute] of lignes.entries()) {
        // Hors commentaires : citer « .bni » dans une explication n'est pas coder une extension en dur.
        const ligne = brute.replace(/\/\/.*$/, '').trim();
        if (ligne.startsWith('*') || ligne.startsWith('/*')) continue;
        // Les chaînes sont extraites d'abord : « req.souverain » n'est pas une chaîne, et la fin d'une
        // chaîne ne doit pas être prise pour son début.
        const chaines = ligne.match(/'[^']*'|"[^"]*"|`[^`]*`/g) ?? [];
        for (const ext of ['bni', 'afriq', 'zeta', 'souverain']) {
          const motif = new RegExp(`\\.${ext}\\b`);
          if (chaines.some((ch) => motif.test(ch))) fautifs.push(`${f}:${String(i + 1)} (.${ext})`);
        }
      }
    }
    expect(fautifs).toEqual([]);
  });
});

describe('E-15 et DNS-04 — reprise d’un nom : CNAME d’autrui, suspension, suppression, abus', () => {
  const nomActif = async (titulaire: string): Promise<Nom> => {
    const n = await transaction(pool, (c) => reserver(c, ctx(), etiquette(), extensionId));
    return transaction(pool, (c) => attribuer(c, ctx(), n.id, titulaire));
  };
  const extension = async (): Promise<string> =>
    (await pool.query<{ nom: string }>('SELECT nom FROM extensions WHERE id = $1', [extensionId])).rows[0]?.nom ?? '';
  const cname = (titulaire: string, nomId: string, sousDomaine: string, valeur: string): Promise<unknown> =>
    transaction(pool, (c) =>
      ajouterEnregistrement(c, ctx(), titulaire, { nomId, sousDomaine, type: 'CNAME', valeur }, PLAGES),
    );
  const etatCname = async (nomId: string): Promise<Record<string, string | null>> =>
    Object.fromEntries(
      (
        await pool.query<{ sous_domaine: string; motif_desactivation: string | null }>(
          "SELECT sous_domaine, motif_desactivation FROM enregistrements_dns WHERE nom_id = $1 AND type = 'CNAME'",
          [nomId],
        )
      ).rows.map((r) => [r.sous_domaine, r.motif_desactivation]),
    );

  it('DNS-04 et DNS-07 (E-15 §3) : les CNAME d’autrui qui visent un nom sont désactivés quand il change d’état ou de détenteur ; leur propriétaire est averti', async () => {
    const ext = await extension();
    const autre = await transaction(pool, (c) =>
      creerOrganisation(c, ctx(), `o${randomBytes(5).toString('hex')}`, 'Org B'),
    );
    // E-14 §3 : un CNAME n'est ÉCRIT que vers un nom de la même organisation ; il devient « d'autrui » quand sa
    // cible change de détenteur. Les cibles appartiennent donc d'abord au titulaire de la source.
    const source = await nomActif(titulaireId);
    const cible = await nomActif(titulaireId);
    const cible2 = await nomActif(titulaireId);
    // Nom dont l'étiquette prolonge celle de la cible : jamais confondu avec elle (comparaison exacte).
    const voisin = await transaction(pool, (c) => reserver(c, ctx(), `pas${cible.etiquette}`, extensionId));
    await transaction(pool, (c) => attribuer(c, ctx(), voisin.id, titulaireId));
    const fqdn = `${cible.etiquette}.${ext}`;
    await cname(titulaireId, source.id, 'www', `${fqdn}.`);
    await cname(titulaireId, source.id, 'api', `x.${fqdn}`);
    await cname(titulaireId, source.id, 'non', `pas${fqdn}`);
    await cname(titulaireId, source.id, 'deux', `${cible2.etiquette}.${ext}`);
    // D36 : renouvellement, et demande de transfert (le nom résout encore) — rien n'est désactivé.
    await transaction(pool, (c) => renouveler(c, ctx(), cible.id));
    const demande = await transaction(pool, (c) => demanderTransfert(c, ctx(), cible.id, titulaireId, autre));
    expect(demande).toBeTruthy();
    expect((await pool.query<{ etat: string }>('SELECT etat FROM noms WHERE id = $1', [cible.id])).rows[0]?.etat).toBe(
      'TRANSFERT_EN_ATTENTE',
    );
    expect(await etatCname(source.id)).toEqual({ www: null, api: null, non: null, deux: null });
    await transaction(pool, (c) => changerNom(c, ctx(), cible.id, 'refuser_transfert'));
    // Suspension : le nom ne résout plus pour son détenteur — les CNAME qui le visent, et eux seuls, sont désactivés.
    await transaction(pool, (c) => changerNom(c, ctx(), cible.id, 'suspendre'));
    expect(await etatCname(source.id)).toEqual({ www: 'CIBLE_ETAT', api: 'CIBLE_ETAT', non: null, deux: null });
    // Réactivation chez le même détenteur : ils sont rétablis.
    await transaction(pool, (c) => changerNom(c, ctx(), cible.id, 'reactiver'));
    expect(await etatCname(source.id)).toEqual({ www: null, api: null, non: null, deux: null });
    // Nouveau détenteur (transfert d'office) : désactivé, et définitivement (pas de réactivation).
    await transaction(pool, (c) =>
      transfererDOffice(c, ctx(), cible2.id, autre, 'décision de justice du 2026-12-06', 'super_administrateur'),
    );
    expect((await etatCname(source.id))['deux']).toBe('CIBLE_DETENTEUR');
    await transaction(pool, (c) => changerNom(c, ctx(), cible2.id, 'suspendre'));
    await transaction(pool, (c) => changerNom(c, ctx(), cible2.id, 'reactiver'));
    expect((await etatCname(source.id))['deux']).toBe('CIBLE_DETENTEUR');
    // Le propriétaire est averti : un événement sur SON nom, qui dit quoi et pourquoi.
    const ev = await pool.query<{
      type: string;
      donnees: { motif: string; enregistrements: { sousDomaine: string }[] };
    }>("SELECT type, donnees FROM evenements_sortants WHERE agregat_id = $1 AND type LIKE 'nom.cname_%' ORDER BY id", [
      source.id,
    ]);
    expect(
      ev.rows.map((r) => [r.type, r.donnees.motif, r.donnees.enregistrements.map((e) => e.sousDomaine).sort()]),
    ).toEqual([
      ['nom.cname_desactive', 'CIBLE_ETAT', ['api', 'www']],
      ['nom.cname_reactive', 'CIBLE_ETAT', ['api', 'www']],
      ['nom.cname_desactive', 'CIBLE_DETENTEUR', ['deux']],
    ]);
    // La zone publiée n'en contient plus aucun.
    const publies = (await transaction(pool, (c) => lireRegistre(c)))
      .get(ext)
      ?.find((n) => n.etiquette === source.etiquette);
    expect(publies?.enregistrements.map((e) => e.sousDomaine).sort()).toEqual(['api', 'non', 'www']);
  });

  it('DNS-04 : suspension puis réactivation ; suppression ; suppression pour abus bloquée 12 mois', async () => {
    const n = await nomActif(titulaireId);
    expect((await transaction(pool, (c) => changerNom(c, ctx(), n.id, 'suspendre'))).etat).toBe('SUSPENDU');
    expect((await transaction(pool, (c) => changerNom(c, ctx(), n.id, 'reactiver'))).etat).toBe('ACTIF');
    const s = await transaction(pool, (c) => changerNom(c, ctx(), n.id, 'supprimer'));
    expect(s.etat).toBe('RETENTION');
    // Supprimé : il n'est pas disponible pour un autre (rétention puis quarantaine).
    expect(await transaction(pool, (c) => disponible(c, n.etiquette, extensionId))).toBe(false);
    const a = await nomActif(titulaireId);
    const b2 = await transaction(pool, (c) => changerNom(c, ctx(), a.id, 'supprimer_pour_abus'));
    expect(b2.etat).toBe('BLOQUE');
    const mois = await pool.query<{ m: string }>(
      'SELECT round(extract(epoch FROM (echeance - now())) / 86400 / 30.44) AS m FROM noms WHERE id = $1',
      [a.id],
    );
    expect(Number(mois.rows[0]?.m)).toBe(12);
    expect(await transaction(pool, (c) => disponible(c, a.etiquette, extensionId))).toBe(false);
    // Un nom bloqué ne se réactive pas.
    await expect(transaction(pool, (c) => changerNom(c, ctx(), a.id, 'reactiver'))).rejects.toMatchObject({
      code: 'TRANSITION_FORBIDDEN',
    });
    // E-15 §4 (D37) : à la fin des 12 mois (échéance avancée), le nom passe en REVUE, sans échéance.
    await pool.query("UPDATE noms SET echeance = now() - interval '1 second' WHERE id = $1", [a.id]);
    await transaction(pool, (c) => avancerEcheances(c, ctx()));
    const revue = (
      await pool.query<{ etat: string; echeance: Date | null }>('SELECT etat, echeance FROM noms WHERE id = $1', [a.id])
    ).rows[0];
    expect(revue).toEqual({ etat: 'REVUE', echeance: null });
    expect(await transaction(pool, (c) => disponible(c, a.etiquette, extensionId))).toBe(false);
    // Elle ne se termine jamais seule…
    await transaction(pool, (c) => avancerEcheances(c, ctx()));
    expect((await pool.query<{ etat: string }>('SELECT etat FROM noms WHERE id = $1', [a.id])).rows[0]?.etat).toBe(
      'REVUE',
    );
    // … ni par un autre rôle, ni sans motif écrit — refusé aussi par la base, quel que soit le code appelant.
    await expect(
      transaction(pool, (c) => cloreRevue(c, ctx(), a.id, 'abus non renouvelé après examen', 'administrateur')),
    ).rejects.toMatchObject({ code: 'ROLE_REQUIRED', statut: 403 });
    await expect(
      transaction(pool, (c) => cloreRevue(c, ctx(), a.id, 'court', 'super_administrateur')),
    ).rejects.toMatchObject({ code: 'REVIEW_REASON_REQUIRED', statut: 422 });
    await expect(
      transaction(pool, (c) => changerNom(c, ctx(), a.id, 'clore_revue', { role: 'super_administrateur' })),
    ).rejects.toMatchObject({ constraint: 'journal_noms_revue_motivee' });
    const motif = 'abus non renouvelé après examen du dossier';
    const q = await transaction(pool, (c) => cloreRevue(c, ctx(), a.id, motif, 'super_administrateur'));
    expect(q.etat).toBe('QUARANTAINE');
    const journal = await pool.query<{ evenement: string; etat_avant: string; etat_apres: string; motif: string }>(
      "SELECT evenement, etat_avant, etat_apres, motif FROM journal_noms WHERE nom_id = $1 AND evenement IN ('fin_blocage', 'clore_revue') ORDER BY date",
      [a.id],
    );
    expect(journal.rows).toMatchObject([
      { evenement: 'fin_blocage', etat_avant: 'BLOQUE', etat_apres: 'REVUE' },
      { evenement: 'clore_revue', etat_avant: 'REVUE', etat_apres: 'QUARANTAINE', motif },
    ]);
  });
  it('E-15 (preuve, horloge avancée à la main) : un nom expire puis est repris par un autre locataire — nouvelle génération, CNAME d’autrui désactivés pour de bon', async () => {
    const ext = await extension();
    const repreneur = await transaction(pool, (c) =>
      creerOrganisation(c, ctx(), `o${randomBytes(5).toString('hex')}`, 'Org C'),
    );
    const a = await nomActif(titulaireId);
    const generationA = Number(
      (await pool.query<{ g: number }>('SELECT generation AS g FROM noms WHERE id = $1', [a.id])).rows[0]?.g,
    );
    // E-14 §3 : le CNAME est écrit par le détenteur de la cible ; il devient « d'autrui » à la reprise du nom.
    const source = await nomActif(titulaireId);
    await cname(titulaireId, source.id, 'www', `${a.etiquette}.${ext}`);
    const avancer = async (attendu: string): Promise<void> => {
      await b.proprietaire.query("UPDATE noms SET echeance = now() - interval '1 second' WHERE id = $1", [a.id]);
      await transaction(pool, (c) => avancerEcheances(c, ctx()));
      const r = await pool.query<{ etat: string }>('SELECT etat FROM noms WHERE id = $1', [a.id]);
      expect(r.rows[0]?.etat).toBe(attendu);
    };
    // Tant que le nom résout (échéance proche, grâce), le CNAME reste actif.
    await avancer('EXPIRATION_PROCHE');
    await avancer('GRACE');
    expect(await etatCname(source.id)).toEqual({ www: null });
    // Rétention : le nom ne résout plus, le CNAME est désactivé (retiré de la zone publiée).
    await avancer('RETENTION');
    expect(await etatCname(source.id)).toEqual({ www: 'CIBLE_ETAT' });
    await avancer('QUARANTAINE');
    // Le nom est libéré : plus rien ne le relie à l'ancien détenteur, la désactivation devient définitive.
    await avancer('DISPONIBLE');
    expect(await etatCname(source.id)).toEqual({ www: 'CIBLE_DETENTEUR' });
    // Un autre locataire reprend le nom : nouvelle génération (donc nouvelle origine, accès renouvelés).
    await transaction(pool, (c) => reserver(c, ctx(), a.etiquette, extensionId));
    const repris = await transaction(pool, (c) => attribuer(c, ctx(), a.id, repreneur));
    expect(repris.titulaire_id).toBe(repreneur);
    expect(repris.generation).toBe(generationA + 1);
    // Le CNAME de l'ancien contexte ne revient jamais, même quand le nom résout de nouveau.
    expect(await etatCname(source.id)).toEqual({ www: 'CIBLE_DETENTEUR' });
    await transaction(pool, (c) => changerNom(c, ctx(), a.id, 'suspendre'));
    await transaction(pool, (c) => changerNom(c, ctx(), a.id, 'reactiver'));
    expect(await etatCname(source.id)).toEqual({ www: 'CIBLE_DETENTEUR' });
    const publies = (await transaction(pool, (c) => lireRegistre(c)))
      .get(ext)
      ?.find((n) => n.etiquette === source.etiquette);
    expect(publies?.enregistrements.map((e) => e.sousDomaine)).toEqual([]);
  });
});

describe('DNS-04 — durées, suspension, libération et garde de la machine du nom', () => {
  const nomActif = async (): Promise<Nom> => {
    const n = await transaction(pool, (c) => reserver(c, ctx(), etiquette(), extensionId));
    return transaction(pool, (c) => attribuer(c, ctx(), n.id, titulaireId));
  };
  const lire = async (id: string): Promise<{ etat: string; echeance: Date | null }> =>
    (await pool.query<{ etat: string; echeance: Date | null }>('SELECT etat, echeance FROM noms WHERE id = $1', [id]))
      .rows[0] ?? { etat: '', echeance: null };
  const echu = (id: string): Promise<unknown> =>
    b.proprietaire.query("UPDATE noms SET echeance = now() - interval '1 second' WHERE id = $1", [id]);
  const cycle = (): Promise<number> => transaction(pool, (c) => avancerEcheances(c, ctx()));
  /** L'échéance de l'état courant égale la durée PARAMÉTRÉE de cet état (à une minute près). */
  const duree = async (id: string, cle: string): Promise<boolean> =>
    (
      await pool.query<{ ok: boolean }>(
        `SELECT (n.echeance BETWEEN now() + p.valeur - interval '1 minute' AND now() + p.valeur + interval '1 minute') AS ok
           FROM noms n, parametres_registre p WHERE n.id = $1 AND p.cle = $2`,
        [id, cle],
      )
    ).rows[0]?.ok ?? false;

  it('DNS-04 : chaque état à durée prend sa durée dans les paramètres, jamais dans le code', async () => {
    // Chaque durée est portée à une valeur DIFFÉRENTE de son défaut : une durée codée en dur serait démasquée.
    const essai = {
      duree_active: 'P200D',
      duree_expiration_proche: 'P11D',
      duree_grace: 'P2D',
      duree_retention: 'P13D',
      duree_quarantaine: 'P17D',
      duree_transfert: 'P3D',
      duree_blocage: 'P100D',
    } as const;
    const defauts = {
      duree_active: 'P1Y',
      duree_expiration_proche: 'P30D',
      duree_grace: 'P30D',
      duree_retention: 'P30D',
      duree_quarantaine: 'P30D',
      duree_transfert: 'P7D',
      duree_blocage: 'P12M',
    } as const;
    const regler = async (v: Readonly<Record<string, string>>): Promise<void> => {
      for (const [cle, valeur] of Object.entries(v))
        await b.proprietaire.query('UPDATE parametres_registre SET valeur = $2::interval WHERE cle = $1', [
          cle,
          valeur,
        ]);
    };
    await regler(essai);
    try {
      const n = await nomActif();
      expect(await duree(n.id, 'duree_active')).toBe(true);
      for (const [attendu, cle] of [
        ['EXPIRATION_PROCHE', 'duree_expiration_proche'],
        ['GRACE', 'duree_grace'],
        ['RETENTION', 'duree_retention'],
        ['QUARANTAINE', 'duree_quarantaine'],
      ] as const) {
        await echu(n.id);
        await cycle();
        expect((await lire(n.id)).etat).toBe(attendu);
        expect(await duree(n.id, cle), `${attendu} : durée de ${cle}`).toBe(true);
      }
      // Transfert en attente et blocage pour abus : mêmes règles.
      const t = await nomActif();
      const autre = await transaction(pool, (c) =>
        creerOrganisation(c, ctx(), `o${randomBytes(5).toString('hex')}`, 'Org T'),
      );
      await transaction(pool, (c) => demanderTransfert(c, ctx(), t.id, titulaireId, autre));
      expect((await lire(t.id)).etat).toBe('TRANSFERT_EN_ATTENTE');
      expect(await duree(t.id, 'duree_transfert')).toBe(true);
      const a = await nomActif();
      await transaction(pool, (c) => changerNom(c, ctx(), a.id, 'supprimer_pour_abus'));
      expect(await duree(a.id, 'duree_blocage')).toBe(true);
    } finally {
      await regler(defauts);
    }
  });

  it('DNS-04 et E-21 : un nom suspendu suit son échéance — ni effacée, ni prolongée, jusqu’à la rétention', async () => {
    const n = await nomActif();
    const e0 = (await lire(n.id)).echeance?.getTime();
    await transaction(pool, (c) => changerNom(c, ctx(), n.id, 'suspendre'));
    expect(await lire(n.id)).toMatchObject({ etat: 'SUSPENDU', echeance: new Date(e0 ?? 0) });
    // Réactivée avant l'échéance : elle n'est pas renouvelée pour autant.
    await transaction(pool, (c) => changerNom(c, ctx(), n.id, 'reactiver'));
    expect(await lire(n.id)).toMatchObject({ etat: 'ACTIF', echeance: new Date(e0 ?? 0) });
    // Suspendue puis échue : grâce suspendue (durée de grâce), puis rétention.
    await transaction(pool, (c) => changerNom(c, ctx(), n.id, 'suspendre'));
    await echu(n.id);
    expect(await cycle()).toBeGreaterThanOrEqual(1);
    expect((await lire(n.id)).etat).toBe('GRACE_SUSPENDUE');
    expect(await duree(n.id, 'duree_grace')).toBe(true);
    // Le renouvellement en grâce suspendue repousse l'échéance d'une année et garde le nom suspendu.
    await transaction(pool, (c) => renouveler(c, ctx(), n.id));
    expect(await lire(n.id)).toMatchObject({ etat: 'SUSPENDU' });
    expect(await duree(n.id, 'duree_active')).toBe(true);
    await echu(n.id);
    await cycle();
    expect((await lire(n.id)).etat).toBe('GRACE_SUSPENDUE');
    // Réactivation depuis la grâce suspendue : retour en grâce ordinaire, qui résout de nouveau.
    await transaction(pool, (c) => changerNom(c, ctx(), n.id, 'reactiver'));
    expect((await lire(n.id)).etat).toBe('GRACE');
    // Suspendu en grâce suspendue jusqu'au bout : rétention.
    await transaction(pool, (c) => changerNom(c, ctx(), n.id, 'suspendre'));
    await echu(n.id);
    await cycle();
    expect((await lire(n.id)).etat).toBe('GRACE_SUSPENDUE');
    await echu(n.id);
    await cycle();
    expect((await lire(n.id)).etat).toBe('RETENTION');
  });

  it('DNS-04 : libération volontaire d’une réservation ; expiration d’une réservation retenue par une tâche active', async () => {
    const e = etiquette();
    const n = await transaction(pool, (c) => reserver(c, ctx(), e, extensionId));
    expect((await transaction(pool, (c) => changerNom(c, ctx(), n.id, 'liberer'))).etat).toBe('DISPONIBLE');
    expect(await transaction(pool, (c) => disponible(c, e, extensionId))).toBe(true);
    // Reprise, puis tâche de création en cours : la réservation échue n'est pas libérée (garde de la machine).
    const r = await transaction(pool, (c) => reserver(c, ctx(), e, extensionId));
    const tache = await transaction(pool, (c) =>
      creerTache(c, ctx(), { organisationId: titulaireId, type: 'site.creer', ressourceId: r.id }),
    );
    await echu(r.id);
    await cycle();
    expect((await lire(r.id)).etat, 'une tâche active retient la réservation').toBe('RESERVE');
    await expect(transaction(pool, (c) => changerNom(c, ctx(), r.id, 'expirer_reservation'))).rejects.toMatchObject({
      code: 'GUARD_REFUSED',
      statut: 409,
    });
    // Les autres noms ne sont pas bloqués par celui-ci ; la tâche terminée, la réservation expire.
    await transaction(pool, (c) => transitionner(c, ctx(), tache, 'demarrer'));
    await transaction(pool, (c) => transitionner(c, ctx(), tache, 'reussir'));
    await cycle();
    expect((await lire(r.id)).etat).toBe('DISPONIBLE');
  });

  it('DNS-04 : des noms retenus par la garde, plus nombreux que la page, n’empêchent pas les autres d’avancer', async () => {
    const retenus: Nom[] = [];
    for (let i = 0; i < 3; i++) {
      const r = await transaction(pool, (c) => reserver(c, ctx(), etiquette(), extensionId));
      await transaction(pool, (c) =>
        creerTache(c, ctx(), { organisationId: titulaireId, type: 'site.creer', ressourceId: r.id }),
      );
      await echu(r.id);
      retenus.push(r);
    }
    const libre = await transaction(pool, (c) => reserver(c, ctx(), etiquette(), extensionId));
    // Échéance du libre postérieure à celles des retenus : sans curseur, la page de 2 serait pleine de retenus.
    await b.proprietaire.query("UPDATE noms SET echeance = now() - interval '1 millisecond' WHERE id = $1", [libre.id]);
    await transaction(pool, (c) => avancerEcheances(c, ctx(), 2));
    expect((await lire(libre.id)).etat).toBe('DISPONIBLE');
    for (const r of retenus) expect((await lire(r.id)).etat).toBe('RESERVE');
  });

  it('DNS-04 et DNS-05 : le rôle applicatif ne peut ni changer l’état d’un nom sans le journaliser, ni réécrire le journal', async () => {
    const n = await nomActif();
    // Écriture directe de l'état : refusée au COMMIT, l'état est inchangé.
    await expect(
      transaction(pool, (c) => c.query("UPDATE noms SET etat = 'QUARANTAINE' WHERE id = $1", [n.id])),
    ).rejects.toMatchObject({ constraint: 'noms_transition_journalisee' });
    expect((await lire(n.id)).etat).toBe('ACTIF');
    // Journal en ajout seul : ni modification ni effacement par l'application.
    await expect(
      pool.query("UPDATE journal_noms SET motif = 'réécrit' WHERE nom_id = $1", [n.id]),
    ).rejects.toMatchObject({ code: '42501' });
    await expect(pool.query('DELETE FROM journal_noms WHERE nom_id = $1', [n.id])).rejects.toMatchObject({
      code: '42501',
    });
    // La voie normale, qui journalise dans la même transaction, passe.
    expect((await transaction(pool, (c) => changerNom(c, ctx(), n.id, 'suspendre'))).etat).toBe('SUSPENDU');
  });
});

describe('T2-01 — corrections : transfert expiré ou refusé, région, verrous de la base', () => {
  const nomActif = async (): Promise<Nom> => {
    const n = await transaction(pool, (c) => reserver(c, ctx(), etiquette(), extensionId));
    return transaction(pool, (c) => attribuer(c, ctx(), n.id, titulaireId));
  };
  const orgReceveuse = (): Promise<string> =>
    transaction(pool, (c) => creerOrganisation(c, ctx(), `o${randomBytes(5).toString('hex')}`, 'Receveur corr'));
  const echeanceDans = async (id: string, jours: number): Promise<Date> =>
    (
      await b.proprietaire.query<{ e: Date }>(
        `UPDATE noms SET echeance = now() + make_interval(days => $2) WHERE id = $1 RETURNING echeance AS e`,
        [id, jours],
      )
    ).rows[0]?.e ?? new Date(0);
  const lireNom = async (id: string): Promise<{ etat: string; echeance: Date | null }> =>
    (await pool.query<{ etat: string; echeance: Date | null }>('SELECT etat, echeance FROM noms WHERE id = $1', [id]))
      .rows[0] ?? { etat: '', echeance: null };
  const etatsTransferts = async (id: string): Promise<string[]> =>
    (
      await pool.query<{ etat: string }>('SELECT etat FROM transferts_noms WHERE nom_id = $1 ORDER BY demande_le, id', [
        id,
      ])
    ).rows.map((r) => r.etat);

  it('DNS-07 : un transfert expiré est clos (EXPIRE) et une nouvelle demande est acceptée', async () => {
    const n = await nomActif();
    const autre = await orgReceveuse();
    await transaction(pool, (c) => demanderTransfert(c, ctx(), n.id, titulaireId, autre));
    await b.proprietaire.query("UPDATE noms SET echeance = now() - interval '1 second' WHERE id = $1", [n.id]);
    expect(await transaction(pool, (c) => avancerEcheances(c, ctx()))).toBeGreaterThanOrEqual(1);
    expect((await lireNom(n.id)).etat).toBe('ACTIF');
    expect(await etatsTransferts(n.id)).toEqual(['EXPIRE']);
    // Sans l'effet « annuler_transfert », l'index transfert_un_seul_en_cours refuserait cette demande pour toujours.
    await expect(transaction(pool, (c) => demanderTransfert(c, ctx(), n.id, titulaireId, autre))).resolves.toBeTruthy();
    expect(await etatsTransferts(n.id)).toEqual(['EXPIRE', 'DEMANDE']);
  });

  it('DNS-07 : un refus ou une expiration de transfert conserve l’échéance d’origine (aucun renouvellement gratuit)', async () => {
    const autre = await orgReceveuse();
    for (const issue of ['refus', 'expiration'] as const) {
      const n = await nomActif();
      const origine = await echeanceDans(n.id, 20);
      const t = await transaction(pool, (c) => demanderTransfert(c, ctx(), n.id, titulaireId, autre));
      // Pendant l'attente, l'échéance est celle de la demande (durée de transfert).
      expect((await lireNom(n.id)).echeance?.getTime()).not.toBe(origine.getTime());
      if (issue === 'refus') await transaction(pool, (c) => refuserTransfert(c, ctx(), t, autre));
      else {
        await b.proprietaire.query("UPDATE noms SET echeance = now() - interval '1 second' WHERE id = $1", [n.id]);
        await transaction(pool, (c) => avancerEcheances(c, ctx()));
      }
      const apres = await lireNom(n.id);
      expect(apres.etat, issue).toBe('ACTIF');
      expect(apres.echeance?.getTime(), issue).toBe(origine.getTime());
      expect(await etatsTransferts(n.id)).toEqual([issue === 'refus' ? 'REFUSE' : 'EXPIRE']);
    }
  });

  it('DNS-07 : un transfert CLOS (expiré) ne se refuse ni ne s’accepte plus ; le transfert en cours d’une autre partie n’est pas touché', async () => {
    const n = await nomActif();
    const [x, y] = [await orgReceveuse(), await orgReceveuse()];
    const t1 = await transaction(pool, (c) => demanderTransfert(c, ctx(), n.id, titulaireId, x));
    await b.proprietaire.query("UPDATE noms SET echeance = now() - interval '1 minute' WHERE id = $1", [n.id]);
    await transaction(pool, (c) => avancerEcheances(c, ctx()));
    const t2 = await transaction(pool, (c) => demanderTransfert(c, ctx(), n.id, titulaireId, y));
    expect(await etatsTransferts(n.id)).toEqual(['EXPIRE', 'DEMANDE']);
    // La receveuse du transfert CLOS ne peut ni le refuser (REFUSE réécrirait l'historique et ramènerait le nom à ACTIF,
    // bloquant t2 à vie) ni l'accepter.
    for (const action of [refuserTransfert, accepterTransfert])
      await expect(transaction(pool, (c) => action(c, ctx(), t1, x))).rejects.toMatchObject({
        code: 'TRANSFER_CLOSED',
        statut: 409,
      });
    expect(await etatsTransferts(n.id)).toEqual(['EXPIRE', 'DEMANDE']);
    expect((await lireNom(n.id)).etat).toBe('TRANSFERT_EN_ATTENTE');
    // La base le tient aussi contre une écriture directe : un transfert tranché est définitif.
    for (const issue of ['REFUSE', 'ACCEPTE', 'DEMANDE'])
      await expect(pool.query('UPDATE transferts_noms SET etat = $2 WHERE id = $1', [t1, issue])).rejects.toThrow(
        /déjà tranché/,
      );
    // t2 suit son cours : seule sa receveuse l'accepte.
    await expect(transaction(pool, (c) => accepterTransfert(c, ctx(), t2, x))).rejects.toMatchObject({
      code: 'TRANSFER_OTHER_PARTY',
    });
    expect((await transaction(pool, (c) => accepterTransfert(c, ctx(), t2, y))).titulaire_id).toBe(y);
    expect(await etatsTransferts(n.id)).toEqual(['EXPIRE', 'ACCEPTE']);
  });

  it('DNS-07 : un transfert hors délai, pas encore traité par avancerEcheances, ne s’accepte ni ne se refuse (il expire)', async () => {
    const n = await nomActif();
    const x = await orgReceveuse();
    const t = await transaction(pool, (c) => demanderTransfert(c, ctx(), n.id, titulaireId, x));
    await b.proprietaire.query("UPDATE noms SET echeance = now() - interval '3 days' WHERE id = $1", [n.id]);
    for (const action of [accepterTransfert, refuserTransfert])
      await expect(transaction(pool, (c) => action(c, ctx(), t, x))).rejects.toMatchObject({
        code: 'TRANSFER_EXPIRED',
        statut: 409,
      });
    const apres = await pool.query<{ titulaire_id: string }>('SELECT titulaire_id FROM noms WHERE id = $1', [n.id]);
    expect(apres.rows[0]?.titulaire_id).toBe(titulaireId);
    // Écriture directe contournant le code : refusée par la base (délai).
    await expect(
      pool.query("UPDATE transferts_noms SET etat = 'ACCEPTE', tranche_le = now() WHERE id = $1", [t]),
    ).rejects.toThrow(/délai du transfert dépassé/);
    await transaction(pool, (c) => avancerEcheances(c, ctx()));
    expect(await etatsTransferts(n.id)).toEqual(['EXPIRE']);
    expect((await lireNom(n.id)).etat).toBe('ACTIF');
  });

  it('DNS-07 : l’acceptation d’un transfert ne renouvelle pas le nom : le nouveau titulaire hérite de l’échéance d’origine', async () => {
    const n = await nomActif();
    const x = await orgReceveuse();
    const origine = await echeanceDans(n.id, 20);
    const t = await transaction(pool, (c) => demanderTransfert(c, ctx(), n.id, titulaireId, x));
    const apres = await transaction(pool, (c) => accepterTransfert(c, ctx(), t, x));
    expect(apres.titulaire_id).toBe(x);
    expect(apres.etat).toBe('ACTIF');
    expect(apres.generation).toBe(2);
    expect(apres.echeance?.getTime()).toBe(origine.getTime());
  });

  it('DNS-07 : la base refuse un changement de titulaire sans génération ni transfert prouvé (sonde directe), et admet le transfert normal', async () => {
    const x = await orgReceveuse();
    const n = await nomActif();
    const titulaireDe = async (id: string): Promise<string | undefined> =>
      (await pool.query<{ titulaire_id: string }>('SELECT titulaire_id FROM noms WHERE id = $1', [id])).rows[0]
        ?.titulaire_id;
    // Sonde 1 : UPDATE direct du rôle applicatif, ni génération ni transfert.
    await expect(pool.query('UPDATE noms SET titulaire_id = $2 WHERE id = $1', [n.id, x])).rejects.toThrow(
      /sans génération incrémentée/,
    );
    // Sonde 2 : génération incrémentée mais aucun transfert correspondant.
    await expect(
      pool.query('UPDATE noms SET titulaire_id = $2, generation = generation + 1 WHERE id = $1', [n.id, x]),
    ).rejects.toThrow(/sans transfert accepté ou acte d.office/);
    // Sonde 3 : transfert DEMANDE (non accepté) ou à une autre partie : ne prouve rien.
    const autre = await orgReceveuse();
    const t = await transaction(pool, (c) => demanderTransfert(c, ctx(), n.id, titulaireId, x));
    await expect(
      pool.query('UPDATE noms SET titulaire_id = $2, generation = generation + 1 WHERE id = $1', [n.id, x]),
    ).rejects.toThrow(/sans transfert accepté/);
    expect(await titulaireDe(n.id)).toBe(titulaireId);
    // Transfert normal (code applicatif) : accepté, génération incrémentée.
    const apres = await transaction(pool, (c) => accepterTransfert(c, ctx(), t, x));
    expect(apres.titulaire_id).toBe(x);
    expect(apres.generation).toBe(2);
    // Une preuve ANTÉRIEURE (transaction passée) ne sert pas à un nouveau déplacement vers `autre` ni vers `x`.
    await expect(
      pool.query('UPDATE noms SET titulaire_id = $2, generation = generation + 1 WHERE id = $1', [n.id, autre]),
    ).rejects.toThrow(/sans transfert accepté/);
    // Acte d'office normal : admis.
    const d = await transaction(pool, (c) =>
      transfererDOffice(c, ctx(), n.id, autre, 'décision de justice du 2026-12-02', 'super_administrateur'),
    );
    expect(d.titulaire_id).toBe(autre);
    expect(d.generation).toBe(3);
    // Rejeu d'une preuve ANTÉRIEURE vers le MÊME receveur : le nom revient chez le cédant d'origine par acte d'office,
    // puis un UPDATE direct vers `x` s'appuie sur l'ancienne ligne ACCEPTE (cédant → x, tranchée dans une autre
    // transaction) : refusé, seule une preuve tranchée dans la transaction courante vaut.
    const retour = await transaction(pool, (c) =>
      transfererDOffice(
        c,
        ctx(),
        n.id,
        titulaireId,
        'retour au titulaire d’origine, décision du 2026-12-03',
        'super_administrateur',
      ),
    );
    expect(retour.titulaire_id).toBe(titulaireId);
    await expect(
      pool.query('UPDATE noms SET titulaire_id = $2, generation = generation + 1 WHERE id = $1', [n.id, x]),
    ).rejects.toThrow(/sans transfert accepté/);
    expect(await titulaireDe(n.id)).toBe(titulaireId);
    // La probe ne change rien au reste : écriture sans changement de titulaire (version) toujours admise.
    await expect(pool.query('UPDATE noms SET version = version + 1 WHERE id = $1', [n.id])).resolves.toBeTruthy();
  });

  it('DNS-07 : la preuve de transfert est liée au NOM : un acte d’office sur un nom ne déplace pas un autre nom de la même transaction', async () => {
    const x = await orgReceveuse();
    const n1 = await nomActif();
    const n2 = await nomActif();
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await transfererDOffice(client, ctx(), n1.id, x, 'décision de justice du 2026-12-04', 'super_administrateur');
      // Même cédant, même receveur, même transaction : seule la ligne de transfert du nom n1 existe.
      await expect(
        client.query('UPDATE noms SET titulaire_id = $2, generation = generation + 1 WHERE id = $1', [n2.id, x]),
      ).rejects.toThrow(/sans transfert accepté ou acte d.office/);
    } finally {
      await client.query('ROLLBACK').catch(() => undefined);
      client.release();
    }
    expect(
      (await pool.query<{ titulaire_id: string }>('SELECT titulaire_id FROM noms WHERE id = $1', [n2.id])).rows[0]
        ?.titulaire_id,
    ).toBe(titulaireId);
  });

  /** Tables du registre déduites du CATALOGUE : toutes celles qui portent le déclencheur de région. */
  const tablesRegion = async (): Promise<string[]> =>
    (
      await b.proprietaire.query<{ t: string }>(
        `SELECT DISTINCT c.relname AS t FROM pg_trigger g JOIN pg_class c ON c.oid = g.tgrelid
           JOIN pg_proc p ON p.oid = g.tgfoid
          WHERE p.proname = 'registre_en_ecriture' AND NOT g.tgisinternal ORDER BY 1`,
      )
    ).rows.map((r) => r.t);

  it('CLU-02 : la procédure documentée liste exactement les tables du registre portant le déclencheur de région (catalogue)', async () => {
    const tables = await tablesRegion();
    // Garde-fou : les tables historiques et les listes administrables (0033) sont bien du registre.
    for (const t of [
      'noms',
      'journal_noms',
      'enregistrements_dns',
      'transferts_noms',
      'extensions',
      'noms_reserves',
      'noms_notoires',
    ])
      expect(tables, t).toContain(t);
    const doc = readFileSync(new URL('../../infra/grappe/registre-region.md', import.meta.url), 'utf8');
    const paragraphe = /\(SQLSTATE 25006\)([\s\S]*?)quand la région/.exec(doc)?.[1] ?? '';
    const documentees = [...paragraphe.matchAll(/`([a-z_]+)`/g)].map((m) => m[1] ?? '').sort();
    expect(documentees).toEqual(tables);
    // Le nombre cité dans le texte est celui du catalogue, pas un chiffre figé.
    expect(doc).toContain(`${String(tables.length)} tables du registre`);
  });

  it('CLU-02 : le déclencheur de région refuse l’écriture sur CHACUNE des tables du registre (liste lue au catalogue)', async () => {
    const grappe = (await b.proprietaire.query<{ g: string }>("SELECT current_setting('cluster_name') AS g")).rows[0]
      ?.g;
    const TABLES_REGION = await tablesRegion();
    expect(TABLES_REGION.length).toBeGreaterThanOrEqual(10);
    const essayer = async (t: string): Promise<string | undefined> => {
      const c = await b.proprietaire.connect();
      try {
        await c.query('BEGIN');
        await c.query(`INSERT INTO ${t} DEFAULT VALUES`);
        return undefined;
      } catch (e) {
        return (e as { code?: string }).code;
      } finally {
        await c.query('ROLLBACK');
        c.release();
      }
    };
    // Région d'écriture : l'écriture n'est PAS arrêtée par le déclencheur de région (autre refus, ou aucun).
    for (const t of TABLES_REGION) expect(await essayer(t), `${t} en région mère`).not.toBe('25006');
    await b.proprietaire.query("UPDATE grappes_region SET region = 'fille-1' WHERE grappe = $1", [grappe]);
    try {
      for (const t of TABLES_REGION) expect(await essayer(t), `${t} en région fille`).toBe('25006');
    } finally {
      await b.proprietaire.query("UPDATE grappes_region SET region = 'mere' WHERE grappe = $1", [grappe]);
    }
  });

  /**
   * Deux connexions, READ COMMITTED, écritures DIRECTES (aucun code du domaine). La première écrit et tient son
   * verrou sans valider ; la seconde est lancée ; la première valide ensuite. Avec les verrous consultatifs, la
   * seconde attend puis voit la première et se refuse ; sans eux, elle ne voit rien et les deux passent.
   */
  const course = async (
    a: [string, string, string, string, number | null],
    z: [string, string, string, string, number | null],
  ): Promise<{ refusees: number }> => {
    const [c1, c2] = [await b.proprietaire.connect(), await b.proprietaire.connect()];
    const sql =
      'INSERT INTO enregistrements_dns (nom_id, sous_domaine, type, valeur, priorite) VALUES ($1, $2, $3, $4, $5)';
    let refusees = 0;
    try {
      await c1.query('BEGIN ISOLATION LEVEL READ COMMITTED');
      await c2.query('BEGIN ISOLATION LEVEL READ COMMITTED');
      await c1.query(sql, a);
      const seconde = c2.query(sql, z).then(
        () => 'ok',
        () => 'refus',
      );
      await new Promise((ok) => setTimeout(ok, 120));
      await c1.query('COMMIT');
      if ((await seconde) === 'refus') {
        refusees += 1;
        await c2.query('ROLLBACK');
      } else await c2.query('COMMIT');
    } finally {
      c1.release();
      c2.release();
    }
    return { refusees };
  };

  const ESSAIS = 40;
  const jouerCourses = async (): Promise<{ boucles: number; coexistences: number }> => {
    const x = await nomActif();
    const y = await nomActif();
    const [fx, fy] = [await fqdnDe(x.id), await fqdnDe(y.id)];
    for (let i = 0; i < ESSAIS; i++) {
      const sd = `c${String(i)}`;
      if (i % 2 === 0)
        // CNAME croisés entre deux noms : x.sd → y.sd et y.sd → x.sd.
        await course([x.id, sd, 'CNAME', `${sd}.${fy}`, null], [y.id, sd, 'CNAME', `${sd}.${fx}`, null]);
      else await course([x.id, sd, 'CNAME', fy, null], [x.id, sd, 'A', '41.79.1.7', null]);
    }
    const boucles = (
      await b.proprietaire.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM enregistrements_dns a
           JOIN enregistrements_dns z ON z.type = 'CNAME' AND z.nom_id <> a.nom_id AND z.sous_domaine = a.sous_domaine
            AND z.valeur = a.sous_domaine || '.' || (SELECT n.etiquette || '.' || e.nom FROM noms n JOIN extensions e ON e.id = n.extension_id WHERE n.id = a.nom_id)
            AND a.valeur = z.sous_domaine || '.' || (SELECT n.etiquette || '.' || e.nom FROM noms n JOIN extensions e ON e.id = n.extension_id WHERE n.id = z.nom_id)
          WHERE a.type = 'CNAME' AND a.nom_id IN ($1, $2) AND z.nom_id IN ($1, $2)`,
        [x.id, y.id],
      )
    ).rows[0]?.n;
    const coexistences = (
      await b.proprietaire.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM (
           SELECT nom_id, sous_domaine FROM enregistrements_dns WHERE nom_id IN ($1, $2)
            GROUP BY nom_id, sous_domaine
           HAVING count(*) FILTER (WHERE type = 'CNAME') > 0 AND count(*) FILTER (WHERE type <> 'CNAME') > 0) q`,
        [x.id, y.id],
      )
    ).rows[0]?.n;
    return { boucles: boucles ?? -1, coexistences: coexistences ?? -1 };
  };

  it('DNS-09 (E-21 §4) : écritures directes concurrentes — 0 boucle et 0 coexistence CNAME + A sur 40 essais ; sans verrou, le test échoue', async () => {
    expect(await jouerCourses()).toEqual({ boucles: 0, coexistences: 0 });
    // Contre-épreuve sur la base jetable de ce fichier : le déclencheur privé de ses verrous consultatifs laisse
    // passer des boucles ou des coexistences, donc l'essai ci-dessus détecte bien leur absence. Puis restauré.
    const def = (
      await b.proprietaire.query<{ d: string }>("SELECT pg_get_functiondef('controler_enregistrement'::regproc) AS d")
    ).rows[0]?.d;
    expect(def).toContain('pg_advisory_xact_lock');
    try {
      await b.proprietaire.query(def?.replaceAll('pg_advisory_xact_lock(', 'pg_try_advisory_xact_lock(') ?? '');
      const sansVerrou = await jouerCourses();
      expect(sansVerrou.boucles + sansVerrou.coexistences).toBeGreaterThan(0);
    } finally {
      await b.proprietaire.query(def ?? '');
    }
    expect(await jouerCourses()).toEqual({ boucles: 0, coexistences: 0 });
  }, 180_000);
});

describe('T2-01 — noms réservés (TDR §9.2, E-21 §1)', () => {
  const TDR = ['www', 'admin', 'api', 'ns', 'ns1', 'ns2', 'dns', 'mail', 'smtp', 'root', 'localhost', 'sonde'].concat([
    'activer',
    'support',
    'securite',
    'souverain',
  ]);
  const E21 = ['acces', 'id', 'compte', 'annuaire', 'portail', 'registre', 's3', 'ntfy', 'turn', 'wpad', 'autoconfig'];

  /** Seconde extension, créée comme la première : « dans toute extension » se prouve sur deux au moins. */
  const secondeExtension = async (): Promise<string> =>
    transaction(pool, async (c) => {
      const u =
        (await c.query<{ id: string }>('SELECT id FROM utilisateurs ORDER BY cree_le LIMIT 1')).rows[0]?.id ?? '';
      const e = await c.query<{ id: string }>('INSERT INTO extensions (nom, cree_par) VALUES ($1, $2) RETURNING id', [
        `y${randomBytes(4).toString('hex')}`,
        u,
      ]);
      const id = e.rows[0]?.id ?? '';
      await enregistrerEvenement(c, {
        agregatType: 'extension',
        agregatId: id,
        version: 1,
        type: 'extension.creee',
        donnees: {},
        correlation: id,
      });
      return id;
    });

  it('DNS-03 : tout nom réservé du TDR §9.2 et d’E-21 est refusé à la réservation (en base réelle), dans toute extension (deux extensions)', async () => {
    const extensions = [extensionId, await secondeExtension()];
    expect(new Set(extensions).size).toBe(2);
    for (const ext of extensions) {
      for (const e of [...TDR, ...E21]) {
        for (const saisie of [e, e.toUpperCase()]) {
          const err = await transaction(pool, (c) => reserver(c, ctx(), saisie, ext)).catch((x: unknown) => x);
          expect(err, `${saisie} dans ${ext}`).toMatchObject({ code: 'LABEL_INVALID', statut: 422 });
          expect((err as Error).message, saisie).toContain('RESERVE');
        }
      }
      expect(
        (
          await pool.query('SELECT 1 FROM noms WHERE extension_id = $1 AND etiquette = ANY($2)', [
            ext,
            [...TDR, ...E21],
          ])
        ).rowCount,
      ).toBe(0);
    }
  });

  it('DNS-03 : casse insensible, stockage en minuscules (TDR §9.2, E-21 §1) ; un octet hors [A-Za-z0-9-] est refusé AVANT conversion', async () => {
    const base = etiquette();
    const n = await transaction(pool, (c) => reserver(c, ctx(), base.toUpperCase(), extensionId));
    expect(n.etiquette).toBe(base);
    expect((await pool.query('SELECT etiquette FROM noms WHERE id = $1', [n.id])).rows[0]).toEqual({ etiquette: base });
    // Même nom, autre casse : conflit d'unicité (une seule ligne), et disponibilité insensible à la casse.
    await expect(transaction(pool, (c) => reserver(c, ctx(), base, extensionId))).rejects.toMatchObject({
      code: 'NAME_TAKEN',
    });
    await expect(
      transaction(pool, (c) => reserver(c, ctx(), `${base[0]?.toUpperCase() ?? ''}${base.slice(1)}`, extensionId)),
    ).rejects.toMatchObject({ code: 'NAME_TAKEN' });
    expect(await transaction(pool, (c) => disponible(c, base.toUpperCase(), extensionId))).toBe(false);
    // Aucune conversion Unicode : U+212A (signe Kelvin), « İ » et l'ESZETT ne deviennent pas des lettres ASCII.
    for (const e of ['\u212Aarim', 'İstanbul', 'straße', 'caf\u00e9', 'a b'])
      await expect(
        transaction(pool, (c) => reserver(c, ctx(), e, extensionId)),
        e,
      ).rejects.toMatchObject({
        code: 'LABEL_INVALID',
        statut: 422,
      });
    // La forme stockée reste soumise à la grammaire : majuscules ou non, « -- » et tiret en bord sont refusés.
    for (const e of ['AB--CD', '-Ab', 'Ab-'])
      await expect(
        transaction(pool, (c) => reserver(c, ctx(), e, extensionId)),
        e,
      ).rejects.toMatchObject({
        code: 'LABEL_INVALID',
      });
  });

  it('DNS-03 : la table administrable contient exactement la liste d’amorçage ; un nom voisin n’est pas réservé', async () => {
    const r = await pool.query<{ etiquette: string }>(
      "SELECT etiquette FROM noms_reserves WHERE ajoute_par = 'amorcage:0033' ORDER BY etiquette",
    );
    expect(r.rows.map((l) => l.etiquette)).toEqual([...NOMS_RESERVES_AMORCAGE].sort());
    const ok = await transaction(pool, (c) => reserver(c, ctx(), `www${randomBytes(3).toString('hex')}`, extensionId));
    expect(ok.etat).toBe('RESERVE');
  });

  it('DNS-03 : la liste des réservés est administrable — ajout effectif (toutes extensions ou une seule), droit exigé', async () => {
    const mot = `res${randomBytes(4).toString('hex')}`;
    await expect(
      transaction(pool, (c) => ajouterNomReserve(c, ctx(), ['support'], mot, null, 'réservé par essai')),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect((await transaction(pool, (c) => reserver(c, ctx(), mot, extensionId))).etat).toBe('RESERVE');
    const autre = `res${randomBytes(4).toString('hex')}`;
    await transaction(pool, (c) =>
      ajouterNomReserve(c, ctx(), ['super_administrateur'], autre, extensionId, 'réservé par essai'),
    );
    await expect(transaction(pool, (c) => reserver(c, ctx(), autre, extensionId))).rejects.toMatchObject({
      code: 'LABEL_INVALID',
    });
    const global = `res${randomBytes(4).toString('hex')}`;
    await transaction(pool, (c) =>
      ajouterNomReserve(c, ctx(), ['super_administrateur'], global, null, 'réservé par essai'),
    );
    await expect(transaction(pool, (c) => reserver(c, ctx(), global, extensionId))).rejects.toMatchObject({
      code: 'LABEL_INVALID',
    });
  });
});
