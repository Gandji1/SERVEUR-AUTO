/**
 * DNS-19 (E-07) : bandeau « Site SouverainNet » et favicon de l'écosystème pour les extensions alignées.
 * Fonctions pures, destinées au relais N0 et à l'application intégrée (jamais à l'agent de bureau).
 *
 * - Le bandeau est INFORMATIF ; l'indicateur fiable reste le nom affiché par le navigateur (charte).
 * - Posé sur les réponses HTML (UTF-8) SEULEMENT : toute autre réponse (PDF, image, JSON…) est rendue octet pour octet.
 * - Élément isolé (Shadow DOM fermé), script portant le nonce CSP de la plateforme, feuille de style construite par
 *   script (aucun attribut `style` en ligne : compatible avec une CSP stricte). Un observateur le replace si la
 *   page le retire.
 * - Le favicon du locataire est remplacé par celui de l'écosystème tant que le locataire n'est pas vérifié (E-07 §3).
 */

export const TEXTE_BANDEAU = 'Site SouverainNet';
export const ID_BANDEAU = 'souverain-bandeau';

const NONCE = /^[A-Za-z0-9+/_=-]{16,128}$/;
const CHEMIN_FAVICON = /^\/[A-Za-z0-9._/-]{1,200}$/;
const HTML = /^(text\/html|application\/xhtml\+xml)\s*(;|$)/i;

export interface EntreeBandeau {
  readonly typeContenu: string | undefined;
  readonly corps: Buffer;
  /** Nonce CSP de la plateforme (aléatoire par réponse, déjà admis dans la CSP envoyée : voir ajouterNonceCsp). */
  readonly nonce: string;
  /** Locataire vérifié par le support (E-07 §3) : son favicon est alors conservé ; le bandeau reste. */
  readonly verifie: boolean;
  /** Chemin (même origine) du favicon de l'écosystème. */
  readonly faviconEcosysteme: string;
}

export interface SortieBandeau {
  readonly corps: Buffer;
  readonly habille: boolean;
}

/** Script du bandeau : corps seul, pour les essais et pour l'application intégrée. */
export function scriptBandeau(): string {
  const css =
    'div{position:fixed;top:0;left:0;right:0;z-index:2147483647;background:#0b3d91;color:#fff;font:600 13px/28px system-ui,sans-serif;text-align:center;pointer-events:none}';
  return (
    `(function(){var I=${JSON.stringify(ID_BANDEAU)};function m(){if(document.getElementById(I))return;` +
    `var e=document.createElement('div');e.id=I;var s=e.attachShadow({mode:'closed'});` +
    `var f=new CSSStyleSheet();f.replaceSync(${JSON.stringify(css)});s.adoptedStyleSheets=[f];` +
    `var d=document.createElement('div');d.textContent=${JSON.stringify(TEXTE_BANDEAU)};s.appendChild(d);` +
    `(document.body||document.documentElement).appendChild(e)}` +
    `m();new MutationObserver(m).observe(document.documentElement,{childList:true,subtree:true})})();`
  );
}

const LIEN_ICONE = /<link\b[^>]*\brel\s*=\s*["']?[^"'>]*\b(?:shortcut\s+icon|icon|apple-touch-icon)\b[^>]*>/gi;

/** Habille une réponse du relais. Une entrée invalide lève : un bandeau mal posé ne doit pas passer en silence. */
export function habillerReponse(e: EntreeBandeau): SortieBandeau {
  if (!NONCE.test(e.nonce)) throw new Error('bandeau : nonce invalide');
  if (!CHEMIN_FAVICON.test(e.faviconEcosysteme)) throw new Error('bandeau : favicon invalide');
  const type = e.typeContenu ?? '';
  const charset = /;\s*charset\s*=\s*"?([^";\s]+)/i.exec(type)?.[1]?.toLowerCase();
  if (!HTML.test(type) || (charset !== undefined && charset !== 'utf-8')) return { corps: e.corps, habille: false };
  let html = e.corps.toString('utf8');
  const insertion = `<script nonce="${e.nonce}">${scriptBandeau()}</script>`;
  if (!e.verifie) {
    html = html.replace(LIEN_ICONE, '');
    const lien = `<link rel="icon" href="${e.faviconEcosysteme}">`;
    html = /<\/head\s*>/i.test(html) ? html.replace(/<\/head\s*>/i, `${lien}</head>`) : lien + html;
  }
  const i = html.search(/<\/body\s*>(?![\s\S]*<\/body\s*>)/i);
  html = i >= 0 ? html.slice(0, i) + insertion + html.slice(i) : html + insertion;
  return { corps: Buffer.from(html, 'utf8'), habille: true };
}

/**
 * Ajoute le nonce de la plateforme à la CSP du locataire sans rien retirer : la directive `script-src` (à défaut
 * `default-src`) reçoit `'nonce-…'`. Sans l'une ni l'autre, les scripts ne sont pas restreints : rien à changer.
 */
export function ajouterNonceCsp(csp: string, nonce: string): string {
  if (!NONCE.test(nonce)) throw new Error('bandeau : nonce invalide');
  const dirs = csp
    .split(';')
    .map((d) => d.trim())
    .filter((d) => d !== '');
  const nom = (d: string): string => d.split(/\s+/)[0]?.toLowerCase() ?? '';
  const cible = dirs.some((d) => nom(d) === 'script-src') ? 'script-src' : 'default-src';
  return dirs.map((d) => (nom(d) === cible ? `${d} 'nonce-${nonce}'` : d)).join('; ');
}
