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
 * - Masquages par la page (E-07 : « il réapparaît ou la page est signalée ») : voir scriptBandeau (couche supérieure,
 *   visibilité réelle, styles sur html, fermeture de force, balise de signalement) ; CSP `sandbox` et service worker :
 *   voir cspPourBandeau et estChargementServiceWorker (relais).
 * - Limites : sans JavaScript (navigateur configuré ainsi) il n'y a pas de bandeau ; un SVG servi seul n'est pas habillé ;
 *   un service worker installé AVANT le relais n'est pas retiré (voir estChargementServiceWorker) ; la balise de
 *   signalement exige le relais N0 (T4-02), non livré à L2 : le relais appelle enregistrerSignalement (noms.ts).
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

/** Chemin réservé du relais (même origine que le site) où le bandeau signale la page qu'il ne parvient pas à rendre visible. */
export const CHEMIN_SIGNALEMENT_BANDEAU = '/_souverain/signalement-bandeau';
/** Corps de la balise envoyée au relais. */
export const CORPS_SIGNALEMENT_BANDEAU = 'BANDEAU_MASQUE';

const CHEMIN_SIGNAL = /^\/[A-Za-z0-9._/-]{1,200}$/;

/**
 * Script du bandeau pour l'élément `identifiant`. Il ne contient ni `<` ni `&` (valide en XHTML, testé).
 * Toutes les primitives du navigateur sont capturées à l'exécution, avant le moindre script de la page, et appelées
 * par Reflect.apply : la page ne peut plus les détourner ensuite (y compris Function.prototype.call/apply).
 *
 * Contre-mesures (E-07 : « il réapparaît ou la page est signalée »), dans l'ordre où elles s'enchaînent :
 *  1. COUCHE SUPÉRIEURE : l'hôte est un popover manuel (`showPopover`), donc dans la « top layer » du navigateur, au-dessus
 *     de tout contenu ordinaire : `html::after`, éléments à z-index maximal, ancêtres tronqués ou transformés. Il est
 *     remis en dernière position de cette couche s'il est retiré, déplacé, fermé (`hidePopover`) ou recouvert.
 *  2. SURVEILLANCE DE LA VISIBILITÉ RÉELLE : un IntersectionObserver v2 (`trackVisibility`) dit si l'hôte est réellement
 *     visible (non recouvert, non masqué, non rendu transparent, non transformé). Tant qu'il ne l'est pas, une boucle
 *     (150 ms) reprend : restauration de l'hôte, puis styles `!important` posés EN LIGNE sur `html` (`clip-path`,
 *     `mask`, `filter`, `opacity`, `visibility`, `display`, `transform`, `contain`), puis fermeture de force des
 *     popovers et des `dialog` modaux de la page, qui recouvrent l'hôte.
 *  3. SIGNALEMENT : si le bandeau reste invisible après ces reprises (page visible à l'écran), une balise
 *     `sendBeacon(CHEMIN_SIGNALEMENT_BANDEAU)` part vers le relais, qui enregistre le signalement (signalements_noms).
 *  4. FAVICON : un MutationObserver retire tout autre `<link rel=…icon…>` (posé en HTML OU ajouté en JavaScript) et
 *     rétablit celui de l'écosystème, tant que le locataire n'est pas vérifié.
 * Ce que le script ne peut pas empêcher (sans JavaScript, CSP `sandbox`, service worker) est traité par le relais :
 * `cspPourBandeau`, `constatsRelais`.
 */
export function scriptBandeau(identifiant: string, faviconEcosysteme?: string): string {
  if (!ID_VALIDE.test(identifiant)) throw new Error('bandeau : identifiant invalide');
  if (faviconEcosysteme !== undefined && !CHEMIN_FAVICON.test(faviconEcosysteme))
    throw new Error('bandeau : favicon invalide');
  if (!CHEMIN_SIGNAL.test(CHEMIN_SIGNALEMENT_BANDEAU)) throw new Error('bandeau : chemin de signalement invalide');
  const interne =
    'div{display:block;box-sizing:border-box;height:28px;background:#0b3d91;color:#fff;font:600 13px/28px system-ui,sans-serif;text-align:center;pointer-events:none}';
  const hote =
    'position:fixed!important;top:0!important;left:0!important;right:0!important;bottom:auto!important;width:auto!important;height:28px!important;max-width:none!important;max-height:none!important;margin:0!important;padding:0!important;border:0!important;background:transparent!important;z-index:2147483647!important;display:block!important;visibility:visible!important;opacity:1!important;pointer-events:none!important;transform:none!important;translate:none!important;rotate:none!important;scale:none!important;clip-path:none!important;mask:none!important;filter:none!important;overflow:visible!important;contain:none!important;content-visibility:visible!important;';
  const j = (v: string): string => JSON.stringify(v);
  return [
    '(function(){var R=Reflect.apply,O=Object.getOwnPropertyDescriptor,',
    'G=function(c,n){return O(c.prototype,n).get},P=function(c,n){return c.prototype[n]},',
    'dE=G(Document,"documentElement"),hd=G(Document,"head"),vs=G(Document,"visibilityState"),pn=G(Node,"parentNode"),lc=G(Node,"lastChild"),',
    'sd=O(HTMLElement.prototype,"style")||O(Element.prototype,"style"),st=sd.get,',
    'cd=O(CSSStyleDeclaration.prototype,"cssText"),cg=cd.get,cs=cd.set,',
    'gv=P(CSSStyleDeclaration,"getPropertyValue"),gq=P(CSSStyleDeclaration,"getPropertyPriority"),sv=P(CSSStyleDeclaration,"setProperty"),',
    'ac=P(Node,"appendChild"),ce=P(Document,"createElement"),tn=P(Document,"createTextNode"),',
    'as=P(Element,"attachShadow"),sa=P(Element,"setAttribute"),ga=P(Element,"getAttribute"),',
    'ra=P(Element,"removeAttribute"),gn=P(Element,"getAttributeNames"),mt=P(Element,"matches"),rm=P(Element,"remove"),',
    'qa=P(Document,"querySelectorAll"),nl=G(NodeList,"length"),ni=P(NodeList,"item"),ae=P(EventTarget,"addEventListener"),',
    'MO=MutationObserver,ob=P(MO,"observe"),SS=CSSStyleSheet,rs=P(SS,"replaceSync"),',
    'ad=O(ShadowRoot.prototype,"adoptedStyleSheets").set,',
    'sp=P(HTMLElement,"showPopover"),hp=P(HTMLElement,"hidePopover"),cl=P(HTMLDialogElement,"close"),',
    'IO=window.IntersectionObserver,oi=IO?P(IO,"observe"):0,T=window.setTimeout,W=window,N=navigator,',
    'sb=P(Navigator,"sendBeacon"),D=document,',
    `I=${j(identifiant)},F=${faviconEcosysteme === undefined ? 'null' : j(faviconEcosysteme)},Z=${j(CHEMIN_SIGNALEMENT_BANDEAU)},`,
    'H=null,K=null,M,L=null,ok=true,bad=0,run=false,fort=false,sent=false,Q=typeof sp==="function";',
    'function b(){var h=R(ce,D,["div"]),s=R(as,h,[{mode:\'closed\'}]),f=new SS();R(rs,f,[' + j(interne) + ']);',
    'R(ad,s,[[f]]);var d=R(ce,D,["div"]);R(ac,d,[R(tn,D,[' + j(TEXTE_BANDEAU) + '])]);R(ac,s,[d]);',
    'if(Q)R(sa,h,["popover","manual"]);return h}',
    // Styles en ligne !important sur html : seulement une fois le bandeau constaté invisible (pas d'intrusion sinon).
    'function nz(e){var s=R(st,e,[]),k=["clip-path","none","mask","none","filter","none","opacity","1","visibility","visible","display","block","transform","none","contain","none","content-visibility","visible"],i;',
    'for(i=0;i!==k.length;i+=2)if(R(gv,s,[k[i]])!==k[i+1]||R(gq,s,[k[i]])!=="important")R(sv,s,[k[i],k[i+1],"important"])}',
    'function pr(){if(Q)try{if(R(mt,H,[":popover-open"]))R(hp,H,[]);R(sp,H,[])}catch(z){}}',
    'function x(){var e=R(dE,D,[]);if(!e)return;if(!H){H=b();',
    'if(Q)R(ae,H,["toggle",function(){if(!R(mt,H,[":popover-open"]))x()}])}',
    'if(R(pn,H,[])!==e||R(lc,e,[])!==H){R(ac,e,[H]);if(Q)pr()}',
    'var s=R(st,H,[]);if(K===null){R(cs,s,[' + j(hote) + ']);K=R(cg,s,[])}else if(R(cg,s,[])!==K)R(cs,s,[K]);',
    'if(R(ga,H,["id"])!==I)R(sa,H,["id",I]);',
    'if(Q)if(R(ga,H,["popover"])!=="manual")R(sa,H,["popover","manual"]);',
    'var n=R(gn,H,[]),i;for(i=0;i!==n.length;i++)if(n[i]!=="id")if(n[i]!=="style")if(n[i]!=="popover")R(ra,H,[n[i]]);',
    'if(Q)if(!R(mt,H,[":popover-open"]))pr();',
    'if(fort)nz(e);',
    'R(ob,M,[e,{childList:true,attributes:true,attributeFilter:["style"]}]);R(ob,M,[H,{attributes:true}])}',
    // Fermeture de force : popovers ouverts et dialog modaux de la page (hors le bandeau).
    'function fe(){var a,n,i,e;try{a=R(qa,D,[":popover-open"]);n=R(nl,a,[]);for(i=0;i!==n;i++){e=R(ni,a,[i]);if(e!==H)try{R(hp,e,[])}catch(z){}}}catch(z){}',
    'try{a=R(qa,D,["dialog:modal"]);n=R(nl,a,[]);for(i=0;i!==n;i++)try{R(cl,R(ni,a,[i]),[])}catch(z){}}catch(z){}}',
    // Signalement : une seule balise, seulement si la page est réellement affichée.
    'function sg(){if(sent)return;if(R(vs,D,[])!=="visible")return;sent=true;try{R(sb,N,[Z,' +
      j(CORPS_SIGNALEMENT_BANDEAU) +
      '])}catch(z){}}',
    'function pa(){if(ok){run=false;bad=0;return}bad++;x();if(bad>1){fort=true;var e=R(dE,D,[]);if(e)nz(e)}pr();if(bad>2)fe();if(bad>4)sg();R(T,W,[pa,150])}',
    'function ev(l){ok=l[l.length-1].isVisible===true;if(!ok)if(!run){run=true;R(T,W,[pa,0])}}',
    // Favicon : un seul lien d'icône, celui de l'écosystème.
    'function fv(){if(F===null)return;var a=R(qa,D,["link"]),n=R(nl,a,[]),i,e,r;',
    'for(i=0;i!==n;i++){e=R(ni,a,[i]);r=(R(ga,e,["rel"])||"").toLowerCase();',
    'if(r.indexOf("icon")!==-1){if(L===null)if(R(ga,e,["href"])===F)L=e;if(e!==L)R(rm,e,[])}}',
    'if(L===null){L=R(ce,D,["link"]);R(sa,L,["rel","icon"]);R(sa,L,["href",F])}',
    'if(R(ga,L,["rel"])!=="icon")R(sa,L,["rel","icon"]);if(R(ga,L,["href"])!==F)R(sa,L,["href",F]);',
    'if(!R(pn,L,[])){var p=R(hd,D,[])||R(dE,D,[]);if(p)R(ac,p,[L])}}',
    'M=new MO(function(){x()});R(ob,M,[D,{childList:true}]);x();',
    'if(F!==null){var Mf=new MO(function(){fv()}),r0=R(dE,D,[]);fv();if(r0)R(ob,Mf,[r0,{subtree:true,childList:true,attributes:true,attributeFilter:["rel","href"]}]);R(ob,Mf,[D,{childList:true}])}',
    'if(oi){var V=new IO(ev,{threshold:[0,1],trackVisibility:true,delay:100});R(oi,V,[H])}',
    '})();',
  ].join('');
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
  const insertion = `${lien}<script nonce="${e.nonce}">${scriptBandeau(identifiant, e.verifie ? undefined : e.faviconEcosysteme)}</script>`;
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

/**
 * CSP à envoyer pour une réponse habillée : celle du locataire, avec seulement les ajouts que le bandeau exige.
 *  - nonce du script (`ajouterNonceCsp`) ;
 *  - directive `sandbox` SANS `allow-scripts` : le bandeau (script) serait sinon supprimé par le locataire lui-même
 *    (E-07 : le locataire ne peut pas retirer le bandeau). Le relais ajoute `allow-scripts` à la directive et laisse
 *    le reste du bac à sable (origine opaque, formulaires, fenêtres…) tel que le locataire l'a écrit ; il le signale
 *    (`constatsRelais`, motif SANDBOX). Le locataire garde un bac à sable, mais plus sans script : compromis écrit ;
 *  - `connect-src` : la balise de signalement part vers le relais (même origine) ; `'self'` est ajouté à la directive
 *    qui gouverne `connect-src` si elle ne l'admet pas (`connect-src`, sinon copie de `default-src` + `'self'`).
 * Rien n'est retiré à la politique du locataire, hors `'none'` d'une directive qui reçoit une source.
 */
export function cspPourBandeau(csp: string, nonce: string): string {
  return ajouterNonceCsp(csp, nonce)
    .split(',')
    .map((politique) => politiqueBandeau(politique))
    .join(', ');
}

function politiqueBandeau(politique: string): string {
  const nom = (d: string): string => d.split(/\s+/)[0]?.toLowerCase() ?? '';
  const dirs = politique
    .split(';')
    .map((d) => d.trim())
    .filter((d) => d !== '')
    .map((d) =>
      nom(d) === 'sandbox' && !d.split(/\s+/).some((t) => t.toLowerCase() === 'allow-scripts')
        ? `${d} allow-scripts`
        : d,
    );
  const cible = ['connect-src', 'default-src'].find((n) => dirs.some((d) => nom(d) === n));
  if (cible === undefined) return dirs.join('; ');
  const i = dirs.findIndex((d) => nom(d) === cible);
  const sources = (dirs[i] ?? '').split(/\s+/).slice(1);
  const admet = sources.some((s) => {
    const m = s.toLowerCase();
    return m === "'self'" || m === '*' || m === 'http:' || m === 'https:';
  });
  if (admet) return dirs.join('; ');
  // Le nonce du script n'a rien à faire dans connect-src : il n'est pas recopié.
  const sans = sources.filter((s) => s.toLowerCase() !== "'none'" && !s.toLowerCase().startsWith("'nonce-"));
  if (cible === 'connect-src')
    return dirs.map((d, k) => (k === i ? ['connect-src', ...sans, "'self'"].join(' ') : d)).join('; ');
  return [...dirs, ['connect-src', ...sans, "'self'"].join(' ')].join('; ');
}

export type ConstatRelais = 'SERVICE_WORKER' | 'SANDBOX';

type Entetes = Readonly<Record<string, string | readonly string[] | undefined>>;
const premier = (v: string | readonly string[] | undefined): string => (typeof v === 'string' ? v : (v?.[0] ?? ''));

/**
 * La requête est-elle un chargement de script de service worker (`Service-Worker: script`, ou `Sec-Fetch-Dest:
 * serviceworker`, que le navigateur pose et que la page ne peut pas retirer) ? Un service worker de locataire répond
 * lui-même aux navigations suivantes SANS repasser par le relais : le bandeau disparaîtrait à la visite suivante.
 * Le relais d'un site d'extension alignée refuse donc ce chargement (403) : l'enregistrement échoue, dès la première
 * visite. LIMITE MESURÉE (Chromium) : un service worker DÉJÀ installé n'est PAS retiré par un 403, 404 ou 410 sur son
 * script (la mise à jour échoue, l'inscription reste). `Clear-Site-Data` effacerait aussi témoins et stockage du
 * locataire et n'est posé qu'au changement de génération (E-15, T4-02). Un service worker antérieur au relais reste donc
 * un risque résiduel, non neutralisé ici (décrit au rapport).
 */
export function estChargementServiceWorker(entetes: Entetes): boolean {
  const e = Object.fromEntries(Object.entries(entetes).map(([k, v]) => [k.toLowerCase(), v]));
  return (
    premier(e['service-worker']).toLowerCase() === 'script' ||
    premier(e['sec-fetch-dest']).toLowerCase() === 'serviceworker'
  );
}

/** La requête est-elle la balise de signalement du bandeau (POST du chemin réservé) ? */
export function estSignalementBandeau(methode: string, chemin: string): boolean {
  return methode.toUpperCase() === 'POST' && chemin.split('?')[0] === CHEMIN_SIGNALEMENT_BANDEAU;
}

/**
 * Constats que le relais fait SANS JavaScript et doit faire enregistrer (enregistrerSignalement, source « relais ») :
 * un chargement de service worker refusé, une CSP du locataire à `sandbox` sans `allow-scripts`.
 */
export function constatsRelais(requete: { readonly entetes: Entetes }, cspLocataire?: string): ConstatRelais[] {
  const c: ConstatRelais[] = [];
  if (estChargementServiceWorker(requete.entetes)) c.push('SERVICE_WORKER');
  const sandbox = (cspLocataire ?? '')
    .split(',')
    .flatMap((p) => p.split(';'))
    .map((d) => d.trim().split(/\s+/))
    .some((t) => t[0]?.toLowerCase() === 'sandbox' && !t.some((x) => x.toLowerCase() === 'allow-scripts'));
  if (sandbox) c.push('SANDBOX');
  return c;
}
