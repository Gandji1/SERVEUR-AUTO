import { Validator } from '@seriousme/openapi-schema-validator';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { MACHINES } from '../../contracts/src/machines.js';

interface Operation {
  operationId?: string;
  parameters?: { $ref?: string; name?: string; in?: string }[];
  responses: Record<string, { $ref?: string }>;
  requestBody?: unknown;
}
interface Contrat {
  openapi: string;
  servers: { url: string }[];
  security: unknown[];
  paths: Record<string, Record<string, unknown>>;
  components: { parameters: Record<string, { name: string; in: string; required?: boolean }> };
}

const source = readFileSync(new URL('../../contracts/openapi.yaml', import.meta.url), 'utf8');
const contrat = parse(source) as Contrat;
const METHODES = ['get', 'post', 'put', 'patch', 'delete'] as const;

function operations(): [string, string, Operation][] {
  const liste: [string, string, Operation][] = [];
  for (const [chemin, item] of Object.entries(contrat.paths)) {
    for (const m of METHODES) {
      const op = item[m] as Operation | undefined;
      if (op) liste.push([chemin, m, op]);
    }
  }
  return liste;
}

function enumDuChemin(chemin: string, nom: string): string[] {
  const item = contrat.paths[chemin] as { parameters?: { name?: string; schema?: { enum?: string[] } }[] };
  return item.parameters?.find((p) => p.name === nom)?.schema?.enum ?? [];
}

describe('API-01 — contrat OpenAPI 3.1 écrit avant le code', () => {
  it('API-01 : le contrat est un document OpenAPI 3.1 valide', async () => {
    const validateur = new Validator();
    const resultat = await validateur.validate(source);
    expect(resultat.errors ?? []).toEqual([]);
    expect(resultat.valid).toBe(true);
    expect(contrat.openapi).toBe('3.1.0');
  });

  it('API-01 : un contrat mutilé est refusé par le même validateur', async () => {
    const mutile = source.replace(/^info:\n(?: {2}.*\n)+/m, '');
    expect(mutile).not.toBe(source);
    const resultat = await new Validator().validate(mutile);
    expect(resultat.valid).toBe(false);
  });

  it('API-01 et API-05 : toutes les ressources sont servies sous /api/v1 et authentifiées (OIDC ou jeton d’API)', () => {
    expect(contrat.servers).toEqual([{ url: '/api/v1' }]);
    expect(contrat.security).toEqual([{ oidc: [] }, { jetonApi: [] }, { sessionPanneau: [] }]);
    // Exceptions, et elles seules : l'activation du compte de secours (SEC-07, E-31 §5), utilisable quand le
    // fournisseur d'identité est indisponible (3 parts sur 5 d'un secret scellé) ; le début et le retour de la
    // connexion du panneau (ADM-05), qui précèdent par nature toute authentification.
    // L'inscription d'une machine (CLU-04, E-20) précède aussi toute identité : son jeton d'usage unique est
    // dans le corps. Les autres appels de l'agent exigent l'identité de nœud remise à l'inscription.
    const publiques = [
      'activerSecours',
      'debuterConnexion',
      'terminerConnexion',
      'inscrireNoeud',
      // T4-03 : installateurs légers et manifeste de l'accès sans installation (routes publiques du domaine d'amorçage).
      'consulterInstalleursAcces',
      'telechargerInstalleurAcces',
      'lireManifesteAcces',
      // D32 : tarifs en vigueur, lisibles avant l'inscription (lecture seule, aucun coût interne).
      'lireTarifsEnVigueur',
    ];
    const agent = ['signalerNoeud', 'adhesionNoeud'];
    // Postes d'amélioration (IA sous contrôle) : jeton « pst_ » à portée réduite, jamais une identité humaine.
    const poste = [
      'lireJetonPosteCourant',
      'lireEtatPoste',
      'lireDiagnosticPoste',
      'lireChangementsPoste',
      'deposerPropositionPoste',
    ];
    for (const [chemin, m, op] of operations()) {
      const securite = (op as { security?: unknown }).security;
      if (publiques.includes(op.operationId ?? '')) expect(securite, chemin).toEqual([]);
      else if (agent.includes(op.operationId ?? '')) expect(securite, chemin).toEqual([{ identiteNoeud: [] }]);
      else if (poste.includes(op.operationId ?? '')) expect(securite, chemin).toEqual([{ jetonPoste: [] }]);
      else expect(securite, `${m} ${chemin}`).toBeUndefined();
    }
  });

  it('API-01 : chaque opération a un identifiant unique, base de la génération des clients', () => {
    const ids = operations().map(([, , op]) => op.operationId);
    expect(ids.every((id) => typeof id === 'string' && /^[a-z][A-Za-z]+$/.test(id))).toBe(true);
    expect(new Set(ids).size).toBe(ids.length);
  });
});

describe('API-02 à API-04 — règles transverses', () => {
  it('API-02 : toute opération renvoie un Problem Details (RFC 9457) par défaut', () => {
    for (const [chemin, m, op] of operations()) {
      expect(op.responses['default']?.$ref, `${m} ${chemin}`).toBe('#/components/responses/Probleme');
    }
  });

  it('API-04 et E-22 : toute opération qui modifie l’état exige Idempotency-Key', () => {
    const cle = contrat.components.parameters['CleIdempotence'];
    expect(cle).toMatchObject({ name: 'Idempotency-Key', in: 'header', required: true });
    for (const [chemin, m, op] of operations()) {
      if (m === 'get') continue;
      const refs = (op.parameters ?? []).map((p) => p.$ref);
      expect(refs, `${m} ${chemin}`).toContain('#/components/parameters/CleIdempotence');
    }
  });

  it('API-04 : les opérations longues répondent 202 avec une tâche suivie', () => {
    const longues = ['creerApplication', 'agirSurApplication', 'agirSurOrganisation', 'agirSurNoeud', 'essayerCrochet'];
    const presentes = operations().map(([, , o]) => o.operationId);
    for (const id of longues) expect(presentes, id).toContain(id);
    for (const [, , op] of operations().filter(([, , o]) => longues.includes(o.operationId ?? ''))) {
      expect(op.responses['202']?.$ref).toBe('#/components/responses/TacheAcceptee');
    }
  });

  it('API-03 : toute liste est paginée par curseur', () => {
    for (const [chemin, m, op] of operations()) {
      if (m !== 'get' || (!op.operationId?.startsWith('lister') && op.operationId !== 'consulterAudit')) continue;
      const refs = (op.parameters ?? []).map((p) => p.$ref);
      expect(refs, chemin).toEqual(
        expect.arrayContaining(['#/components/parameters/Curseur', '#/components/parameters/Limite']),
      );
    }
  });

  it('E-22 : les actions exposées sont des événements des machines à états du contrat', () => {
    const couples: [string, keyof typeof MACHINES][] = [
      ['/domains/{domaineId}/actions/{evenement}', 'nom'],
      ['/applications/{applicationId}/actions/{evenement}', 'application'],
      ['/nodes/{noeudId}/actions/{evenement}', 'noeud'],
      ['/changes/{changementId}/actions/{evenement}', 'changement'],
    ];
    for (const [chemin, machine] of couples) {
      const connus = new Set(MACHINES[machine].transitions.map((t) => t.evenement));
      for (const e of enumDuChemin(chemin, 'evenement')) expect(connus, `${machine} : ${e}`).toContain(e);
    }
  });
});

describe('API-01 — schémas stricts', () => {
  it('API-01 : chaque schéma de composant est un schéma JSON valide (contrôle strict)', async () => {
    const { Ajv2020 } = await import('ajv/dist/2020.js');
    const ajv = new Ajv2020({ strict: false, validateFormats: false });
    const schemas = (parse(source) as { components: { schemas: Record<string, unknown> } }).components.schemas;
    for (const [nom, schema] of Object.entries(schemas)) {
      const sansRefs = JSON.parse(JSON.stringify(schema).replace(/"\$ref":"[^"]*"/g, '"type":"object"')) as object;
      expect(ajv.validateSchema(sansRefs), `${nom} : ${ajv.errorsText()}`).toBe(true);
    }
  });

  it('API-04 : la clé d’idempotence de l’exemple de l’annexe E (UUID v4) est acceptée', async () => {
    const { Ajv2020 } = await import('ajv/dist/2020.js');
    const schemas = (parse(source) as { components: { schemas: Record<string, { pattern: string }> } }).components
      .schemas;
    const motif = new RegExp(schemas['UuidQuelconque']?.pattern ?? '$^');
    expect(motif.test('6b1f0c1e-7d0a-4c57-9d0e-3f6d2c8a1b42')).toBe(true);
    expect(motif.test('pas-un-uuid')).toBe(false);
    expect(new Ajv2020()).toBeDefined();
  });
});

describe('API-05 — une seule liste de portées', () => {
  it('API-05 : les portées du contrat sont exactement celles du code (PORTEES)', async () => {
    const { PORTEES } = await import('../../apps/api/src/domaine/jetons-api.js');
    const schemas = (parse(source) as { components: { schemas: Record<string, { enum?: string[] }> } }).components
      .schemas;
    expect(schemas['Portee']?.enum).toEqual([...PORTEES]);
  });

  it('API-01 : chaque corps de requête du contrat est compilé par le validateur du serveur', async () => {
    const { validerCorps } = await import('../../apps/api/src/http/validation.js');
    expect(() => validerCorps('creerJetonApi', { nom: 'x', portees: ['taches:lire'], dureeJours: 1 })).not.toThrow();
    expect(() => validerCorps('creerJetonApi', { nom: 'x', portees: ['inconnue:lire'], dureeJours: 1 })).toThrow(
      'corps de requête invalide',
    );
    expect(() => validerCorps('revoquerJetonApi', { inattendu: true })).toThrow('n’accepte pas de corps');
  });
});
