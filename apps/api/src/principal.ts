/**
 * Point d'entrée du plan de contrôle. Configuration par variables d'environnement uniquement (aucun secret dans
 * le dépôt) :
 *   SOUVERAIN_PROFIL        dev | prod (prod par défaut : échec fermé si le profil n'est pas déclaré)
 *   SOUVERAIN_PG_MIGRATION  URL du propriétaire des tables (migrations)
 *   SOUVERAIN_PG_APP        URL du rôle applicatif souverain_app
 *   SOUVERAIN_VALKEY        URL Valkey (obligatoire en prod)
 *   SOUVERAIN_CLE_CURSEURS, SOUVERAIN_CLE_CROCHETS  clés en base64 (≥ 32 octets) ; en dev, tirées au démarrage
 *   SOUVERAIN_PLAGES_INTERNES  plages CIDR du MOA, séparées par des virgules (obligatoire en prod)
 *   SOUVERAIN_PROXY_SORTIE     hote:port du proxy de sortie (obligatoire en prod)
 *   SOUVERAIN_ECOUTE           adresse:port d'écoute (127.0.0.1:8080 par défaut)
 *   SOUVERAIN_APERCU_DEMO      « oui » : sème une organisation de démonstration (dev seulement)
 */
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { Redis } from 'iovalkey';
import { creerJeton, PORTEES } from './domaine/jetons-api.js';
import { creerOrganisation } from './domaine/organisations.js';
import { creerPool, transaction } from './donnees/base.js';
import { enregistrerEvenement } from './donnees/evenements.js';
import { recontrolerExtensions } from './domaine/extensions.js';
import { sceller } from './donnees/audit.js';
import { purgerIdempotence } from './donnees/idempotence.js';
import { migrer } from './donnees/migrations.js';
import { creerServeur, type ConfigApi, type Profil } from './http/serveur.js';
import { politiqueSortie } from './http/sortie.js';

type Env = Readonly<Record<string, string | undefined>>;

const exiger = (env: Env, nom: string): string => {
  const v = env[nom];
  if (v === undefined || v === '') throw new Error(`variable d'environnement requise : ${nom}`);
  return v;
};

function cle(env: Env, nom: string, profil: Profil): Buffer {
  const v = env[nom];
  if (v === undefined || v === '') {
    if (profil === 'prod') throw new Error(`variable d'environnement requise : ${nom}`);
    return randomBytes(32);
  }
  const b = Buffer.from(v, 'base64');
  if (b.length < 32) throw new Error(`${nom} : 32 octets au moins`);
  return b;
}

/**
 * Confort de développement (docs/securite/verrouillage.md) : organisation, utilisateur propriétaire et jeton de
 * démonstration. Refusé hors du profil dev ; le jeton est affiché une seule fois sur la console.
 */
export async function semerDemonstration(
  profil: Profil,
  urlApp: string,
): Promise<{ organisationId: string; jeton: string }> {
  if (profil !== 'dev') throw new Error('données de démonstration refusées hors du profil dev');
  const pool = creerPool(urlApp, { max: 2 });
  try {
    return await transaction(pool, async (c) => {
      const x = { auteur: 'apercu:demonstration', correlation: randomBytes(16).toString('hex') };
      const ident = `demo-${randomBytes(3).toString('hex')}`;
      const organisationId = await creerOrganisation(c, x, ident, 'Organisation de démonstration');
      const u = await c.query<{ id: string }>(
        "INSERT INTO utilisateurs (sujet_oidc, realm) VALUES ($1, 'locataires') RETURNING id",
        [`apercu-${ident}`],
      );
      const utilisateurId = u.rows[0]?.id ?? '';
      await enregistrerEvenement(c, {
        agregatType: 'utilisateur',
        agregatId: utilisateurId,
        version: 1,
        type: 'utilisateur.cree',
        donnees: {},
        correlation: x.correlation,
      });
      await c.query(
        "INSERT INTO appartenances (utilisateur_id, organisation_id, role) VALUES ($1, $2, 'proprietaire')",
        [utilisateurId, organisationId],
      );
      const { jeton } = await creerJeton(c, x, {
        organisationId,
        creePar: utilisateurId,
        nom: 'apercu local',
        portees: PORTEES,
        dureeJours: 1,
      });
      return { organisationId, jeton };
    });
  } finally {
    await pool.end();
  }
}

export async function demarrer(env: Env): Promise<{ fermer: () => Promise<void>; adresse: string }> {
  const brut = env['SOUVERAIN_PROFIL'] ?? 'prod';
  if (brut !== 'dev' && brut !== 'prod') throw new Error('SOUVERAIN_PROFIL : dev ou prod');
  const profil: Profil = brut;
  const proprietaire = creerPool(exiger(env, 'SOUVERAIN_PG_MIGRATION'), { max: 1 });
  try {
    await migrer(proprietaire, fileURLToPath(new URL('../migrations', import.meta.url)));
  } finally {
    await proprietaire.end();
  }
  const urlApp = exiger(env, 'SOUVERAIN_PG_APP');
  const pool = creerPool(urlApp, {
    journal: (e) => {
      process.stderr.write(`base : ${e.name}\n`);
    },
  });
  const urlValkey = env['SOUVERAIN_VALKEY'];
  const valkey = urlValkey === undefined ? undefined : new Redis(urlValkey, { maxRetriesPerRequest: 1 });
  const abonne = urlValkey === undefined ? undefined : new Redis(urlValkey);
  const proxy = env['SOUVERAIN_PROXY_SORTIE'];
  const [hoteProxy, portProxy] = proxy?.split(':') ?? [];
  const config: ConfigApi = {
    profil,
    pool,
    ...(valkey !== undefined && abonne !== undefined ? { valkey, abonneValkey: abonne } : {}),
    curseurs: { courante: { id: 'k1', cle: cle(env, 'SOUVERAIN_CLE_CURSEURS', profil) } },
    crochets: {
      cleMaitresse: cle(env, 'SOUVERAIN_CLE_CROCHETS', profil),
      journal: pool,
      politique: politiqueSortie(
        (env['SOUVERAIN_PLAGES_INTERNES'] ?? '').split(',').filter((p) => p !== ''),
        hoteProxy !== undefined && portProxy !== undefined
          ? { proxy: { hote: hoteProxy, port: Number(portProxy) } }
          : {},
      ),
    },
    journal: (niveau, message, champs) => {
      process.stderr.write(`${JSON.stringify({ niveau, message, ...champs })}\n`);
    },
  };
  const serveur = await creerServeur(config);
  const [hote = '127.0.0.1', port = '8080'] = (env['SOUVERAIN_ECOUTE'] ?? '127.0.0.1:8080').split(':');
  await serveur.app.listen(Number(port), hote);
  if (env['SOUVERAIN_APERCU_DEMO'] === 'oui') {
    const d = await semerDemonstration(profil, urlApp);
    process.stdout.write(
      `\nDémonstration : organisation ${d.organisationId}\nJeton d'API (montré une seule fois, valable 24 h) :\n${d.jeton}\n\n`,
    );
  }
  // E-22 : purge horaire des réponses d'idempotence de plus de 24 h (l'expiration est aussi appliquée à la lecture).
  const purge = setInterval(() => {
    void purgerIdempotence(pool).catch((e: unknown) => {
      config.journal?.('alerte', 'purge d’idempotence en échec', { nom: e instanceof Error ? e.name : '' });
    });
  }, 3_600_000);
  purge.unref();
  // ADM-06 : scellement du journal d'audit toutes les 5 s (scelleur unique, verrou consultatif en base).
  const scellement = setInterval(() => {
    void sceller(pool).catch((e: unknown) => {
      config.journal?.('alerte', 'scellement du journal d’audit en échec', { nom: e instanceof Error ? e.name : '' });
    });
  }, 5000);
  scellement.unref();
  // INV-02 : recontrôle quotidien des extensions existantes contre l'instantané de la racine publique.
  const recontrole = setInterval(() => {
    void recontrolerExtensions(pool, undefined, (nom) => {
      config.journal?.('alerte', 'extension en collision avec la racine publique', { extension: nom });
    }).catch(() => undefined);
  }, 86_400_000);
  recontrole.unref();
  return {
    adresse: `http://${hote}:${port}`,
    fermer: async () => {
      clearInterval(purge);
      clearInterval(scellement);
      clearInterval(recontrole);
      await serveur.fermer();
      valkey?.disconnect();
      abonne?.disconnect();
      await pool.end();
    },
  };
}

if (process.argv[1] !== undefined && fileURLToPath(import.meta.url) === process.argv[1]) {
  demarrer(process.env).then(
    (s) => {
      process.stdout.write(`API du plan de contrôle : ${s.adresse}/api/v1\n`);
      const arret = (): void => {
        void s.fermer().then(() => process.exit(0));
      };
      process.on('SIGINT', arret);
      process.on('SIGTERM', arret);
    },
    (e: unknown) => {
      process.stderr.write(`démarrage refusé : ${e instanceof Error ? e.message : String(e)}\n`);
      process.exit(1);
    },
  );
}
