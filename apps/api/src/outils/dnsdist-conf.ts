import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { configurationDnsdist, type Frontal } from '../domaine/dns-frontal.js';

/**
 * Installation du frontal DNS (infra/installation, rôle dns) : écrit sur la sortie standard la configuration dnsdist
 * CALCULÉE par `configurationDnsdist` (jamais écrite à la main) depuis un JSON lu sur l'entrée standard :
 * { zonesSouveraines, zoneAmorcage, reseauxLocaux, secondaires, certificat, cle, debitParSource, ipv6? }.
 * Aucun secret : le certificat et la clé sont des CHEMINS. Une valeur invalide est refusée par la fonction pure.
 */
export function configurationDepuisJson(texte: string): string {
  const v: unknown = JSON.parse(texte);
  if (typeof v !== 'object' || v === null || Array.isArray(v)) throw new Error('un objet JSON est attendu');
  const o = v as Record<string, unknown>;
  const liste = (k: string): string[] => {
    const x = o[k];
    if (!Array.isArray(x) || !x.every((e): e is string => typeof e === 'string'))
      throw new Error(`${k} : liste de textes attendue`);
    return x;
  };
  const texteDe = (k: string): string => {
    const x = o[k];
    if (typeof x !== 'string') throw new Error(`${k} : texte attendu`);
    return x;
  };
  const debit = o['debitParSource'];
  if (typeof debit !== 'number') throw new Error('debitParSource : nombre attendu');
  const frontal: Frontal = {
    zonesSouveraines: liste('zonesSouveraines'),
    zoneAmorcage: texteDe('zoneAmorcage'),
    reseauxLocaux: liste('reseauxLocaux'),
    secondaires: liste('secondaires'),
    certificat: texteDe('certificat'),
    cle: texteDe('cle'),
    debitParSource: debit,
    ...(typeof o['ipv6'] === 'boolean' ? { ipv6: o['ipv6'] } : {}),
  };
  return configurationDnsdist(frontal);
}

if (process.argv[1] !== undefined && fileURLToPath(import.meta.url) === process.argv[1]) {
  try {
    process.stdout.write(configurationDepuisJson(readFileSync(0, 'utf8')));
  } catch (e) {
    process.stderr.write(`dnsdist-conf : ${e instanceof Error ? e.message : String(e)}\n`);
    process.exit(1);
  }
}
