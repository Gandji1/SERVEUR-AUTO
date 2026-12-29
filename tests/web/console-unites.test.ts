/**
 * A4 — fonctions pures de la console : vérification de la chaîne d'audit (ADM-06), lecture du disjoncteur (AUT-09), manifeste
 * d'un site publié par archive (APP-03), montants de facturation sans arrondi flottant (FIN-01), message d'erreur du client d'API.
 */
import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { ClientApi, messageErreur } from '../../apps/web/src/donnees/api.js';
import { verifierJournal } from '../../apps/web/src/donnees/audit.js';
import { lireDisjoncteurs } from '../../apps/web/src/ecrans/Autonomie.js';
import { manifesteSiteStatique } from '../../apps/web/src/ecrans/Applications.js';
import { montant } from '../../apps/web/src/ecrans/Facturation.js';

function journal(contenus: string[]): string[] {
  let prec = Buffer.from([0]);
  return contenus.map((contenu, i) => {
    const empreinte = createHash('sha256').update(prec).update(contenu, 'utf8').digest();
    const ligne = JSON.stringify({
      rang: i + 1,
      contenu,
      empreintePrecedente: prec.toString('hex'),
      empreinte: empreinte.toString('hex'),
    });
    prec = empreinte;
    return ligne;
  });
}

describe('ADM-06 — vérification de la chaîne d’audit dans le navigateur', () => {
  const lignes = journal(['{"a":1}', '{"a":2}', '{"a":3}']);
  it('ADM-06 : une chaîne intacte est reconnue, la première empreinte précédente valant l’octet 0', async () => {
    expect(await verifierJournal(lignes.join('\n'))).toEqual({ entrees: 3, rompueAu: null });
    expect((JSON.parse(lignes[0] ?? '{}') as { empreintePrecedente: string }).empreintePrecedente).toBe('00');
  });
  it('ADM-06 : un contenu modifié rompt la chaîne AU RANG fautif', async () => {
    const o = JSON.parse(lignes[1] ?? '{}') as Record<string, unknown>;
    o['contenu'] = '{"a":999}';
    expect(await verifierJournal([lignes[0], JSON.stringify(o), lignes[2]].join('\n'))).toEqual({
      entrees: 3,
      rompueAu: 2,
    });
  });
  it('ADM-06 : une entrée retirée, un rang répété, une ligne illisible ou une première entrée tronquée sont dénoncés', async () => {
    expect((await verifierJournal([lignes[0], lignes[2]].join('\n'))).rompueAu).toBe(2);
    expect((await verifierJournal([lignes[0], lignes[0]].join('\n'))).rompueAu).toBe(2);
    expect((await verifierJournal([lignes[0], 'pas du json'].join('\n'))).rompueAu).toBe(2);
    expect((await verifierJournal(lignes.slice(1).join('\n'))).rompueAu).toBe(1);
  });
  it('ADM-06 : un journal vide est « intact, zéro entrée », sans prétendre à davantage', async () => {
    expect(await verifierJournal('')).toEqual({ entrees: 0, rompueAu: null });
  });
});

describe('AUT-09 — lecture du disjoncteur exposé en texte Prometheus', () => {
  it('AUT-09 : séries ouvertes et fermées lues ; le bruit est ignoré', () => {
    const texte = [
      '# HELP remediation_disjoncteur_ouvert x',
      'remediation_disjoncteur_ouvert{ressource="region-a"} 1',
      'remediation_disjoncteur_ouvert{ressource="region-b"} 0',
      'autre_serie{ressource="region-c"} 1',
    ].join('\n');
    expect(lireDisjoncteurs(texte)).toEqual([
      { region: 'region-a', ouvert: true },
      { region: 'region-b', ouvert: false },
    ]);
    expect(lireDisjoncteurs('')).toEqual([]);
  });
});

describe('APP-03 — manifeste d’un site statique publié par archive', () => {
  it('APP-03 : le manifeste désigne l’archive par son empreinte, la classe statique et la sauvegarde quotidienne', () => {
    const m = manifesteSiteStatique({
      nom: 'mon-site',
      organisation: 'coop',
      extension: 'bni',
      region: 'r1',
      sha256: 'a'.repeat(64),
    });
    expect(m).toMatchObject({
      kind: 'Application',
      metadata: { name: 'mon-site', organization: 'coop' },
      spec: {
        domain: 'mon-site.bni',
        class: 'statique',
        region: 'r1',
        source: { archive: { sha256: 'a'.repeat(64) } },
      },
    });
  });
});

describe('FIN-01 — montants à l’échelle de la devise', () => {
  it('FIN-01 : entiers, décimales de la devise, négatifs ; jamais de flottant', () => {
    expect(montant(11800, 0, 'XOF')).toBe('11800 XOF');
    expect(montant(123456, 2, 'EUR')).toBe('1234,56 EUR');
    expect(montant(5, 2, 'EUR')).toBe('0,05 EUR');
    expect(montant(-250, 2, 'EUR')).toBe('-2,50 EUR');
  });
});

describe('ADM-05 — client d’API', () => {
  it('ADM-05 : un échec réseau ou inattendu est rendu en français, jamais en trace technique', () => {
    expect(messageErreur(new Error('boom'), 'Action impossible.')).toBe('Action impossible.');
  });
  it('ADM-05 : un client à jeton ne redirige jamais vers la connexion sur 401 (le jeton n’est pas une session)', async () => {
    const allerA: string[] = [];
    const reel = globalThis.fetch;
    globalThis.fetch = () =>
      Promise.resolve(
        new Response(JSON.stringify({ code: 'TOKEN_INVALID', status: 401 }), {
          status: 401,
          headers: { 'content-type': 'application/json' },
        }),
      );
    try {
      await expect(
        new ClientApi({ jeton: 'snk_x', allerA: (u) => allerA.push(u) }).lire('/applications'),
      ).rejects.toMatchObject({ statut: 401 });
      await expect(new ClientApi({ allerA: (u) => allerA.push(u) }).lire('/domains')).rejects.toMatchObject({
        statut: 401,
      });
    } finally {
      globalThis.fetch = reel;
    }
    expect(allerA).toEqual(['/api/v1/connexion']);
  });
});
