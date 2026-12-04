/**
 * T2-02 — configuration du frontal dnsdist d'un point de résolution (§9.5, ADR-10, ADR-52). Fonction pure :
 * la configuration est CALCULÉE depuis la liste des zones et des réseaux, jamais écrite à la main, et chaque
 * valeur est validée avant d'entrer dans le script (la configuration de dnsdist est du code Lua).
 *
 * Règles, dans l'ordre où dnsdist les applique :
 *   1. limitation du débit par source hors réseau local (E-35 : port 53 public jamais sans limitation) ;
 *   2. zone publique d'amorçage : servie à tous, y compris sur le port 53 public (CLI-02) ;
 *   3. zones SouverainNet : servies au réseau local et sur le DNS chiffré (853, 443) seulement (INF-05) ;
 *   4. tout le reste : REFUSÉ — aucune récursion, aucune autre zone (DNS-11).
 */
import { isIP } from 'node:net';
import { absolu, ZONE_SANTE } from './zones-dns.js';

export interface Frontal {
  readonly zonesSouveraines: readonly string[];
  readonly zoneAmorcage: string;
  /** Réseaux locaux des usagers (DNS-14, INF-05). */
  readonly reseauxLocaux: readonly string[];
  /** Secondaires interrogés, « adresse:port ». */
  readonly secondaires: readonly string[];
  readonly certificat: string;
  readonly cle: string;
  /** Requêtes par seconde admises par adresse source hors réseau local. */
  readonly debitParSource: number;
  /** Écoute IPv6 (vrai par défaut ; le banc d'essai Docker est en IPv4 seule). */
  readonly ipv6?: boolean;
}

const CHEMIN = /^\/[A-Za-z0-9._/-]+$/;

function reseau(r: string): string {
  const [ip, m] = r.split('/');
  const f = isIP(ip ?? '');
  if (f === 0 || !/^\d{1,3}$/.test(m ?? '') || Number(m) > (f === 4 ? 32 : 128))
    throw new Error(`réseau invalide : ${JSON.stringify(r)}`);
  return r;
}

function serveur(s: string): string {
  const i = s.lastIndexOf(':');
  const ip = s.slice(0, i).replace(/^\[|\]$/g, '');
  const port = Number(s.slice(i + 1));
  if (i < 0 || isIP(ip) === 0 || !Number.isInteger(port) || port < 1 || port > 65535)
    throw new Error(`secondaire invalide : ${JSON.stringify(s)}`);
  return s;
}

function chemin(c: string): string {
  if (!CHEMIN.test(c) || c.includes('..')) throw new Error(`chemin invalide : ${JSON.stringify(c)}`);
  return c;
}

export function configurationDnsdist(f: Frontal): string {
  if (f.secondaires.length === 0) throw new Error('aucun secondaire');
  if (!Number.isInteger(f.debitParSource) || f.debitParSource < 1) throw new Error('débit par source invalide');
  const amorcage = absolu(f.zoneAmorcage);
  const souveraines = [...new Set(f.zonesSouveraines.map(absolu))].filter((z) => z !== amorcage).sort();
  const cert = chemin(f.certificat);
  const cle = chemin(f.cle);
  const l: string[] = [
    '-- Calculé par configurationDnsdist (apps/api/src/domaine/dns-frontal.ts) : ne pas modifier à la main.',
    // Souveraineté : aucune question sortante vers l'éditeur.
    "setSecurityPollSuffix('')",
    // Frontal faisant autorité : toute source peut interroger ; ce que chacune obtient est réglé plus bas.
    "setACL({'0.0.0.0/0', '::/0'})",
    "setLocal('0.0.0.0:53')",
    `addTLSLocal('0.0.0.0:853', '${cert}', '${cle}', { minTLSVersion = 'tls1.2' })`,
    `addDOHLocal('0.0.0.0:443', '${cert}', '${cle}', '/dns-query', { minTLSVersion = 'tls1.2' })`,
    ...(f.ipv6 === false
      ? []
      : [
          "addLocal('[::]:53')",
          `addTLSLocal('[::]:853', '${cert}', '${cle}', { minTLSVersion = 'tls1.2' })`,
          `addDOHLocal('[::]:443', '${cert}', '${cle}', '/dns-query', { minTLSVersion = 'tls1.2' })`,
        ]),
    // DNS-14 : le secondaire choisit la vue sur l'adresse du CLIENT ; celle qu'un client fournirait est
    // remplacée, pour qu'un client distant ne se fasse pas passer pour un appareil du réseau local.
    'setECSOverride(true)',
    'setECSSourcePrefixV4(32)',
    'setECSSourcePrefixV6(128)',
  ];
  // Contrôle de chaque secondaire sur la zone de santé : il prouve que le secondaire sert les zones de la
  // plateforme ET y garde actifs les contrôles des passerelles (voir ZONE_SANTE).
  for (const s of f.secondaires.map(serveur))
    l.push(
      `newServer({ address = '${s}', pool = 'autorite', useClientSubnet = true, checkName = '${ZONE_SANTE}', checkType = 'A', mustResolve = true })`,
    );
  l.push('local locaux = newNMG()');
  for (const r of f.reseauxLocaux.map(reseau)) l.push(`locaux:addMask('${r}')`);
  l.push('local amorcage = newSuffixMatchNode()', `amorcage:add('${amorcage}')`);
  l.push('local souveraines = newSuffixMatchNode()');
  for (const z of souveraines) l.push(`souveraines:add('${z}')`);
  l.push(
    // E-35 : limitation du débit par source hors réseau local (préfixe /24 en IPv4, /56 en IPv6).
    `addAction(AndRule({ NotRule(NetmaskGroupRule(locaux)), MaxQPSIPRule(${String(f.debitParSource)}, 24, 56) }), DropAction())`,
    "addAction(SuffixMatchNodeRule(amorcage), PoolAction('autorite'))",
    "addAction(AndRule({ SuffixMatchNodeRule(souveraines), OrRule({ NetmaskGroupRule(locaux), DSTPortRule(853), DSTPortRule(443) }) }), PoolAction('autorite'))",
    // Le refus n'annonce aucune récursion (RA = 0) : dnsdist la déclarerait disponible sinon (constaté).
    'addAction(AllRule(), RCodeAction(DNSRCode.REFUSED, { ra = false, aa = false }))',
  );
  return `${l.join('\n')}\n`;
}
