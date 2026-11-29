import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { Ajv2020, type ErrorObject, type ValidateFunction } from 'ajv/dist/2020.js';
import { parse } from 'yaml';
import { ErreurMetier } from '../domaine/erreurs.js';

/**
 * API-01 : les corps de requête sont validés contre le contrat lui-même (contracts/openapi.yaml), jamais contre
 * une copie : une seule source de vérité (INV-05). Champ inconnu, type ou format faux : 400 VALIDATION_FAILED,
 * avec le chemin et le mot-clé fautifs.
 */
interface Operation {
  readonly operationId?: string;
  readonly requestBody?: { readonly content?: Record<string, { readonly schema?: unknown }> };
}

const chemin = createRequire(import.meta.url).resolve('@souverainnet/contracts/openapi.yaml');
const contrat = parse(readFileSync(chemin, 'utf8')) as {
  paths: Record<string, Record<string, Operation>>;
  components: { schemas: Record<string, unknown> };
};

const ajv = new Ajv2020({ strict: false, allErrors: true, validateFormats: false });
ajv.addSchema({ $id: 'contrat', components: contrat.components }, 'contrat');
const reecrire = (s: unknown): unknown =>
  JSON.parse(JSON.stringify(s).replaceAll('"#/components/', '"contrat#/components/')) as unknown;

const validateurs = new Map<string, ValidateFunction>();
for (const operations of Object.values(contrat.paths))
  for (const op of Object.values(operations)) {
    const schema = op.requestBody?.content?.['application/json']?.schema;
    if (op.operationId !== undefined && schema !== undefined)
      validateurs.set(op.operationId, ajv.compile(reecrire(schema) as object));
  }

const enErreur = (e: ErrorObject): { chemin: string; code: string; message?: string } => ({
  chemin:
    e.keyword === 'additionalProperties'
      ? `${e.instancePath}/${String((e.params as { additionalProperty?: string }).additionalProperty)}`
      : e.instancePath || '/',
  code: e.keyword.replace(/[A-Z]/g, (l) => `_${l}`).toUpperCase(),
  ...(e.message !== undefined ? { message: e.message } : {}),
});

/** Valide le corps de l'opération ; une opération sans corps déclaré refuse tout corps non vide. */
export function validerCorps(operationId: string, corps: unknown): unknown {
  const v = validateurs.get(operationId);
  if (v === undefined) {
    if (corps === undefined || corps === null || (typeof corps === 'object' && Object.keys(corps).length === 0))
      return corps;
    throw new ErreurMetier('VALIDATION_FAILED', 400, 'cette opération n’accepte pas de corps');
  }
  if (!v(corps))
    throw new ErreurMetier(
      'VALIDATION_FAILED',
      400,
      'corps de requête invalide',
      (v.errors ?? []).slice(0, 20).map(enErreur),
    );
  return corps;
}
