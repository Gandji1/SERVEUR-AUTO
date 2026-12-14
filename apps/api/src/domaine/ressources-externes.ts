/**
 * APP-18 : un site fonctionne sans ressource chargée depuis un domaine extérieur à l'écosystème (polices, scripts,
 * bibliothèques, mesures d'audience). Analyse STATIQUE du HTML, du CSS et du JavaScript livrés : elle rend les
 * références qui désignent une autre origine que celle du site. Elle complète — sans la remplacer — la CSP stricte
 * posée par la passerelle (CSP_SITE_STATIQUE), qui est la garde à l'exécution ; l'analyse sert à refuser un modèle
 * AVANT sa livraison, et le test en navigateur (tests/securite/modeles-navigateur.test.ts) prouve le résultat.
 *
 * Une référence est « extérieure » si elle porte un schéma (http:, https:, ftp:, ws:, wss:…) ou commence par « // ».
 * Les URL « data: », « blob: » et relatives sont de même origine. Un lien de navigation (<a href>) n'est pas une
 * ressource chargée : il est écarté par défaut, mais rendu avec `inclureLiens` (les modèles de la plateforme n'ont
 * aucun lien absolu : E-03 impose des URL relatives).
 */
export interface OptionsAnalyse {
  /** Rend aussi les liens de navigation (<a>, <area>) qui sortent de l'origine. */
  readonly inclureLiens?: boolean;
}

const SCHEMA = /^\s*(?:[a-z][a-z0-9+.-]*:|\/\/)/i;
const SANS_ORIGINE = /^\s*(?:data|blob|about|javascript):/i;
const MAILTO = /^\s*(?:mailto|tel|sms):/i;

const estExterne = (valeur: string): boolean =>
  SCHEMA.test(valeur) && !SANS_ORIGINE.test(valeur) && !MAILTO.test(valeur);

/** Références d'un fragment de CSS : url(...) et @import. */
export function ressourcesCss(css: string): string[] {
  const sansCommentaires = css.replace(/\/\*[\s\S]*?\*\//g, '');
  const trouvees: string[] = [];
  for (const m of sansCommentaires.matchAll(/url\(\s*(?:"([^"]*)"|'([^']*)'|([^)\s]*))\s*\)/gi))
    trouvees.push(m[1] ?? m[2] ?? m[3] ?? '');
  for (const m of sansCommentaires.matchAll(/@import\s+(?:"([^"]*)"|'([^']*)')/gi)) trouvees.push(m[1] ?? m[2] ?? '');
  return trouvees.filter((v) => v !== '' && estExterne(v));
}

/** URL absolues citées dans un script (fetch, import, WebSocket, XMLHttpRequest, chaîne littérale). */
export function ressourcesJs(js: string): string[] {
  const t = js.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/[^\n]*/g, '$1');
  const trouvees: string[] = [];
  for (const m of t.matchAll(/["'`]((?:[a-z][a-z0-9+.-]*:)?\/\/[^"'`\s]+)["'`]/gi)) {
    const v = m[1] ?? '';
    if (estExterne(v) && !/^https?:\/\/www\.w3\.org\//i.test(v)) trouvees.push(v);
  }
  if (/\b(?:import\s*\(|importScripts\s*\()\s*[^"'`)\s]/.test(t)) trouvees.push('import dynamique non analysable');
  return trouvees;
}

const BALISES_LIEN = new Set(['a', 'area']);

/** Références d'un document HTML. */
export function ressourcesHtml(html: string, o: OptionsAnalyse = {}): string[] {
  const sansCommentaires = html.replace(/<!--[\s\S]*?-->/g, '');
  const trouvees: string[] = [];
  for (const m of sansCommentaires.matchAll(/<([a-zA-Z][a-zA-Z0-9-]*)\b([^>]*)>/g)) {
    const balise = (m[1] ?? '').toLowerCase();
    const attributs = m[2] ?? '';
    for (const a of attributs.matchAll(/\s([a-zA-Z:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/g)) {
      const nom = (a[1] ?? '').toLowerCase();
      const v = a[2] ?? a[3] ?? a[4] ?? '';
      if (nom === 'xmlns' || nom.startsWith('xmlns:')) continue;
      if (nom === 'srcset' || nom === 'imagesrcset') {
        for (const part of v.split(',')) {
          const u = part.trim().split(/\s+/)[0] ?? '';
          if (u !== '' && estExterne(u)) trouvees.push(u);
        }
      } else if (
        ['src', 'href', 'poster', 'data', 'action', 'formaction', 'xlink:href', 'manifest', 'ping'].includes(nom)
      ) {
        if (BALISES_LIEN.has(balise) && nom === 'href' && o.inclureLiens !== true) continue;
        if (v !== '' && estExterne(v)) trouvees.push(v);
      } else if (nom === 'content' && balise === 'meta') {
        const r = /url\s*=\s*(\S+)/i.exec(v);
        if (r?.[1] !== undefined && estExterne(r[1])) trouvees.push(r[1]);
      } else if (nom === 'style') {
        trouvees.push(...ressourcesCss(v));
      }
    }
  }
  for (const m of sansCommentaires.matchAll(/<style\b[^>]*>([\s\S]*?)<\/style>/gi))
    trouvees.push(...ressourcesCss(m[1] ?? ''));
  for (const m of sansCommentaires.matchAll(/<script\b(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/gi))
    trouvees.push(...ressourcesJs(m[1] ?? ''));
  return trouvees;
}

/** Analyse d'un fichier selon son extension ; rend les références extérieures. */
export function ressourcesExternes(chemin: string, contenu: string, o: OptionsAnalyse = {}): string[] {
  const ext = /\.([a-z0-9]+)$/i.exec(chemin)?.[1]?.toLowerCase() ?? '';
  switch (ext) {
    case 'html':
    case 'htm':
    case 'svg':
      return ressourcesHtml(contenu, o);
    case 'css':
      return ressourcesCss(contenu);
    case 'js':
    case 'mjs':
      return ressourcesJs(contenu);
    case 'json':
    case 'webmanifest':
    case 'xml':
    case 'txt':
      return [];
    default:
      return [];
  }
}
