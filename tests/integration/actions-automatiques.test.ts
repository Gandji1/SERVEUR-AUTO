/**
 * T3-06 — OBS-12 : les actions automatiques (AUT-12) et les changements (EXP-06) apparaissent dans le journal d'audit (ADM-06) ET
 * dans la vue de lecture du tableau de bord (migration 0056) ; OBS-11 : mesures tirées du journal pour l'indicateur « Humain ».
 * Base PostgreSQL réelle. Le tableau Grafana qui lit cette vue est éprouvé par tests/infra/autonomie.test.ts.
 */
import { randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { journaliserActionAutomatique } from '../../apps/api/src/domaine/actions-automatiques.js';
import { demanderChangement, empreinteChangement } from '../../apps/api/src/domaine/changements.js';
import { auditer, sceller, verifierChaine } from '../../apps/api/src/donnees/audit.js';
import { transaction } from '../../apps/api/src/donnees/base.js';
import { ecrireMesuresAudit, mesuresAudit } from '../../apps/api/src/outils/exporter-autonomie.js';
import { baseDeTest } from './base.js';

let b: Awaited<ReturnType<typeof baseDeTest>>;
beforeAll(async () => {
  b = await baseDeTest();
});
afterAll(async () => {
  await b.fermer();
});

const ctx = (auteur: string) => ({ auteur, correlation: randomBytes(8).toString('hex') });
const vue = async (): Promise<Record<string, string | null>[]> =>
  (await b.proprietaire.query('SELECT * FROM supervision_actions ORDER BY numero')).rows as Record<
    string,
    string | null
  >[];

describe('OBS-12 / AUT-12 — une action automatique est au journal d’audit et dans la vue du tableau de bord', () => {
  it('AUT-12 : l’action porte un auteur « systeme:… », une action « automatique.… », son motif et son résultat', async () => {
    await transaction(b.pool, (c) =>
      journaliserActionAutomatique(c, {
        composant: 'remediation',
        verbe: 'redemarrer_pod',
        ressource: 'pod/site-argent-0',
        motif: 'SiteIndisponible depuis 3 contrôles',
        resultat: 'reussie',
        tentative: 1,
        apres: { pod: 'site-argent-0' },
      }),
    );
    const j = (
      await b.pool.query<{ auteur: string; ressource: string; apres: unknown }>(
        "SELECT * FROM journal_audit WHERE action = 'automatique.redemarrer_pod'",
      )
    ).rows;
    expect(j).toHaveLength(1);
    expect(j[0]).toMatchObject({ auteur: 'systeme:remediation', ressource: 'pod/site-argent-0' });
    expect(j[0]?.apres).toMatchObject({
      motif: 'SiteIndisponible depuis 3 contrôles',
      resultat: 'reussie',
      tentative: 1,
    });
    const v = (await vue()).filter((r) => r['action'] === 'automatique.redemarrer_pod');
    expect(v).toHaveLength(1);
    expect(v[0]).toMatchObject({
      categorie: 'automatique',
      motif: 'SiteIndisponible depuis 3 contrôles',
      resultat: 'reussie',
    });
  });

  it('AUT-12 : le contenu libre ne peut pas masquer le motif ni le résultat', async () => {
    await transaction(b.pool, (c) =>
      journaliserActionAutomatique(c, {
        composant: 'delestage',
        verbe: 'couper_charge',
        ressource: 'charge/non-prioritaire',
        motif: 'batterie sous le seuil',
        resultat: 'echec',
        apres: { motif: 'autre', resultat: 'reussie' },
      }),
    );
    const v = (await vue()).find((r) => r['action'] === 'automatique.couper_charge');
    expect(v).toMatchObject({ motif: 'batterie sous le seuil', resultat: 'echec' });
  });

  it('AUT-12 : une entrée mal formée est refusée avant toute écriture', async () => {
    const base = {
      composant: 'remediation',
      verbe: 'agir',
      ressource: 'r/1',
      motif: 'm',
      resultat: 'reussie',
    } as const;
    for (const mauvais of [
      { ...base, composant: 'Remediation' },
      { ...base, composant: 'oidc:alice' },
      { ...base, verbe: 'agir.autrement' },
      { ...base, motif: '  ' },
      { ...base, ressource: '' },
      { ...base, motif: 'x'.repeat(501) },
    ]) {
      const avant = (await b.pool.query<{ n: number }>('SELECT count(*)::int AS n FROM journal_audit')).rows[0]?.n;
      await expect(transaction(b.pool, (c) => journaliserActionAutomatique(c, mauvais))).rejects.toMatchObject({
        code: 'AUTO_ACTION_INVALID',
      });
      expect((await b.pool.query<{ n: number }>('SELECT count(*)::int AS n FROM journal_audit')).rows[0]?.n).toBe(
        avant,
      );
    }
  });
});

describe('OBS-12 / EXP-06 — un changement est au journal d’audit et dans la vue du tableau de bord', () => {
  it('EXP-06 : la demande de changement apparaît dans la catégorie « changement » ; une action humaine n’apparaît pas', async () => {
    const id = await transaction(b.pool, (c) =>
      demanderChangement(c, ctx('oidc:demandeur-1'), {
        titre: 'Mise à jour du paramètre de délai',
        description: 'Passe le délai de l’application d’exemple de 30 à 45 secondes.',
        cible: 'parametre',
        empreinte: empreinteChangement({ delai: 45 }),
      }),
    );
    await transaction(b.pool, (c) =>
      auditer(c, { auteur: 'oidc:alice', action: 'organisation.creee', ressource: 'organisation/x' }),
    );
    const lignes = await vue();
    const ch = lignes.filter((r) => r['categorie'] === 'changement');
    expect(ch.map((r) => r['action'])).toEqual(['changement.demande']);
    expect(ch[0]).toMatchObject({ ressource: `changement/${id}`, auteur: 'oidc:demandeur-1' });
    expect(lignes.some((r) => r['action'] === 'organisation.creee')).toBe(false);
  });

  it('OBS-12 : la vue n’expose ni le contenu avant/après ni l’adresse ; les entrées sont scellées et la chaîne reste valide (ADM-06)', async () => {
    const colonnes = (
      await b.proprietaire.query<{ column_name: string }>(
        "SELECT column_name FROM information_schema.columns WHERE table_name = 'supervision_actions'",
      )
    ).rows
      .map((r) => r.column_name)
      .sort();
    expect(colonnes).toEqual(
      ['action', 'auteur', 'categorie', 'date', 'motif', 'numero', 'rang', 'ressource', 'resultat'].sort(),
    );
    expect(await sceller(b.pool)).toBeGreaterThan(0);
    expect(await verifierChaine(b.pool)).toBeNull();
    const sealed = (await vue()).filter((r) => r['rang'] !== null);
    expect(sealed.length).toBeGreaterThanOrEqual(3);
  });

  it('OBS-12 : le rôle applicatif ne reçoit aucun droit sur la vue (lecture réservée au rôle du tableau de bord)', async () => {
    await expect(b.pool.query('SELECT 1 FROM supervision_actions')).rejects.toMatchObject({ code: '42501' });
  });
});

describe('OBS-11 — mesures tirées du journal d’audit pour l’indicateur « Humain »', () => {
  it('OBS-11 : sans session humaine au journal, aucune ligne de dernière intervention (jamais 0)', async () => {
    const autre = await baseDeTest();
    try {
      await transaction(autre.pool, (c) =>
        journaliserActionAutomatique(c, {
          composant: 'remediation',
          verbe: 'agir',
          ressource: 'r/1',
          motif: 'm',
          resultat: 'reussie',
        }),
      );
      const t = await mesuresAudit(autre.proprietaire);
      expect(t).not.toMatch(/^intervention_humaine_derniere_timestamp_secondes /m);
      expect(t).toMatch(/^actions_automatiques_total 1$/m);
      expect(t).toMatch(/^changements_journalises_total 0$/m);
    } finally {
      await autre.fermer();
    }
  });

  it('OBS-11 : avec une session humaine, la ligne porte la date de sa dernière écriture ; le fichier est écrit atomiquement', async () => {
    const t = (
      await b.proprietaire.query<{ t: string }>(
        "SELECT extract(epoch FROM max(date))::bigint AS t FROM journal_audit WHERE auteur = 'oidc:alice'",
      )
    ).rows[0]?.t;
    const texte = await mesuresAudit(b.proprietaire);
    expect(texte).toContain(`intervention_humaine_derniere_timestamp_secondes ${String(t)}\n`);
    expect(texte).toMatch(/^actions_automatiques_total 2$/m);
    expect(texte).toMatch(/^changements_journalises_total 1$/m);
    const dossier = mkdtempSync(join(tmpdir(), 'h10-audit-'));
    await ecrireMesuresAudit(b.proprietaire, join(dossier, 'audit.prom'));
    expect(readFileSync(join(dossier, 'audit.prom'), 'utf8')).toBe(texte);
  });
});
