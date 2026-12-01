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

/** Phrases en dur hors JSX (messages d'erreur, journal, gabarits) : tout fragment de chaîne ou de gabarit qui
 *  contient deux mots consécutifs ou une lettre accentuée, quel que soit son premier caractère. Exceptions : données
 *  d'exemple (propriétés nom, client), classes CSS et attributs techniques. */
export function phrasesEnDur(source: string): string[] {
  const f = ts.createSourceFile('x.tsx', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const trouves: string[] = [];
  const phrase = (x: string): boolean => /[A-Za-zÀ-ÿ]{2,}[\s’',:;]+[A-Za-zÀ-ÿ]{2,}/.test(x) || /[À-ÿ]/.test(x);
  const exclu = (n: ts.Node): boolean => {
    // Dans un appel au catalogue : la clé (premier argument) est exclue, jamais les valeurs des paramètres.
    for (let p = n.parent as ts.Node | undefined; p !== undefined; p = p.parent as ts.Node | undefined)
      if (ts.isCallExpression(p) && /^(t|tSi)$/.test(p.expression.getText(f))) {
        const cle = p.arguments[0];
        return cle !== undefined && n.pos >= cle.pos && n.end <= cle.end;
      }
    for (let p = n.parent as ts.Node | undefined; p !== undefined; p = p.parent as ts.Node | undefined) {
      if (ts.isImportDeclaration(p) || ts.isExportDeclaration(p)) return true;
      if (ts.isPropertyAssignment(p) && ['nom', 'client'].includes(p.name.getText(f))) return true;
      if (ts.isJsxAttribute(p) && TECHNIQUES.has(p.name.getText(f))) return true;
    }
    return false;
  };
  const visiter = (n: ts.Node): void => {
    if (ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n)) {
      if (phrase(n.text) && !exclu(n)) trouves.push(n.text);
    } else if (ts.isTemplateHead(n) || ts.isTemplateMiddle(n) || ts.isTemplateTail(n)) {
      if (phrase(n.text) && !exclu(n)) trouves.push(n.text);
    }
    // Un libellé du catalogue composé dans un gabarit avec autre chose (valeur, code, ponctuation) impose l'ordre
    // des mots : il doit devenir une clé paramétrée.
    // Où que soit l'appel dans l'expression (??, ternaire…), et aussi pour une concaténation par +.
    const contientAppel = (x: ts.Node): boolean => {
      let oui = false;
      const voir = (y: ts.Node): void => {
        if (ts.isCallExpression(y) && /^(t|tSi)$/.test(y.expression.getText(f))) oui = true;
        else if (!oui) ts.forEachChild(y, voir);
      };
      voir(x);
      return oui;
    };
    if (ts.isTemplateExpression(n) && !exclu(n)) {
      const texte = n.head.text + n.templateSpans.map((x) => x.literal.text).join('');
      if (
        n.templateSpans.some((x) => contientAppel(x.expression)) &&
        (n.templateSpans.length > 1 || texte.trim() !== '')
      )
        trouves.push(`gabarit composé : ${n.getText(f)}`);
    }
    const plus = (x: ts.Node): boolean => ts.isBinaryExpression(x) && x.operatorToken.kind === ts.SyntaxKind.PlusToken;
    if (plus(n) && !plus(n.parent) && !exclu(n) && contientAppel(n)) trouves.push(`concaténation : ${n.getText(f)}`);
    // Unités écrites en dur après une valeur (« 12 Go ») ; « % » reste un symbole universel.
    if ((ts.isTemplateMiddle(n) || ts.isTemplateTail(n)) && /^\s*(Go|Mo|Ko|To|ms|s|h|min)\b/.test(n.text) && !exclu(n))
      trouves.push(`unité : ${n.text}`);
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
    expect(phrasesEnDur('const v = `.${n} est libre${x}.`;')).toEqual([' est libre']);
    expect(phrasesEnDur("const v = t('k', { nom: `${n} est libre` });")).toEqual([' est libre']);
    expect(phrasesEnDur("const v = `${t('k')} : ${c.nom} → ${vers}`;")).toEqual([
      "gabarit composé : `${t('k')} : ${c.nom} → ${vers}`",
    ]);
    expect(phrasesEnDur('const v = t(`etat.${e}`);')).toEqual([]);
    expect(phrasesEnDur("const v = `${x ? t('a') : t('b')} ${c.nom}`;")).toHaveLength(1);
    expect(phrasesEnDur("const v = `${tSi(x) ?? t('k')} ${c.nom}`;")).toHaveLength(1);
    expect(phrasesEnDur("const v = t('k') + ' ' + c.nom;")).toHaveLength(1);
    expect(phrasesEnDur('const v = `${String(n)} Go`;')).toEqual(['unité :  Go']);
    expect(phrasesEnDur('const c = <p className="etat ok">{t(\'cle\')}</p>;')).toEqual([]);
  });

  it('ADM-07 : aucun module du panneau ne compose de phrase hors du catalogue', () => {
    const exclus = new Set(['messages.ts', 'demonstration.ts', 'apercu.ts']);
    const ecarts = fichiers(SRC)
      .filter((x) => /\.tsx?$/.test(x) && !exclus.has(x.replace(/^.*\//, '')))
      .flatMap((x) => phrasesEnDur(readFileSync(x, 'utf8')).map((p) => `${x.replace(SRC, '')} : ${p}`));
    expect(ecarts).toEqual([]);
  });
});

describe('ADM-07 — paramètres des libellés', () => {
  it('ADM-07 : chaque appel t(clé, {…}) fournit exactement les paramètres {x} de la clé', async () => {
    const { tSi } = await import('../../apps/web/src/messages.js');
    const ecarts: string[] = [];
    for (const x of fichiers(SRC).filter((y) => /\.tsx?$/.test(y) && !y.endsWith('messages.ts'))) {
      const f = ts.createSourceFile(x, readFileSync(x, 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
      const visiter = (n: ts.Node): void => {
        const a0 = ts.isCallExpression(n) && n.expression.getText(f) === 't' ? n.arguments[0] : undefined;
        if (a0 !== undefined && ts.isStringLiteral(a0) && ts.isCallExpression(n)) {
          const attendus = [...(tSi(a0.text) ?? '').matchAll(/\{(\w+)\}/g)].map((m) => m[1] ?? '').sort();
          const p = n.arguments[1];
          const donnes =
            p !== undefined && ts.isObjectLiteralExpression(p)
              ? p.properties.map((q) => q.name?.getText(f) ?? '').sort()
              : [];
          if (JSON.stringify(attendus) !== JSON.stringify(donnes))
            ecarts.push(
              `${x.replace(SRC, '')} : ${a0.text} attend [${attendus.join(', ')}], reçoit [${donnes.join(', ')}]`,
            );
        }
        ts.forEachChild(n, visiter);
      };
      visiter(f);
    }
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

  it('ADM-07 : chaque état des machines à états et des clients a un libellé', async () => {
    const { tSi } = await import('../../apps/web/src/messages.js');
    const dir = new URL('../../contracts/machines', import.meta.url).pathname;
    const etats = readdirSync(dir).flatMap((f) =>
      Object.keys((JSON.parse(readFileSync(join(dir, f), 'utf8')) as { etats: Record<string, unknown> }).etats),
    );
    const manquants = [...etats, 'ACTIVE', 'SUSPENDUE', 'SUPPRIMEE'].filter((e) => tSi(`etat.${e}`) === undefined);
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
