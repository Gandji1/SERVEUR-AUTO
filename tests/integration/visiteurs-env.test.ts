/**
 * T5-02 (SVC-02) — lecture de SOUVERAIN_VISITEURS_* : rien n'est inventé, une configuration à moitié posée refuse de démarrer.
 */
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { visiteursDeLEnvironnement } from '../../apps/api/src/infra/visiteurs-env.js';

const E = 'https://id.exemple.test/realms/visiteurs';
const O = 'https://compte.exemple.test';

describe('SVC-02 — configuration de l’identité des visiteurs', () => {
  it('SVC-02 : aucune variable : inactive ; variables sans émetteur : refus', () => {
    expect(visiteursDeLEnvironnement({}, 'prod')).toBeUndefined();
    expect(() => visiteursDeLEnvironnement({ SOUVERAIN_VISITEURS_ORIGINE: O }, 'prod')).toThrow(
      /sans SOUVERAIN_VISITEURS_EMETTEUR/,
    );
    expect(() => visiteursDeLEnvironnement({ SOUVERAIN_VISITEURS_EMETTEUR: E }, 'prod')).toThrow(/ORIGINE/);
  });
  it('SVC-02 : l’adresse de retour découle de l’origine ; https exigé en production ; formes refusées', () => {
    const c = visiteursDeLEnvironnement({ SOUVERAIN_VISITEURS_EMETTEUR: E, SOUVERAIN_VISITEURS_ORIGINE: O }, 'prod');
    expect(c).toMatchObject({
      issuer: E,
      origine: O,
      client: 'souverain-compte',
      redirection: `${O}/api/v1/compte-souverain/retour`,
    });
    expect(c?.admin).toBeUndefined();
    expect(() =>
      visiteursDeLEnvironnement(
        { SOUVERAIN_VISITEURS_EMETTEUR: E.replace('https', 'http'), SOUVERAIN_VISITEURS_ORIGINE: O },
        'prod',
      ),
    ).toThrow(/https/);
    expect(() =>
      visiteursDeLEnvironnement(
        { SOUVERAIN_VISITEURS_EMETTEUR: E, SOUVERAIN_VISITEURS_ORIGINE: O.replace('https', 'http') },
        'prod',
      ),
    ).toThrow(/https/);
    expect(
      visiteursDeLEnvironnement(
        { SOUVERAIN_VISITEURS_EMETTEUR: E.replace('https', 'http'), SOUVERAIN_VISITEURS_ORIGINE: O },
        'dev',
      ),
    ).toBeDefined();
    for (const e of ['https://id.x/realms/plateforme', 'https://id.x/realms/visiteurs/', 'https://id.x', 'pas une url'])
      expect(
        () => visiteursDeLEnvironnement({ SOUVERAIN_VISITEURS_EMETTEUR: e, SOUVERAIN_VISITEURS_ORIGINE: O }, 'dev'),
        e,
      ).toThrow();
    expect(() =>
      visiteursDeLEnvironnement({ SOUVERAIN_VISITEURS_EMETTEUR: E, SOUVERAIN_VISITEURS_ORIGINE: `${O}/chemin` }, 'dev'),
    ).toThrow(/origine/);
  });
  it('SVC-02 : l’administration de Keycloak va par trois variables ensemble, le secret est un fichier lisible', () => {
    const d = mkdtempSync(join(tmpdir(), 'visiteurs-'));
    const f = join(d, 'secret');
    writeFileSync(f, 'valeur-d-essai\n');
    const base = { SOUVERAIN_VISITEURS_EMETTEUR: E, SOUVERAIN_VISITEURS_ORIGINE: O };
    expect(() =>
      visiteursDeLEnvironnement({ ...base, SOUVERAIN_VISITEURS_ADMIN_URL: 'http://kc:8080' }, 'prod'),
    ).toThrow(/vont ensemble/);
    expect(() =>
      visiteursDeLEnvironnement(
        {
          ...base,
          SOUVERAIN_VISITEURS_ADMIN_URL: 'http://kc:8080',
          SOUVERAIN_VISITEURS_ADMIN_CLIENT: 'c',
          SOUVERAIN_VISITEURS_ADMIN_SECRET_FICHIER: join(d, 'absent'),
        },
        'prod',
      ),
    ).toThrow();
    const c = visiteursDeLEnvironnement(
      {
        ...base,
        SOUVERAIN_VISITEURS_ADMIN_URL: 'http://kc:8080',
        SOUVERAIN_VISITEURS_ADMIN_CLIENT: 'c',
        SOUVERAIN_VISITEURS_ADMIN_SECRET_FICHIER: f,
      },
      'prod',
    );
    expect(c?.admin).toBeDefined();
  });
  it('SVC-02 : durées bornées ; valeur hors bornes ou non numérique : refus', () => {
    const base = { SOUVERAIN_VISITEURS_EMETTEUR: E, SOUVERAIN_VISITEURS_ORIGINE: O };
    expect(
      visiteursDeLEnvironnement(
        { ...base, SOUVERAIN_VISITEURS_INACTIVITE_S: '900', SOUVERAIN_VISITEURS_REAUTH_S: '300' },
        'prod',
      ),
    ).toMatchObject({ inactiviteS: 900, reauthS: 300 });
    for (const [k, v] of [
      ['SOUVERAIN_VISITEURS_INACTIVITE_S', '5'],
      ['SOUVERAIN_VISITEURS_DUREE_MAX_S', '99999999'],
      ['SOUVERAIN_VISITEURS_REAUTH_S', 'abc'],
    ] as const)
      expect(() => visiteursDeLEnvironnement({ ...base, [k]: v }, 'prod'), k).toThrow(k);
  });
});
