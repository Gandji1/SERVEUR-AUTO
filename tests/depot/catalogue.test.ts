/**
 * ADM-07 — interface prête à la traduction : tout texte affiché du panneau passe par le catalogue
 * (apps/web/src/messages.ts). Garde-fou statique : aucun texte JSX ni attribut affiché (aria-label,
 * placeholder, title, alt) écrit en dur dans les composants.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

const SRC = new URL('../../apps/web/src', import.meta.url).pathname;
const fichiers = (d: string): string[] =>
  readdirSync(d).flatMap((f) => (statSync(join(d, f)).isDirectory() ? fichiers(join(d, f)) : [join(d, f)]));

const AFFICHES = new Set(['aria-label', 'placeholder', 'title', 'alt']);
/** Attributs techniques (jamais affichés) ; tout autre attribut à valeur littérale en majuscule est un libellé. */
const TECHNIQUES = new Set([
  'className',
  'id',
  'type',
  'role',
  'href',
  'key',
  'htmlFor',
  'autoComplete',
  'name',
  'ton',
  'lang',
  'scope',
]);

/** Textes affichés écrits en dur : nœuds de texte JSX et attributs affichés à valeur littérale (analyse TSX). */
export function textesEnDur(source: string): string[] {
  const f = ts.createSourceFile('x.tsx', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const trouves: string[] = [];
  const visiter = (n: ts.Node): void => {
    if (ts.isJsxText(n)) {
      const t = n.text.trim();
      if (/[A-Za-zÀ-ÿ]{2,}/.test(t)) trouves.push(t);
    } else if (
      ts.isJsxAttribute(n) &&
      (AFFICHES.has(n.name.getText(f)) ||
        (!TECHNIQUES.has(n.name.getText(f)) &&
          n.initializer !== undefined &&
          ts.isStringLiteral(n.initializer) &&
          /^[A-ZÀ-Ý][a-zà-ÿ]/.test(n.initializer.text)))
    ) {
      const v = n.initializer;
      if (v !== undefined && ts.isStringLiteral(v) && /[A-Za-zÀ-ÿ]{2,}/.test(v.text))
        trouves.push(`${n.name.getText(f)}="${v.text}"`);
    }
    ts.forEachChild(n, visiter);
  };
  visiter(f);
  return trouves;
}

/** Phrases en dur hors JSX (messages d'erreur, journal) : chaîne commençant par une majuscule et comportant un
 *  espace ou un point final. Les données d'exemple (propriétés nom, client) ne sont pas de l'interface. */
export function phrasesEnDur(source: string): string[] {
  const f = ts.createSourceFile('x.tsx', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const trouves: string[] = [];
  const phrase = (x: string): boolean => /^[A-ZÀ-Ý][a-zà-ÿ]/.test(x) && /\s|\.$/.test(x.trim());
  const visiter = (n: ts.Node): void => {
    const parent = n.parent as ts.Node | undefined;
    const donnee =
      parent !== undefined && ts.isPropertyAssignment(parent) && ['nom', 'client'].includes(parent.name.getText(f));
    if (
      (ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n)) &&
      !donnee &&
      !ts.isImportDeclaration(n.parent)
    ) {
      if (phrase(n.text)) trouves.push(n.text);
    } else if (ts.isTemplateExpression(n) && phrase(n.head.text)) trouves.push(n.head.text);
    ts.forEachChild(n, visiter);
  };
  visiter(f);
  return trouves;
}

describe('ADM-07 — catalogue des textes', () => {
  it('ADM-07 : le garde-fou repère bien un texte en dur (témoin)', () => {
    expect(textesEnDur('<Tuile titre="Disque" ton="ok" />')).toEqual(['titre="Disque"']);
    expect(textesEnDur('<p className="x">Bonjour le monde</p>')).toEqual(['Bonjour le monde']);
    expect(textesEnDur('<input placeholder="ex. nom" />')).toEqual(['placeholder="ex. nom"']);
    expect(textesEnDur("<p>{t('cle')}</p>")).toEqual([]);
  });

  it('ADM-07 : aucun composant du panneau n’affiche de texte hors du catalogue', () => {
    const ecarts = fichiers(SRC)
      .filter((f) => f.endsWith('.tsx'))
      .flatMap((f) => textesEnDur(readFileSync(f, 'utf8')).map((t) => `${f.slice(SRC.length + 1)} : ${t}`));
    expect(ecarts).toEqual([]);
  });
});

describe('ADM-07 — phrases hors JSX', () => {
  it('ADM-07 : le garde-fou repère une phrase d’erreur en dur (témoin)', () => {
    expect(phrasesEnDur("throw new Error('Lecture impossible.');")).toEqual(['Lecture impossible.']);
    expect(phrasesEnDur('const m = `Client créé : ${n}`;')).toEqual(['Client créé : ']);
    expect(phrasesEnDur("const d = { nom: 'Boutique Karim', etat: 'ACTIVE' };")).toEqual([]);
  });

  it('ADM-07 : aucun module du panneau ne compose de phrase hors du catalogue', () => {
    const exclus = new Set(['messages.ts', 'demonstration.ts', 'apercu.ts']);
    const ecarts = fichiers(SRC)
      .filter((x) => /\.tsx?$/.test(x) && !exclus.has(x.replace(/^.*\//, '')))
      .flatMap((x) => phrasesEnDur(readFileSync(x, 'utf8')).map((p) => `${x.replace(SRC, '')} : ${p}`));
    expect(ecarts).toEqual([]);
  });
});

describe('ADM-07/ADM-10 — libellés construits présents au catalogue', () => {
  it('ADM-07 : chaque événement des machines à états a un libellé d’action', async () => {
    const { tSi } = await import('../../apps/web/src/messages.js');
    const dir = new URL('../../contracts/machines', import.meta.url).pathname;
    const manquants = readdirSync(dir).flatMap((f) => {
      const m = JSON.parse(readFileSync(join(dir, f), 'utf8')) as { transitions: { evenement: string }[] };
      return m.transitions.map((x) => x.evenement).filter((e) => tSi(`machine.${e}`) === undefined);
    });
    expect(manquants).toEqual([]);
  });

  it('ADM-10 : chaque état de tâche publié a une notification en français', async () => {
    const { tSi } = await import('../../apps/web/src/messages.js');
    const m = JSON.parse(
      readFileSync(new URL('../../contracts/machines/tache.json', import.meta.url).pathname, 'utf8'),
    ) as { etats: Record<string, unknown> };
    const manquants = Object.keys(m.etats).filter((e) => tSi(`evenement.tache.${e.toLowerCase()}`) === undefined);
    expect(manquants).toEqual([]);
    expect(tSi('evenement.inconnu')).toBeUndefined();
  });
});
