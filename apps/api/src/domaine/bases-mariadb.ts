/**
 * DAT-06 : attribution d'une base MariaDB à une application, avec les MÊMES règles d'isolement que PostgreSQL
 * (DAT-01 et DAT-04, infra/platform/cnpg/attribuer-base.sql) : une base et un compte dédiés, aucun accès à la
 * base d'autrui, limites de connexions, de durée de requête et de taille déclarée. Idempotent (INV-07).
 * Les identifiants sont validés (jamais interpolés tels quels) ; le mot de passe est tiré par l'appelant.
 */
export interface LimitesBase {
  readonly connexions: number;
  readonly dureeRequeteMs: number;
  readonly tailleMo: number;
}

const IDENTIFIANT = /^[a-z][a-z0-9_]{0,47}$/;

/**
 * Préfixe fixe des bases et comptes des applications : une base d'application ne peut jamais porter le nom d'une
 * base de la plateforme (mysql, sys, plateforme…), quelle que soit l'application (DAT-01).
 */
export const PREFIXE_BASE = 'app_';

/** Noms refusés même derrière le préfixe : bases du serveur et de la plateforme. */
const RESERVES = new Set(['mysql', 'sys', 'information_schema', 'performance_schema', 'plateforme', 'test']);

/**
 * Dans un GRANT, `_` et `%` du nom de base sont des jokers : sans échappement, `app_a` couvre aussi `appxa`.
 * Les identifiants validés ne contiennent pas `%`, mais l'échappement est appliqué aux deux par principe.
 */
const echapperJokers = (nom: string): string => nom.replace(/[\\_%]/g, '\\$&');

/** Nom de la base (et du compte) d'une application ; refuse un identifiant invalide ou réservé. */
export function nomBaseMariadb(application: string): string {
  if (!IDENTIFIANT.test(application) || RESERVES.has(application))
    throw new Error(`identifiant d'application refusé : ${application}`);
  return `${PREFIXE_BASE}${application}`;
}

/** Littéral SQL MariaDB : apostrophes et barres obliques inverses échappées. */
const litteral = (v: string): string => `'${v.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`;

export function sqlAttributionMariadb(application: string, motDePasse: string, l: LimitesBase): string {
  const base = nomBaseMariadb(application);
  if (motDePasse.length < 24) throw new Error('mot de passe trop court (24 caractères au moins)');
  for (const [nom, v] of Object.entries(l))
    if (!Number.isInteger(v) || v <= 0) throw new Error(`limite invalide : ${nom}`);
  const compte = `${litteral(base)}@'%'`;
  const secondes = (l.dureeRequeteMs / 1000).toFixed(3);
  return (
    [
      `CREATE DATABASE IF NOT EXISTS \`${base}\``,
      `CREATE USER IF NOT EXISTS ${compte} IDENTIFIED BY ${litteral(motDePasse)}`,
      // DAT-04 : limites appliquées par le serveur, par compte (connexions simultanées, durée d'une requête).
      `ALTER USER ${compte} WITH MAX_USER_CONNECTIONS ${String(l.connexions)} MAX_STATEMENT_TIME ${secondes}`,
      // DAT-01 : droits sur SA base seulement ; aucun droit global, aucun droit d'accorder.
      `REVOKE ALL PRIVILEGES, GRANT OPTION FROM ${compte}`,
      `GRANT ALL PRIVILEGES ON \`${echapperJokers(base)}\`.* TO ${compte}`,
      // DAT-04 : taille DÉCLARÉE et mesurée par la supervision (MariaDB n'a pas de limite dure par base).
      'CREATE DATABASE IF NOT EXISTS plateforme',
      `CREATE TABLE IF NOT EXISTS plateforme.limites_bases (base varchar(64) PRIMARY KEY, limite_mo int NOT NULL,
      limite_connexions int NOT NULL, duree_requete_ms int NOT NULL, declare_le timestamp NOT NULL DEFAULT current_timestamp)`,
      `INSERT INTO plateforme.limites_bases (base, limite_mo, limite_connexions, duree_requete_ms)
      VALUES (${litteral(base)}, ${String(l.tailleMo)}, ${String(l.connexions)}, ${String(l.dureeRequeteMs)})
      ON DUPLICATE KEY UPDATE limite_mo = VALUES(limite_mo), limite_connexions = VALUES(limite_connexions),
      duree_requete_ms = VALUES(duree_requete_ms)`,
    ].join(';\n') + ';\n'
  );
}

/**
 * DAT-06 : décision « MariaDB n'est activée que si un modèle (manifeste) la demande ». Fonction pure, appelée par
 * `infra/platform/mariadb/decider.mjs`, que `simulation.sh installer-si-demande <manifeste>…` consulte avant
 * d'installer l'opérateur. Non branchée à la création d'une application par l'API (le moteur de déploiement,
 * T2-11, ne provisionne pas de service de données) : non vérifié de ce côté.
 */
export function mariadbDemandee(
  manifestes: readonly { readonly spec: { readonly services?: { readonly database?: { readonly engine: string } } } }[],
): boolean {
  return manifestes.some((m) => m.spec.services?.database?.engine === 'mariadb');
}

/** DAT-04 : requête de supervision, taille réelle (données + index) de chaque base déclarée, en octets. */
export const SQL_TAILLES_MARIADB = `SELECT l.base, l.limite_mo, COALESCE(SUM(t.data_length + t.index_length), 0)
  FROM plateforme.limites_bases l LEFT JOIN information_schema.tables t ON t.table_schema = l.base
  GROUP BY l.base, l.limite_mo ORDER BY l.base`;

/** Lignes de `SQL_TAILLES_MARIADB` (sortie `-N -B`, séparée par tabulations) -> bases au-dessus de leur limite. */
export function basesAuDessusDeLimite(sortie: string): { base: string; octets: number; limiteOctets: number }[] {
  return sortie
    .split('\n')
    .filter((l) => l.trim() !== '')
    .map((l) => l.split('\t'))
    .map(([base = '', limite = '0', taille = '0']) => ({
      base,
      octets: Number(taille),
      limiteOctets: Number(limite) * 1024 * 1024,
    }))
    .filter((b) => b.octets > b.limiteOctets);
}

/** E-30 (quota) : au-delà de 100 % la base passe en lecture seule, au-delà de 110 % le compte est suspendu. */
export type EtatQuota = 'normal' | 'lecture-seule' | 'suspendu';

export function etatQuota(octets: number, limiteOctets: number): EtatQuota {
  if (octets > limiteOctets * 1.1) return 'suspendu';
  return octets > limiteOctets ? 'lecture-seule' : 'normal';
}

/**
 * Sanction de quota pour une application, idempotente.
 *
 * LECTURE SEULE (au-delà de 100 %) : ni INSERT, ni UPDATE, ni création (CREATE, ALTER…). SELECT, DELETE et DROP
 * RESTENT. Choix à ratifier par le MOA : E-30 dit « lecture seule » sans trancher pour les suppressions (sa
 * formulation PostgreSQL, `default_transaction_read_only`, est d'ailleurs révocable par le rôle lui-même) ;
 * or la seule sortie de la sanction est de redescendre sous le quota, donc de libérer de la place :
 * DELETE (lignes) et DROP (tables, qui couvre aussi TRUNCATE ; seul moyen de rendre l'espace d'InnoDB sans
 * OPTIMIZE) doivent rester possibles. Un compte « lecture seule » qui ne pourrait rien supprimer resterait
 * bloqué jusqu'à l'intervention d'un opérateur.
 *
 * SUSPENDU (au-delà de 110 %) : en plus, compte verrouillé (connexions nouvelles refusées).
 *
 * SESSIONS DÉJÀ OUVERTES : MariaDB garde en cache, pour chaque session ouverte avec une base par défaut
 * (`-D app_x`), les droits de niveau base de cette base — un REVOKE ne les atteint qu'au prochain `USE`, et
 * ACCOUNT LOCK ne coupe aucune session. Les deux sanctions terminent donc, en dernier, les connexions du compte
 * (`KILL USER`) : l'application se reconnecte, sous les nouveaux droits en lecture seule, ou est refusée si le
 * compte est verrouillé. À n'appliquer qu'AU CHANGEMENT d'état (chaque appel coupe les sessions du compte).
 * Retour à `normal` : droits et compte restitués, sessions NON coupées ; une session ouverte pendant la
 * sanction conserve ses droits restreints jusqu'à sa reconnexion (côté sûr).
 */
export function sqlQuotaMariadb(application: string, etat: EtatQuota): string {
  const base = nomBaseMariadb(application);
  const compte = `${litteral(base)}@'%'`;
  const cible = `\`${echapperJokers(base)}\`.*`;
  const droits = etat === 'normal' ? 'ALL PRIVILEGES' : 'SELECT, DELETE, DROP';
  return (
    [
      `REVOKE ALL PRIVILEGES, GRANT OPTION FROM ${compte}`,
      `GRANT ${droits} ON ${cible} TO ${compte}`,
      `ALTER USER ${compte} ACCOUNT ${etat === 'suspendu' ? 'LOCK' : 'UNLOCK'}`,
      ...(etat === 'normal' ? [] : [`KILL USER ${litteral(base)}`]),
    ].join(';\n') + ';\n'
  );
}
