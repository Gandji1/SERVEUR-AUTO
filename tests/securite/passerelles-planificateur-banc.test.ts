/**
 * T2-05 — planificateur des passerelles sur composants RÉELS : base PostgreSQL migrée (0040), passerelle Caddy + Coraza
 * construite par infra/passerelle/Dockerfile (ENTRYPOINT réel), planificateur démarré (demarrerPlanificateurPasserelles) avec
 * la porte réelle (lecture du registre, `docker exec -i` + appliquer.sh). Certificats internes de Caddy (le banc n'essaie
 * pas ACME : jugé par passerelles-banc.test.ts). Horloge injectée pour J+14.
 * Aucun geste humain après le démarrage : les changements du registre arrivent par la base seulement.
 */
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { transaction } from '../../apps/api/src/donnees/base.js';
import { enregistrerEvenement } from '../../apps/api/src/donnees/evenements.js';
import { approuverDerogation, demanderDerogation } from '../../apps/api/src/domaine/derogations.js';
import { demarrerPlanificateurPasserelles } from '../../apps/api/src/domaine/passerelles.js';
import { portePasserelle } from '../../apps/api/src/infra/passerelle-porte.js';
import { baseDeTest } from '../integration/base.js';
import {
  attendre,
  construireImage,
  docker,
  lancerPasserelle,
  ouvrirBanc,
  racineInterne,
  requete,
  type Banc,
} from './passerelles-banc-outils.js';

const sfx = randomBytes(4).toString('hex');
const IMAGE = `a5-passerelle:plan-${sfx}`;
const GW = `a5-pass-plan-${sfx}`;
const J = 86_400_000;
const N1 = '/?x=<script>alert(1)</script>';
const N2 = '/?a=1%20or%201'; // règle CRS 942390, niveau de paranoïa 2

let pool: pg.Pool;
let proprietaire: pg.Pool;
let fermerBase: () => Promise<void>;
let banc: Banc;
let dossier = '';
let ip = '';
let racine = '';
let arreter: () => Promise<void> = () => Promise.resolve();
let decalageMs = 0;
const alertes: string[] = [];
let n = 0;

const statut = async (nom: string, chemin = '/'): Promise<number> => {
  // La racine de l'autorité interne n'existe qu'une fois la première configuration appliquée.
  if (!racine.includes('BEGIN CERTIFICATE')) racine = racineInterne(GW);
  if (!racine.includes('BEGIN CERTIFICATE')) return 0;
  return (await requete(ip, nom, racine, { chemin }).catch(() => ({ statut: 0, corps: '' }))).statut;
};

const compte = (role: string | null): Promise<string> => {
  n++;
  return transaction(proprietaire, async (c) => {
    const u = (
      await c.query<{ id: string }>(
        "INSERT INTO utilisateurs (sujet_oidc, realm) VALUES ($1, 'plateforme') RETURNING id",
        [`plan-${sfx}-${String(n)}`],
      )
    ).rows[0]?.id as string;
    await enregistrerEvenement(c, {
      agregatType: 'utilisateur',
      agregatId: u,
      version: 1,
      type: 'utilisateur.cree',
      donnees: {},
      correlation: 'essai',
    });
    if (role !== null) await c.query('INSERT INTO appartenances (utilisateur_id, role) VALUES ($1, $2)', [u, role]);
    return u;
  });
};

beforeAll(async () => {
  ({ pool, proprietaire, fermer: fermerBase } = await baseDeTest());
  construireImage(IMAGE);
  banc = await ouvrirBanc(`a5-pass-plan-${sfx}`);
  dossier = mkdtempSync(join(tmpdir(), 'a5-pass-plan-'));
  ip = lancerPasserelle(IMAGE, GW, banc, dossier, ['ancien.bni', 'neuf.bni', 'tard.bni']);
  await proprietaire.query(
    `INSERT INTO routes_passerelle (nom, region, amont, en_ligne_le) VALUES ('ancien.bni', 'region-b', $1, now() - interval '20 days')`,
    [banc.amont],
  );
  await proprietaire.query("INSERT INTO parametres_derogation (cle, valeur) VALUES ('duree_max_secondes', 2592000)");
  arreter = demarrerPlanificateurPasserelles(
    portePasserelle({ pool, region: 'region-b', cibles: [['docker', 'exec', '-i', GW]] }),
    () => ({
      socketAdmin: '/run/passerelle/admin.sock',
      dossierJournal: '/var/log/passerelle',
      dossierDonnees: '/data',
      certificatsInternes: true,
    }),
    (m, champs) => alertes.push(`${m} ${JSON.stringify(champs)}`),
    700,
    () => new Date(Date.now() + decalageMs),
  );
}, 600_000);

afterAll(async () => {
  await arreter();
  docker(['rm', '-f', GW]);
  docker(['rmi', '-f', IMAGE]);
  banc.nettoyer();
  if (dossier !== '') rmSync(dossier, { recursive: true, force: true });
  await fermerBase();
}, 120_000);

describe('SEC-10 / PKI-07 — le planificateur applique le registre sans action humaine', () => {
  it('PKI-07 : la passerelle démarre sans route ; le planificateur lit le registre et la fait servir le site existant ; le niveau 2 bloque (site de plus de 14 jours)', async () => {
    await attendre(async () => (await statut('ancien.bni')) === 200, 120_000, 'ancien.bni servi par la passerelle');
    racine = racineInterne(GW);
    expect(racine).toContain('BEGIN CERTIFICATE');
    await attendre(async () => (await statut('ancien.bni', N2)) === 403, 20_000, 'niveau 2 bloquant');
    expect(await statut('ancien.bni', N1)).toBe(403);
  }, 180_000);

  it('PKI-07 : une route ajoutée au registre pendant que le planificateur tourne est servie ensuite, sans action humaine ; un site désactivé n’est plus servi', async () => {
    expect(await statut('neuf.bni')).toBe(0);
    await pool.query("INSERT INTO routes_passerelle (nom, region, amont) VALUES ('neuf.bni', 'region-b', $1)", [
      banc.amont,
    ]);
    await attendre(async () => (await statut('neuf.bni')) === 200, 60_000, 'neuf.bni servi');
    // Mise en ligne à l'instant : niveau 1 seul bloque, le niveau 2 est évalué sans bloquer (détection).
    expect(await statut('neuf.bni', N1)).toBe(403);
    expect(await statut('neuf.bni', N2)).toBe(200);
    await pool.query("UPDATE routes_passerelle SET actif = false, version = version + 1 WHERE nom = 'neuf.bni'");
    await attendre(async () => (await statut('neuf.bni')) !== 200, 60_000, 'neuf.bni retiré');
    expect(await statut('ancien.bni')).toBe(200);
    await pool.query("UPDATE routes_passerelle SET actif = true, version = version + 1 WHERE nom = 'neuf.bni'");
    await attendre(async () => (await statut('neuf.bni')) === 200, 60_000, 'neuf.bni rétabli');
  }, 240_000);

  it('SEC-10 : une dérogation approuvée par un autre compte rétablit le niveau 1 ; sa révocation rétablit le blocage du niveau 2, sans action humaine', async () => {
    const demandeur = await compte(null);
    const approbateur = await compte('super_administrateur');
    const x = (u: string) => ({ auteur: `oidc:${u}`, correlation: 'essai', utilisateurId: u });
    const demandeId = await transaction(pool, (c) =>
      demanderDerogation(c, x(demandeur), {
        routeId: undefined as never,
        niveauBloquantMax: 1,
        dureeSecondes: 10 * 86_400,
        motif: 'faux positifs du formulaire de commande',
      }),
    ).catch(() => '');
    expect(demandeId).toBe(''); // identifiant de route obligatoire : refus par la base
    const routeId = (await pool.query<{ id: string }>("SELECT id FROM routes_passerelle WHERE nom = 'ancien.bni'"))
      .rows[0]?.id as string;
    const demande = await transaction(pool, (c) =>
      demanderDerogation(c, x(demandeur), {
        routeId,
        niveauBloquantMax: 1,
        dureeSecondes: 10 * 86_400,
        motif: 'faux positifs du formulaire de commande',
      }),
    );
    // Le demandeur ne peut pas approuver sa propre demande.
    await expect(transaction(pool, (c) => approuverDerogation(c, x(demandeur), demande))).rejects.toThrow();
    const derogation = await transaction(pool, (c) => approuverDerogation(c, x(approbateur), demande));
    await attendre(async () => (await statut('ancien.bni', N2)) === 200, 60_000, 'dérogation appliquée (niveau 1)');
    expect(await statut('ancien.bni', N1)).toBe(403);
    await pool.query('UPDATE derogations_waf SET revoquee_le = now() WHERE id = $1', [derogation]);
    await attendre(async () => (await statut('ancien.bni', N2)) === 403, 60_000, 'révocation appliquée (niveau 2)');
  }, 240_000);

  it('SEC-10 : à J+14 (horloge injectée), le niveau 2 d’un site récent bloque sans autre intervention que le planificateur', async () => {
    expect(await statut('neuf.bni', N2)).toBe(200);
    decalageMs = 14 * J + 5000;
    await attendre(async () => (await statut('neuf.bni', N2)) === 403, 60_000, 'J+14 appliqué');
    expect(await statut('neuf.bni', N1)).toBe(403);
    expect(await statut('neuf.bni')).toBe(200);
    expect(alertes.filter((a) => !a.includes('anomalies'))).toEqual([]);
  }, 120_000);
});
