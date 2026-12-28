/**
 * Banc des tests de sauvegarde (T3-03) : applications réelles dans PostgreSQL, dépôt du site de sauvegarde en
 * mémoire (le dépôt réel est Garage, hors de ce banc), chiffrement par le binaire `age` réel, clés de test
 * générées à la volée (jamais de clé dans le dépôt, ENG-10).
 */
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import type pg from 'pg';
import type { DepotObjets } from '../../apps/api/src/domaine/depot-medias.js';
import { reserver } from '../../apps/api/src/domaine/noms.js';
import type {
  CibleRestauration,
  ElementRef,
  PorteSources,
  SourceSujet,
  Sujet,
} from '../../apps/api/src/domaine/sauvegardes.js';
import { transaction } from '../../apps/api/src/donnees/base.js';
import { enregistrerEvenement } from '../../apps/api/src/donnees/evenements.js';

/** Paire de clés age de l'essai : le destinataire (public) pour la grappe, l'identité pour le site de sauvegarde. */
export function genererCles(): { destinataire: string; identite: string } {
  const sortie = execFileSync('age-keygen', [], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  const destinataire = /public key: (age1[0-9a-z]+)/.exec(sortie)?.[1];
  const identite = /^(AGE-SECRET-KEY-[0-9A-Z]+)$/m.exec(sortie)?.[1];
  if (destinataire === undefined || identite === undefined) throw new Error('age-keygen : sortie inattendue');
  return { destinataire, identite };
}

/** Dépôt en mémoire avec points d'injection de défauts (panne, lecture truquée). */
export class DepotMemoire implements DepotObjets {
  readonly objets = new Map<string, Uint8Array>();
  panne: Error | undefined;
  existeToujours = false;
  deposer(cle: string, octets: Uint8Array): Promise<void> {
    if (this.panne !== undefined) return Promise.reject(this.panne);
    this.objets.set(cle, octets.slice());
    return Promise.resolve();
  }
  lire(cle: string): Promise<Uint8Array | null> {
    if (this.existeToujours) return Promise.resolve(new Uint8Array([1]));
    return Promise.resolve(this.objets.get(cle)?.slice() ?? null);
  }
}

/** Source en mémoire : des « bases » dont on observe les restaurations. */
export class SourceMemoire implements SourceSujet {
  readonly restaurations: { nom: string; octets: Uint8Array; cible: CibleRestauration }[] = [];
  panne: Error | undefined;
  constructor(readonly donnees: Map<string, Uint8Array>) {}
  lister(): Promise<readonly ElementRef[]> {
    return Promise.resolve([...this.donnees.keys()].map((nom): ElementRef => ({ nature: 'base-logique', nom })));
  }
  exporter(e: ElementRef): Promise<Uint8Array> {
    if (this.panne !== undefined) return Promise.reject(this.panne);
    const d = this.donnees.get(e.nom);
    return d === undefined ? Promise.reject(new Error('inconnu')) : Promise.resolve(d.slice());
  }
  restaurer(e: ElementRef, octets: Uint8Array, cible: CibleRestauration): Promise<void> {
    this.restaurations.push({ nom: e.nom, octets, cible });
    return Promise.resolve();
  }
}

export class SourcesMemoire implements PorteSources {
  readonly parSujet = new Map<string, SourceSujet>();
  pour(sujet: Sujet): Promise<SourceSujet | undefined> {
    return Promise.resolve(this.parSujet.get(sujet));
  }
}

export const octets = (t: string): Uint8Array => new TextEncoder().encode(t);

/** Une application réelle (registre des noms, événement) dans l'état demandé. */
export async function creerApplicationEtat(proprietaire: pg.Pool, etat: string): Promise<string> {
  const ctx = { auteur: 'essai:sauvegardes', correlation: randomBytes(6).toString('hex') };
  return transaction(proprietaire, async (c) => {
    const ident = `essai-${randomBytes(4).toString('hex')}`;
    const o = await c.query<{ id: string }>(
      'INSERT INTO organisations (identifiant, nom) VALUES ($1, $1) RETURNING id',
      [ident],
    );
    const organisationId = o.rows[0]?.id ?? '';
    await enregistrerEvenement(c, {
      agregatType: 'organisation',
      agregatId: organisationId,
      version: 1,
      type: 'organisation.creee',
      donnees: {},
      correlation: ident,
    });
    const u = await c.query<{ id: string }>(
      "INSERT INTO utilisateurs (sujet_oidc, realm) VALUES ($1, 'plateforme') RETURNING id",
      [ident],
    );
    const utilisateurId = u.rows[0]?.id ?? '';
    await enregistrerEvenement(c, {
      agregatType: 'utilisateur',
      agregatId: utilisateurId,
      version: 1,
      type: 'utilisateur.cree',
      donnees: {},
      correlation: ident,
    });
    const e = await c.query<{ id: string }>('INSERT INTO extensions (nom, cree_par) VALUES ($1, $2) RETURNING id', [
      `x${randomBytes(4).toString('hex')}`,
      utilisateurId,
    ]);
    const extensionId = e.rows[0]?.id ?? '';
    await enregistrerEvenement(c, {
      agregatType: 'extension',
      agregatId: extensionId,
      version: 1,
      type: 'extension.creee',
      donnees: {},
      correlation: ident,
    });
    const nom = await reserver(c, ctx, `m${randomBytes(4).toString('hex')}`, extensionId);
    const ins = await c.query<{ id: string }>(
      `INSERT INTO applications (organisation_id, nom_id, identifiant_technique, nom, domaine, classe, etat, manifeste)
       VALUES ($1, $2, $3, $4, $5, 'bronze', $6, '{}') RETURNING id`,
      [organisationId, nom.id, `app-${randomBytes(4).toString('hex')}`, 'a', 'a.b', etat],
    );
    const id = ins.rows[0]?.id ?? '';
    await enregistrerEvenement(c, {
      agregatType: 'application',
      agregatId: id,
      version: 1,
      type: 'application.brouillon',
      donnees: {},
      correlation: ident,
      organisationId,
    });
    return id;
  });
}
