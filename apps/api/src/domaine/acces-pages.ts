/**
 * T4-01, T4-02 — pages servies par le domaine d'amorçage (CLI-01, CLI-03, CLI-25, E-02). HTML statique, sans
 * dépendance : le script et la feuille de style sont CONSTANTS, donc couverts par une empreinte de la politique de
 * sécurité de contenu (aucun `unsafe-inline`). Les seules valeurs variables (noms, adresses) sont bâties par
 * `decisionOuverture` à partir de la configuration signée, puis échappées ici : aucune valeur de la requête n'est
 * réfléchie telle quelle.
 */
import { createHash } from 'node:crypto';
import {
  BOUTON_OUI,
  empreinteLisible,
  LIEN_CE_QUE_CELA_INSTALLE,
  MESSAGE_ACTIVATION,
  PROPOSITION_N2,
  RUBRIQUES_CE_QUE_CELA_INSTALLE,
} from '@souverainnet/contracts';
import type { CibleN0 } from './acces.js';

/** Délai de la sonde d'une passerelle de contenus avant d'essayer la suivante (valeur sans source : décision MOA). */
export const DELAI_SONDE_MS = 4000;

const echapper = (s: string): string =>
  s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c] ?? c);

const STYLE =
  'body{font:16px/1.5 system-ui,sans-serif;margin:0;display:grid;place-items:center;min-height:100vh;background:#f6f7f9;color:#14171f}' +
  'main{max-width:34rem;padding:2rem}#bloque,#proposition{display:none}body.bloque #bloque{display:block}body.bloque #attente{display:none}' +
  '.bouton{display:inline-block;padding:.6rem 1.6rem;border-radius:.4rem;background:#14502c;color:#fff;text-decoration:none;font-weight:600}' +
  '.discret{font-size:.85rem;color:#4a5160}code{word-break:break-all}';
const SCRIPT =
  '(function(){var d=JSON.parse(document.getElementById("donnees").textContent),i=0;' +
  'function suivant(){if(i>=d.sondes.length){document.body.className="bloque";return}' +
  'var s=d.sondes[i++],c=new AbortController(),t=setTimeout(function(){c.abort()},d.delai);' +
  'fetch(s.sonde,{mode:"no-cors",cache:"no-store",signal:c.signal}).then(function(){clearTimeout(t);location.replace(s.cible)})' +
  '.catch(function(){clearTimeout(t);suivant()})}' +
  'if(d.sondes.length>0&&!d.bloque)suivant();else document.body.className="bloque"})();';

const sha = (s: string): string => `'sha256-${createHash('sha256').update(s).digest('base64')}'`;

export interface PageHtml {
  readonly html: string;
  readonly csp: string;
}

function csp(connect: readonly string[]): string {
  return [
    "default-src 'none'",
    `script-src ${sha(SCRIPT)}`,
    `style-src ${sha(STYLE)}`,
    `connect-src ${connect.join(' ') || "'none'"}`,
    "img-src 'self' data:",
    "base-uri 'none'",
    "form-action 'none'",
    "frame-ancestors 'none'",
  ].join('; ');
}

const origineDe = (url: string): string => new URL(url).origin;

export interface DonneesPageOuverture {
  readonly nom: string;
  readonly cibles: readonly CibleN0[];
  /** Vrai : la sonde est écartée et le message est affiché d'emblée (client exigé, ou lien de repli). */
  readonly bloque: boolean;
  /** Autres hôtes d'amorçage actifs (CLI-21) : un domaine perdu n'y figure pas. */
  readonly autresHotes: readonly string[];
  readonly installeursDisponibles: boolean;
}

/**
 * Page d'amorçage d'un site. Ouverture IMMÉDIATE en N0 (E-02 §1) : la page sonde les passerelles de contenus et
 * redirige vers la première qui répond ; sans script, un lien ouvre le site en N0. Le message exact de CLI-01 n'est
 * affiché que si N0 ne suffit pas (E-02 §2 : aucune passerelle jointe, ou site exigeant un client). Le « Oui » est le
 * consentement à la procédure N2 (CLI-29) ; « continuer sans installer » reste offert tant qu'une passerelle répond
 * (INV-09).
 */
export function pageOuverture(d: DonneesPageOuverture): PageHtml {
  const donnees = JSON.stringify({ sondes: d.cibles, delai: DELAI_SONDE_MS, bloque: d.bloque }).replace(
    /</g,
    '\\u003c',
  );
  const premiere = d.cibles[0]?.cible ?? '';
  const nom = echapper(d.nom);
  const autres = d.autresHotes
    .map((h) => `<li><a href="https://${echapper(h)}/ouvrir/${nom}">${echapper(h)}</a></li>`)
    .join('');
  const html =
    `<!doctype html><html lang="fr"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">` +
    `<meta name="referrer" content="no-referrer"><meta name="robots" content="noindex"><title>SouverainNet</title>` +
    `<style>${STYLE}</style></head><body${d.bloque ? ' class="bloque"' : ''}><main>` +
    `<p id="attente">Ouverture de <strong>${nom}</strong>…</p>` +
    `<noscript><p><a href="${echapper(premiere)}">Ouvrir ${nom}</a></p></noscript>` +
    `<section id="bloque"><p id="message">${echapper(MESSAGE_ACTIVATION)}</p>` +
    `<p><a class="bouton" id="oui" href="/n2/${nom}">${echapper(BOUTON_OUI)}</a></p>` +
    `<p class="discret"><a id="ce-que" href="/n2/${nom}#ce-que-cela-installe">${echapper(LIEN_CE_QUE_CELA_INSTALLE)}</a></p>` +
    (d.cibles.length > 0
      ? `<p class="discret"><a id="sans-installer" href="${echapper(premiere)}">Continuer sans installer</a></p>`
      : '') +
    (autres !== '' ? `<p class="discret">Autres adresses d’amorçage :</p><ul class="discret">${autres}</ul>` : '') +
    `</section></main><script type="application/json" id="donnees">${donnees}</script><script>${SCRIPT}</script></body></html>`;
  return { html, csp: csp(d.cibles.map((c) => origineDe(c.sonde))) };
}

/** E-02 §3 : proposition NON bloquante d'un niveau supérieur, servie APRÈS l'ouverture (fragment pour le relais ou le client). */
export function fragmentProposition(nom: string): string {
  const n = echapper(nom);
  return (
    `<aside id="proposition" role="status"><p>${echapper(PROPOSITION_N2.texte)}</p>` +
    `<a class="bouton" href="/n2/${n}">${echapper(PROPOSITION_N2.oui)}</a> <button type="button">${echapper(PROPOSITION_N2.plusTard)}</button> ` +
    `<a href="/n2/${n}#ce-que-cela-installe">${echapper(PROPOSITION_N2.lien)}</a></aside>`
  );
}

export interface DonneesPortail {
  readonly empreinte: string;
  readonly hotes: readonly string[];
  readonly qr: boolean;
}

/** CLI-03 : portail du réseau local — le fichier d'amorçage, son empreinte à vérifier, le code QR. Aucun script. */
export function pagePortail(d: DonneesPortail): PageHtml {
  const hotes = d.hotes.map((h) => `<li><code>https://${echapper(h)}/</code></li>`).join('');
  const html =
    `<!doctype html><html lang="fr"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">` +
    `<meta name="robots" content="noindex"><title>SouverainNet — portail d’amorçage</title><style>${STYLE}</style></head><body><main>` +
    `<h1>Amorçage de repli</h1><p>Adresses d’amorçage actives :</p><ul>${hotes}</ul>` +
    `<p><a class="bouton" href="/amorcage.json" download>Fichier d’amorçage signé</a></p>` +
    `<p class="discret">Empreinte SHA-256 à comparer avec celle transmise séparément :<br><code id="empreinte">${echapper(empreinteLisible(d.empreinte))}</code></p>` +
    `<p class="discret"><a href="/amorcage.json.sig">Signature</a> · <a href="/amorcage.json.sha256">Empreinte</a></p>` +
    (d.qr ? `<p><img src="/qr.svg" width="180" height="180" alt="Code QR de l’adresse d’amorçage"></p>` : '') +
    `</main></body></html>`;
  return { html, csp: csp([]) };
}

/** CLI-01 : ce que cela installe (composants, certificat, données, suppression) — contenu fixe de la rubrique. */
export function rubriquesCeQueCelaInstalle(): readonly string[] {
  return RUBRIQUES_CE_QUE_CELA_INSTALLE;
}
