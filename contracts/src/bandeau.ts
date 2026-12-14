/**
 * DNS-19 (E-07) : bandeau « Site SouverainNet » et favicon de l'écosystème pour les extensions alignées.
 * Fonctions pures, destinées au relais N0 et à l'application intégrée (jamais à l'agent de bureau). Le branchement
 * au relais N0 relève de T4-02 : ce module ne le simule pas.
 *
 * - Le bandeau est INFORMATIF ; l'indicateur fiable reste le nom affiché par le navigateur (charte §1).
 * - Posé sur les réponses HTML SEULEMENT (text/html, application/xhtml+xml, ou HTML reconnu quand le Content-Type
 *   manque), dans TOUT jeu de caractères compatible ASCII (insertion octet par octet, le reste est rendu à l'identique)
 *   et en UTF-16 (BOM ou charset). Toute autre réponse (PDF, image, JSON…) est rendue octet pour octet.
 * - Le script est posé TOUT AU DÉBUT du document (après le doctype), avant tout script de la page : il capture les
 *   primitives du navigateur (MutationObserver, attachShadow, setAttribute…) avant que la page puisse les remplacer.
 * - Élément isolé (Shadow DOM fermé) d'identifiant ALÉATOIRE par réponse, enfant de <html> et dernier enfant ;
 *   styles posés par l'API CSSOM en `!important` (aucun attribut `style` : compatible avec une CSP stricte) ; une
 *   référence est conservée (un leurre portant le même id n'y change rien). Un observateur le réinsère s'il est retiré,
 *   restaure ses styles et supprime les attributs étrangers si la page les modifie.
 * - Le script ne contient ni `<` ni `&` : il reste valide dans un document XHTML.
 * - Limites : sans JavaScript (navigateur configuré ainsi, ou CSP `sandbox` sans allow-scripts) il n'y a pas de bandeau ;
 *   un SVG servi seul n'est pas habillé ; une page peut recouvrir ou déformer la fenêtre entière (ancêtre transformé).
 * - Le favicon du locataire est remplacé par celui de l'écosystème tant que le locataire n'est pas vérifié (E-07 §3).
 */

import { randomBytes } from 'node:crypto';

export const TEXTE_BANDEAU = 'Site SouverainNet';
/** Préfixe de l'identifiant ALÉATOIRE de l'élément (un identifiant fixe se cible en CSS ou se copie en leurre). */
export const PREFIXE_ID_BANDEAU = 'sn-';

const NONCE = /^[A-Za-z0-9+/_=-]{16,128}$/;
const CHEMIN_FAVICON = /^\/[A-Za-z0-9._/-]{1,200}$/;
const HTML = /^(text\/html|application\/xhtml\+xml)\s*(;|$)/i;

const ID_VALIDE = /^[a-z][a-z0-9-]{7,63}$/;
const BOM_OU_DEBUT = '(?:\\uFEFF|\\xEF\\xBB\\xBF)?';
const APRES_DOCTYPE = new RegExp(`^${BOM_OU_DEBUT}(?:\\s|<!--[\\s\\S]*?-->)*<!doctype[^>]*>`, 'i');
const APRES_BOM = new RegExp(`^${BOM_OU_DEBUT}`);
const RACINE_XHTML = /<html\b[^>]*>/i;
const DEBUT_HTML =
  /^(?:<!doctype html|<html|<head|<script|<iframe|<h1|<div|<font|<table|<a|<style|<title|<b|<body|<br|<p|<!--)(?=[\s>])/i;

export interface EntreeBandeau {
  readonly typeContenu: string | undefined;
  readonly corps: Buffer;
  /** Nonce CSP de la plateforme (aléatoire par réponse, déjà admis dans la CSP envoyée : voir ajouterNonceCsp). */
  readonly nonce: string;
  /** Locataire vérifié par le support (E-07 §3) : son favicon est alors conservé ; le bandeau reste. */
  readonly verifie: boolean;
  /** Chemin (même origine) du favicon de l'écosystème. */
  readonly faviconEcosysteme: string;
  /** Identifiant de l'élément (essais seulement) ; par défaut aléatoire, différent à chaque réponse. */
  readonly identifiant?: string;
}

export interface SortieBandeau {
  readonly corps: Buffer;
  readonly habille: boolean;
  /** Identifiant aléatoire de l'élément posé (absent si la réponse n'est pas habillée). */
  readonly identifiant?: string;
}

/**
 * Script du bandeau pour l'élément `identifiant`. Il ne contient ni `<` ni `&` (valide en XHTML, testé).
 * Toutes les primitives du navigateur sont capturées à l'exécution, avant le moindre script de la page, et appelées
 * par Reflect.apply : la page ne peut plus les détourner ensuite (y compris Function.prototype.call/apply).
 */
export function scriptBandeau(identifiant: string): string {
  if (!ID_VALIDE.test(identifiant)) throw new Error('bandeau : identifiant invalide');
  const interne =
    'div{display:block;box-sizing:border-box;height:28px;background:#0b3d91;color:#fff;font:600 13px/28px system-ui,sans-serif;text-align:center;pointer-events:none}';
  const hote =
    'position:fixed!important;top:0!important;left:0!important;right:0!important;width:auto!important;height:28px!important;margin:0!important;padding:0!important;border:0!important;z-index:2147483647!important;display:block!important;visibility:visible!important;opacity:1!important;pointer-events:none!important;transform:none!important;clip-path:none!important;filter:none!important;overflow:visible!important;contain:none!important;content-visibility:visible!important;';
  return (
    '(function(){var R=Reflect.apply,O=Object.getOwnPropertyDescriptor,' +
    'G=function(c,n){return O(c.prototype,n).get},' +
    'dE=G(Document,"documentElement"),pn=G(Node,"parentNode"),lc=G(Node,"lastChild"),' +
    'sd=O(HTMLElement.prototype,"style")||O(Element.prototype,"style"),st=sd.get,' +
    'cd=O(CSSStyleDeclaration.prototype,"cssText"),cg=cd.get,cs=cd.set,' +
    'ac=Node.prototype.appendChild,ce=Document.prototype.createElement,tn=Document.prototype.createTextNode,' +
    'as=Element.prototype.attachShadow,sa=Element.prototype.setAttribute,ga=Element.prototype.getAttribute,' +
    'ra=Element.prototype.removeAttribute,gn=Element.prototype.getAttributeNames,' +
    'MO=MutationObserver,ob=MO.prototype.observe,SS=CSSStyleSheet,rs=SS.prototype.replaceSync,' +
    'ad=O(ShadowRoot.prototype,"adoptedStyleSheets").set,D=document,' +
    `I=${JSON.stringify(identifiant)},H=null,K=null,M;` +
    'function b(){var h=R(ce,D,["div"]),s=R(as,h,[{mode:\'closed\'}]),f=new SS();R(rs,f,[' +
    JSON.stringify(interne) +
    ']);R(ad,s,[[f]]);var d=R(ce,D,["div"]);R(ac,d,[R(tn,D,[' +
    JSON.stringify(TEXTE_BANDEAU) +
    '])]);R(ac,s,[d]);return h}' +
    'function x(){var e=R(dE,D,[]);if(!e)return;if(!H)H=b();' +
    'if(R(pn,H,[])!==e||R(lc,e,[])!==H)R(ac,e,[H]);' +
    'var s=R(st,H,[]);if(K===null){R(cs,s,[' +
    JSON.stringify(hote) +
    ']);K=R(cg,s,[])}else if(R(cg,s,[])!==K)R(cs,s,[K]);' +
    'if(R(ga,H,["id"])!==I)R(sa,H,["id",I]);' +
    'var n=R(gn,H,[]);for(var i=0;i!==n.length;i++)if(n[i]!=="id")if(n[i]!=="style")R(ra,H,[n[i]]);' +
    'R(ob,M,[e,{childList:true}]);R(ob,M,[H,{attributes:true}])}' +
    'M=new MO(function(){x()});R(ob,M,[D,{childList:true}]);x()})();'
  );
}

const LIEN_ICONE = /<link\b[^>]*\brel\s*=\s*["']?[^"'>]*\b(?:shortcut\s+icon|icon|apple-touch-icon)\b[^>]*>/gi;

type Encodage = 'octets' | 'utf-16le' | 'utf-16be';

function encodageDe(corps: Buffer, type: string): Encodage {
  if (corps[0] === 0xff && corps[1] === 0xfe) return 'utf-16le';
  if (corps[0] === 0xfe && corps[1] === 0xff) return 'utf-16be';
  const cs = /;\s*charset\s*=\s*"?([^";\s]+)/i.exec(type)?.[1]?.toLowerCase();
  if (cs === 'utf-16be') return 'utf-16be';
  if (cs !== undefined && /^(utf-?16(le)?|ucs-?2|unicode)$/.test(cs)) return 'utf-16le';
  return 'octets'; // utf-8, us-ascii, iso-8859-x, windows-125x, absent… : tout jeu compatible ASCII
}

/**
 * Habille une réponse du relais. Une entrée invalide lève : un bandeau mal posé ne doit pas passer en silence.
 * Le texte est manipulé caractère = octet (latin1) pour tous les jeux compatibles ASCII : le contenu de la page est
 * restitué à l'identique, seul du texte ASCII est inséré.
 */
export function habillerReponse(e: EntreeBandeau): SortieBandeau {
  if (!NONCE.test(e.nonce)) throw new Error('bandeau : nonce invalide');
  if (!CHEMIN_FAVICON.test(e.faviconEcosysteme)) throw new Error('bandeau : favicon invalide');
  const identifiant = e.identifiant ?? `${PREFIXE_ID_BANDEAU}${randomBytes(12).toString('hex')}`;
  if (!ID_VALIDE.test(identifiant)) throw new Error('bandeau : identifiant invalide');
  const brut: SortieBandeau = { corps: e.corps, habille: false };
  const type = (e.typeContenu ?? '').trim();
  // Sans Content-Type, le navigateur reconnaît l'HTML au contenu : on fait de même sur les 512 premiers octets.
  if (
    type === ''
      ? !DEBUT_HTML.test(
          e.corps
            .subarray(0, 512)
            .toString('latin1')
            .replace(/^\xEF\xBB\xBF|^\s+/, ''),
        )
      : !HTML.test(type)
  )
    return brut;
  const xhtml = /xhtml/i.test(type);
  const enc = encodageDe(e.corps, type);
  const texte =
    enc === 'octets'
      ? e.corps.toString('latin1')
      : enc === 'utf-16le'
        ? e.corps.toString('utf16le')
        : Buffer.from(e.corps).swap16().toString('utf16le');
  let html = texte;
  let lien = '';
  if (!e.verifie) {
    html = html.replace(LIEN_ICONE, '');
    lien = `<link rel="icon" href="${e.faviconEcosysteme}"/>`;
  }
  const insertion = `${lien}<script nonce="${e.nonce}">${scriptBandeau(identifiant)}</script>`;
  let pos: number;
  if (xhtml) {
    const m = RACINE_XHTML.exec(html);
    if (m === null) return brut;
    pos = m.index + m[0].length;
  } else {
    pos = (APRES_DOCTYPE.exec(html) ?? APRES_BOM.exec(html))?.[0].length ?? 0;
  }
  html = html.slice(0, pos) + insertion + html.slice(pos);
  const corps =
    enc === 'octets'
      ? Buffer.from(html, 'latin1')
      : enc === 'utf-16le'
        ? Buffer.from(html, 'utf16le')
        : Buffer.from(html, 'utf16le').swap16();
  return { corps, habille: true, identifiant };
}

/**
 * Ajoute le nonce de la plateforme à la CSP du locataire sans rien retirer. La directive qui gouverne les éléments
 * <script> reçoit `'nonce-…'` : `script-src-elem` si elle existe, sinon `script-src`, sinon `default-src` (première
 * occurrence seulement : les suivantes sont ignorées par le navigateur). Un `'none'` est remplacé par le nonce (il
 * serait sinon ignoré ou contradictoire). Une valeur à plusieurs politiques (séparées par des virgules) est traitée
 * politique par politique : chacune doit admettre le script. Sans directive de script, rien n'est restreint.
 * Une CSP en <meta> n'a pas d'effet sur ce script, posé avant elle.
 */
export function ajouterNonceCsp(csp: string, nonce: string): string {
  if (!NONCE.test(nonce)) throw new Error('bandeau : nonce invalide');
  return csp
    .split(',')
    .map((politique) => unePolitique(politique, nonce))
    .join(', ');
}

function unePolitique(politique: string, nonce: string): string {
  const dirs = politique
    .split(';')
    .map((d) => d.trim())
    .filter((d) => d !== '');
  const nom = (d: string): string => d.split(/\s+/)[0]?.toLowerCase() ?? '';
  const cible = ['script-src-elem', 'script-src', 'default-src'].find((n) => dirs.some((d) => nom(d) === n));
  if (cible === undefined) return dirs.join('; ');
  const i = dirs.findIndex((d) => nom(d) === cible);
  return dirs
    .map((d, k) => {
      if (k !== i) return d;
      const sources = d.split(/\s+/).slice(1);
      const sans = sources.filter((s) => s.toLowerCase() !== "'none'");
      return [nom(d), ...sans, `'nonce-${nonce}'`].join(' ');
    })
    .join('; ');
}
