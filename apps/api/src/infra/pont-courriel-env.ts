import { readFileSync } from 'node:fs';
import { createPrivateKey, type KeyObject } from 'node:crypto';
import { ErreurPont } from '../domaine/pont-courriel-message.js';
import type { ConfigurationPont } from '../domaine/pont-courriel.js';

type Env = Readonly<Record<string, string | undefined>>;

/**
 * D33, E-36 — configuration du pont de courriel, lue de l'ENVIRONNEMENT. Aucune valeur par défaut pour les trois
 * éléments que seul le MOA fournit :
 *  - SOUVERAIN_PONT_DOMAINE_RELAIS  domaine des alias externes ;
 *  - SOUVERAIN_PONT_MACHINE_RELAIS  `hôte:port` de la machine du relais (machine du MOA, INV-01) ;
 *  - SOUVERAIN_PONT_RELAIS_MEDIA    relais média (TURN/SFU) ;
 * et, pour signer et sortir :
 *  - SOUVERAIN_PONT_DKIM_SELECTEUR  sélecteur DKIM ;
 *  - SOUVERAIN_PONT_DKIM_CLE        CHEMIN d'un fichier fourni à l'exécution (secret, jamais dans le dépôt) ;
 *  - SOUVERAIN_PONT_PROXY           `hôte:port` du proxy de sortie (SVC-11), port attribué à l'application du pont.
 * Facultatives : SOUVERAIN_PONT_DMARC_POLITIQUE (none, quarantine, reject), SOUVERAIN_PONT_DMARC_RAPPORTS (adresse),
 * SOUVERAIN_PONT_RELAIS_TLS (starttls par défaut, ou implicite), SOUVERAIN_PONT_RELAIS_CA (fichier PEM),
 * SOUVERAIN_PONT_RELAIS_IDENTIFIANTS (fichier secret `utilisateur:secret`).
 * Variable absente : élément absent ; le pont reste fermé (`elementsManquants`). Rien n'est jamais déduit ni inventé.
 */
export function pontDeLEnvironnement(env: Env): ConfigurationPont {
  const v = (n: string): string | undefined => {
    const x = env[n]?.trim();
    return x === undefined || x === '' ? undefined : x;
  };
  const pol = v('SOUVERAIN_PONT_DMARC_POLITIQUE');
  if (pol !== undefined && pol !== 'none' && pol !== 'quarantine' && pol !== 'reject')
    throw new Error('SOUVERAIN_PONT_DMARC_POLITIQUE : none, quarantine ou reject');
  const c: Record<string, string> = {};
  const poser = (cle: keyof ConfigurationPont, nom: string): void => {
    const x = v(nom);
    if (x !== undefined) c[cle] = x;
  };
  poser('domaineRelais', 'SOUVERAIN_PONT_DOMAINE_RELAIS');
  poser('machineRelais', 'SOUVERAIN_PONT_MACHINE_RELAIS');
  poser('relaisMedia', 'SOUVERAIN_PONT_RELAIS_MEDIA');
  poser('dkimSelecteur', 'SOUVERAIN_PONT_DKIM_SELECTEUR');
  poser('dkimCle', 'SOUVERAIN_PONT_DKIM_CLE');
  poser('proxy', 'SOUVERAIN_PONT_PROXY');
  poser('dmarcRapports', 'SOUVERAIN_PONT_DMARC_RAPPORTS');
  return { ...c, ...(pol !== undefined ? { dmarcPolitique: pol } : {}) } as ConfigurationPont;
}

/** Réglages de transport du relais SMTP (facultatifs, jamais de secret dans la valeur de l'environnement). */
export function transportDeLEnvironnement(env: Env): {
  tls: 'starttls' | 'implicite';
  ca?: string;
  identifiants?: { utilisateur: string; secret: string };
} {
  const tls = env['SOUVERAIN_PONT_RELAIS_TLS'] ?? 'starttls';
  if (tls !== 'starttls' && tls !== 'implicite') throw new Error('SOUVERAIN_PONT_RELAIS_TLS : starttls ou implicite');
  const ca = env['SOUVERAIN_PONT_RELAIS_CA'];
  const fid = env['SOUVERAIN_PONT_RELAIS_IDENTIFIANTS'];
  let identifiants: { utilisateur: string; secret: string } | undefined;
  if (fid !== undefined && fid !== '') {
    const t = readFileSync(fid, 'utf8').trim();
    const i = t.indexOf(':');
    if (i < 1) throw new Error('SOUVERAIN_PONT_RELAIS_IDENTIFIANTS : fichier « utilisateur:secret » attendu');
    identifiants = { utilisateur: t.slice(0, i), secret: t.slice(i + 1) };
  }
  return {
    tls,
    ...(ca !== undefined && ca !== '' ? { ca: readFileSync(ca, 'utf8') } : {}),
    ...(identifiants !== undefined ? { identifiants } : {}),
  };
}

/** Lit la clé privée DKIM à l'adresse de la RÉFÉRENCE ; illisible ou invalide : ErreurPont (le pont ne signe pas). */
export function lireCleDkim(chemin: string): KeyObject {
  try {
    return createPrivateKey(readFileSync(chemin));
  } catch {
    throw new ErreurPont('CLE_DKIM_INVALIDE', 'clé DKIM illisible à la référence fournie');
  }
}
