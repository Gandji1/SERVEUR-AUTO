/**
 * T3-03 — sauvegardes : BAK-01 et TST-10 (sauvegardes quotidiennes de toutes les applications actives), BAK-02
 * (manuelle, restauration complète, d'une seule base, téléchargement chiffré, suppression selon la rétention),
 * BAK-04 (chiffrement avant sortie, sommes, vérification hebdomadaire), BAK-07 (alertes), BAK-08 (configuration de
 * la supervision et registre d'images). PostgreSQL réel, chiffrement `age` réel ; le dépôt du site de sauvegarde
 * (Garage) est en mémoire : non vérifié ici. Les défauts sont injectés par le test (objet altéré, objet absent,
 * dépôt en panne, source en panne, journaux en retard) et doivent être détectés.
 */
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type pg from 'pg';
import { ErreurMetier } from '../../apps/api/src/domaine/erreurs.js';
import { ChiffreurAge, sha256 } from '../../apps/api/src/domaine/sauvegardes-chiffrement.js';
import {
  JOURS_RETENTION,
  archiverJournaux,
  evaluerAlertes,
  expirerEchues,
  planifierQuotidiennes,
  porteSauvegardes,
  restaurer,
  sauvegarder,
  segmentSuivant,
  supprimerSelonRetention,
  telecharger,
  verifierIntegrite,
  type MoteurSauvegardes,
  type PorteJournaux,
  type SegmentEnAttente,
} from '../../apps/api/src/domaine/sauvegardes.js';
import { tourSauvegardes } from '../../apps/api/src/domaine/sauvegardes-fond.js';
import { SourceDossiers, sourcePour } from '../../apps/api/src/domaine/sauvegardes-sources.js';
import { baseDeTest } from './base.js';
import {
  creerApplicationEtat,
  DepotMemoire,
  genererCles,
  octets,
  SourceMemoire,
  SourcesMemoire,
} from './sauvegardes-banc.js';

const R = new URL('../../', import.meta.url).pathname;
const MIN = 60_000;
const H = 3_600_000;
const J = 24 * H;
/** BAK-07 : 26 h, posées en dur (pas lues du code testé). */
const ABSENCE_MAX_MS = 26 * H;
const cles = genererCles();
let pool: pg.Pool;
let proprietaire: pg.Pool;
let fermer: () => Promise<void>;
let t0 = new Date();
let decalage = 0;
const alertes: { niveau: string; message: string; champs: Record<string, unknown> }[] = [];
const depot = new DepotMemoire();
const sources = new SourcesMemoire();
let journaux: PorteJournaux | undefined;

const moteur = (o: Partial<MoteurSauvegardes> = {}): MoteurSauvegardes => ({
  pool,
  depot,
  chiffreur: new ChiffreurAge(),
  destinataire: cles.destinataire,
  identite: () => Promise.resolve(cles.identite),
  sources,
  maintenant: () => new Date(t0.getTime() + decalage),
  alerter: (niveau, message, champs) => alertes.push({ niveau, message, champs }),
  ...(journaux !== undefined ? { journaux, grappes: ['g1'] } : {}),
  ...o,
});
const source = (donnees: Record<string, string>): SourceMemoire =>
  new SourceMemoire(new Map(Object.entries(donnees).map(([k, v]) => [k, octets(v)])));
const sujetDe = (id: string): `application:${string}` => `application:${id}`;
const lignes = async (sql: string, p: unknown[] = []): Promise<Record<string, unknown>[]> =>
  (await pool.query(sql, p)).rows as Record<string, unknown>[];

beforeAll(async () => {
  ({ pool, proprietaire, fermer } = await baseDeTest());
  t0 = new Date();
});
afterAll(async () => {
  await fermer();
});

describe('BAK-01, TST-10 — sauvegarde quotidienne de toute application active', () => {
  const apps: Record<string, string> = {};
  it('BAK-01 TST-10 : une sauvegarde de référence est produite pour chaque application active, aucune pour les autres', async () => {
    for (const etat of ['EN_SERVICE', 'DEGRADEE', 'ARRETEE', 'DESACTIVEE', 'BROUILLON', 'RETENTION', 'SUPPRIMEE']) {
      const id = await creerApplicationEtat(proprietaire, etat);
      apps[etat] = id;
      sources.parSujet.set(
        sujetDe(id),
        source({ principale: `SECRET-DONNEES-${etat}-principale`, annexe: `SECRET-DONNEES-${etat}-annexe` }),
      );
    }
    const bilan = await planifierQuotidiennes(moteur());
    const actives = ['EN_SERVICE', 'DEGRADEE', 'ARRETEE', 'DESACTIVEE'].map((e) => sujetDe(apps[e] ?? ''));
    expect(bilan.produites.map((p) => p.sujet).sort()).toEqual([...actives].sort());
    expect(bilan.echecs).toEqual([]);
    for (const p of bilan.produites) {
      expect(p.reference, 'première sauvegarde du sujet = référence').toBe(true);
      expect(p.elements).toEqual(['principale', 'annexe']);
    }
    const toutes = await lignes('SELECT sujet, etat, declencheur, reference FROM sauvegardes ORDER BY sujet');
    expect(toutes).toHaveLength(4);
    expect(toutes.every((l) => l['etat'] === 'REUSSIE' && l['declencheur'] === 'automatique')).toBe(true);
    for (const e of ['BROUILLON', 'RETENTION', 'SUPPRIMEE'])
      expect(toutes.some((l) => l['sujet'] === sujetDe(apps[e] ?? ''))).toBe(false);
  });

  it('BAK-01 INV-07 : rejouer le même jour ne refait rien ; le jour suivant produit une sauvegarde non référence', async () => {
    const memeJour = await planifierQuotidiennes(moteur());
    expect(memeJour.produites).toHaveLength(0);
    expect(memeJour.dejaFaites).toHaveLength(4);
    expect(await lignes('SELECT 1 FROM sauvegardes')).toHaveLength(4);
    decalage += J;
    const lendemain = await planifierQuotidiennes(moteur());
    expect(lendemain.produites).toHaveLength(4);
    expect(lendemain.produites.every((p) => !p.reference)).toBe(true);
  });

  it('BAK-01 : une sauvegarde complète de référence est reproduite chaque semaine', async () => {
    decalage += 6 * J; // jour 7 : la dernière référence date de 7 jours
    const sept = await planifierQuotidiennes(moteur());
    expect(sept.produites).toHaveLength(4);
    expect(sept.produites.every((p) => p.reference)).toBe(true);
    const refs = await lignes("SELECT count(*)::int AS n FROM sauvegardes WHERE reference AND etat = 'REUSSIE'");
    expect(refs[0]?.['n']).toBe(8);
  });

  it('BAK-01 : la porte du moteur de déploiement sauvegarde (avant migration, finale) sous la même chaîne', async () => {
    const tech = (
      await lignes('SELECT identifiant_technique FROM applications WHERE id = $1', [apps['EN_SERVICE']])
    )[0]?.['identifiant_technique'] as string;
    const porte = porteSauvegardes(moteur(), () => Promise.resolve());
    const avant = await porte.sauvegarder(tech);
    const finale = await porte.sauvegardeFinale(tech);
    const l = await lignes('SELECT id, declencheur, etat FROM sauvegardes WHERE id = ANY($1) ORDER BY declencheur', [
      [avant.id, finale.id],
    ]);
    expect(l.map((x) => [x['declencheur'], x['etat']])).toEqual([
      ['finale', 'REUSSIE'],
      ['pre_migration', 'REUSSIE'],
    ]);
    await expect(porte.sauvegarder('inconnue-00000000')).rejects.toMatchObject({ code: 'APPLICATION_NOT_FOUND' });
  });

  it('BAK-01 TST-10 : une panne d’une application n’empêche pas les autres ; la tentative est reprise puis réussit', async () => {
    decalage += J;
    const mauvais = sources.parSujet.get(sujetDe(apps['ARRETEE'] ?? '')) as SourceMemoire;
    mauvais.panne = new Error('disque illisible');
    const avantAlertes = alertes.length;
    const bilan = await planifierQuotidiennes(moteur());
    expect(bilan.produites).toHaveLength(3);
    expect(bilan.echecs).toEqual([{ sujet: sujetDe(apps['ARRETEE'] ?? ''), code: 'BACKUP_FAILED' }]);
    const echec = await lignes("SELECT id, erreur_code, etat FROM sauvegardes WHERE etat = 'ECHEC'");
    expect(echec).toHaveLength(1);
    expect(echec[0]?.['erreur_code']).toBe('BACKUP_ECHEC');
    expect(alertes.slice(avantAlertes).filter((a) => a.message.includes('sauvegarde échouée'))).toHaveLength(1);
    mauvais.panne = undefined;
    const reprise = await planifierQuotidiennes(moteur());
    expect(reprise.produites.map((p) => p.sujet)).toEqual([sujetDe(apps['ARRETEE'] ?? '')]);
  });
});

describe('BAK-04 — chiffrement avant sortie, sommes de contrôle, vérification hebdomadaire', () => {
  it('BAK-04 : la lecture brute du dépôt ne contient aucun clair ; les sommes du catalogue sont celles des objets', async () => {
    expect(depot.objets.size).toBeGreaterThan(8);
    for (const [cle, o] of depot.objets) {
      expect(Buffer.from(o).includes('SECRET-DONNEES'), cle).toBe(false);
      expect(Buffer.from(o).subarray(0, 21).toString('latin1'), cle).toBe('age-encryption.org/v1');
    }
    const els = await lignes('SELECT cle_depot, sha256_chiffre, taille_chiffree FROM elements_sauvegarde');
    for (const e of els) {
      const o = depot.objets.get(e['cle_depot'] as string);
      expect(o).toBeDefined();
      expect(sha256(o ?? new Uint8Array())).toBe(e['sha256_chiffre']);
      expect(o?.length).toBe(Number(e['taille_chiffree']));
    }
  });

  it('BAK-04 : le destinataire (clé publique) ne déchiffre pas ; l’identité du site de sauvegarde restitue le clair', async () => {
    const e = (await lignes('SELECT cle_depot, sha256_clair FROM elements_sauvegarde LIMIT 1'))[0] as {
      cle_depot: string;
      sha256_clair: string;
    };
    const chiffre = depot.objets.get(e.cle_depot) ?? new Uint8Array();
    const c = new ChiffreurAge();
    await expect(c.dechiffrer(chiffre, genererCles().identite)).rejects.toThrow();
    expect(sha256(await c.dechiffrer(chiffre, cles.identite))).toBe(e.sha256_clair);
  });

  it('BAK-04 : un destinataire invalide est refusé, rien n’est déposé en clair', async () => {
    const avant = depot.objets.size;
    const id = await creerApplicationEtat(proprietaire, 'EN_SERVICE');
    sources.parSujet.set(sujetDe(id), source({ x: 'SECRET-CLAIR' }));
    await expect(
      sauvegarder(moteur({ destinataire: 'pas-une-cle' }), sujetDe(id), { declencheur: 'manuelle', auteur: 'essai' }),
    ).rejects.toMatchObject({ code: 'BACKUP_FAILED' });
    expect(depot.objets.size).toBe(avant);
    expect(
      (await lignes('SELECT erreur_code FROM sauvegardes WHERE sujet = $1', [sujetDe(id)]))[0]?.['erreur_code'],
    ).toBe('BACKUP_ECHEC');
  });

  it('BAK-04 : un objet déjà déposé n’est jamais écrasé', async () => {
    const id = await creerApplicationEtat(proprietaire, 'EN_SERVICE');
    sources.parSujet.set(sujetDe(id), source({ x: 'SECRET-CLAIR' }));
    depot.existeToujours = true;
    try {
      await expect(
        sauvegarder(moteur(), sujetDe(id), { declencheur: 'manuelle', auteur: 'essai' }),
      ).rejects.toMatchObject({ code: 'BACKUP_FAILED' });
    } finally {
      depot.existeToujours = false;
    }
    expect(
      (await lignes('SELECT erreur_code FROM sauvegardes WHERE sujet = $1', [sujetDe(id)]))[0]?.['erreur_code'],
    ).toBe('BACKUP_OBJECT_EXISTS');
  });

  it('BAK-04 : la vérification hebdomadaire détecte un objet altéré et un objet absent, une seule fois par semaine', async () => {
    const m = moteur();
    const sain = await verifierIntegrite(m);
    expect(sain.anomalies).toEqual([]);
    expect(sain.conformes).toBe(sain.verifies);
    expect(sain.verifies).toBeGreaterThan(8);
    expect((await verifierIntegrite(m)).verifies, 'déjà vérifiés cette semaine').toBe(0);
    // Défauts injectés : un octet altéré, un objet disparu.
    const cles2 = [...depot.objets.keys()];
    const [alteree, perdue] = [cles2[0] ?? '', cles2[1] ?? ''];
    const o = depot.objets.get(alteree) ?? new Uint8Array();
    o[o.length - 1] = (o[o.length - 1] ?? 0) ^ 0xff;
    depot.objets.delete(perdue);
    decalage += 8 * J;
    const avant = alertes.length;
    const bilan = await verifierIntegrite(m);
    expect(bilan.anomalies.map((a) => a.resultat).sort()).toEqual(['absent', 'corrompu']);
    expect(alertes.slice(avant).filter((a) => a.message.includes('BAK-04'))).toHaveLength(2);
    // Même défaut, même semaine : pas de nouvelle alerte ; un nouveau contrôle une semaine plus tard le signale encore sans doublon.
    decalage += 8 * J;
    const avant2 = alertes.length;
    await verifierIntegrite(m);
    expect(alertes.slice(avant2).filter((a) => a.message.includes('BAK-04'))).toHaveLength(0);
  });

  it('BAK-04 : sans l’identité de restauration la vérification ne contrôle que les sommes du chiffré', async () => {
    decalage += 8 * J;
    const bilan = await verifierIntegrite(moteur({ identite: undefined }));
    const profondeur = await lignes('SELECT DISTINCT profondeur FROM verifications_sauvegarde ORDER BY 1');
    expect(bilan.verifies).toBeGreaterThan(0);
    expect(profondeur.map((p) => p['profondeur'])).toEqual(['dechiffrement', 'somme']);
  });
});

describe('BAK-02 — fonctions : manuelle, restauration complète, d’une seule base, téléchargement, rétention', () => {
  let id = '';
  let src: SourceMemoire;
  let sauvegardeId = '';
  beforeAll(async () => {
    id = await creerApplicationEtat(proprietaire, 'EN_SERVICE');
    src = source({ base_a: 'SECRET-A-ligne1', base_b: 'SECRET-B-ligne1', base_c: 'SECRET-C-ligne1' });
    sources.parSujet.set(sujetDe(id), src);
    const r = await sauvegarder(moteur(), sujetDe(id), { declencheur: 'manuelle', auteur: 'oidc:proprietaire' });
    sauvegardeId = r.id;
  });

  it('BAK-02 : une sauvegarde manuelle est une sauvegarde complète de référence, conservée 86 jours', async () => {
    const l = (
      await lignes('SELECT declencheur, reference, etat, retention_jusqu_a, fin FROM sauvegardes WHERE id = $1', [
        sauvegardeId,
      ])
    )[0] as { declencheur: string; reference: boolean; etat: string; retention_jusqu_a: Date; fin: Date };
    expect([l.declencheur, l.reference, l.etat]).toEqual(['manuelle', true, 'REUSSIE']);
    expect(Math.round((l.retention_jusqu_a.getTime() - l.fin.getTime()) / J)).toBe(86);
  });

  it('BAK-02 : restauration complète — tous les éléments, vers l’origine, le clair est identique', async () => {
    const r = await restaurer(moteur(), { sauvegardeId, cible: { lieu: 'origine' }, auteur: 'oidc:proprietaire' });
    expect(r.restaures).toEqual(['base_a', 'base_b', 'base_c']);
    expect(src.restaurations.map((x) => new TextDecoder().decode(x.octets))).toEqual([
      'SECRET-A-ligne1',
      'SECRET-B-ligne1',
      'SECRET-C-ligne1',
    ]);
    expect(src.restaurations.every((x) => x.cible.lieu === 'origine')).toBe(true);
    expect((await lignes("SELECT 1 FROM journal_audit WHERE action = 'sauvegarde.restaurer'")).length).toBeGreaterThan(
      0,
    );
  });

  it('BAK-02 : restauration d’UNE seule base vers un espace isolé — les autres ne sont pas touchées', async () => {
    src.restaurations.length = 0;
    const r = await restaurer(moteur(), {
      sauvegardeId,
      elements: ['base_b'],
      cible: { lieu: 'isole', espace: 'essai1' },
      auteur: 'oidc:proprietaire',
    });
    expect(r.restaures).toEqual(['base_b']);
    expect(src.restaurations).toHaveLength(1);
    expect(src.restaurations[0]?.nom).toBe('base_b');
    expect(src.restaurations[0]?.cible).toEqual({ lieu: 'isole', espace: 'essai1' });
    await expect(
      restaurer(moteur(), { sauvegardeId, elements: ['base_z'], cible: { lieu: 'origine' }, auteur: 'x' }),
    ).rejects.toMatchObject({ code: 'BACKUP_ELEMENT_NOT_FOUND' });
  });

  it('BAK-02 BAK-04 : sans l’identité du site de sauvegarde, aucune restauration ; un objet altéré ne restaure rien', async () => {
    src.restaurations.length = 0;
    await expect(
      restaurer(moteur({ identite: undefined }), { sauvegardeId, cible: { lieu: 'origine' }, auteur: 'x' }),
    ).rejects.toMatchObject({ code: 'RESTORE_KEY_UNAVAILABLE' });
    const cle = (
      await lignes('SELECT cle_depot FROM elements_sauvegarde WHERE sauvegarde_id = $1 AND nom = $2', [
        sauvegardeId,
        'base_c',
      ])
    )[0]?.['cle_depot'] as string;
    const o = depot.objets.get(cle) ?? new Uint8Array();
    const sauve = o.slice();
    o[40] = (o[40] ?? 0) ^ 1;
    await expect(restaurer(moteur(), { sauvegardeId, cible: { lieu: 'origine' }, auteur: 'x' })).rejects.toMatchObject({
      code: 'BACKUP_CORRUPTED',
    });
    expect(src.restaurations, 'aucune écriture avant le contrôle de tous les éléments').toHaveLength(0);
    depot.objets.set(cle, sauve);
  });

  it('BAK-02 : le téléchargement est chiffré, sa somme est contrôlée, il est audité', async () => {
    const d = await telecharger(moteur(), { sauvegardeId, element: 'base_a', auteur: 'oidc:proprietaire' });
    expect(Buffer.from(d.octets).includes('SECRET-A')).toBe(false);
    expect(sha256(d.octets)).toBe(d.sha256);
    expect(new TextDecoder().decode(await new ChiffreurAge().dechiffrer(d.octets, cles.identite))).toBe(
      'SECRET-A-ligne1',
    );
    expect(
      (await lignes("SELECT 1 FROM journal_audit WHERE action = 'sauvegarde.telecharger'")).length,
    ).toBeGreaterThan(0);
    await expect(telecharger(moteur(), { sauvegardeId, element: 'nope', auteur: 'x' })).rejects.toMatchObject({
      code: 'BACKUP_ELEMENT_NOT_FOUND',
    });
  });

  it('BAK-02 : la suppression suit la rétention — refusée avant l’échéance et pour la dernière sauvegarde, puis demandée au site', async () => {
    await expect(supprimerSelonRetention(moteur(), sauvegardeId)).rejects.toMatchObject({ code: 'RETENTION_ACTIVE' });
    // Une seconde sauvegarde (non référence : automatique), puis 87 jours plus tard.
    decalage += MIN;
    const seconde = await sauvegarder(moteur(), sujetDe(id), { declencheur: 'automatique', auteur: 'essai' });
    decalage += 87 * J;
    await expect(supprimerSelonRetention(moteur(), seconde.id), 'la dernière réussie reste').rejects.toMatchObject({
      code: 'LAST_BACKUP',
    });
    await supprimerSelonRetention(moteur(), sauvegardeId);
    const l = (await lignes('SELECT etat, expiree_le FROM sauvegardes WHERE id = $1', [sauvegardeId]))[0];
    expect(l?.['etat']).toBe('EXPIREE');
    expect(l?.['expiree_le']).toBeInstanceOf(Date);
    expect(depot.objets.size, 'le dépôt n’est pas purgé par la grappe (BAK-05)').toBeGreaterThan(0);
    await expect(restaurer(moteur(), { sauvegardeId, cible: { lieu: 'origine' }, auteur: 'x' })).rejects.toMatchObject({
      code: 'BACKUP_NOT_RESTORABLE',
    });
  });

  it('BAK-02 : la rétention de 30 jours s’applique à une sauvegarde quotidienne ; expirerEchues les traite en lot', async () => {
    expect(JOURS_RETENTION).toBe(30);
    const n = await expirerEchues(moteur());
    expect(n).toBeGreaterThan(0);
    const restantes = await lignes(
      "SELECT sujet, count(*)::int AS n FROM sauvegardes WHERE etat = 'REUSSIE' GROUP BY sujet",
    );
    expect(restantes.length, 'chaque sujet garde sa dernière sauvegarde réussie').toBeGreaterThan(3);
  });

  it('BAK-02 : la base refuse de réécrire une sauvegarde terminée ou de la supprimer', async () => {
    const r = await sauvegarder(moteur(), sujetDe(id), { declencheur: 'manuelle', auteur: 'essai' });
    await expect(pool.query("UPDATE sauvegardes SET etat = 'EN_COURS' WHERE id = $1", [r.id])).rejects.toMatchObject({
      code: '42501',
    });
    await expect(
      pool.query("UPDATE sauvegardes SET etat = 'ECHEC', erreur_code = 'X_Y_Z' WHERE id = $1", [r.id]),
    ).rejects.toMatchObject({ code: '42501' });
    await expect(proprietaire.query('DELETE FROM sauvegardes WHERE id = $1', [r.id])).rejects.toMatchObject({
      code: '42501',
    });
    await expect(proprietaire.query('TRUNCATE sauvegardes CASCADE')).rejects.toMatchObject({ code: '42501' });
    await expect(proprietaire.query('DELETE FROM elements_sauvegarde')).rejects.toMatchObject({ code: '42501' });
  });
});

describe('BAK-07 — alertes de sauvegarde', () => {
  it('BAK-07 : absente depuis 26 h — pas d’alerte à 25 h 59, une seule à 26 h, une nouvelle seulement après un nouveau succès', async () => {
    const id = await creerApplicationEtat(proprietaire, 'EN_SERVICE');
    sources.parSujet.set(sujetDe(id), source({ x: 'donnee' }));
    const base = decalage;
    const ok = await sauvegarder(moteur(), sujetDe(id), { declencheur: 'automatique', auteur: 'essai' });
    expect(ok.dejaFaite).toBe(false);
    const absentes = async (): Promise<number> =>
      (await evaluerAlertes(moteur())).filter((a) => a.cle.startsWith(`absente:${sujetDe(id)}`)).length;
    decalage = base + ABSENCE_MAX_MS - MIN;
    expect(await absentes()).toBe(0);
    decalage = base + ABSENCE_MAX_MS;
    expect(await absentes()).toBe(1);
    decalage = base + ABSENCE_MAX_MS + 3 * H;
    expect(await absentes(), 'même incident : pas de doublon').toBe(0);
    // Nouveau succès, puis nouvelle absence : nouvelle alerte.
    await sauvegarder(moteur(), sujetDe(id), { declencheur: 'manuelle', auteur: 'essai' });
    decalage += ABSENCE_MAX_MS;
    expect(await absentes()).toBe(1);
  });

  it('BAK-07 : une application qui n’a jamais été sauvegardée est alertée 26 h après sa mise en service, pas avant', async () => {
    const id = await creerApplicationEtat(proprietaire, 'DEGRADEE');
    const cree = (await lignes('SELECT cree_le FROM applications WHERE id = $1', [id]))[0]?.['cree_le'] as Date;
    const fn = (ms: number): MoteurSauvegardes => moteur({ maintenant: () => new Date(cree.getTime() + ms) });
    const a = async (ms: number): Promise<number> =>
      (await evaluerAlertes(fn(ms))).filter((x) => x.cle.startsWith(`absente:${sujetDe(id)}`)).length;
    expect(await a(ABSENCE_MAX_MS - MIN)).toBe(0);
    expect(await a(ABSENCE_MAX_MS)).toBe(1);
  });

  it('BAK-07 : une sauvegarde échouée est alertée une fois, avec son code, sans fuite de donnée', async () => {
    const id = await creerApplicationEtat(proprietaire, 'EN_SERVICE');
    const s = source({ x: 'SECRET-PANNE' });
    s.panne = new Error('SECRET-PANNE dans le message');
    sources.parSujet.set(sujetDe(id), s);
    const avant = alertes.length;
    await expect(
      sauvegarder(moteur(), sujetDe(id), { declencheur: 'manuelle', auteur: 'essai' }),
    ).rejects.toBeInstanceOf(ErreurMetier);
    const nouvelles = alertes.slice(avant);
    expect(nouvelles).toHaveLength(1);
    expect(nouvelles[0]?.niveau).toBe('erreur');
    expect(JSON.stringify(nouvelles[0])).not.toContain('SECRET-PANNE');
    const rejouees = await evaluerAlertes(moteur());
    expect(
      rejouees.filter((x) => x.message.includes(sujetDe(id)) && x.message.includes('sauvegarde échouée')),
      'déjà alertée : pas de doublon',
    ).toHaveLength(0);
  });

  it('BAK-07 : une sauvegarde restée « en cours » (processus mort) devient un échec alerté et est reprise', async () => {
    const id = await creerApplicationEtat(proprietaire, 'EN_SERVICE');
    sources.parSujet.set(sujetDe(id), source({ x: 'donnee' }));
    await pool.query(
      "INSERT INTO sauvegardes (sujet, application_id, declencheur, jour, auteur, debut) VALUES ($1, $2, 'automatique', $3, 'essai', $4)",
      [
        sujetDe(id),
        id,
        new Date(t0.getTime() + decalage).toISOString().slice(0, 10),
        new Date(t0.getTime() + decalage - 3 * H),
      ],
    );
    const avant = alertes.length;
    const bilan = await planifierQuotidiennes(moteur());
    expect(bilan.produites.map((p) => p.sujet)).toContain(sujetDe(id));
    expect(alertes.slice(avant).some((a) => a.message.includes('sauvegarde interrompue'))).toBe(true);
    expect(
      (await lignes("SELECT erreur_code FROM sauvegardes WHERE sujet = $1 AND etat = 'ECHEC'", [sujetDe(id)]))[0]?.[
        'erreur_code'
      ],
    ).toBe('BACKUP_INTERROMPUE');
  });

  describe('archivage des journaux', () => {
    const attente: SegmentEnAttente[] = [];
    const acquittes: string[] = [];
    const porte: PorteJournaux = {
      enAttente: () => Promise.resolve([...attente]),
      lire: (_g, s) => Promise.resolve(octets(`SECRET-WAL-${s}`)),
      acquitter: (_g, s) => {
        acquittes.push(s);
        const i = attente.findIndex((a) => a.nom === s);
        if (i >= 0) attente.splice(i, 1);
        return Promise.resolve();
      },
    };
    const horloge = (): Date => new Date(t0.getTime() + decalage);
    beforeAll(() => {
      journaux = porte;
    });
    const jaunes = async (): Promise<string[]> =>
      (await evaluerAlertes(moteur({ journaux: porte, grappes: ['g1'] }))).map(
        (a) => `${a.niveau}:${a.cle.split(':')[2] ?? ''}`,
      );

    it('BAK-07 : retard d’archivage — rien à 5 min, alerte au-delà de 5 min (E-25), erreur au-delà de 15 min (TDR), une fois chacun', async () => {
      const nom = '000000010000000000000005';
      attente.push({ nom, produitLe: new Date(horloge().getTime() - 5 * MIN) });
      expect(await jaunes()).toEqual([]);
      decalage += 1000;
      expect(await jaunes()).toEqual(['alerte:alerte']);
      expect(await jaunes(), 'pas de doublon').toEqual([]);
      decalage += 10 * MIN;
      expect(await jaunes()).toEqual(['erreur:erreur']);
      attente.length = 0;
    });

    it('BAK-07 : un dépôt en panne laisse les segments en attente (non acquittés) et le retard est alerté ; la reprise archive tout', async () => {
      const a = '000000010000000000000010';
      const b = '000000010000000000000011';
      attente.push({ nom: a, produitLe: horloge() }, { nom: b, produitLe: horloge() });
      depot.panne = new Error('dépôt injoignable');
      await expect(archiverJournaux(moteur({ journaux: porte }), 'g1')).rejects.toThrow('dépôt injoignable');
      expect(acquittes).not.toContain(a);
      expect(attente).toHaveLength(2);
      decalage += 6 * MIN;
      expect((await jaunes()).sort()).toEqual(['alerte:alerte']);
      depot.panne = undefined;
      const r = await archiverJournaux(moteur({ journaux: porte }), 'g1');
      expect(r.archives).toBe(2);
      expect(acquittes).toEqual([a, b]);
      expect(attente).toHaveLength(0);
      const k = depot.objets.get(`journaux/g1/${a}.age`) ?? new Uint8Array();
      expect(Buffer.from(k).includes('SECRET-WAL')).toBe(false);
      expect(await lignes('SELECT segment FROM journaux_archives ORDER BY segment')).toHaveLength(2);
    });

    it('BAK-07 : la continuité des journaux se calcule sur la taille de segment (passage au journal suivant)', () => {
      expect(segmentSuivant('0000000100000000000000FF')).toBe('000000010000000100000000');
      expect(segmentSuivant('000000010000000000000005')).toBe('000000010000000000000006');
      expect(segmentSuivant('000000010000000000000FFF', 1024 * 1024)).toBe('000000010000000100000000');
    });
  });
});

describe('BAK-08 — configuration de la supervision et registre d’images : même rigueur que les données applicatives', () => {
  const dossiers = mkdtempSync(join(tmpdir(), 'h1-bak08-'));
  const supervision = join(dossiers, 'supervision');
  const registre = join(dossiers, 'registre');
  afterAll(() => {
    rmSync(dossiers, { recursive: true, force: true });
  });

  it('BAK-08 TST-10 : les deux sujets sont sauvegardés chaque jour (référence, chiffrés), l’absence est alertée dès le départ', async () => {
    cpSync(join(R, 'infra/supervision/prometheus'), join(supervision, 'prometheus'), { recursive: true });
    cpSync(join(R, 'infra/supervision/alertmanager'), join(supervision, 'alertmanager'), { recursive: true });
    mkdirSync(join(registre, 'blobs'), { recursive: true });
    writeFileSync(join(registre, 'blobs', 'sha256-aaa'), 'SECRET-COUCHE-IMAGE-1');
    writeFileSync(join(registre, 'index.json'), '{"manifests":[]}');
    sources.parSujet.set(
      'plateforme:supervision',
      sourcePour(
        new SourceDossiers({
          regles: join(supervision, 'prometheus'),
          alertmanager: join(supervision, 'alertmanager'),
        }),
      ),
    );
    sources.parSujet.set('plateforme:registre-images', sourcePour(new SourceDossiers({ registre })));
    const m = moteur({ sujetsPlateforme: ['supervision', 'registre-images'] });
    const sansSauvegarde = (await evaluerAlertes(m)).filter((a) => a.cle.startsWith('absente:plateforme:'));
    expect(sansSauvegarde.map((a) => a.cle.split(':')[2]).sort()).toEqual(['registre-images', 'supervision']);
    decalage += J;
    const bilan = await planifierQuotidiennes(m);
    const plateforme = bilan.produites.filter((p) => p.sujet.startsWith('plateforme:'));
    expect(plateforme.map((p) => p.sujet).sort()).toEqual(['plateforme:registre-images', 'plateforme:supervision']);
    expect(plateforme.every((p) => p.reference)).toBe(true);
    for (const e of await lignes(
      "SELECT cle_depot FROM elements_sauvegarde WHERE cle_depot LIKE 'sauvegardes/plateforme/%'",
    )) {
      const o = depot.objets.get(e['cle_depot'] as string) ?? new Uint8Array();
      expect(Buffer.from(o).includes('SECRET-COUCHE'), 'aucun clair hors du site').toBe(false);
      expect(Buffer.from(o).includes('alertname')).toBe(false);
    }
  });

  it('BAK-08 : les règles d’alerte et le registre se restaurent à l’identique (espace isolé, puis origine après perte)', async () => {
    const m = moteur({ sujetsPlateforme: ['supervision', 'registre-images'] });
    const sup = (
      await lignes(
        "SELECT id FROM sauvegardes WHERE sujet = 'plateforme:supervision' AND etat = 'REUSSIE' ORDER BY debut DESC",
      )
    )[0]?.['id'] as string;
    const reg = (
      await lignes(
        "SELECT id FROM sauvegardes WHERE sujet = 'plateforme:registre-images' AND etat = 'REUSSIE' ORDER BY debut DESC",
      )
    )[0]?.['id'] as string;
    await restaurer(m, {
      sauvegardeId: sup,
      elements: ['regles'],
      cible: { lieu: 'isole', espace: 'essai' },
      auteur: 'x',
    });
    const attendu = readFileSync(join(supervision, 'prometheus/regles/alertes.yml'));
    expect(readFileSync(join(supervision, 'prometheus.isole-essai/regles/alertes.yml')).equals(attendu)).toBe(true);
    // Perte : règles effacées et blob corrompu, puis restauration à l'origine.
    rmSync(join(supervision, 'prometheus/regles'), { recursive: true });
    writeFileSync(join(registre, 'blobs', 'sha256-aaa'), 'ALTERE');
    await restaurer(m, { sauvegardeId: sup, elements: ['regles'], cible: { lieu: 'origine' }, auteur: 'x' });
    await restaurer(m, { sauvegardeId: reg, cible: { lieu: 'origine' }, auteur: 'x' });
    expect(readFileSync(join(supervision, 'prometheus/regles/alertes.yml')).equals(attendu)).toBe(true);
    expect(readFileSync(join(registre, 'blobs', 'sha256-aaa'), 'utf8')).toBe('SECRET-COUCHE-IMAGE-1');
    expect(existsSync(join(supervision, 'alertmanager'))).toBe(true);
  });

  it('BAK-08 BAK-04 : la vérification hebdomadaire couvre aussi ces objets ; une altération est détectée', async () => {
    decalage += 8 * J;
    const cle = (
      await lignes(
        "SELECT cle_depot FROM elements_sauvegarde WHERE cle_depot LIKE 'sauvegardes/plateforme/registre-images/%' LIMIT 1",
      )
    )[0]?.['cle_depot'] as string;
    const o = depot.objets.get(cle) ?? new Uint8Array();
    o[o.length - 2] = (o[o.length - 2] ?? 0) ^ 0xff;
    const bilan = await verifierIntegrite(moteur());
    expect(bilan.anomalies.some((a) => a.objet.startsWith('plateforme:registre-images'))).toBe(true);
  });
});

describe('BAK-01 BAK-07 — tâche de fond', () => {
  it('BAK-01 : un tour planifie, archive, vérifie, applique la rétention et évalue les alertes ; une étape en panne est alertée sans arrêter les autres', async () => {
    decalage += 2 * J;
    const avant = alertes.length;
    const bilan = await tourSauvegardes(moteur({ journaux: undefined, grappes: [] }));
    expect(bilan?.planification?.produites.length).toBeGreaterThan(3);
    expect(bilan?.verifies).toBeGreaterThan(0);
    // Étape en panne : la source des journaux échoue, le reste du tour s'exécute.
    const casse: PorteJournaux = {
      enAttente: () => Promise.reject(new Error('journal illisible')),
      lire: () => Promise.reject(new Error('x')),
      acquitter: () => Promise.resolve(),
    };
    decalage += J;
    const b2 = await tourSauvegardes(moteur({ journaux: casse, grappes: ['g1'] }));
    expect(b2?.planification?.produites.length).toBeGreaterThan(3);
    expect(alertes.slice(avant).some((a) => a.message.includes('étape en échec (archivage g1)'))).toBe(true);
    expect(alertes.slice(avant).some((a) => a.message.includes('étape en échec (alertes)'))).toBe(true);
  });
});
