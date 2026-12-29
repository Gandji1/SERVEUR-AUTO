import { createHash, createPublicKey, verify } from 'node:crypto';
import dns from 'node:dns/promises';
import net from 'node:net';
import { canoniserCorps, canoniserEntete } from '../domaine/pont-courriel-message.js';

/**
 * D33, E-36 n° 3 (SVC-07, SVC-11, SVC-12) — authenticité du courrier ENTRANT du pont : SPF (RFC 7208, sous-ensemble sans
 * macros) et DKIM (RFC 6376, rsa-sha256), SANS dépendance externe : `node:dns/promises`, `node:crypto`, `node:net`.
 * Le résolveur est une interface : l'exploitation utilise le résolveur du système (INV-02 : résolution hors écosystème
 * intacte), les essais en injectent un. Aucun contenu du message n'est jamais interprété ni exécuté : seuls les
 * en-têtes et le hachage du corps sont lus.
 */

/** Résolveur DNS injectable. Un nom sans enregistrement rend `[]` ; une panne de résolution LÈVE (résultat `temperror`). */
export interface ResolveurDns {
  txt(nom: string): Promise<string[]>;
  adresses(nom: string): Promise<string[]>;
  mx(nom: string): Promise<string[]>;
}

const SANS_ENREGISTREMENT = new Set(['ENOTFOUND', 'ENODATA', 'NXDOMAIN']);
const absent = (e: unknown): boolean => SANS_ENREGISTREMENT.has((e as { code?: string }).code ?? '');

/** Résolveur du système, avec délai d'attente (une réponse qui ne vient pas est une panne temporaire). */
export function resolveurSysteme(delaiMs = 5000): ResolveurDns {
  const r = new dns.Resolver({ timeout: delaiMs, tries: 2 });
  const sansFaute = async <T>(p: Promise<T[]>): Promise<T[]> => {
    try {
      return await p;
    } catch (e) {
      if (absent(e)) return [];
      throw e;
    }
  };
  return {
    txt: async (n) => (await sansFaute(r.resolveTxt(n))).map((c) => c.join('')),
    adresses: async (n) => [...(await sansFaute(r.resolve4(n))), ...(await sansFaute(r.resolve6(n)))],
    mx: async (n) => (await sansFaute(r.resolveMx(n))).map((m) => m.exchange.toLowerCase().replace(/\.$/, '')),
  };
}

// ── SPF ──────────────────────────────────────────────────────────────────────────────────────────────────────────

export type ResultatSpf = 'pass' | 'fail' | 'softfail' | 'neutral' | 'none' | 'temperror' | 'permerror';

/** Adresse source normalisée (l'IPv4 inscrite en IPv6 redevient IPv4). */
export const normaliserIp = (ip: string): string => ip.replace(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/i, '$1');

function dansReseau(ip: string, reseau: string, prefixe: number): boolean {
  const fam = net.isIPv4(ip) ? 'ipv4' : net.isIPv6(ip) ? 'ipv6' : undefined;
  const famReseau = net.isIPv4(reseau) ? 'ipv4' : net.isIPv6(reseau) ? 'ipv6' : undefined;
  if (fam === undefined || fam !== famReseau || !(prefixe >= 0 && prefixe <= (fam === 'ipv4' ? 32 : 128))) return false;
  const liste = new net.BlockList();
  liste.addSubnet(reseau, prefixe, fam);
  return liste.check(ip, fam);
}

const QUALIFICATEUR: Readonly<Record<string, ResultatSpf>> = {
  '+': 'pass',
  '-': 'fail',
  '~': 'softfail',
  '?': 'neutral',
};
const LIMITE_REQUETES_SPF = 10;

interface EtatSpf {
  requetes: number;
}

async function evaluerSpf(
  res: ResolveurDns,
  ip: string,
  domaine: string,
  etat: EtatSpf,
  profondeur: number,
): Promise<ResultatSpf> {
  if (profondeur > LIMITE_REQUETES_SPF) return 'permerror';
  let textes: string[];
  try {
    textes = await res.txt(domaine);
  } catch {
    return 'temperror';
  }
  const enregistrements = textes.filter((t) => /^v=spf1(\s|$)/i.test(t));
  if (enregistrements.length === 0) return 'none';
  if (enregistrements.length > 1) return 'permerror';
  let redirection: string | undefined;
  for (const terme of (enregistrements[0] as string).trim().split(/\s+/).slice(1)) {
    if (/^redirect=/i.test(terme)) {
      redirection = terme.slice(9);
      continue;
    }
    if (/^[a-z][a-z0-9_.-]*=/i.test(terme)) continue; // exp= et modificateurs inconnus : ignorés (RFC 7208 §6)
    const ipm = /^([+\-~?])?(ip4|ip6):(\S+)$/i.exec(terme);
    const m = ipm ?? /^([+\-~?])?(all|a|mx|include|exists|ptr)(?::([^/\s]+))?(?:\/(\d+))?(?:\/\/(\d+))?$/i.exec(terme);
    if (m === null) return 'permerror';
    const resultat = QUALIFICATEUR[m[1] ?? '+'] as ResultatSpf;
    const mecanisme = (m[2] as string).toLowerCase();
    const argument = m[3];
    if (argument?.includes('%') === true) return 'permerror'; // macros : non prises en charge, jamais devinées
    let correspond = false;
    if (mecanisme === 'all') correspond = true;
    else if (mecanisme === 'ip4' || mecanisme === 'ip6') {
      const [reseau, pref] = (argument ?? '').split('/');
      const defaut = mecanisme === 'ip4' ? 32 : 128;
      const prefixe = pref === undefined ? defaut : Number(pref);
      if ((mecanisme === 'ip4' ? !net.isIPv4(reseau ?? '') : !net.isIPv6(reseau ?? '')) || !Number.isInteger(prefixe))
        return 'permerror';
      correspond = dansReseau(ip, reseau as string, prefixe);
    } else if (mecanisme === 'ptr') {
      correspond = false; // déconseillé (RFC 7208 §5.5) : jamais une preuve
    } else {
      if (++etat.requetes > LIMITE_REQUETES_SPF) return 'permerror';
      const cible = (argument ?? domaine).toLowerCase();
      try {
        if (mecanisme === 'include') {
          const sous = await evaluerSpf(res, ip, cible, etat, profondeur + 1);
          if (sous === 'pass') correspond = true;
          else if (sous === 'temperror') return 'temperror';
          else if (sous === 'permerror' || sous === 'none') return 'permerror';
        } else if (mecanisme === 'exists') {
          correspond = (await res.adresses(cible)).some((a) => net.isIPv4(a));
        } else {
          const v4 = m[4] === undefined ? 32 : Number(m[4]);
          const v6 = m[5] === undefined ? 128 : Number(m[5]);
          let hotes = [cible];
          if (mecanisme === 'mx') {
            hotes = (await res.mx(cible)).slice(0, LIMITE_REQUETES_SPF);
            etat.requetes += hotes.length;
            if (etat.requetes > LIMITE_REQUETES_SPF + 10) return 'permerror';
          }
          for (const h of hotes)
            for (const a of await res.adresses(h)) if (dansReseau(ip, a, net.isIPv4(a) ? v4 : v6)) correspond = true;
        }
      } catch {
        return 'temperror';
      }
    }
    if (correspond) return resultat;
  }
  if (redirection === undefined) return 'neutral';
  if (++etat.requetes > LIMITE_REQUETES_SPF) return 'permerror';
  const r = await evaluerSpf(res, ip, redirection.toLowerCase(), etat, profondeur + 1);
  return r === 'none' ? 'permerror' : r;
}

/** SPF de l'identité `domaine` (domaine de MAIL FROM, ou nom HELO si l'expéditeur est vide) pour l'adresse `ip`. */
export const verifierSpf = (res: ResolveurDns, ip: string, domaine: string): Promise<ResultatSpf> =>
  evaluerSpf(res, normaliserIp(ip), domaine.toLowerCase(), { requetes: 0 }, 0);

// ── DKIM ─────────────────────────────────────────────────────────────────────────────────────────────────────────

export type ResultatDkimSignature = 'pass' | 'fail' | 'permerror' | 'temperror';
export interface VerdictDkim {
  readonly resultat: ResultatDkimSignature;
  readonly domaine: string;
}

interface EnteteBrut {
  readonly nom: string;
  /** Ligne(s) telle(s) que reçue(s), repliements compris, sans le CRLF final. */
  readonly brut: string;
}

function entetesBruts(message: Buffer): { entetes: EnteteBrut[]; corps: Buffer } {
  const fin = message.indexOf('\r\n\r\n');
  const texte = (fin < 0 ? message : message.subarray(0, fin)).toString('latin1');
  const corps = fin < 0 ? Buffer.alloc(0) : message.subarray(fin + 4);
  const entetes: EnteteBrut[] = [];
  for (const ligne of texte.split('\r\n')) {
    if (/^[ \t]/.test(ligne) && entetes.length > 0) {
      const d = entetes.pop() as EnteteBrut;
      entetes.push({ nom: d.nom, brut: `${d.brut}\r\n${ligne}` });
    } else {
      const i = ligne.indexOf(':');
      if (i > 0) entetes.push({ nom: ligne.slice(0, i).trim(), brut: ligne });
    }
  }
  return { entetes, corps };
}

const valeurBrute = (e: EnteteBrut): string => e.brut.slice(e.brut.indexOf(':') + 1);

function etiquettes(valeur: string): Map<string, string> {
  const t = new Map<string, string>();
  for (const part of valeur.split(';')) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    const nom = part.slice(0, i).trim().toLowerCase();
    if (nom !== '' && !t.has(nom))
      t.set(
        nom,
        part
          .slice(i + 1)
          .replace(/\s+/g, ' ')
          .trim(),
      );
  }
  return t;
}

const corpsSimple = (corps: Buffer): Buffer => {
  let fin = corps.length;
  while (fin >= 2 && corps[fin - 1] === 0x0a && corps[fin - 2] === 0x0d) fin -= 2;
  return Buffer.concat([corps.subarray(0, fin), Buffer.from('\r\n')]);
};

const NOM_SIGNATAIRE = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/;

async function verifierUneSignature(
  res: ResolveurDns,
  e: EnteteBrut,
  entetes: readonly EnteteBrut[],
  corps: Buffer,
  maintenant: Date,
): Promise<VerdictDkim> {
  const t = etiquettes(valeurBrute(e));
  const domaine = (t.get('d') ?? '').toLowerCase();
  const echec = (resultat: ResultatDkimSignature): VerdictDkim => ({
    resultat,
    domaine: NOM_SIGNATAIRE.test(domaine) ? domaine : '',
  });
  const selecteur = t.get('s') ?? '';
  const h = (t.get('h') ?? '')
    .toLowerCase()
    .split(':')
    .map((x) => x.trim());
  const bh = (t.get('bh') ?? '').replace(/\s+/g, '');
  const b = (t.get('b') ?? '').replace(/\s+/g, '');
  if (
    t.get('v') !== '1' ||
    t.get('a')?.toLowerCase() !== 'rsa-sha256' ||
    !NOM_SIGNATAIRE.test(domaine) ||
    !/^[a-z0-9._-]{1,63}$/i.test(selecteur) ||
    !h.includes('from') ||
    bh === '' ||
    b === '' ||
    t.has('l') // longueur partielle : jamais une preuve
  )
    return echec('permerror');
  const [ce, cc] = (t.get('c') ?? 'simple/simple').toLowerCase().split('/');
  const canoEntete = ce ?? 'simple';
  const canoCorps = cc ?? 'simple';
  if (!['simple', 'relaxed'].includes(canoEntete) || !['simple', 'relaxed'].includes(canoCorps))
    return echec('permerror');
  const x = Number(t.get('x'));
  if (t.has('x') && (!Number.isFinite(x) || x * 1000 < maintenant.getTime())) return echec('fail');
  const hachage = createHashSha256(
    (canoCorps === 'relaxed' ? canoniserCorps(corps) : corpsSimple(corps)).toString('latin1'),
  );
  if (hachage !== bh) return echec('fail');

  let enregistrements: string[];
  try {
    enregistrements = await res.txt(`${selecteur}._domainkey.${domaine}`);
  } catch {
    return echec('temperror');
  }
  const cle = etiquettes(enregistrements.find((r) => /(^|;)\s*p=/.test(r)) ?? '');
  const p = (cle.get('p') ?? '').replace(/\s+/g, '');
  if (p === '' || (cle.get('k') ?? 'rsa').toLowerCase() !== 'rsa' || (cle.has('v') && cle.get('v') !== 'DKIM1'))
    return echec('permerror');

  // Données signées : les en-têtes de `h`, du bas vers le haut (RFC 6376 §5.4.2), puis la signature sans sa valeur `b=`.
  const restants = entetes.filter((x2) => x2 !== e);
  let donnees = '';
  for (const nom of h) {
    const i = restants.map((x2) => x2.nom.toLowerCase()).lastIndexOf(nom);
    if (i < 0) continue;
    const choisi = restants.splice(i, 1)[0] as EnteteBrut;
    donnees += canoEntete === 'relaxed' ? canoniserEntete(choisi.nom, valeurBrute(choisi)) : `${choisi.brut}\r\n`;
  }
  const sansB = e.brut.replace(/((?:^|[:;])[\s]*b[\s]*=)[^;]*/, '$1');
  donnees +=
    canoEntete === 'relaxed' ? canoniserEntete(e.nom, valeurBrute({ nom: e.nom, brut: sansB })).slice(0, -2) : sansB;
  try {
    const publique = createPublicKey({ key: Buffer.from(p, 'base64'), format: 'der', type: 'spki' });
    if (publique.asymmetricKeyType !== 'rsa' || (publique.asymmetricKeyDetails?.modulusLength ?? 0) < 1024)
      return echec('permerror');
    const bon = verify('sha256', Buffer.from(donnees, 'latin1'), publique, Buffer.from(b, 'base64'));
    return { resultat: bon ? 'pass' : 'fail', domaine };
  } catch {
    return echec('permerror');
  }
}

const createHashSha256 = (s: string): string => createHash('sha256').update(s, 'latin1').digest('base64');

/** Vérifie les signatures DKIM du message (trois au plus) ; liste vide s'il n'en porte aucune. */
export async function verifierDkim(res: ResolveurDns, message: Buffer, maintenant: Date): Promise<VerdictDkim[]> {
  const { entetes, corps } = entetesBruts(message);
  const signatures = entetes.filter((e) => e.nom.toLowerCase() === 'dkim-signature').slice(0, 3);
  const verdicts: VerdictDkim[] = [];
  for (const s of signatures) verdicts.push(await verifierUneSignature(res, s, entetes, corps, maintenant));
  return verdicts;
}

// ── Verdict d'authenticité ───────────────────────────────────────────────────────────────────────────────────────

export type PolitiqueAuthenticite = 'none' | 'marquer' | 'refuser';

export interface VerdictAuthenticite {
  readonly spf: ResultatSpf;
  readonly dkim: readonly VerdictDkim[];
  /** Vrai si SPF OU une signature DKIM valide s'accorde avec le domaine de l'en-tête From (anti-usurpation). */
  readonly authentifie: boolean;
  /** Vrai si la décision dépend d'une panne de résolution : réessayer plus tard, ne pas rejeter pour toujours. */
  readonly temporaire: boolean;
  /** En-tête `Authentication-Results` : domaine du relais et domaines de l'expéditeur seuls, jamais le destinataire. */
  readonly entete: string;
}

const domaineAssaini = (d: string): string =>
  d
    .toLowerCase()
    .replace(/[^a-z0-9.-]/g, '')
    .slice(0, 253);

/** Domaine de l'adresse de l'en-tête From (dernier `@`, forme `<adresse>` ou nue) ; undefined si absent. */
export function domaineFrom(message: Buffer): string | undefined {
  const { entetes } = entetesBruts(message);
  const f = entetes.find((e) => e.nom.toLowerCase() === 'from');
  if (f === undefined) return undefined;
  const v = valeurBrute(f).replace(/\r\n/g, '');
  const adresse = /<([^<>]*)>\s*$/.exec(v)?.[1] ?? v;
  const i = adresse.lastIndexOf('@');
  const d = i < 0 ? '' : domaineAssaini(adresse.slice(i + 1).trim());
  return NOM_SIGNATAIRE.test(d) ? d : undefined;
}

/** Alignement relaxé : mêmes domaines, ou l'un sous-domaine de l'autre (parent d'au moins deux étiquettes). */
export function aligne(a: string, b: string): boolean {
  if (a === '' || b === '') return false;
  if (a === b) return true;
  const [court, long] = a.length < b.length ? [a, b] : [b, a];
  return court.split('.').length >= 2 && long.endsWith(`.${court}`);
}

export async function evaluerAuthenticite(
  res: ResolveurDns,
  p: {
    readonly ip: string;
    readonly helo: string;
    /** Adresse de MAIL FROM, vide pour un accusé de non-remise. */
    readonly expediteur: string;
    readonly message: Buffer;
    readonly domaineRelais: string;
    readonly maintenant: Date;
  },
): Promise<VerdictAuthenticite> {
  const identite = domaineAssaini(
    p.expediteur.includes('@') ? p.expediteur.slice(p.expediteur.lastIndexOf('@') + 1) : p.helo,
  );
  const spf: ResultatSpf = identite === '' ? 'none' : await verifierSpf(res, p.ip, identite);
  const dkim = await verifierDkim(res, p.message, p.maintenant);
  const from = domaineFrom(p.message) ?? '';
  const authentifie =
    (spf === 'pass' && aligne(identite, from)) || dkim.some((d) => d.resultat === 'pass' && aligne(d.domaine, from));
  const temporaire = !authentifie && (spf === 'temperror' || dkim.some((d) => d.resultat === 'temperror'));
  const parties = [
    `spf=${spf}${identite === '' ? '' : ` smtp.mailfrom=${identite}`}`,
    ...(dkim.length === 0
      ? ['dkim=none']
      : dkim.map((d) => `dkim=${d.resultat}${d.domaine === '' ? '' : ` header.d=${d.domaine}`}`)),
  ];
  return {
    spf,
    dkim,
    authentifie,
    temporaire,
    entete: `Authentication-Results: ${domaineAssaini(p.domaineRelais)}; ${parties.join('; ')}`,
  };
}
