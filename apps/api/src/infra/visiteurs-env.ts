import { readFileSync } from 'node:fs';
import type { ConfigVisiteurs } from '../domaine/oidc-visiteurs.js';
import { AdminKeycloakHttp, secretDeFichier } from './admin-keycloak.js';

type Env = Readonly<Record<string, string | undefined>>;

/**
 * T5-02 (SVC-02, SVC-03) : identité des visiteurs, lue de l'ENVIRONNEMENT. Aucune valeur inventée :
 *  - aucune variable `SOUVERAIN_VISITEURS_*` : console « mon compte souverain » inactive (404) ;
 *  - SOUVERAIN_VISITEURS_EMETTEUR posée : EMETTEUR et ORIGINE sont obligatoires (https en production), sinon refus de démarrer.
 *
 *  - SOUVERAIN_VISITEURS_EMETTEUR : émetteur public https://id.<domaine>/realms/visiteurs (E-03, E-31) ;
 *  - SOUVERAIN_VISITEURS_ORIGINE : origine web de la console (https://compte.<domaine>) ; l'adresse de retour en découle ;
 *  - SOUVERAIN_VISITEURS_CLIENT : client public de la console (défaut « souverain-compte », realms/visiteurs.json) ;
 *  - SOUVERAIN_VISITEURS_CLES, SOUVERAIN_VISITEURS_JETON : adresses internes des clés et du point d'échange (facultatives) ;
 *  - SOUVERAIN_VISITEURS_ADMIN_URL, _ADMIN_CLIENT, _ADMIN_SECRET_FICHIER : administration de Keycloak (clients des
 *    applications, export, suppression) ; les trois ensemble ou aucune ; le secret est un fichier monté ;
 *  - SOUVERAIN_VISITEURS_INACTIVITE_S, _DUREE_MAX_S, _REAUTH_S : durées (valeurs par défaut : décision du MOA en attente).
 */
const entier = (env: Env, nom: string, min: number, max: number): number | undefined => {
  const v = env[nom];
  if (v === undefined || v === '') return undefined;
  const n = /^\d{1,6}$/.test(v) ? Number(v) : NaN;
  if (!(n >= min && n <= max)) throw new Error(`${nom} : entier entre ${String(min)} et ${String(max)} attendu`);
  return n;
};

export function visiteursDeLEnvironnement(env: Env, profil: 'dev' | 'prod'): ConfigVisiteurs | undefined {
  const issuer = env['SOUVERAIN_VISITEURS_EMETTEUR'];
  const autres = Object.keys(env).filter((k) => k.startsWith('SOUVERAIN_VISITEURS_') && (env[k] ?? '') !== '');
  if (issuer === undefined || issuer === '') {
    if (autres.length > 0) throw new Error('SOUVERAIN_VISITEURS_* posées sans SOUVERAIN_VISITEURS_EMETTEUR');
    return undefined;
  }
  const origine = env['SOUVERAIN_VISITEURS_ORIGINE'];
  if (origine === undefined || origine === '')
    throw new Error('variable d’environnement requise : SOUVERAIN_VISITEURS_ORIGINE');
  if (!/^https?:\/\/[^/\s]+\/realms\/visiteurs$/.test(issuer)) throw new Error('SOUVERAIN_VISITEURS_EMETTEUR invalide');
  if (!/^https?:\/\/[^/\s]+$/.test(origine))
    throw new Error('SOUVERAIN_VISITEURS_ORIGINE invalide (origine sans chemin)');
  if (profil === 'prod' && (!issuer.startsWith('https://') || !origine.startsWith('https://')))
    throw new Error('profil prod : https exigé pour l’émetteur et l’origine des visiteurs');
  const admin = env['SOUVERAIN_VISITEURS_ADMIN_URL'];
  const adminClient = env['SOUVERAIN_VISITEURS_ADMIN_CLIENT'];
  const adminSecret = env['SOUVERAIN_VISITEURS_ADMIN_SECRET_FICHIER'];
  const nAdmin = [admin, adminClient, adminSecret].filter((v) => v !== undefined && v !== '').length;
  if (nAdmin !== 0 && nAdmin !== 3)
    throw new Error('SOUVERAIN_VISITEURS_ADMIN_URL, _ADMIN_CLIENT et _ADMIN_SECRET_FICHIER vont ensemble');
  if (adminSecret !== undefined && adminSecret !== '') readFileSync(adminSecret, 'utf8'); // illisible : démarrage refusé
  const cles = env['SOUVERAIN_VISITEURS_CLES'];
  const jeton = env['SOUVERAIN_VISITEURS_JETON'];
  const inactiviteS = entier(env, 'SOUVERAIN_VISITEURS_INACTIVITE_S', 60, 86_400);
  const dureeMaxS = entier(env, 'SOUVERAIN_VISITEURS_DUREE_MAX_S', 300, 43_200);
  const reauthS = entier(env, 'SOUVERAIN_VISITEURS_REAUTH_S', 30, 3_600);
  return {
    issuer,
    client: env['SOUVERAIN_VISITEURS_CLIENT'] || 'souverain-compte',
    redirection: `${origine}/api/v1/compte-souverain/retour`,
    origine,
    ...(cles !== undefined && cles !== '' ? { clesUrl: cles } : {}),
    ...(jeton !== undefined && jeton !== '' ? { jetonUrl: jeton } : {}),
    ...(nAdmin === 3 && admin !== undefined && adminClient !== undefined && adminSecret !== undefined
      ? {
          admin: new AdminKeycloakHttp({
            base: admin,
            realm: 'visiteurs',
            client: adminClient,
            secret: secretDeFichier(adminSecret),
          }),
        }
      : {}),
    ...(inactiviteS !== undefined ? { inactiviteS } : {}),
    ...(dureeMaxS !== undefined ? { dureeMaxS } : {}),
    ...(reauthS !== undefined ? { reauthS } : {}),
  };
}
