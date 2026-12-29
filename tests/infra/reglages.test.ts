/**
 * Référence unique des réglages (docs/exploitation/reglages.md, générée depuis infra/installation/reglages.json).
 *
 * Identifiants cités : ENG-08 (installation rejouable, rien à coder le jour J : tout réglage est nommé au même endroit),
 * ENG-10 (aucun secret ni valeur réelle dans le dépôt), ENG-01 (aucun réglage inventé : les valeurs « sans source »
 * sont citées avec leur renvoi).
 *
 * Contrôles : chaque variable SOUVERAIN_* / PASSERELLE_* (et KUBERNETES_SERVICE_*) lue par apps/api/src, infra/installation
 * ou clients figure comme ENTRÉE (ligne de tableau) ; aucun doublon ; aucun secret ; chaque champ de
 * inventaire.schema.json figure ; le fichier lisible par l'humain est exactement celui que le générateur produit.
 */
import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const R = new URL('../../', import.meta.url).pathname.replace(/\/$/, '');
const lire = (c: string): string => readFileSync(join(R, c), 'utf8');
const MD = (): string => lire('docs/exploitation/reglages.md');

/** Tous les fichiers texte d'un dossier (récursif), sans binaire ni dossier de construction. */
function fichiers(d: string): string[] {
  const dossier = join(R, d);
  try {
    statSync(dossier);
  } catch {
    return [];
  }
  return readdirSync(dossier, { withFileTypes: true }).flatMap((e) => {
    if (['node_modules', 'build', 'dist', '.gradle', '.git'].includes(e.name)) return [];
    const c = join(d, e.name);
    if (e.isDirectory()) return fichiers(c);
    return /\.(ts|sh|py|go|kt|kts|mjs|js|yaml|yml|json|env|md|obligatoires|in|service|plist|wxs)$/.test(e.name) ||
      !e.name.includes('.')
      ? [c]
      : [];
  });
}

const MOTIF = /\b((?:SOUVERAIN|PASSERELLE|KUBERNETES_SERVICE)_[A-Z0-9_]*[A-Z0-9])\b/g;
/** Variables lues par le code (apps/api/src, infra/installation, clients), hors fichiers de réglages eux-mêmes. */
function variablesDuCode(): Map<string, string> {
  const noms = new Map<string, string>();
  const exclus = new Set(['infra/installation/reglages.json']);
  for (const d of ['apps/api/src', 'infra/installation', 'clients']) {
    for (const f of fichiers(d)) {
      if (exclus.has(f) || f.endsWith('.md')) continue;
      for (const m of lire(f).matchAll(MOTIF)) if (!noms.has(m[1] as string)) noms.set(m[1] as string, f);
    }
  }
  return noms;
}

/** Noms de la première colonne (entre accents graves) de chaque ligne de tableau du fichier. */
function entrees(md: string): string[] {
  return [...md.matchAll(/^\| `([^`]+)` \|/gm)].map((m) => m[1] as string);
}

/** Champs de l'inventaire : « a.b », « machines[].dns.frontal.adresse ». */
function champsSchema(): string[] {
  const schema = JSON.parse(lire('infra/installation/inventaire.schema.json')) as Record<string, unknown>;
  const sortie: string[] = [];
  const parcourir = (n: Record<string, unknown>, prefixe: string): void => {
    const props = (n['properties'] ?? {}) as Record<string, Record<string, unknown>>;
    for (const [k, v] of Object.entries(props)) {
      const chemin = prefixe === '' ? k : `${prefixe}.${k}`;
      sortie.push(chemin);
      parcourir(v, chemin);
      const items = v['items'] as Record<string, unknown> | undefined;
      if (v['type'] === 'array' && items?.['type'] === 'object') parcourir(items, `${chemin}[]`);
    }
  };
  parcourir(schema, '');
  return sortie;
}

/** Défauts d'un fichier de réglages : liste vide si conforme (sert aussi aux mutations). */
export function defautsSecrets(texte: string): string[] {
  const d: string[] = [];
  if (/BEGIN [A-Z ]*PRIVATE KEY/.test(texte)) d.push('clé privée PEM');
  if (/(?:postgres(?:ql)?|mysql|mariadb|redis|valkey|amqp):\/\/[^\s/:@]+:[^\s/@%$<{][^\s/@]*@/.test(texte))
    d.push('URL avec mot de passe');
  if (/snk_[0-9a-f]{16}/.test(texte)) d.push('jeton snk_');
  if (/\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/.test(texte)) d.push("clé d'accès AWS");
  if (/\bGK[0-9a-f]{24}\b/.test(texte)) d.push('identifiant de clé Garage');
  if (/\b[0-9a-f]{64}\b/.test(texte)) d.push('valeur hexadécimale de 64 caractères (secret ou empreinte réelle ?)');
  if (/\bgh[pousr]_[A-Za-z0-9]{30,}\b|\bxox[bap]-[A-Za-z0-9-]{10,}/.test(texte)) d.push("jeton d'un service");
  if (/\beyJ[A-Za-z0-9_-]{15,}\.[A-Za-z0-9_-]{15,}\./.test(texte)) d.push('jeton JWT');
  return d;
}

describe('ENG-08 : chaque variable lue par le code figure dans docs/exploitation/reglages.md', () => {
  it('ENG-08 : toute variable SOUVERAIN_*, PASSERELLE_* ou KUBERNETES_SERVICE_* lue par apps/api/src, infra/installation ou clients est une ENTRÉE du fichier', () => {
    const presentes = new Set(entrees(MD()));
    const lues = variablesDuCode();
    expect(lues.size).toBeGreaterThan(100); // le balayage trouve bien le code (sinon le test ne prouve rien)
    const absentes = [...lues].filter(([n]) => !presentes.has(n)).map(([n, f]) => `${n} (lue dans ${f})`);
    expect(absentes).toEqual([]);
  });

  it('ENG-08 : chaque variable du fichier de réglages est lue quelque part (aucune entrée fantôme), hors outils de livraison', () => {
    const lues = new Set(variablesDuCode().keys());
    const json = JSON.parse(lire('infra/installation/reglages.json')) as {
      api: { nom: string }[];
      installateur: { nom: string }[];
    };
    const livraison = lire('infra/livraison/construire.sh');
    const fantomes = [...json.api, ...json.installateur]
      .map((r) => r.nom)
      .filter((n) => !lues.has(n) && !livraison.includes(n));
    expect(fantomes).toEqual([]);
  });

  it('ENG-08 : chaque variable obligatoire de variables-api.obligatoires figure comme obligatoire dans le fichier', () => {
    const md = MD();
    const obligatoires = lire('infra/installation/variables-api.obligatoires')
      .split('\n')
      .filter((l) => l !== '' && !l.startsWith('#'))
      .map((l) => l.split(' ')[0] as string);
    const lignes = new Map(
      md
        .split('\n')
        .filter((l) => l.startsWith('| `'))
        .map((l) => [/^\| `([^`]+)`/.exec(l)?.[1] ?? '', l] as const),
    );
    const defauts = obligatoires.filter((n) => !/\| (oui|les trois)/.test(lignes.get(n) ?? ''));
    // SOUVERAIN_OSV_AGE_MAX_JOURS & co sont « oui (profil prod) » ; une variable obligatoire déclarée « non » est un défaut.
    expect(defauts).toEqual([]);
  });
});

describe("ENG-08 : aucun doublon, chaque champ de l'inventaire est décrit", () => {
  it('ENG-08 : aucune entrée ne figure deux fois (variables ni champs)', () => {
    const e = entrees(MD());
    const doublons = e.filter((n, i) => e.indexOf(n) !== i);
    expect(doublons).toEqual([]);
    const json = JSON.parse(lire('infra/installation/reglages.json')) as { api: { nom: string }[] };
    const noms = json.api.map((r) => r.nom);
    expect(noms.filter((n, i) => noms.indexOf(n) !== i)).toEqual([]);
  });

  it('ENG-08 : chaque champ de inventaire.schema.json est une entrée du fichier', () => {
    const presentes = new Set(entrees(MD()));
    const champs = champsSchema();
    expect(champs.length).toBeGreaterThan(50);
    expect(champs.filter((c) => !presentes.has(c))).toEqual([]);
  });

  it('ENG-08 : chaque rôle de infra/installation/roles/*.sh figure dans la liste des rôles du schéma et du fichier', () => {
    const roles = readdirSync(join(R, 'infra/installation/roles'))
      .filter((f) => f.endsWith('.sh'))
      .map((f) => f.replace(/\.sh$/, ''));
    const md = MD();
    const enum_ = (
      JSON.parse(lire('infra/installation/inventaire.schema.json')) as {
        properties: { machines: { items: { properties: { roles: { items: { enum: string[] } } } } } };
      }
    ).properties.machines.items.properties.roles.items.enum;
    expect(roles.filter((r) => !enum_.includes(r))).toEqual([]);
    expect(roles.filter((r) => !md.includes(`\`${r}\``))).toEqual([]);
  });

  it('ENG-08 : le fichier lisible est exactement celui que le générateur produit depuis reglages.json et le schéma', () => {
    const genere = execFileSync('node', [join(R, 'infra/livraison/generer-reglages.mjs')], { encoding: 'utf8' });
    expect(MD()).toBe(genere);
  });

  it('ENG-08 : chaque entrée de l\'API et de l\'installateur a nature, obligatoire, défaut, lieu et renvoi non vides', () => {
    const json = JSON.parse(lire('infra/installation/reglages.json')) as Record<string, Record<string, string>[]>;
    const vides: string[] = [];
    for (const r of [...(json['api'] ?? []), ...(json['installateur'] ?? [])])
      for (const k of ['nature', 'obligatoire', 'defaut', 'lieu', 'renvoi'])
        if ((r[k] ?? '').trim() === '') vides.push(`${r['nom'] ?? '?'}.${k}`);
    expect(vides).toEqual([]);
    const natures = new Set(['secret', 'config', 'fichier', 'automatique']);
    for (const r of [...(json['api'] ?? []), ...(json['installateur'] ?? [])])
      expect(natures.has(r['nature'] ?? ''), `${r['nom'] ?? '?'} : nature ${r['nature'] ?? '?'}`).toBe(true);
  });

  it('ENG-01 : chaque valeur « sans source » cite son renvoi ; aucune décision ni approbation n\'est remplie', () => {
    const json = JSON.parse(lire('infra/installation/reglages.json')) as { sans_source: Record<string, string>[] };
    expect(json.sans_source.length).toBeGreaterThan(20);
    for (const r of json.sans_source) expect((r['renvoi'] ?? '').length, r['id']).toBeGreaterThan(5);
    expect(MD()).not.toMatch(/Approuvé par\s*:\s*\S|Validé par\s*:\s*\S/);
  });
});

describe('ENG-10 : aucun secret ni valeur réelle dans les fichiers de réglages', () => {
  it.each([
    'docs/exploitation/reglages.md',
    'infra/installation/reglages.json',
    'infra/installation/variables-api.exemple.env',
  ])('ENG-10 : %s ne contient ni clé privée, ni URL avec mot de passe, ni jeton', (f) => {
    expect(defautsSecrets(lire(f))).toEqual([]);
  });

  it("ENG-10 : le détecteur refuse bien les défauts qu'il prétend refuser (preuve du test lui-même)", () => {
    expect(defautsSecrets('-----BEGIN PRIVATE KEY-----')).toContain('clé privée PEM');
    expect(defautsSecrets('postgres://u:motdepasse@h/b')).toContain('URL avec mot de passe');
    expect(defautsSecrets('snk_0123456789abcdef')).toContain('jeton snk_');
    expect(defautsSecrets('0'.repeat(64))).toHaveLength(1);
    expect(defautsSecrets('| `SOUVERAIN_VALKEY` | secret | oui |')).toEqual([]);
  });

  it("ENG-10 : l'exemple d'environnement ne donne une valeur à aucune variable de nature « secret »", () => {
    const json = JSON.parse(lire('infra/installation/reglages.json')) as { api: { nom: string; nature: string }[] };
    const secrets = new Set(json.api.filter((r) => r.nature === 'secret').map((r) => r.nom));
    const lignes = lire('infra/installation/variables-api.exemple.env')
      .split('\n')
      .filter((l) => /^[A-Z][A-Z0-9_]*=/.test(l));
    const valeurs = lignes.filter((l) => secrets.has(l.split('=')[0] ?? '') && l.split('=').slice(1).join('=') !== '');
    expect(valeurs).toEqual([]);
  });
});
