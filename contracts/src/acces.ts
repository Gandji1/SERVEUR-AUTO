import { createHash, timingSafeEqual } from 'node:crypto';
import { controlerEtiquette, LONGUEUR_NOM_MAX, normaliserEtiquette, origineN0 } from './etiquette.js';

/**
 * T4-01, T4-02 — accès sans installation et domaines d'amorçage (TDR §14, errata E-01 et E-02).
 * Fonctions PURES, partagées par l'API (page d'activation, redirection), la génération de la passerelle (origines N0)
 * et le client : une seule règle (INV-05). Aucun nom d'extension n'est codé en dur : les extensions déclarées sont
 * toujours fournies par l'appelant (registre).
 */

// ---------------------------------------------------------------------------------------------------------------
// Libellés figés (E-02 §3 : « le libellé exact est figé dans le contrat d'interface »).
// ---------------------------------------------------------------------------------------------------------------
/** CLI-01 : texte exact de la page d'activation, réservé au blocage (E-02 §2). */
export const MESSAGE_ACTIVATION = 'Pour accéder à ce site, veuillez cliquer sur Oui.';
export const BOUTON_OUI = 'Oui';
export const LIEN_CE_QUE_CELA_INSTALLE = 'Ce que cela installe';
/** CLI-25, E-02 §3 : proposition non bloquante APRÈS l'ouverture en N0. */
export const PROPOSITION_N2 = {
  texte: 'Installer l’accès direct SouverainNet pour une navigation plus rapide ?',
  oui: 'Oui',
  plusTard: 'Plus tard',
  lien: LIEN_CE_QUE_CELA_INSTALLE,
} as const;
/** E-02 §4 : consentement N1, distinct de N2. */
export const PROPOSITION_N1 = { texte: 'Ajouter à l’écran d’accueil', oui: 'Ajouter', plusTard: 'Plus tard' } as const;
/** CLI-01 : ce que dit « Ce que cela installe » (composants, certificat, données, suppression). */
export const RUBRIQUES_CE_QUE_CELA_INSTALLE = ['composants', 'certificat', 'donnees', 'suppression'] as const;

// ---------------------------------------------------------------------------------------------------------------
// Échelle d'activation (§14.7, CLI-25, CLI-26, CLI-29, E-02).
// ---------------------------------------------------------------------------------------------------------------
export type Niveau = 'N0' | 'N1' | 'N2' | 'N3' | 'N4';
export type Consentement = 'aucun' | 'visiteur' | 'organisation' | 'fichier';

export interface DefinitionNiveau {
  readonly niveau: Niveau;
  readonly installation: 'aucune' | 'pwa' | 'native' | 'administree' | 'selon_appareil';
  /** Qui consent : le visiteur (« Oui »), l'organisation propriétaire de l'appareil (N3), l'ouverture d'un fichier (N4). */
  readonly consentement: Consentement;
  /** Un visiteur peut-il se voir proposer ce niveau ? N3 jamais (CLI-26). */
  readonly propose_au_visiteur: boolean;
}

export const ECHELLE: readonly DefinitionNiveau[] = [
  { niveau: 'N0', installation: 'aucune', consentement: 'aucun', propose_au_visiteur: true },
  { niveau: 'N1', installation: 'pwa', consentement: 'visiteur', propose_au_visiteur: true },
  { niveau: 'N2', installation: 'native', consentement: 'visiteur', propose_au_visiteur: true },
  { niveau: 'N3', installation: 'administree', consentement: 'organisation', propose_au_visiteur: false },
  { niveau: 'N4', installation: 'selon_appareil', consentement: 'fichier', propose_au_visiteur: true },
];

/** CLI-29 : étapes enchaînées par le « Oui » de N2 ; chacune est annulable, seules les confirmations du système paraissent. */
export const PROCEDURE_N2 = [
  'detecter_plateforme',
  'telecharger_fichier_signe',
  'verifier_signature_et_empreinte',
  'installer',
  'confirmations_du_systeme',
  'verification_automatique',
  'redirection_vers_le_site',
] as const;

export interface ContexteActivation {
  /** La sonde de la page d'amorçage a joint au moins une passerelle de contenus (E-02 §2). */
  readonly passerelleJoignable: boolean;
  /** Le manifeste du site exige une capacité N2 (`client: requis`). */
  readonly clientRequis: boolean;
  /** Niveaux pour lesquels le visiteur a donné un consentement EXPLICITE (jamais déduit d'un autre niveau). */
  readonly consentements: ReadonlySet<Niveau>;
  /** La proposition d'un niveau supérieur a déjà été faite dans cette session de l'origine (CLI-25 : une seule fois). */
  readonly propositionDejaFaite: boolean;
  /** Le site est-il atteint depuis un appareil géré par une organisation (N3) ? Jamais proposé au visiteur. */
  readonly appareilAdministre?: boolean;
}

export interface DecisionActivation {
  /** Niveau auquel le site s'ouvre. `null` : rien ne s'ouvre avant le consentement N2 (blocage). */
  readonly ouvrir: Niveau | null;
  /** CLI-01 : le message exact est affiché (seulement si N0 ne suffit pas, E-02 §2). */
  readonly afficherMessage: boolean;
  /** Proposition faite APRÈS l'ouverture (jamais avant, jamais plus d'une fois, jamais bloquante). */
  readonly proposer: 'N1' | 'N2' | null;
  /** CLI-29 : le « Oui » du message vaut consentement à toute la procédure N2 (seulement quand N2 s'impose). */
  readonly ouiVautProcedureN2: boolean;
}

/**
 * E-02 : ouverture immédiate en N0 ; message CLI-01 réservé au blocage (sonde sans passerelle, ou `client: requis`) ;
 * proposition d'un niveau supérieur après ouverture, une fois par session ; le consentement d'un niveau ne vaut jamais
 * pour un autre (aucun consentement N2 obtenu par le « Oui » de N1).
 */
export function decider(c: ContexteActivation): DecisionActivation {
  const bloque = !c.passerelleJoignable || c.clientRequis;
  if (bloque) {
    // N2 s'impose : le « Oui » du visiteur est son consentement à la procédure N2, et à elle seule.
    return {
      ouvrir: c.consentements.has('N2') ? 'N2' : null,
      afficherMessage: true,
      proposer: null,
      ouiVautProcedureN2: true,
    };
  }
  let proposer: 'N1' | 'N2' | null = null;
  if (!c.propositionDejaFaite && c.appareilAdministre !== true) proposer = c.consentements.has('N2') ? null : 'N2';
  return { ouvrir: 'N0', afficherMessage: false, proposer, ouiVautProcedureN2: false };
}

/** Un niveau ne se franchit que par SON consentement (N3 : décision de l'organisation, jamais celle d'un visiteur). */
export function consentementSuffit(niveau: Niveau, donnes: ReadonlySet<Niveau>, decisionOrganisation = false): boolean {
  const d = ECHELLE.find((e) => e.niveau === niveau);
  if (d === undefined) return false;
  if (d.consentement === 'aucun') return true;
  if (d.consentement === 'organisation') return decisionOrganisation;
  return donnes.has(niveau);
}

// ---------------------------------------------------------------------------------------------------------------
// Noms acceptés par l'amorçage (CLI-05) : aucune redirection ouverte.
// ---------------------------------------------------------------------------------------------------------------
export type RefusNomAcces = 'FORME' | 'LONGUEUR' | 'ETIQUETTE' | 'EXTENSION_NON_DECLAREE';

export interface NomAcces {
  readonly nom: string;
  readonly etiquettes: readonly string[];
  readonly extension: string;
}

/**
 * CLI-05 : un nom n'est accepté que s'il est de forme valide (octets [A-Za-z0-9-] et points, étiquettes de la grammaire
 * E-21, au moins une étiquette et une extension) ET si son extension figure parmi les extensions DÉCLARÉES. Le résultat
 * ne contient que des octets validés : il est la seule matière d'une redirection (jamais une URL reçue).
 */
export function analyserNomAcces(brut: string, extensionsDeclarees: ReadonlySet<string>): NomAcces | RefusNomAcces {
  if (typeof brut !== 'string' || brut.length === 0 || !/^[A-Za-z0-9.-]+$/.test(brut)) return 'FORME';
  if (brut.length > LONGUEUR_NOM_MAX) return 'LONGUEUR';
  const parties = brut.split('.');
  if (parties.length < 2) return 'FORME';
  const etiquettes: string[] = [];
  for (const p of parties) {
    const n = normaliserEtiquette(p);
    if (n === null || controlerEtiquette(n) !== null) return 'ETIQUETTE';
    etiquettes.push(n);
  }
  const extension = etiquettes.pop() ?? '';
  if (etiquettes.length === 0) return 'FORME';
  if (!extensionsDeclarees.has(extension)) return 'EXTENSION_NON_DECLAREE';
  return { nom: [...etiquettes, extension].join('.'), etiquettes, extension };
}

export const estNomAcces = (x: NomAcces | RefusNomAcces): x is NomAcces => typeof x !== 'string';

// ---------------------------------------------------------------------------------------------------------------
// Domaines publics du MOA (AUT-16, PKI-11, E-01).
// ---------------------------------------------------------------------------------------------------------------
export const ROLES_DOMAINE = ['amorcage', 'identite', 'contenus', 'contenus_secours', 'contenus_alignees'] as const;
export type RoleDomaine = (typeof ROLES_DOMAINE)[number];
export type EtatDomaine = 'actif' | 'perdu';
export type EtatPsl = 'a_deposer' | 'deposee' | 'inscrite';

export interface DomainePublic {
  readonly role: RoleDomaine;
  readonly domaine: string;
  /** Bureau d'enregistrement (AUT-16 : deux bureaux). Texte libre, sans secret. */
  readonly bureau: string;
  /** Émetteur du certificat public (PKI-11 : deux émetteurs distincts configurés à l'avance). */
  readonly emetteur: string;
  readonly expireLe: string;
  readonly certificatExpireLe: string;
  readonly etat: EtatDomaine;
  /** E-01 §3 : état de la demande d'inscription de `c.<domaine>` sur la Public Suffix List (contenus seulement). */
  readonly psl: EtatPsl;
}

export interface ConfigurationDomaines {
  readonly version: 1;
  /** Numéro de série strictement croissant : une configuration plus ancienne est refusée (retour en arrière). */
  readonly serie: number;
  readonly domaines: readonly DomainePublic[];
}

export const JOURS_ALERTE_DOMAINE = 90;
export const JOURS_ALERTE_CERTIFICAT = 30;
/** Préfixe d'étiquette sous lequel vivent les origines N0 (E-01 : `<forme>.c.<domaine-contenus>`). */
export const ETIQUETTE_ORIGINES = 'c';
/** Étiquette de la sonde de joignabilité des passerelles de contenus (réservée : jamais un nom de site). */
export const ETIQUETTE_SONDE = 'sonde';
/** Étiquette de l'hôte d'amorçage (TDR §14.1 : `acces.<domaine>`). Réservée (NOMS_RESERVES_AMORCAGE). */
export const ETIQUETTE_ACCES = 'acces';

const DOMAINE = /^(?=.{4,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;
const DATE_ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;
const TEXTE = /^[\p{L}\p{N} ._'’()-]{1,80}$/u;

const instant = (s: string): number | null => (DATE_ISO.test(s) && !Number.isNaN(Date.parse(s)) ? Date.parse(s) : null);
const dernier = (d: string): string => d.slice(d.lastIndexOf('.') + 1);

/** Vrai si `a` est `b` ou un sous-domaine de `b` (ou l'inverse) : les domaines publics doivent être séparés (E-01 §1). */
export const domainesImbriques = (a: string, b: string): boolean =>
  a === b || a.endsWith(`.${b}`) || b.endsWith(`.${a}`);

export class ConfigurationDomainesInvalide extends Error {}

/**
 * Lit la configuration signée des domaines publics (octets exacts signés par le MOA). Refus en bloc au moindre écart :
 * clé inconnue, domaine mal formé, domaine sous une extension souveraine déclarée (un domaine public n'appartient jamais
 * à l'écosystème, INV-02), domaines imbriqués ou en double, date mal formée.
 */
export function lireConfigurationDomaines(
  contenu: Buffer | string,
  extensionsDeclarees: ReadonlySet<string>,
): ConfigurationDomaines {
  let doc: unknown;
  try {
    doc = JSON.parse(typeof contenu === 'string' ? contenu : contenu.toString('utf8'));
  } catch {
    throw new ConfigurationDomainesInvalide('JSON illisible');
  }
  const d = doc as { version?: unknown; serie?: unknown; domaines?: unknown } | null;
  if (
    d === null ||
    typeof d !== 'object' ||
    d.version !== 1 ||
    Object.keys(d).length !== 3 ||
    typeof d.serie !== 'number' ||
    !Number.isInteger(d.serie) ||
    d.serie < 1 ||
    d.serie > 1_000_000_000 ||
    !Array.isArray(d.domaines) ||
    d.domaines.length === 0 ||
    d.domaines.length > 50
  )
    throw new ConfigurationDomainesInvalide('forme générale invalide (version, serie, domaines)');
  const sortie: DomainePublic[] = [];
  for (const brut of d.domaines as unknown[]) {
    const x = brut as Record<string, unknown> | null;
    const cles = ['role', 'domaine', 'bureau', 'emetteur', 'expireLe', 'certificatExpireLe', 'etat', 'psl'];
    if (x === null || typeof x !== 'object' || !Object.keys(x).every((k) => cles.includes(k)))
      throw new ConfigurationDomainesInvalide('domaine : clé inconnue');
    const { role, domaine, bureau, emetteur, expireLe, certificatExpireLe } = x;
    const etat = x['etat'] ?? 'actif';
    const psl = x['psl'] ?? 'a_deposer';
    if (!ROLES_DOMAINE.includes(role as RoleDomaine)) throw new ConfigurationDomainesInvalide('rôle inconnu');
    if (typeof domaine !== 'string' || !DOMAINE.test(domaine))
      throw new ConfigurationDomainesInvalide('domaine mal formé');
    if (extensionsDeclarees.has(dernier(domaine)))
      throw new ConfigurationDomainesInvalide(
        `${domaine} : un domaine public ne peut pas porter une extension souveraine`,
      );
    if (typeof bureau !== 'string' || !TEXTE.test(bureau)) throw new ConfigurationDomainesInvalide('bureau invalide');
    if (typeof emetteur !== 'string' || !TEXTE.test(emetteur))
      throw new ConfigurationDomainesInvalide('émetteur invalide');
    if (typeof expireLe !== 'string' || instant(expireLe) === null)
      throw new ConfigurationDomainesInvalide('expireLe invalide');
    if (typeof certificatExpireLe !== 'string' || instant(certificatExpireLe) === null)
      throw new ConfigurationDomainesInvalide('certificatExpireLe invalide');
    if (etat !== 'actif' && etat !== 'perdu') throw new ConfigurationDomainesInvalide('état invalide');
    if (psl !== 'a_deposer' && psl !== 'deposee' && psl !== 'inscrite')
      throw new ConfigurationDomainesInvalide('psl invalide');
    sortie.push({
      role: role as RoleDomaine,
      domaine,
      bureau,
      emetteur,
      expireLe,
      certificatExpireLe,
      etat,
      psl,
    });
  }
  for (let i = 0; i < sortie.length; i++)
    for (let j = i + 1; j < sortie.length; j++)
      if (domainesImbriques(sortie[i]?.domaine ?? '', sortie[j]?.domaine ?? ''))
        throw new ConfigurationDomainesInvalide(
          `${sortie[i]?.domaine ?? ''} et ${sortie[j]?.domaine ?? ''} : domaines imbriqués ou en double (E-01 §1 : domaines séparés)`,
        );
  return { version: 1, serie: d.serie, domaines: sortie };
}

export type EcartAmorcage =
  | 'AMORCAGE_MOINS_DE_DEUX'
  | 'BUREAU_UNIQUE'
  | 'EXTENSION_UNIQUE'
  | 'EMETTEUR_UNIQUE'
  | 'DOMAINE_EXPIRATION_PROCHE'
  | 'CERTIFICAT_EXPIRATION_PROCHE'
  | 'CONTENUS_ABSENT'
  | 'CONTENUS_SANS_SECOURS_DISTINCT';

/**
 * AUT-16 : au moins deux domaines d'amorçage publics, chez deux bureaux et sous deux extensions différentes, alerte à
 * 90 jours ; PKI-11 : deux émetteurs publics distincts, alerte du certificat à 30 jours ; E-01 §1 : un domaine de
 * contenus de secours tenu chez un second bureau. Un domaine PERDU ne compte pas. Les écarts n'empêchent pas de servir
 * (un pilote démarre avec un seul domaine) : ils sont signalés et mesurés.
 */
export function evaluerAmorcage(c: ConfigurationDomaines, maintenant: Date): readonly EcartAmorcage[] {
  const ecarts: EcartAmorcage[] = [];
  const actifs = c.domaines.filter((d) => d.etat === 'actif');
  const amorcage = actifs.filter((d) => d.role === 'amorcage');
  if (amorcage.length < 2) ecarts.push('AMORCAGE_MOINS_DE_DEUX');
  if (new Set(amorcage.map((d) => d.bureau)).size < 2) ecarts.push('BUREAU_UNIQUE');
  if (new Set(amorcage.map((d) => dernier(d.domaine))).size < 2) ecarts.push('EXTENSION_UNIQUE');
  if (new Set(amorcage.map((d) => d.emetteur)).size < 2) ecarts.push('EMETTEUR_UNIQUE');
  const t = maintenant.getTime();
  if (actifs.some((d) => (instant(d.expireLe) ?? 0) - t < JOURS_ALERTE_DOMAINE * 86_400_000))
    ecarts.push('DOMAINE_EXPIRATION_PROCHE');
  if (actifs.some((d) => (instant(d.certificatExpireLe) ?? 0) - t < JOURS_ALERTE_CERTIFICAT * 86_400_000))
    ecarts.push('CERTIFICAT_EXPIRATION_PROCHE');
  const contenus = actifs.filter((d) => d.role === 'contenus');
  if (contenus.length === 0) ecarts.push('CONTENUS_ABSENT');
  const secours = actifs.filter((d) => d.role === 'contenus_secours');
  if (secours.length === 0 || secours.every((s) => contenus.some((p) => p.bureau === s.bureau)))
    ecarts.push('CONTENUS_SANS_SECOURS_DISTINCT');
  return ecarts;
}

/** Domaines servis pour un rôle donné : seuls les actifs (un domaine perdu ne sert plus, sans effet sur les autres). */
export const domainesActifs = (c: ConfigurationDomaines, ...roles: RoleDomaine[]): readonly DomainePublic[] =>
  c.domaines.filter((d) => d.etat === 'actif' && roles.includes(d.role));

// ---------------------------------------------------------------------------------------------------------------
// Origines N0 : une origine par nom (E-01), jamais par chemin.
// ---------------------------------------------------------------------------------------------------------------
/**
 * Hôte N0 d'un nom : `<forme aplatie>.c.<domaine-contenus>` (E-01 §2). `null` si le nom est inconnu de la grammaire.
 * Le même nom donne le même hôte à la génération donnée ; une autre génération donne une autre origine (E-15).
 */
export function hoteOrigineN0(
  nomComplet: string,
  generation: number,
  domaineContenus: string,
  extensionsDeclarees: ReadonlySet<string>,
): string | null {
  const n = analyserNomAcces(nomComplet, extensionsDeclarees);
  if (!estNomAcces(n)) return null;
  const etiquette = origineN0(n.etiquettes, n.extension, Math.max(1, generation));
  return etiquette === null ? null : `${etiquette}.${ETIQUETTE_ORIGINES}.${domaineContenus}`;
}

/** Hôte de la sonde de joignabilité d'un domaine de contenus. */
export const hoteSonde = (domaineContenus: string): string =>
  `${ETIQUETTE_SONDE}.${ETIQUETTE_ORIGINES}.${domaineContenus}`;

/** Hôte d'amorçage d'un domaine : `acces.<domaine>` (TDR §14.1). */
export const hoteAcces = (domaineAmorcage: string): string => `${ETIQUETTE_ACCES}.${domaineAmorcage}`;

/**
 * E-01 §1, D2 : un nom d'extension alignée n'est servi que sous le domaine de contenus des extensions alignées ; un
 * autre nom, jamais sous celui-ci. Rend le rôle du domaine qui sert ce nom.
 */
export function rolesContenusPour(extension: string, extensionsAlignees: ReadonlySet<string>): readonly RoleDomaine[] {
  return extensionsAlignees.has(extension) ? ['contenus_alignees'] : ['contenus', 'contenus_secours'];
}

/**
 * Suffixes à inscrire sur la Public Suffix List (E-01 §3) : `c.<domaine>` de chaque domaine de contenus. Disposition :
 * la demande est déposée par le MOA (docs/demarches/psl.md), délai externe.
 */
export function suffixesPsl(c: ConfigurationDomaines): readonly string[] {
  return c.domaines
    .filter((d) => d.role === 'contenus' || d.role === 'contenus_secours' || d.role === 'contenus_alignees')
    .map((d) => `${ETIQUETTE_ORIGINES}.${d.domaine}`)
    .sort();
}

// ---------------------------------------------------------------------------------------------------------------
// Fichier d'amorçage de repli : empreinte vérifiable (CLI-03).
// ---------------------------------------------------------------------------------------------------------------
export const empreinteSha256 = (octets: Buffer | Uint8Array | string): string =>
  createHash('sha256').update(octets).digest('hex');

/** Empreinte en groupes de 4 caractères, pour la lecture à voix haute ou sur papier. */
export const empreinteLisible = (hex: string): string => hex.replace(/(.{4})(?=.)/g, '$1 ');

const normaliserEmpreinte = (s: string): string => s.toLowerCase().replace(/[\s:-]/g, '');

/** Vrai si l'empreinte SHA-256 des octets reçus est celle annoncée (comparaison à temps constant). */
export function verifierEmpreinte(octets: Buffer | Uint8Array | string, attendue: string): boolean {
  const a = Buffer.from(empreinteSha256(octets), 'hex');
  const n = normaliserEmpreinte(attendue);
  if (!/^[0-9a-f]{64}$/.test(n)) return false;
  return timingSafeEqual(a, Buffer.from(n, 'hex'));
}
