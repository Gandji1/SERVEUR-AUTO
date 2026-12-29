import { pathToFileURL } from 'node:url';
import type pg from 'pg';
import { creerPool } from '../donnees/base.js';
import {
  enregistrementsDns,
  rendreZone,
  signerDkim,
  type EnregistrementDns,
} from '../domaine/pont-courriel-message.js';
import {
  elementsManquants,
  hotePort,
  traiterFile,
  type BilanFile,
  type ContextePont,
  type PorteRelais,
} from '../domaine/pont-courriel.js';
import { lireCleDkim, pontDeLEnvironnement, transportDeLEnvironnement } from '../infra/pont-courriel-env.js';
import { demarrerRecepteur, entrantDeLEnvironnement, livraisonLmtp } from '../infra/pont-courriel-entrant.js';
import { relaisSmtp } from '../infra/pont-courriel-smtp.js';

type Env = Readonly<Record<string, string | undefined>>;

/**
 * D33, E-36 — service du pont de courriel (service DÉDIÉ : sa panne n'a aucun effet sur le courriel, le chat et les
 * appels internes). Deux commandes :
 *   dns     imprime les enregistrements MX, SPF, DKIM et DMARC générés à partir de la configuration et de la clé DKIM
 *           (partie publique seule) ; refuse (code 2) si la configuration est incomplète. Ne publie rien.
 *   servir  boucle : un tour toutes les `SOUVERAIN_PONT_INTERVALLE_S` secondes (1 à 3600) ; un tour en échec est
 *           journalisé et repris. Fermé (configuration vide, service inactif, arrêt) : rien n'est envoyé.
 *   recevoir  récepteur SMTP ENTRANT (infra/pont-courriel-entrant.ts) : écoute, contrôle SPF/DKIM, routage vers la boîte
 *           interne par LMTP. Refuse de démarrer (code 2) si une variable obligatoire manque. Fermé (pont fermé) : 421.
 * Variables : celles de infra/pont-courriel-env.ts, SOUVERAIN_PONT_ENTRANT_* pour `recevoir`, plus SOUVERAIN_PG_APP (secret) et SOUVERAIN_PONT_INTERVALLE_S.
 * La sortie ne contient jamais la clé, une adresse interne ni le corps d'un message.
 */

/** Enregistrements DNS générés ; lève si la configuration est incomplète (aucun enregistrement partiel). */
export function produireDns(env: Env): { enregistrements: EnregistrementDns[]; zone: string } {
  const c = pontDeLEnvironnement(env);
  const manque = elementsManquants(c);
  if (manque.length > 0) throw new Error(`configuration du pont incomplète : ${manque.join(', ')}`);
  const cle = lireCleDkim(c.dkimCle as string);
  const enregistrements = enregistrementsDns(
    {
      domaineRelais: c.domaineRelais as string,
      hoteRelais: (hotePort(c.machineRelais) as { hote: string }).hote,
      selecteurDkim: c.dkimSelecteur as string,
      ...(c.dmarcPolitique !== undefined ? { politiqueDmarc: c.dmarcPolitique } : {}),
      ...(c.dmarcRapports !== undefined ? { rapportsDmarc: c.dmarcRapports } : {}),
    },
    cle,
  );
  return { enregistrements, zone: rendreZone(enregistrements) };
}

/** Un tour : la clé DKIM est relue à chaque tour (rotation, absence = fermé) ; le relais passe par le proxy de sortie. */
export async function tourPont(
  pool: pg.Pool,
  env: Env,
  fabriqueRelais: (c: ContextePont['config']) => PorteRelais = (c) => {
    const machine = hotePort(c.machineRelais) as { hote: string; port: number };
    const proxy = hotePort(c.proxy, true) as { hote: string; port: number };
    return relaisSmtp({ ...machine, proxy, nomLocal: c.domaineRelais as string, ...transportDeLEnvironnement(env) });
  },
): Promise<BilanFile> {
  const config = pontDeLEnvironnement(env);
  const r = await pool.query<{ region: string }>('SELECT region_locale() AS region');
  const ctx: ContextePont = { region: r.rows[0]?.region ?? '', config };
  // Configuration vide : fermé, sans même construire le relais ni toucher à la file.
  if (elementsManquants(config).length > 0)
    return { envoyes: 0, reportes: 0, echecs: 0, retenus: 0, ferme: 'CONFIG_ABSENTE' };
  return traiterFile(pool, ctx, {
    relais: fabriqueRelais(config),
    signer: (m) =>
      signerDkim(m, {
        domaine: config.domaineRelais as string,
        selecteur: config.dkimSelecteur as string,
        cle: lireCleDkim(config.dkimCle as string),
        maintenant: new Date(),
      }),
  });
}

async function principal(): Promise<void> {
  const env = process.env;
  const commande = process.argv[2];
  if (commande === 'dns') {
    try {
      process.stdout.write(`${produireDns(env).zone}\n`);
    } catch (e) {
      process.stderr.write(`${e instanceof Error ? e.message : 'échec'}\n`);
      process.exitCode = 2;
    }
    return;
  }
  if (commande === 'recevoir') {
    const url = env['SOUVERAIN_PG_APP'];
    if (url === undefined || url === '') throw new Error('SOUVERAIN_PG_APP est obligatoire');
    let r: ReturnType<typeof entrantDeLEnvironnement>;
    try {
      r = entrantDeLEnvironnement(env);
    } catch (e) {
      process.stderr.write(`${e instanceof Error ? e.message : 'échec'}\n`);
      process.exitCode = 2;
      return;
    }
    const pool = creerPool(url);
    const region = (await pool.query<{ region: string }>('SELECT region_locale() AS region')).rows[0]?.region ?? '';
    const recepteur = await demarrerRecepteur(
      {
        pool,
        contexte: () => ({ region, config: pontDeLEnvironnement(env) }),
        livraison: livraisonLmtp(r.livraison),
        ...(r.tls !== undefined ? { tls: r.tls } : {}),
        politique: r.politique,
        surErreur: (e) => {
          process.stderr.write(
            `${JSON.stringify({ niveau: 'alerte', message: 'récepteur du pont de courriel', erreur: e instanceof Error ? e.name : 'inconnue' })}\n`,
          );
        },
      },
      r.ecoute,
    );
    process.stdout.write(
      `${JSON.stringify({ niveau: 'info', message: 'récepteur du pont de courriel à l’écoute', port: recepteur.port, starttls: r.tls !== undefined, authenticite: r.politique })}\n`,
    );
    const arret = (): void => {
      void recepteur.fermer().then(() => pool.end().then(() => process.exit(0)));
    };
    process.once('SIGTERM', arret);
    process.once('SIGINT', arret);
    await new Promise(() => undefined);
    return;
  }
  if (commande !== 'servir') {
    process.stderr.write('usage : pont-courriel dns | servir | recevoir\n');
    process.exitCode = 64;
    return;
  }
  const url = env['SOUVERAIN_PG_APP'];
  const intervalle = Number(env['SOUVERAIN_PONT_INTERVALLE_S']);
  if (url === undefined || url === '') throw new Error('SOUVERAIN_PG_APP est obligatoire');
  if (!Number.isInteger(intervalle) || intervalle < 1 || intervalle > 3600)
    throw new Error('SOUVERAIN_PONT_INTERVALLE_S : entier de 1 à 3600');
  const pool = creerPool(url);
  for (;;) {
    try {
      const b = await tourPont(pool, env);
      process.stdout.write(`${JSON.stringify({ niveau: 'info', message: 'tour du pont de courriel', ...b })}\n`);
    } catch (e) {
      process.stderr.write(
        `${JSON.stringify({ niveau: 'alerte', message: 'tour du pont de courriel en échec', erreur: e instanceof Error ? e.name : 'inconnue' })}\n`,
      );
    }
    await new Promise((ok) => setTimeout(ok, intervalle * 1000));
  }
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) await principal();
