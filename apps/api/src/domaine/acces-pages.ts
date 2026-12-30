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
import { LIBELLES, type EntreePresentee, type SystemeDetecte } from './installeurs-acces.js';

/** Délai de la sonde d'une passerelle de contenus avant d'essayer la suivante (valeur sans source : décision MOA). */
export const DELAI_SONDE_MS = 4000;

const echapper = (s: string): string =>
  s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c] ?? c);

const STYLE =
  'body{font:16px/1.5 system-ui,sans-serif;margin:0;display:grid;place-items:center;min-height:100vh;background:#f6f7f9;color:#14171f}' +
  'main{max-width:34rem;padding:2rem}#bloque,#proposition{display:none}body.bloque #bloque{display:block}body.bloque #attente{display:none}' +
  '.bouton{display:inline-block;padding:.6rem 1.6rem;border-radius:.4rem;background:#14502c;color:#fff;text-decoration:none;font-weight:600}' +
  '.discret{font-size:.85rem;color:#4a5160}code{word-break:break-all}h1{font-size:1.25rem}ol{padding-left:1.3rem}.bloc{margin-top:1.5rem}';
const SCRIPT =
  '(function(){var d=JSON.parse(document.getElementById("donnees").textContent),i=0;' +
  'function suivant(){if(i>=d.sondes.length){document.body.className="bloque";return}' +
  'var s=d.sondes[i++],c=new AbortController(),t=setTimeout(function(){c.abort()},d.delai);' +
  'fetch(s.sonde,{mode:"no-cors",cache:"no-store",signal:c.signal}).then(function(){clearTimeout(t);location.replace(s.cible)})' +
  '.catch(function(){clearTimeout(t);suivant()})}' +
  'if(d.sondes.length>0&&!d.bloque)suivant();else document.body.className="bloque"})();';

const sha = (s: string): string => `'sha256-${createHash('sha256').update(s).digest('base64')}'`;

/** ADR-21 : manifeste de l'application web (PWA) de la page d'accès, servi par `GET /acces/manifest.webmanifest`. */
export const LIEN_MANIFESTE = '/manifest.webmanifest';
export const LIEN_ICONE = '/icone.svg';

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
    // ADR-21 : le navigateur lit le manifeste de l'application web de la page d'accès (même origine seulement).
    "manifest-src 'self'",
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
    `<meta name="referrer" content="no-referrer"><meta name="robots" content="noindex"><link rel="manifest" href="${LIEN_MANIFESTE}"><title>SouverainNet</title>` +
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
    `<meta name="robots" content="noindex"><link rel="manifest" href="${LIEN_MANIFESTE}"><title>SouverainNet — portail d’amorçage</title><style>${STYLE}</style></head><body><main>` +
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

// ---------------------------------------------------------------------------------------------------------------
// Application web (PWA, ADR-21) : le minimum pour que le navigateur propose « Installer l'application ».
// ---------------------------------------------------------------------------------------------------------------

/** Manifeste : pas de service worker, aucun cache hors ligne ; la page d'accès s'ouvre en fenêtre autonome. */
export function manifesteApplicationWeb(): string {
  return JSON.stringify({
    name: 'SouverainNet',
    short_name: 'SouverainNet',
    description: 'Accès aux sites SouverainNet, sans rien installer de plus.',
    lang: 'fr',
    start_url: '/portail',
    scope: '/',
    display: 'standalone',
    background_color: '#f6f7f9',
    theme_color: '#14502c',
    icons: [{ src: LIEN_ICONE, sizes: 'any', type: 'image/svg+xml', purpose: 'any' }],
  });
}

/** Icône vectorielle simple, sans script ni ressource externe. */
export const ICONE_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512"><rect width="512" height="512" rx="96" fill="#14502c"/>' +
  '<circle cx="256" cy="256" r="150" fill="none" stroke="#fff" stroke-width="28"/>' +
  '<path d="M106 256h300M256 106c-70 80-70 220 0 300M256 106c70 80 70 220 0 300" fill="none" stroke="#fff" stroke-width="22"/></svg>';

// ---------------------------------------------------------------------------------------------------------------
// Procédure N2 : une question, un « Oui », l'installateur léger du bon système (CLI-01, CLI-19, CLI-29, INV-09).
// ---------------------------------------------------------------------------------------------------------------

const RUBRIQUES_TEXTE: readonly (readonly [string, string])[] = [
  [
    'Composants',
    'Un petit programme (l’agent SouverainNet, quelques Mo) et rien d’autre. Il ne tourne pas en permanence et n’active rien tant que vous ne l’avez pas demandé.',
  ],
  [
    'Certificat',
    'Un certificat limité aux adresses SouverainNet, posé seulement après votre accord ; il ne peut pas servir pour d’autres sites.',
  ],
  [
    'Données',
    'Aucune donnée personnelle n’est lue ni envoyée par l’installation ; le trafic ordinaire de votre appareil ne passe pas par ce programme.',
  ],
  [
    'Suppression',
    'Vous le retirez quand vous voulez, comme tout programme de votre système ; l’appareil retrouve alors son état d’avant.',
  ],
];

/** Marche à suivre APRÈS le téléchargement : trois lignes, sans installation muette (CLI-19). */
function marche(systeme: SystemeDetecte, fichier: string): readonly string[] {
  const ouvrir =
    systeme === 'windows'
      ? 'Ouvrez le fichier téléchargé (clic droit, « Exécuter avec PowerShell »).'
      : `Ouvrez un terminal dans le dossier des téléchargements et lancez : <code>sh ${echapper(fichier)}</code>`;
  return [
    ouvrir,
    'Répondez à la question de l’installateur, puis acceptez la confirmation affichée par votre système.',
    'C’est fini : revenez sur cette page, le site s’ouvre.',
  ];
}

function cspSansScript(): string {
  return [
    "default-src 'none'",
    `style-src ${sha(STYLE)}`,
    "manifest-src 'self'",
    "img-src 'self' data:",
    "base-uri 'none'",
    "form-action 'none'",
    "frame-ancestors 'none'",
  ].join('; ');
}

export interface DonneesPageN2 {
  readonly nom: string;
  readonly entrees: readonly EntreePresentee[];
  readonly recommande: SystemeDetecte | null;
  /** Cibles N0 : « Continuer sans installer » (INV-09). */
  readonly cibles: readonly CibleN0[];
  /** Système choisi par le « Oui » : la page de téléchargement ; absent : la question. */
  readonly choisi?: EntreePresentee;
}

const taille = (o: number): string => (o < 1024 ? `${String(o)} o` : `${(o / 1024).toFixed(1).replace('.', ',')} Kio`);

/**
 * Page de la procédure N2. Sans JavaScript : ni script ni CSP de script ; chaque geste est un lien. Étape 1 : la question
 * (message et bouton « Oui » du catalogue). Étape 2 (après « Oui », `?systeme=`) : le téléchargement de l'installateur léger
 * du système et la marche à suivre. Le système détecté est présélectionné, les autres restent visibles, « Continuer sans
 * installer » est toujours offert (INV-09). Aucune ressource externe.
 */
export function pageProcedureN2(d: DonneesPageN2): PageHtml {
  const nom = echapper(d.nom);
  const base = `/n2/${nom}`;
  const premiere = d.cibles[0]?.cible;
  const sans =
    premiere === undefined
      ? ''
      : `<p class="discret"><a id="sans-installer" href="${echapper(premiere)}">Continuer sans installer</a></p>`;
  const telechargeables = d.entrees.filter((e) => e.fichier !== null);
  const entete =
    `<!doctype html><html lang="fr"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">` +
    `<meta name="referrer" content="no-referrer"><meta name="robots" content="noindex"><link rel="manifest" href="${LIEN_MANIFESTE}">`;
  const corpsFin = `</main></body></html>`;
  const attente = d.choisi?.url ?? null;
  if (d.choisi !== undefined && attente !== null && d.choisi.fichier !== null) {
    const c = d.choisi;
    const etapes = marche(c.systeme as SystemeDetecte, c.fichier ?? '')
      .map((l) => `<li>${l}</li>`)
      .join('');
    const html =
      entete +
      // Le téléchargement démarre après le « Oui » ; le lien ci-dessous le relance. Rien ne s'exécute : le système demande.
      `<meta http-equiv="refresh" content="1;url=${echapper(attente)}"><title>SouverainNet</title><style>${STYLE}</style></head><body><main>` +
      `<h1 id="telechargement">Téléchargement de l’installateur — ${echapper(c.libelle)}</h1>` +
      `<p>Si le téléchargement ne démarre pas : <a class="bouton" id="telecharger" href="${echapper(attente)}" download>Télécharger l’installateur</a></p>` +
      `<ol id="marche">${etapes}</ol>` +
      `<p class="discret" id="cli-19">Rien ne s’installe sans votre accord : le fichier ne fait rien tout seul et votre système affiche lui-même sa confirmation avant toute installation. Aucune installation n’est faite en silence.</p>` +
      `<p class="discret">Taille : ${c.taille === null ? '' : taille(c.taille)} · empreinte SHA-256 : <code>${echapper(c.sha256 ?? '')}</code></p>` +
      `<p class="discret"><a id="retour" href="${base}">Choisir un autre appareil</a></p>${sans}` +
      corpsFin;
    return { html, csp: cspSansScript() };
  }
  const rec = telechargeables.find((e) => e.recommande);
  const autres = d.entrees.filter((e) => e !== rec);
  const liste = autres
    .map((e) =>
      e.fichier === null
        ? `<li><strong>${echapper(e.libelle)}</strong> : ${echapper(e.note ?? '')}</li>`
        : `<li><a href="${base}?systeme=${echapper(e.systeme)}">${echapper(e.libelle)}</a> <span class="discret">(${e.taille === null ? '' : taille(e.taille)})</span></li>`,
    )
    .join('');
  const androidRec = d.recommande === 'android';
  const question =
    telechargeables.length === 0
      ? `<p id="indisponible">L’installation n’est pas disponible pour le moment. Vous pouvez continuer sans installer.</p>`
      : `<p id="message">${echapper(MESSAGE_ACTIVATION)}</p>` +
        (rec !== undefined
          ? `<p><a class="bouton" id="oui" href="${base}?systeme=${echapper(rec.systeme)}">${echapper(BOUTON_OUI)}</a> <span class="discret">pour ${echapper(rec.libelle)}</span></p>`
          : androidRec
            ? `<p id="android">${echapper(LIBELLES.android)} : pas d’installateur natif. Utilisez l’accès sans installation ci-dessous (application web).</p>`
            : `<p class="discret" id="inconnu">Votre appareil n’a pas été reconnu : choisissez-le ci-dessous.</p>`);
  const rubriques = RUBRIQUES_TEXTE.map(([t, x]) => `<li><strong>${echapper(t)}</strong> — ${echapper(x)}</li>`).join(
    '',
  );
  const html =
    entete +
    `<title>SouverainNet</title><style>${STYLE}</style></head><body><main>` +
    question +
    (telechargeables.length > 0 && liste !== ''
      ? `<div class="bloc discret" id="autres"><p>${rec === undefined ? 'Appareils :' : 'Autre appareil :'}</p><ul>${liste}</ul></div>`
      : '') +
    sans +
    `<p class="discret"><a id="ce-que" href="#ce-que-cela-installe">${echapper(LIEN_CE_QUE_CELA_INSTALLE)}</a></p>` +
    `<section class="bloc discret" id="ce-que-cela-installe"><h2>${echapper(LIEN_CE_QUE_CELA_INSTALLE)}</h2><ul>${rubriques}</ul>` +
    `<p id="cli-19">Rien ne s’installe sans votre accord : le téléchargement ne lance aucune installation et votre système affiche lui-même sa confirmation. Aucune installation n’est faite en silence.</p></section>` +
    corpsFin;
  return { html, csp: cspSansScript() };
}
