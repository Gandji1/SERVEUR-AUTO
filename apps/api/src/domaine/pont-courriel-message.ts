import { createHash, createPublicKey, createSign, type KeyObject } from 'node:crypto';

/**
 * D33, E-36 n° 1 à 3 — fonctions PURES du pont de courriel : réécriture des en-têtes, signature DKIM, enregistrements
 * DNS générés. Aucune entrée-sortie, aucune clé en dur : la clé privée DKIM est un objet fourni à l'exécution par
 * l'appelant (référence à un secret hors dépôt) ; les enregistrements publics se déduisent de la configuration.
 *
 * Choix de sûreté : la réécriture sortante est une LISTE BLANCHE d'en-têtes. Tout en-tête inconnu (Received,
 * X-Originating-IP, X-Mailer, User-Agent, Return-Path, Sender, Bcc, DKIM-Signature d'origine, X-Souverain-* reçus…)
 * est supprimé ; aucune adresse interne ne peut donc fuir par un en-tête que le code n'a pas prévu. Un contrôle final
 * refuse (échec fermé) le message dont un en-tête contient encore la boîte interne ou son domaine.
 */

/** Motifs de refus du pont (codes stables du journal). */
export type MotifPont =
  | 'CONFIG_ABSENTE'
  | 'SERVICE_INACTIF'
  | 'ARRET_URGENCE'
  | 'ARRET_ORGANISATION'
  | 'ORGANISATION_INACTIVE'
  | 'QUOTA_JOUR'
  | 'ALIAS_INCONNU'
  | 'DESTINATAIRE_INVALIDE'
  | 'DESTINATAIRE_INTERNE'
  | 'MESSAGE_INVALIDE'
  | 'TAILLE'
  | 'FUITE_ADRESSE_INTERNE'
  | 'ABUS'
  | 'RELAIS_INDISPONIBLE'
  | 'RELAIS_REFUSE'
  | 'CLE_DKIM_INVALIDE'
  | 'TENTATIVES_EPUISEES';

export class ErreurPont extends Error {
  constructor(
    readonly motif: MotifPont,
    message: string,
  ) {
    super(message);
  }
}

/** Plafond d'un message, aligné sur le plafond de corps de l'API (1 Mio, base64 compris) : valeur à fixer par le MOA. */
export const TAILLE_MAX_OCTETS = 1_000_000;

export interface EnTete {
  readonly nom: string;
  readonly valeur: string;
}

export interface MessageSepare {
  readonly entetes: readonly EnTete[];
  /** Corps tel que reçu, fins de ligne normalisées en CRLF. */
  readonly corps: Buffer;
}

const CRLF = Buffer.from('\r\n');
const echapper = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Normalise les fins de ligne d'un bloc d'octets en CRLF (SMTP, DKIM). */
function enCrlf(b: Buffer): Buffer {
  const sortie: number[] = [];
  for (let i = 0; i < b.length; i++) {
    const o = b[i] as number;
    if (o === 0x0a && (i === 0 || b[i - 1] !== 0x0d)) sortie.push(0x0d);
    sortie.push(o);
  }
  return Buffer.from(sortie);
}

/** Sépare en-têtes et corps ; refuse un message sans en-tête, avec un octet nul, ou une ligne d'en-tête mal formée. */
export function separer(brut: Buffer): MessageSepare {
  const m = enCrlf(brut);
  const fin = m.indexOf('\r\n\r\n');
  const entete = fin === -1 ? m.toString('latin1') : m.subarray(0, fin).toString('latin1');
  const corps = fin === -1 ? Buffer.alloc(0) : m.subarray(fin + 4);
  if (entete.includes('\u0000')) throw new ErreurPont('MESSAGE_INVALIDE', 'octet nul dans les en-têtes');
  const entetes: EnTete[] = [];
  for (const ligne of entete.split('\r\n')) {
    if (ligne === '') continue;
    if (/^[ \t]/.test(ligne)) {
      const dernier = entetes.pop();
      if (dernier === undefined) throw new ErreurPont('MESSAGE_INVALIDE', 'continuation sans en-tête');
      entetes.push({ nom: dernier.nom, valeur: `${dernier.valeur} ${ligne.trim()}`.trim() });
      continue;
    }
    const i = ligne.indexOf(':');
    if (i < 1 || !/^[\x21-\x39\x3b-\x7e]+$/.test(ligne.slice(0, i)))
      throw new ErreurPont('MESSAGE_INVALIDE', 'ligne d’en-tête mal formée');
    entetes.push({ nom: ligne.slice(0, i), valeur: ligne.slice(i + 1).trim() });
  }
  if (entetes.length === 0) throw new ErreurPont('MESSAGE_INVALIDE', 'aucun en-tête');
  return { entetes, corps };
}

/** Replie un en-tête sur des lignes d'au plus 78 caractères quand il y a des espaces où couper. */
function plier(nom: string, valeur: string): string {
  const lignes: string[] = [];
  let ligne = `${nom}:`;
  for (const mot of valeur.split(' ')) {
    if (mot === '') continue;
    if (ligne.length + 1 + mot.length > 78 && !ligne.endsWith(':')) {
      lignes.push(ligne);
      ligne = ` ${mot}`;
    } else ligne += ` ${mot}`;
  }
  lignes.push(ligne);
  if (lignes.some((l) => l.length > 998)) throw new ErreurPont('MESSAGE_INVALIDE', 'ligne d’en-tête trop longue');
  return lignes.join('\r\n');
}

function assembler(entetes: readonly EnTete[], corps: Buffer): Buffer {
  const tete = entetes.map((e) => plier(e.nom, e.valeur)).join('\r\n');
  return Buffer.concat([Buffer.from(tete, 'latin1'), CRLF, CRLF, corps]);
}

export interface ParametresSortant {
  /** Boîte interne de l'expéditeur : JAMAIS écrite dans le message produit. */
  readonly boiteInterne: string;
  /** Adresse externe complète de l'alias (alias_local@domaine du relais). */
  readonly aliasAdresse: string;
  readonly messageId: string;
  readonly region: string;
  readonly aliasLocal: string;
  readonly maintenant: Date;
}

const EN_TETES_CONSERVES = new Set([
  'to',
  'cc',
  'subject',
  'date',
  'mime-version',
  'content-type',
  'content-transfer-encoding',
  'content-disposition',
  'content-language',
  'content-id',
  'content-description',
  'in-reply-to',
  'references',
  'reply-to',
  'auto-submitted',
]);

export const domaineDe = (adresse: string): string => adresse.slice(adresse.lastIndexOf('@') + 1).toLowerCase();

const dateRfc5322 = (d: Date): string => {
  const j = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'][d.getUTCDay()] as string;
  const m = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][
    d.getUTCMonth()
  ] as string;
  const z = (n: number): string => String(n).padStart(2, '0');
  return `${j}, ${z(d.getUTCDate())} ${m} ${String(d.getUTCFullYear())} ${z(d.getUTCHours())}:${z(d.getUTCMinutes())}:${z(d.getUTCSeconds())} +0000`;
};

/** Nom d'affichage de l'expéditeur, sans aucune adresse (une adresse dans un nom d'affichage est une fuite). */
function nomAffichage(from: string): string | undefined {
  const i = from.indexOf('<');
  if (i < 1) return undefined;
  const brut = from
    .slice(0, i)
    .trim()
    .replace(/^"|"$/g, '')
    .trim();
  if (brut === '' || brut.includes('@')) return undefined;
  return brut;
}

/** Retire de `References` et `In-Reply-To` les identifiants qui portent le domaine interne ; vide : l'en-tête disparaît. */
function sansIdentifiantsInternes(valeur: string, domaineInterne: string): string {
  return valeur
    .split(/\s+/)
    .filter((t) => t !== '' && !t.toLowerCase().includes(domaineInterne))
    .join(' ');
}

/**
 * E-36 n° 2 : réécrit un courriel interne pour l'extérieur. Liste blanche d'en-têtes ; `From` devient l'alias ;
 * nouveau Message-ID du domaine du relais ; origine souveraine conservée dans `X-Souverain-Origin` (région et alias,
 * jamais la boîte interne) ; contrôle final de fuite (échec fermé).
 */
export function reecrireSortant(brut: Buffer, p: ParametresSortant): Buffer {
  const { entetes, corps } = separer(brut);
  const boite = p.boiteInterne.toLowerCase();
  const domaineInterne = domaineDe(boite);
  const from = entetes.find((e) => e.nom.toLowerCase() === 'from');
  if (from === undefined) throw new ErreurPont('MESSAGE_INVALIDE', 'en-tête From absent');
  const nom = nomAffichage(from.valeur);
  const sortie: EnTete[] = [
    {
      nom: 'From',
      valeur: nom === undefined ? `<${p.aliasAdresse}>` : `"${nom.replace(/(["\\])/g, '\\$1')}" <${p.aliasAdresse}>`,
    },
  ];
  for (const e of entetes) {
    const n = e.nom.toLowerCase();
    if (!EN_TETES_CONSERVES.has(n)) continue;
    let valeur = e.valeur;
    if (n === 'reply-to') valeur = valeur.replace(new RegExp(echapper(boite), 'gi'), p.aliasAdresse);
    if (n === 'in-reply-to' || n === 'references') {
      valeur = sansIdentifiantsInternes(valeur, domaineInterne);
      if (valeur === '') continue;
    }
    sortie.push({ nom: e.nom, valeur });
  }
  if (!sortie.some((e) => e.nom.toLowerCase() === 'date'))
    sortie.push({ nom: 'Date', valeur: dateRfc5322(p.maintenant) });
  sortie.push(
    { nom: 'Message-ID', valeur: p.messageId },
    { nom: 'X-Souverain-Origin', valeur: `region=${p.region}; alias=${p.aliasLocal}` },
  );
  // Contrôle final : ni la boîte interne ni son domaine dans aucun en-tête (To et Cc compris : un destinataire
  // interne n'a rien à faire dans le pont).
  for (const e of sortie) {
    const t = `${e.nom}:${e.valeur}`.toLowerCase();
    if (t.includes(boite) || t.includes(domaineInterne))
      throw new ErreurPont('FUITE_ADRESSE_INTERNE', `l'en-tête ${e.nom} porte une adresse ou un domaine interne`);
  }
  return assembler(sortie, corps);
}

/**
 * E-36 n° 3 : prépare la copie interne d'une réponse externe. L'alias redevient la boîte interne dans To et Cc ; tout
 * `X-Souverain-*` reçu de l'extérieur est supprimé (un correspondant ne peut pas se faire passer pour une origine
 * souveraine) ; `X-Souverain-Bridge: entrant` marque le courrier venu de l'extérieur.
 */
export function reecrireEntrant(brut: Buffer, aliasAdresse: string, boiteInterne: string): Buffer {
  const { entetes, corps } = separer(brut);
  const re = new RegExp(echapper(aliasAdresse), 'gi');
  const sortie: EnTete[] = [{ nom: 'X-Souverain-Bridge', valeur: 'entrant' }];
  for (const e of entetes) {
    const n = e.nom.toLowerCase();
    if (n.startsWith('x-souverain-')) continue;
    sortie.push(n === 'to' || n === 'cc' ? { nom: e.nom, valeur: e.valeur.replace(re, boiteInterne) } : e);
  }
  return assembler(sortie, corps);
}

// ── DKIM (RFC 6376), canonisation relâchée, rsa-sha256 ────────────────────────────────────────────────────────────

const sha256 = (b: Buffer | string): Buffer => createHash('sha256').update(b).digest();

/** Canonisation relâchée d'un en-tête (RFC 6376 §3.4.2) : nom en minuscules, valeur dépliée, espaces réduits. */
export const canoniserEntete = (nom: string, valeur: string): string =>
  `${nom.toLowerCase()}:${valeur.replace(/\s+/g, ' ').trim()}\r\n`;

/** Canonisation relâchée du corps (RFC 6376 §3.4.4). */
export function canoniserCorps(corps: Buffer): Buffer {
  const lignes = corps
    .toString('latin1')
    .split('\r\n')
    .map((l) => l.replace(/[ \t]+$/g, '').replace(/[ \t]+/g, ' '));
  while (lignes.length > 0 && lignes[lignes.length - 1] === '') lignes.pop();
  return lignes.length === 0 ? Buffer.alloc(0) : Buffer.from(`${lignes.join('\r\n')}\r\n`, 'latin1');
}

const ENTETES_SIGNES = [
  'from',
  'to',
  'cc',
  'subject',
  'date',
  'message-id',
  'reply-to',
  'in-reply-to',
  'references',
  'mime-version',
  'content-type',
  'content-transfer-encoding',
  'x-souverain-origin',
];

export interface ParametresDkim {
  readonly domaine: string;
  readonly selecteur: string;
  /** Clé privée RSA fournie à l'exécution (jamais lue dans le dépôt). */
  readonly cle: KeyObject;
  readonly maintenant: Date;
}

/** Une clé DKIM RSA d'au moins 2048 bits, sinon refus : une clé faible ne signe pas. */
export function exigerCleDkim(cle: KeyObject): void {
  const d = cle.asymmetricKeyDetails;
  if (cle.type !== 'private' || cle.asymmetricKeyType !== 'rsa' || (d?.modulusLength ?? 0) < 2048)
    throw new ErreurPont('CLE_DKIM_INVALIDE', 'clé DKIM : RSA privée d’au moins 2048 bits exigée');
}

/** Ajoute l'en-tête `DKIM-Signature` en tête du message. */
export function signerDkim(brut: Buffer, p: ParametresDkim): Buffer {
  exigerCleDkim(p.cle);
  const { entetes, corps } = separer(brut);
  const signes = ENTETES_SIGNES.filter((n) => entetes.some((e) => e.nom.toLowerCase() === n));
  const bh = sha256(canoniserCorps(corps)).toString('base64');
  const t = Math.floor(p.maintenant.getTime() / 1000);
  const base = `v=1; a=rsa-sha256; c=relaxed/relaxed; d=${p.domaine}; s=${p.selecteur}; t=${String(t)}; h=${signes.join(':')}; bh=${bh}; b=`;
  // Un nom répété se signe du bas vers le haut (RFC 6376 §5.4.2).
  const restants = [...entetes];
  let donnees = '';
  for (const n of signes) {
    const i = restants.map((e) => e.nom.toLowerCase()).lastIndexOf(n);
    const e = restants.splice(i, 1)[0] as EnTete;
    donnees += canoniserEntete(e.nom, e.valeur);
  }
  donnees += canoniserEntete('DKIM-Signature', base).slice(0, -2);
  const signature = createSign('RSA-SHA256').update(donnees, 'latin1').sign(p.cle).toString('base64');
  return Buffer.concat([Buffer.from(plier('DKIM-Signature', `${base}${signature}`), 'latin1'), CRLF, brut]);
}

// ── Enregistrements DNS générés ───────────────────────────────────────────────────────────────────────────────────

export interface EnregistrementDns {
  readonly role: 'MX' | 'SPF' | 'DKIM' | 'DMARC';
  readonly nom: string;
  readonly type: 'MX' | 'TXT';
  readonly valeur: string;
  /** TXT : la valeur découpée en chaînes de 255 octets au plus, comme une zone DNS l'exige. */
  readonly chaines?: readonly string[];
}

export interface ParametresDns {
  readonly domaineRelais: string;
  /** Nom d'hôte de la machine du relais (sans port). */
  readonly hoteRelais: string;
  readonly selecteurDkim: string;
  readonly politiqueDmarc?: 'none' | 'quarantine' | 'reject';
  readonly rapportsDmarc?: string;
}

/** Valeur `p=` d'un enregistrement DKIM : le SPKI DER en base64, déduit de la clé fournie (privée ou publique). */
export function clePubliqueDkim(cle: KeyObject): string {
  const publique = cle.type === 'private' ? createPublicKey(cle) : cle;
  return publique.export({ type: 'spki', format: 'der' }).toString('base64');
}

const decouper = (v: string): string[] => v.match(/.{1,255}/gs) ?? [''];

/**
 * E-36 n° 1 : MX, SPF, DKIM et DMARC du domaine du relais, produits à partir de la configuration et de la clé
 * (la partie publique seule est écrite). Ce sont des TEXTES à publier : rien n'est publié par le code (non vérifié
 * dans une zone réelle, ENG-07).
 */
export function enregistrementsDns(p: ParametresDns, cle: KeyObject): EnregistrementDns[] {
  const txt = (role: 'SPF' | 'DKIM' | 'DMARC', nom: string, valeur: string): EnregistrementDns => ({
    role,
    nom,
    type: 'TXT',
    valeur,
    chaines: decouper(valeur),
  });
  const dmarc = [
    'v=DMARC1',
    `p=${p.politiqueDmarc ?? 'quarantine'}`,
    'adkim=s',
    'aspf=s',
    'pct=100',
    ...(p.rapportsDmarc !== undefined ? [`rua=mailto:${p.rapportsDmarc}`] : []),
  ].join('; ');
  return [
    { role: 'MX', nom: p.domaineRelais, type: 'MX', valeur: `10 ${p.hoteRelais}.` },
    txt('SPF', p.domaineRelais, `v=spf1 a:${p.hoteRelais} -all`),
    txt('DKIM', `${p.selecteurDkim}._domainkey.${p.domaineRelais}`, `v=DKIM1; k=rsa; p=${clePubliqueDkim(cle)}`),
    txt('DMARC', `_dmarc.${p.domaineRelais}`, dmarc),
  ];
}

/** Rend les enregistrements en lignes de zone (texte à relire avant publication). */
export function rendreZone(e: readonly EnregistrementDns[]): string {
  return e
    .map((r) =>
      r.type === 'MX'
        ? `${r.nom}. IN MX ${r.valeur}`
        : `${r.nom}. IN TXT ${(r.chaines ?? [r.valeur]).map((c) => `"${c}"`).join(' ')}`,
    )
    .join('\n');
}
