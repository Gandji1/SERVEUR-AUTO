import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { controlerExtension, lireRacinePublique, MESSAGES_REFUS_EXTENSION } from '@souverainnet/contracts';
import type pg from 'pg';
import { auditer } from '../donnees/audit.js';
import type { Client } from '../donnees/base.js';
import { enregistrerEvenement } from '../donnees/evenements.js';
import { ErreurMetier } from './erreurs.js';
import type { Contexte } from './organisations.js';

/** Instantané IANA versionné (contracts/racine-publique.txt), lu une fois au démarrage. */
const RACINE = lireRacinePublique(
  readFileSync(createRequire(import.meta.url).resolve('@souverainnet/contracts/racine-publique.txt'), 'utf8'),
);

export interface Extension {
  readonly id: string;
  readonly nom: string;
  readonly etat: 'ACTIVE' | 'RETIREE';
  readonly creeLe: Date;
  readonly voisines: readonly string[];
}

/** DNS-02, DNS-17, D1 : création par un super-administrateur ; règle du contrat, refus motivé (422) ou 409. */
export async function creerExtension(c: Client, x: Contexte, brute: string, creePar: string): Promise<Extension> {
  const nom = brute.trim().toLowerCase().replace(/^\./, '');
  const existantes = new Set((await c.query<{ nom: string }>('SELECT nom FROM extensions')).rows.map((r) => r.nom));
  const v = controlerExtension(nom, RACINE, existantes);
  if (v.refus === 'EXISTE_DEJA') throw new ErreurMetier('EXTENSION_EXISTS', 409, 'cette extension existe déjà');
  if (v.refus !== null)
    throw new ErreurMetier('EXTENSION_REFUSED', 422, `extension refusée : ${MESSAGES_REFUS_EXTENSION[v.refus]}`);
  const r = await c
    .query<{ id: string; cree_le: Date }>(
      'INSERT INTO extensions (nom, cree_par) VALUES ($1, $2) RETURNING id, cree_le',
      [nom, creePar],
    )
    .catch((e: unknown) => {
      if ((e as { constraint?: string }).constraint === 'extensions_nom_key')
        throw new ErreurMetier('EXTENSION_EXISTS', 409, 'cette extension existe déjà');
      throw e;
    });
  const l = r.rows[0];
  if (!l) throw new Error('extension non créée');
  await enregistrerEvenement(c, {
    agregatType: 'extension',
    agregatId: l.id,
    version: 1,
    type: 'extension.creee',
    donnees: { nom, voisines: v.voisines },
    correlation: x.correlation,
  });
  await auditer(c, {
    auteur: x.auteur,
    action: 'extension.creer',
    ressource: `extension/${l.id}`,
    apres: { nom },
    ...(x.adresse ? { adresse: x.adresse } : {}),
  });
  return { id: l.id, nom, etat: 'ACTIVE', creeLe: l.cree_le, voisines: v.voisines };
}

export async function listerExtensions(c: Client | pg.Pool): Promise<Extension[]> {
  const r = await c.query<{ id: string; nom: string; etat: 'ACTIVE' | 'RETIREE'; cree_le: Date }>(
    'SELECT id, nom, etat, cree_le FROM extensions ORDER BY nom',
  );
  return r.rows.map((l) => ({
    id: l.id,
    nom: l.nom,
    etat: l.etat,
    creeLe: l.cree_le,
    voisines: controlerExtension(l.nom, RACINE).voisines,
  }));
}
