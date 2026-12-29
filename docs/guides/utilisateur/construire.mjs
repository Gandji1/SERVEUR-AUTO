#!/usr/bin/env node
/**
 * Assemble chaque guide d'utilisation en UN SEUL fichier HTML autonome (images intégrées en base64, mise en page simple et
 * imprimable, aucune ressource externe) et en PDF (Chromium via Playwright), dans build/guides/ (hors dépôt).
 *
 *   node docs/guides/utilisateur/construire.mjs [guide-client.md guide-administrateur.md]
 *
 * Aucune dépendance : un convertisseur Markdown minimal, limité aux constructions utilisées par les guides (titres, paragraphes,
 * listes, tableaux, citations, blocs de code, images, gras, italique, code en ligne). Une image absente (capture à regénérer)
 * est remplacée par une note visible, jamais passée sous silence.
 */
import { mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const ici = dirname(fileURLToPath(import.meta.url));
const racine = resolve(ici, '../../..');
const GUIDES = ['guide-client.md', 'guide-administrateur.md'];

const echapper = (s) => s.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');

/** Image intégrée en base64 ; absente : note visible. */
function image(dossier, alt, chemin) {
  let octets;
  try {
    octets = readFileSync(resolve(dossier, chemin));
  } catch {
    return `<p class="manque">[Capture à regénérer : ${echapper(alt)}]</p>`;
  }
  return `<figure><img alt="${echapper(alt)}" src="data:image/png;base64,${octets.toString('base64')}"><figcaption>${echapper(alt)}</figcaption></figure>`;
}

/** Texte en ligne : code, gras, italique ; les liens ne gardent que leur texte (aucun lien externe n'est émis). */
function enLigne(texte, dossier) {
  const codes = [];
  let s = texte.replace(/`([^`]+)`/g, (_, c) => {
    codes.push(c);
    return `\uE000${String(codes.length - 1)}\uE000`;
  });
  const images = [];
  s = s.replace(/!\[([^\]]*)\]\(([^)]+)\)/g, (_, a, p) => {
    images.push(image(dossier, a, p));
    return `\uE001${String(images.length - 1)}\uE001`;
  });
  s = echapper(s)
    .replace(/\[([^\]]+)\]\(([^)]+)\)/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    .replace(/\*([^*]+)\*/g, '<em>$1</em>');
  return s
    .replace(/\uE001(\d+)\uE001/g, (_, i) => images[Number(i)])
    .replace(/\uE000(\d+)\uE000/g, (_, i) => `<code>${echapper(codes[Number(i)])}</code>`);
}

const cellules = (ligne) =>
  ligne
    .trim()
    .replace(/^\||\|$/g, '')
    .split('|')
    .map((c) => c.trim());

/** Markdown (sous-ensemble) → fragment HTML. */
// eslint-disable-next-line @typescript-eslint/explicit-module-boundary-types
export function markdownVersHtml(md, dossier) {
  const lignes = md.replaceAll('\r\n', '\n').split('\n');
  const sortie = [];
  const titres = [];
  let i = 0;
  while (i < lignes.length) {
    const l = lignes[i] ?? '';
    if (l.trim() === '') {
      i++;
      continue;
    }
    if (l.startsWith('```')) {
      const code = [];
      i++;
      while (i < lignes.length && !(lignes[i] ?? '').startsWith('```')) code.push(lignes[i++] ?? '');
      i++;
      sortie.push(`<pre><code>${echapper(code.join('\n'))}</code></pre>`);
      continue;
    }
    const h = /^(#{1,3}) (.*)$/.exec(l);
    if (h) {
      const n = h[1].length;
      const id = `s${String(titres.length)}`;
      if (n === 2) titres.push({ id, texte: h[2] });
      sortie.push(`<h${String(n)} id="${id}">${enLigne(h[2], dossier)}</h${String(n)}>`);
      i++;
      continue;
    }
    if (l.startsWith('|')) {
      const bloc = [];
      while (i < lignes.length && (lignes[i] ?? '').startsWith('|')) bloc.push(lignes[i++] ?? '');
      const [entete, , ...corps] = bloc;
      sortie.push(
        `<table><thead><tr>${cellules(entete ?? '').map((c) => `<th>${enLigne(c, dossier)}</th>`).join('')}</tr></thead><tbody>${corps
          .map((r) => `<tr>${cellules(r).map((c) => `<td>${enLigne(c, dossier)}</td>`).join('')}</tr>`)
          .join('')}</tbody></table>`,
      );
      continue;
    }
    if (l.startsWith('>')) {
      const bloc = [];
      while (i < lignes.length && (lignes[i] ?? '').startsWith('>')) bloc.push((lignes[i++] ?? '').replace(/^>\s?/, ''));
      sortie.push(`<blockquote>${enLigne(bloc.join(' '), dossier)}</blockquote>`);
      continue;
    }
    const liste = /^(-|\d+\.) /.exec(l);
    if (liste) {
      const ordonnee = liste[1] !== '-';
      const elements = [];
      while (i < lignes.length && /^(-|\d+\.) /.test(lignes[i] ?? '')) {
        let t = (lignes[i++] ?? '').replace(/^(-|\d+\.) /, '');
        while (i < lignes.length && /^ {2,}\S/.test(lignes[i] ?? '')) t += ` ${(lignes[i++] ?? '').trim()}`;
        elements.push(`<li>${enLigne(t, dossier)}</li>`);
      }
      sortie.push(`<${ordonnee ? 'ol' : 'ul'}>${elements.join('')}</${ordonnee ? 'ol' : 'ul'}>`);
      continue;
    }
    const para = [];
    while (
      i < lignes.length &&
      (lignes[i] ?? '').trim() !== '' &&
      !/^(#{1,3} |```|\||>|(-|\d+\.) )/.test(lignes[i] ?? '')
    )
      para.push((lignes[i++] ?? '').trim());
    const brut = para.join(' ');
    sortie.push(/^!\[[^\]]*\]\([^)]+\)$/.test(brut) ? enLigne(brut, dossier) : `<p>${enLigne(brut, dossier)}</p>`);
  }
  return { corps: sortie.join('\n'), titres };
}

const STYLE = `
@page { size: A4; margin: 16mm 14mm; }
body { font: 15px/1.55 system-ui, "Segoe UI", Roboto, Arial, sans-serif; color: #1b1b1b; max-width: 860px; margin: 0 auto; padding: 24px; }
h1 { font-size: 28px; color: #1f6f5a; border-bottom: 3px solid #1f6f5a; padding-bottom: 6px; }
h2 { font-size: 21px; margin-top: 34px; color: #1f6f5a; break-after: avoid; }
h3 { font-size: 17px; break-after: avoid; }
code { background: #eef1ef; padding: 1px 5px; border-radius: 4px; font-size: 90%; }
pre { background: #eef1ef; padding: 12px; border-radius: 6px; overflow-x: auto; white-space: pre-wrap; break-inside: avoid; }
pre code { background: none; padding: 0; }
table { border-collapse: collapse; width: 100%; margin: 12px 0; font-size: 14px; }
th, td { border: 1px solid #c7cfcb; padding: 6px 8px; text-align: left; vertical-align: top; }
th { background: #e3ece8; }
blockquote { margin: 14px 0; padding: 10px 14px; background: #fff6e0; border-left: 5px solid #d99a00; break-inside: avoid; }
figure { margin: 14px 0; break-inside: avoid; }
img { max-width: 100%; border: 1px solid #c7cfcb; border-radius: 4px; }
figcaption { font-size: 13px; color: #555; }
.manque { background: #fde8e8; border: 1px dashed #b00020; padding: 10px; color: #8a0018; }
nav.sommaire { background: #f3f6f4; padding: 8px 18px; border-radius: 6px; break-inside: avoid; }
nav.sommaire li { margin: 2px 0; }
@media print { body { padding: 0; } a { color: inherit; text-decoration: none; } }
`;

/** Un guide en UN fichier HTML autonome. */
// eslint-disable-next-line @typescript-eslint/explicit-module-boundary-types
export function htmlDuGuide(chemin) {
  const md = readFileSync(chemin, 'utf8');
  const { corps, titres } = markdownVersHtml(md, dirname(chemin));
  const titre = /^# (.*)$/m.exec(md)?.[1] ?? basename(chemin);
  const sommaire = `<nav class="sommaire" aria-label="Sommaire"><strong>Sommaire</strong><ol>${titres
    .map((t) => `<li><a href="#${t.id}">${echapper(t.texte)}</a></li>`)
    .join('')}</ol></nav>`;
  const avecSommaire = corps.replace(/(<\/h1>)/, `$1\n${sommaire}`);
  return `<!doctype html>
<html lang="fr">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${echapper(titre)}</title>
<style>${STYLE}</style>
</head>
<body>
${avecSommaire}
</body>
</html>
`;
}

async function principal() {
  const demandes = process.argv.slice(2);
  const guides = demandes.length > 0 ? demandes : GUIDES.map((g) => join(ici, g));
  const sortie = join(racine, 'build', 'guides');
  mkdirSync(sortie, { recursive: true });
  const { chromium } = await import('playwright-core');
  const navigateur = await chromium.launch();
  try {
    for (const g of guides) {
      const nom = basename(g, '.md');
      const html = htmlDuGuide(resolve(g));
      const fichierHtml = join(sortie, `${nom}.html`);
      writeFileSync(fichierHtml, html);
      const page = await navigateur.newPage();
      await page.setContent(html, { waitUntil: 'load' });
      const fichierPdf = join(sortie, `${nom}.pdf`);
      await page.pdf({ path: fichierPdf, format: 'A4', printBackground: true, displayHeaderFooter: true,
        headerTemplate: '<span></span>',
        footerTemplate: '<div style="font-size:9px;width:100%;text-align:center;color:#666"><span class="pageNumber"></span> / <span class="totalPages"></span></div>',
        margin: { top: '16mm', bottom: '18mm', left: '14mm', right: '14mm' } });
      await page.close();
      for (const f of [fichierHtml, fichierPdf])
        process.stdout.write(`${f} (${String(Math.round(statSync(f).size / 1024))} Kio)\n`);
    }
  } finally {
    await navigateur.close();
  }
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await principal();
