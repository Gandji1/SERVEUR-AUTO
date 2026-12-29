/**
 * T4-07 — sources JavaScript servies au navigateur (E-23 §1) : le service worker de la PLATEFORME (`/_souverain/sw.js`,
 * généré pour un site à partir de sa politique) et la bibliothèque du client (`/_souverain/hors-connexion.js`, la même
 * pour tous les sites). Textes constants à l'exception de la politique et des messages, insérés en JSON : aucune valeur
 * de requête n'entre dans ces fichiers.
 *
 * Les règles de décision sont les MÊMES que celles de hors-connexion.ts ; tests/web/hors-connexion-navigateur.test.ts
 * les confronte sur Chromium réel (même corpus de chemins, mêmes refus).
 */
import {
  DUREE_CONSERVATION_JOURS,
  MESSAGES_HORS_CONNEXION,
  TYPES_ACTION,
  type PolitiqueHorsConnexion,
} from './hors-connexion.js';

const SERVICE_WORKER = String.raw`'use strict';
var P = __POLITIQUE__;
var NOM = 'souverain-hc-' + P.version;
var DUREE = __DUREE__;
var ROUTES = P.routes.concat(['/_souverain/hors-connexion.js', '/_souverain/hors-connexion-auto.js']);
var MOTIF = /^\/[A-Za-z0-9._~%!$&'()+,;=:@\/-]*\*?$/;
var SUSPECT = /%2e|%2f|%5c|%00|\\|\/\.\.?(\/|$)|\/\//i;
function cheminSur(c) { return c.charAt(0) === '/' && !SUSPECT.test(c); }
function correspond(motifs, c) {
  if (!cheminSur(c)) return false;
  for (var i = 0; i < motifs.length; i++) {
    var m = motifs[i];
    if (!MOTIF.test(m)) continue;
    if (m.charAt(m.length - 1) === '*') { if (c.indexOf(m.slice(0, -1)) === 0) return true; }
    else if (c === m) return true;
  }
  return false;
}
function refus(q, r, ctx) {
  if (P.niveau === 'aucun' || !correspond(ROUTES, q.chemin)) return 'NON_DECLAREE';
  if (q.methode !== 'GET') return 'METHODE';
  if (q.avecAutorisation) return 'AUTORISATION';
  if (!q.memeOrigine) return 'AUTRE_ORIGINE';
  if (q.recherche !== '') return 'RECHERCHE';
  if (r.statut !== 200) return 'STATUT';
  if (r.type !== 'basic') return 'TYPE_REPONSE';
  var cc = (r.cacheControl || '').toLowerCase();
  if (/(^|[\s,])(private|no-store)([\s,=]|$)/.test(cc)) return 'PRIVE';
  var vary = (r.vary || '').toLowerCase();
  if (/(^|[\s,])(\*|cookie|authorization)([\s,]|$)/.test(vary)) return 'VARY';
  if (ctx.sessionOuverte && !/(^|[\s,])public([\s,=]|$)/.test(cc)) return 'SESSION';
  if (r.taille !== null && r.taille > ctx.quotaOctets) return 'TROP_GROSSE';
  return null;
}
function copieValide(ajoute, maintenant) { return maintenant >= ajoute && maintenant - ajoute < DUREE; }

function ouvrir() {
  return new Promise(function (ok, ko) {
    var q = indexedDB.open('souverain-hc-sw', 1);
    q.onupgradeneeded = function () {
      q.result.createObjectStore('entrees', { keyPath: 'url' });
      q.result.createObjectStore('reglages', { keyPath: 'cle' });
    };
    q.onsuccess = function () { ok(q.result); };
    q.onerror = function () { ko(q.error); };
  });
}
function acces(magasin, mode, f) {
  return ouvrir().then(function (d) {
    return new Promise(function (ok, ko) {
      var t = d.transaction(magasin, mode), res;
      t.oncomplete = function () { d.close(); ok(res); };
      t.onerror = t.onabort = function () { d.close(); ko(t.error); };
      var r = f(t.objectStore(magasin));
      if (r) r.onsuccess = function () { res = r.result; };
    });
  });
}
function lire(m, k) { return acces(m, 'readonly', function (s) { return s.get(k); }); }
function lireTout(m) { return acces(m, 'readonly', function (s) { return s.getAll(); }); }
function ecrire(m, v) { return acces(m, 'readwrite', function (s) { return s.put(v); }); }
function supprimer(m, k) { return acces(m, 'readwrite', function (s) { return s['delete'](k); }); }
function reglage(cle) { return lire('reglages', cle).then(function (x) { return x ? x.valeur : undefined; }); }

var file = Promise.resolve();
function serie(f) { var p = file.then(f, f); file = p.then(function () {}, function () {}); return p; }

function quota() {
  return reglage('quotaMb').then(function (mo) {
    if (typeof mo !== 'number' || !isFinite(mo) || mo < 0) return P.quotaOctets;
    return Math.min(P.quotaOctets, Math.floor(mo * 1048576));
  });
}
function retirer(url) {
  return caches.open(NOM).then(function (c) { return c['delete'](url); }).then(function () { return supprimer('entrees', url); });
}
function evincer() {
  return Promise.all([lireTout('entrees'), quota()]).then(function (v) {
    var es = v[0].sort(function (a, b) { return a.ajouteLe - b.ajouteLe; }), q = v[1], total = 0, i, p = Promise.resolve();
    for (i = 0; i < es.length; i++) total += es[i].taille;
    var maintenant = Date.now();
    es.forEach(function (e) {
      if (!copieValide(e.ajouteLe, maintenant)) { total -= e.taille; p = p.then(function () { return retirer(e.url); }); }
    });
    es = es.filter(function (e) { return copieValide(e.ajouteLe, maintenant); });
    while (total > q && es.length > 0) {
      var e = es.shift();
      total -= e.taille;
      p = p.then((function (u) { return function () { return retirer(u); }; })(e.url));
    }
    return p;
  });
}
function conserver(r, res) {
  return serie(function () {
    return Promise.all([quota(), reglage('session')]).then(function (v) {
      var u = new URL(r.url);
      var cl = res.headers.get('content-length');
      var taille = cl === null || isNaN(parseInt(cl, 10)) ? null : parseInt(cl, 10);
      var motif = refus(
        { methode: r.method, avecAutorisation: r.headers.has('authorization'), memeOrigine: u.origin === self.location.origin, recherche: u.search, chemin: u.pathname },
        { statut: res.status, type: res.type, cacheControl: res.headers.get('cache-control'), vary: res.headers.get('vary'), taille: taille },
        { sessionOuverte: v[1] === true, quotaOctets: v[0] }
      );
      if (motif !== null) return retirer(r.url);
      var copie = res.clone();
      return res.blob().then(function (b) {
        if (b.size > v[0]) return retirer(r.url);
        return caches.open(NOM)
          .then(function (c) { return c.put(r.url, copie); })
          .then(function () { return ecrire('entrees', { url: r.url, taille: b.size, ajouteLe: Date.now() }); })
          .then(evincer);
      });
    });
  });
}
function depuisCache(r) {
  return lire('entrees', r.url).then(function (e) {
    if (!e) return null;
    if (!copieValide(e.ajouteLe, Date.now())) return serie(function () { return retirer(r.url); }).then(function () { return null; });
    return caches.open(NOM).then(function (c) { return c.match(r.url, { ignoreVary: true }); }).then(function (x) { return x || null; });
  });
}
function servir(e, r) {
  return fetch(r).then(function (res) {
    if (res.status === 502 || res.status === 503 || res.status === 504)
      return depuisCache(r).then(function (c) { return c || res; });
    if (res.status === 401 || res.status === 403 || res.status === 404 || res.status === 410) {
      e.waitUntil(serie(function () { return retirer(r.url); }));
      return res;
    }
    e.waitUntil(conserver(r, res.clone()));
    return res;
  }, function () {
    return depuisCache(r).then(function (c) { return c || Response.error(); });
  });
}
self.addEventListener('install', function (e) { e.waitUntil(self.skipWaiting()); });
function nettoyer() {
  return caches.keys().then(function (noms) {
    return Promise.all(noms.filter(function (n) { return n.indexOf('souverain-hc-') === 0 && n !== NOM; }).map(function (n) { return caches['delete'](n); }));
  }).then(function () {
    return Promise.all([caches.open(NOM), lireTout('entrees')]);
  }).then(function (v) {
    var c = v[0], es = v[1];
    return c.keys().then(function (cles) {
      var connues = {};
      es.forEach(function (e) { connues[e.url] = true; });
      var p = Promise.resolve();
      cles.forEach(function (k) { if (!connues[k.url]) p = p.then(function () { return c['delete'](k); }); });
      es.forEach(function (e) {
        var ok = correspond(ROUTES, new URL(e.url).pathname);
        p = p.then(function () { return ok ? c.match(e.url, { ignoreVary: true }) : null; }).then(function (m) { if (!ok || !m) return retirer(e.url); });
      });
      return p;
    });
  });
}
self.addEventListener('activate', function (e) {
  e.waitUntil(serie(nettoyer).then(function () { return self.clients.claim(); }));
});
self.addEventListener('fetch', function (e) {
  var r = e.request;
  if (r.method !== 'GET') return;
  var u = new URL(r.url);
  if (u.origin !== self.location.origin || u.search !== '' || r.headers.has('authorization')) return;
  if (!correspond(ROUTES, u.pathname)) return;
  e.respondWith(servir(e, r));
});
var MAX_PRECHARGE = 200;
function decouvrir(texte, base, type, vus, file) {
  var re = /css/i.test(type) ? /url\(\s*["']?([^"')#\s]+)/gi : /(?:href|src)\s*=\s*["']([^"'#]+)["']/gi, m;
  while ((m = re.exec(texte)) !== null) {
    var u;
    try { u = new URL(m[1], base); } catch (e) { continue; }
    if (u.origin !== self.location.origin || u.search !== '' || !cheminSur(u.pathname)) continue;
    if (!correspond(ROUTES, u.pathname) || vus[u.pathname]) continue;
    vus[u.pathname] = true;
    file.push(u.pathname);
  }
}
function precharger() {
  var file = ROUTES.filter(function (m) { return m.charAt(m.length - 1) !== '*' && cheminSur(m); });
  var jokers = ROUTES.some(function (m) { return m.charAt(m.length - 1) === '*'; });
  var vus = {}, n = 0;
  if (jokers && correspond(ROUTES, '/') && file.indexOf('/') < 0) file.push('/');
  file.forEach(function (m) { vus[m] = true; });
  function suivant() {
    if (file.length === 0 || n >= MAX_PRECHARGE) return Promise.resolve();
    var m = file.shift();
    n++;
    var r = new Request(new URL(m, self.location.origin).href);
    return fetch(r, { cache: 'no-cache' }).then(function (res) {
      var type = res.headers.get('content-type') || '';
      var copie = jokers && res.status === 200 && /(html|css)/i.test(type) ? res.clone() : null;
      return conserver(r, res).then(function () {
        return copie === null ? null : copie.text().then(function (t) { decouvrir(t, r.url, type, vus, file); });
      });
    }, function () {}).then(suivant, suivant);
  }
  return suivant();
}
function etat() {
  return Promise.all([lireTout('entrees'), quota(), reglage('session')]).then(function (v) {
    var o = 0;
    v[0].forEach(function (x) { o += x.taille; });
    return { entrees: v[0].length, octets: o, quotaOctets: v[1], session: v[2] === true, version: P.version, urls: v[0].map(function (x) { return x.url; }) };
  });
}
function traiter(d) {
  if (d.action === 'etat') return serie(etat);
  if (d.action === 'precharger') return precharger().then(function () { return serie(etat); });
  if (d.action === 'reglages') return serie(function () { return ecrire('reglages', { cle: 'quotaMb', valeur: d.quotaMb }).then(evincer); }).then(function () { return serie(etat); });
  if (d.action === 'session') return ecrire('reglages', { cle: 'session', valeur: d.ouverte === true }).then(function () { return serie(etat); });
  if (d.action === 'purger') {
    return serie(function () {
      return caches['delete'](NOM).then(function () { return lireTout('entrees'); }).then(function (es) {
        return Promise.all(es.map(function (x) { return supprimer('entrees', x.url); }));
      });
    }).then(etat);
  }
  return Promise.reject(new Error('action inconnue'));
}
self.addEventListener('message', function (e) {
  var d = e.data || {};
  if (d.cible !== 'souverain-hc') return;
  var rep = function (v) { if (e.ports && e.ports[0]) e.ports[0].postMessage(v); };
  e.waitUntil(traiter(d).then(rep, function (x) { rep({ erreur: String(x) }); }));
});
`;

const CLIENT = String.raw`(function () {
'use strict';
var MSG = __MESSAGES__;
var TYPES = __TYPES__;
var cfg = null, politique = null, horsLigne = false, enCours = null, minuterie = null, essais = 0, compteur = 0;
var etat = { enLigne: true, enAttente: 0, authentification: 0, conflits: 0, refusees: 0, enCours: false, niveau: 'aucun' };
var banniere = null;

function ouvrir() {
  return new Promise(function (ok, ko) {
    var q = indexedDB.open('souverain-hc', 1);
    q.onupgradeneeded = function () {
      q.result.createObjectStore('file', { keyPath: 'id' });
      q.result.createObjectStore('meta', { keyPath: 'cle' });
    };
    q.onsuccess = function () { ok(q.result); };
    q.onerror = function () { ko(q.error); };
  });
}
function acces(magasin, mode, f) {
  return ouvrir().then(function (d) {
    return new Promise(function (ok, ko) {
      var t = d.transaction(magasin, mode), res;
      t.oncomplete = function () { d.close(); ok(res); };
      t.onerror = t.onabort = function () { d.close(); ko(t.error); };
      var r = f(t.objectStore(magasin));
      if (r) r.onsuccess = function () { res = r.result; };
    });
  });
}
function lire(m, k) { return acces(m, 'readonly', function (s) { return s.get(k); }); }
function tout(m) { return acces(m, 'readonly', function (s) { return s.getAll(); }); }
function ecrire(m, v) { return acces(m, 'readwrite', function (s) { return s.put(v); }); }
function retirer(m, k) { return acces(m, 'readwrite', function (s) { return s['delete'](k); }); }

function texte() {
  var p = etat.enAttente + etat.authentification, parts = [];
  if (!etat.enLigne) parts.push(p > 0 ? MSG.horsLigneEnAttente + ' (' + p + ')' : MSG.horsLigne);
  else if (etat.enCours) parts.push(MSG.synchronisation);
  else if (p > 0) parts.push(p + ' ' + MSG.enAttente);
  if (etat.conflits > 0) parts.push(etat.conflits + ' ' + MSG.conflits);
  if (etat.refusees > 0) parts.push(etat.refusees + ' ' + MSG.refusees);
  return parts.join(' — ');
}
function afficher() {
  if (cfg === null || cfg.afficher === false || typeof document === 'undefined') return;
  if (banniere === null) {
    banniere = document.createElement('div');
    banniere.id = 'souverain-etat';
    banniere.setAttribute('role', 'status');
    banniere.setAttribute('aria-live', 'polite');
    var s = banniere.style;
    s.position = 'fixed'; s.left = '0'; s.right = '0'; s.bottom = '0'; s.padding = '.5rem 1rem'; s.zIndex = '2147483647';
    s.font = '14px system-ui, sans-serif'; s.background = '#14171f'; s.color = '#fff';
    (document.body || document.documentElement).appendChild(banniere);
  }
  var t = texte();
  banniere.textContent = t;
  banniere.hidden = t === '';
  banniere.setAttribute('data-etat', t === '' ? 'ok' : etat.enLigne ? 'en-ligne' : 'hors-connexion');
}
function rafraichir() {
  return tout('file').then(function (fs) {
    etat.enAttente = fs.filter(function (x) { return (x.statut === 'en_attente' || x.statut === 'envoi') && !x.blocage; }).length;
    etat.authentification = fs.filter(function (x) { return (x.statut === 'en_attente' || x.statut === 'envoi') && x.blocage; }).length;
    etat.conflits = fs.filter(function (x) { return x.statut === 'conflit'; }).length;
    etat.refusees = fs.filter(function (x) { return x.statut === 'refusee'; }).length;
    etat.enLigne = !horsLigne && (typeof navigator === 'undefined' || navigator.onLine !== false);
    etat.enCours = enCours !== null;
    etat.niveau = politique ? politique.niveau : 'aucun';
    afficher();
    if (typeof window !== 'undefined') window.dispatchEvent(new CustomEvent('souverain:etat', { detail: JSON.parse(JSON.stringify(etat)) }));
    return JSON.parse(JSON.stringify(etat));
  });
}

function urlBase(chemin) { return cfg.base + chemin; }
function entetes(cle) {
  var h = { 'content-type': 'application/json', 'idempotency-key': cle };
  return Promise.resolve(cfg.jeton ? cfg.jeton() : null).then(function (j) { if (j) h.authorization = 'Bearer ' + j; return h; });
}
function corps(a) { return JSON.stringify({ type: a.type, cible: a.cible, base: a.base, charge: a.charge, creeLe: a.creeLe }); }

async function boucle() {
  var ignores = {};
  var tous = await tout('file');
  for (var i = 0; i < tous.length; i++) {
    if (tous[i].blocage) { tous[i].blocage = null; await ecrire('file', tous[i]); }
  }
  for (;;) {
    var liste = (await tout('file')).filter(function (x) { return (x.statut === 'en_attente' || x.statut === 'envoi') && !ignores[x.id]; })
      .sort(function (a, b) { return a.seq - b.seq; });
    var a = liste[0];
    if (!a) return 'termine';
    a.statut = 'envoi'; a.tentatives = (a.tentatives || 0) + 1;
    await ecrire('file', a);
    var rep, json = null;
    try {
      rep = await fetch(urlBase('/actions'), { method: 'POST', headers: await entetes(a.id), body: corps(a), credentials: 'same-origin' });
      if (rep.status === 200 || rep.status === 422 || rep.status === 400) json = await rep.json().catch(function () { return null; });
    } catch (e) {
      a.statut = 'en_attente'; await ecrire('file', a);
      horsLigne = true;
      return 'reseau';
    }
    if (rep.status === 401 || rep.status === 403) {
      a.statut = 'en_attente'; a.blocage = 'authentification'; a.detail = 'HTTP ' + rep.status;
      await ecrire('file', a);
      return 'authentification';
    }
    if (rep.status === 200 && json && typeof json.statut === 'string') {
      horsLigne = false;
      if (json.statut === 'appliquee' || json.statut === 'deja_appliquee') {
        await retirer('file', a.id);
      } else if (json.statut === 'conflit') {
        a.statut = 'conflit'; a.detail = json.detail || 'conflit'; a.conflit = { version: json.version, courant: json.courant };
        await ecrire('file', a); ignores[a.id] = true;
      } else {
        a.statut = 'refusee'; a.detail = json.detail || json.statut;
        await ecrire('file', a); ignores[a.id] = true;
      }
      await rafraichir();
      continue;
    }
    if (rep.status === 400 || rep.status === 422) {
      a.statut = 'refusee'; a.detail = (json && (json.detail || json.title)) || ('HTTP ' + rep.status);
      await ecrire('file', a); ignores[a.id] = true;
      continue;
    }
    a.statut = 'en_attente'; a.detail = 'HTTP ' + rep.status;
    await ecrire('file', a);
    if (rep.status >= 500 || rep.status === 429 || rep.status === 408) { return 'serveur'; }
    a.statut = 'refusee'; await ecrire('file', a); ignores[a.id] = true;
  }
}
function planifier(arret) {
  if (minuterie !== null) { clearTimeout(minuterie); minuterie = null; }
  if (arret === 'termine' || arret === 'authentification' || cfg === null) { essais = 0; return; }
  var d = cfg.delais[Math.min(essais, cfg.delais.length - 1)];
  essais++;
  minuterie = setTimeout(function () { minuterie = null; synchroniser(); }, d);
}
function synchroniser() {
  if (enCours !== null) return enCours;
  if (cfg === null || !politique || !politique.ecritures) return Promise.resolve('sans_ecriture');
  var verrou = typeof navigator !== 'undefined' && navigator.locks ? function (f) { return navigator.locks.request('souverain-hc-sync', f); } : function (f) { return f(); };
  enCours = verrou(boucle).then(function (r) { return r; }, function () { horsLigne = true; return 'reseau'; })
    .then(function (r) { enCours = null; planifier(r); return rafraichir().then(function () { return r; }); });
  rafraichir();
  return enCours;
}

function ajouter(a) {
  if (cfg === null || !politique) return Promise.reject(new Error('non initialisé'));
  if (!politique.ecritures) return Promise.reject(new Error(MSG.ecrituresNonDeclarees));
  if (!a || TYPES.indexOf(a.type) < 0 || typeof a.cible !== 'string') return Promise.reject(new Error('action invalide'));
  var e = {
    id: crypto.randomUUID(), seq: Date.now() * 1000 + (compteur++ % 1000), type: a.type, cible: a.cible,
    base: a.base === undefined ? null : a.base, charge: a.charge, creeLe: new Date().toISOString(),
    statut: 'en_attente', tentatives: 0, detail: null, blocage: null
  };
  // Journal d'abord : l'action est durable AVANT toute tentative d'envoi (aucune perte si l'onglet ou le réseau tombe).
  return ecrire('file', e).then(rafraichir).then(function () {
    if (etat.enLigne) synchroniser();
    return { id: e.id, statut: 'en_attente' };
  });
}
function resoudre(id, decision) {
  return lire('file', id).then(function (a) {
    if (!a) return false;
    if (decision === 'abandonner') return retirer('file', id).then(rafraichir).then(function () { return true; });
    if (decision === 'reprendre' || decision === 'reessayer') {
      if (decision === 'reprendre' && a.conflit && typeof a.conflit.version === 'number') a.base = a.conflit.version;
      // Une décision de l'utilisateur est une NOUVELLE action (nouvelle clé d'idempotence : l'ancienne a un résultat enregistré
      // à la source). Remplacement en une seule transaction : à aucun instant l'action n'est absente de la file.
      var n = Object.assign({}, a, { id: crypto.randomUUID(), statut: 'en_attente', detail: null, conflit: null, blocage: null, tentatives: 0 });
      return acces('file', 'readwrite', function (s) { s.put(n); return s['delete'](a.id); })
        .then(rafraichir).then(function () { return synchroniser(); }).then(function () { return true; });
    }
    return false;
  });
}

function versSw(donnees) {
  if (!('serviceWorker' in navigator)) return Promise.resolve(null);
  return navigator.serviceWorker.ready.then(function (reg) {
    return new Promise(function (ok) {
      var c = new MessageChannel(), t = setTimeout(function () { ok(null); }, 5000);
      c.port1.onmessage = function (m) { clearTimeout(t); ok(m.data); };
      (reg.active || reg.waiting || reg.installing).postMessage(Object.assign({ cible: 'souverain-hc' }, donnees), [c.port2]);
    });
  });
}
function chargerPolitique() {
  return fetch(urlBase('/politique'), { cache: 'no-store', credentials: 'same-origin' })
    .then(function (r) { if (!r.ok) throw new Error('HTTP ' + r.status); return r.json(); })
    .then(function (p) { return ecrire('meta', { cle: 'politique', valeur: p }).then(function () { return p; }); })
    .catch(function () { return lire('meta', 'politique').then(function (m) { return m ? m.valeur : { niveau: 'aucun', routes: [], ecritures: false }; }); });
}
function desenregistrer() {
  if (!('serviceWorker' in navigator)) return Promise.resolve();
  return navigator.serviceWorker.getRegistrations().then(function (rs) {
    return Promise.all(rs.filter(function (r) { var a = r.active || r.waiting || r.installing; return a && a.scriptURL.indexOf(cfg.base + '/sw.js') >= 0; })
      .map(function (r) { return versSw({ action: 'purger' }).then(function () { return r.unregister(); }); }));
  });
}
function init(o) {
  o = o || {};
  window.__souverainHcInit = true;
  cfg = { base: o.base || '/_souverain', jeton: o.jeton || null, afficher: o.afficher !== false, delais: o.delaisMs || [2000, 5000, 15000, 60000] };
  if (typeof window !== 'undefined') {
    window.addEventListener('offline', function () { horsLigne = true; rafraichir(); });
    window.addEventListener('online', function () { horsLigne = false; rafraichir().then(function () { synchroniser(); }); });
  }
  return chargerPolitique().then(function (p) {
    politique = p;
    if (p.niveau === 'aucun') return desenregistrer().then(rafraichir);
    // E-16 §2 : demander le stockage persistant dès l'activation du hors connexion.
    if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(function () {});
    var reg = 'serviceWorker' in navigator
      ? navigator.serviceWorker.register(urlBase('/sw.js'), { scope: '/' }).then(function () { return versSw({ action: 'precharger' }); }).catch(function () {})
      : Promise.resolve();
    return reg.then(rafraichir).then(function (e) {
      if (e.enLigne && (e.enAttente > 0 || e.authentification > 0)) synchroniser();
      return e;
    });
  });
}

var api = {
  init: init, ajouter: ajouter, synchroniser: synchroniser, resoudre: resoudre,
  file: function () { return tout('file'); },
  etat: rafraichir,
  etatCache: function () { return versSw({ action: 'etat' }); },
  reglages: function (r) { return versSw({ action: 'reglages', quotaMb: r && r.quotaMb }); },
  sessionOuverte: function (ouverte) { return versSw({ action: 'session', ouverte: ouverte === true }); },
  deconnexion: function () { return versSw({ action: 'purger' }); },
  peutChangerDeNiveau: function () { return tout('file').then(function (fs) { return fs.length === 0; }); },
  messages: MSG
};
if (typeof window !== 'undefined') window.SouverainHorsConnexion = api;
})();
`;

/** Service worker d'un site : sa politique y est insérée en JSON, rien d'autre ne varie. */
export function genererServiceWorker(politique: PolitiqueHorsConnexion): string {
  return SERVICE_WORKER.replace('__POLITIQUE__', () => JSON.stringify(politique)).replace('__DUREE__', () =>
    String(DUREE_CONSERVATION_JOURS * 86_400_000),
  );
}

/** Bibliothèque du client : identique pour tous les sites (la politique est lue à l'initialisation). */
export function genererClientHorsConnexion(): string {
  return CLIENT.replace('__MESSAGES__', () => JSON.stringify(MESSAGES_HORS_CONNEXION)).replace('__TYPES__', () =>
    JSON.stringify(TYPES_ACTION),
  );
}

const AUTO = String.raw`(function () {
'use strict';
var base = '/_souverain';
function demarrer() {
  if (window.__souverainHcInit || !window.SouverainHorsConnexion) return;
  window.SouverainHorsConnexion.init({});
}
function apres() {
  if (document.readyState === 'complete') setTimeout(demarrer, 0);
  else window.addEventListener('load', function () { setTimeout(demarrer, 0); });
}
if (window.SouverainHorsConnexion) apres();
else {
  var s = document.createElement('script');
  s.src = base + '/hors-connexion.js';
  s.onload = apres;
  document.head.appendChild(s);
}
})();
`;

/** Script d'enregistrement automatique : charge la bibliothèque et l'initialise, sauf si le site l'a déjà fait lui-même. */
export function genererEnregistrementAuto(): string {
  return AUTO;
}
