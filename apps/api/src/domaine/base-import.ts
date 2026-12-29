import { createGunzip } from 'node:zlib';
import { Readable } from 'node:stream';
import { ErreurMetier } from './erreurs.js';
import type { SourceAlea, VisiteurFichier } from './paquet-sources.js';
import type { LimitesArchive } from './source-deploiement.js';

/**
 * APP-06, BAK-02, SEC-13 — vérification EN FLUX d'un export de base déposé (SQL, SQL gzippé, ou dump PostgreSQL au format
 * personnalisé), jusqu'à plusieurs Gio. L'export sera appliqué par un Job isolé (import-base.ts) avec `psql` ou `mariadb` :
 * ces clients exécutent des commandes locales (`\!`, `system`, `\i`, `COPY … PROGRAM`) qu'un dépôt ne doit jamais porter ;
 * elles sont refusées ici, avant toute application. Le contenu passe aussi par l'antivirus en flux (SEC-13).
 */
export interface InventaireBase {
  readonly format: 'sql' | 'sql.gz' | 'dump';
  readonly octets: number;
  readonly lignes: number;
}

const refus = (m: string): ErreurMetier => new ErreurMetier('BASE_REFUSED', 422, `APP-06 : ${m}`);
/** Commandes du client SQL admises HORS d'un bloc COPY (connexion, fin de COPY, marqueurs de pg_dump). */
const COMMANDES_ADMISES = /^\\(connect|c|restrict|unrestrict)(\s|$)/i;
const PREFIXE = 512;

/** Juge UNE ligne SQL (son début) ; `dansCopy` suit les blocs « COPY … FROM stdin; … \. ». */
export class ControleLignes {
  private dansCopy = false;
  lignes = 0;
  ligne(debut: string): void {
    this.lignes++;
    const t = debut.trimStart();
    if (this.dansCopy) {
      if (t.trimEnd() === '\\.') this.dansCopy = false;
      return;
    }
    if (t.startsWith('\\')) {
      if (!COMMANDES_ADMISES.test(t)) throw refus(`commande du client SQL refusée : ${JSON.stringify(t.slice(0, 40))}`);
      return;
    }
    if (/^system\b/i.test(t) || /^source\b/i.test(t))
      throw refus(`commande du client SQL refusée : ${JSON.stringify(t.slice(0, 40))}`);
    if (/^copy\b/i.test(t)) {
      if (/\bprogram\b/i.test(t) || !/\bfrom\s+stdin\b/i.test(t))
        throw refus(
          'COPY refusé : seule la forme « COPY … FROM stdin » est admise (ni PROGRAM, ni fichier du serveur)',
        );
      this.dansCopy = true;
    }
  }
}

export async function verifierBase(
  src: SourceAlea,
  format: 'sql' | 'sql.gz' | 'dump',
  o: { limites: LimitesArchive; visiteur?: (chemin: string, taille: number) => VisiteurFichier | undefined },
): Promise<InventaireBase> {
  const l = o.limites;
  if (src.taille > l.tailleMax) throw new ErreurMetier('ARCHIVE_TOO_LARGE', 413, 'APP-03 : export trop grand');
  const tete = await src.lire(0, 8);
  if (format === 'dump' && tete.subarray(0, 5).toString('latin1') !== 'PGDMP')
    throw refus('le dump n’est pas au format personnalisé de pg_dump (« PGDMP » attendu)');
  if (format === 'sql.gz' && !(tete[0] === 0x1f && tete[1] === 0x8b)) throw refus('le fichier n’est pas un gzip');
  if (format === 'sql' && (tete[0] === 0x1f || tete.subarray(0, 5).toString('latin1') === 'PGDMP'))
    throw refus('le format déclaré (sql) n’est pas celui des octets');
  let compresse = 0;
  const brut = (async function* (): AsyncGenerator<Buffer> {
    for await (const m of src.flux(0, src.taille)) {
      compresse += m.length;
      yield Buffer.from(m.buffer, m.byteOffset, m.byteLength);
    }
  })();
  let lecture: AsyncIterable<Buffer> = brut;
  if (format === 'sql.gz') {
    const g = createGunzip({ chunkSize: 256 * 1024 });
    const e = Readable.from(brut);
    e.on('error', (x) => g.destroy(x));
    e.pipe(g);
    lecture = g as AsyncIterable<Buffer>;
  }
  const ctl = new ControleLignes();
  const vis = o.visiteur?.('(export)', 0);
  await vis?.debut('(export)', 0);
  let octets = 0;
  let prefixe = '';
  let enLigne = false;
  try {
    for await (const m of lecture) {
      octets += m.length;
      if (octets > l.totalMax)
        throw new ErreurMetier('ARCHIVE_TOO_LARGE', 413, 'APP-03 : export décompressé trop grand');
      if (format === 'sql.gz' && octets > 1024 * 1024 && octets > l.rapportMax * Math.max(compresse, 1))
        throw new ErreurMetier('ARCHIVE_BOMB', 422, 'APP-03 : rapport de compression excessif');
      await vis?.donnees(m);
      if (format === 'dump') continue;
      // Début de chaque ligne seulement : une ligne d'INSERT de plusieurs Mio n'est jamais mise en mémoire.
      let p = 0;
      while (p < m.length) {
        const nl = m.indexOf(0x0a, p);
        const fin = nl < 0 ? m.length : nl;
        if (prefixe.length < PREFIXE && (enLigne || fin > p))
          prefixe += m.subarray(p, Math.min(fin, p + PREFIXE - prefixe.length)).toString('utf8');
        enLigne = enLigne || fin > p;
        if (nl >= 0) {
          ctl.ligne(prefixe);
          prefixe = '';
          enLigne = false;
          p = nl + 1;
        } else p = m.length;
      }
    }
  } catch (e) {
    if (e instanceof ErreurMetier) throw e;
    throw refus('export corrompu (gzip invalide ou tronqué)');
  }
  if (format !== 'dump' && prefixe !== '') ctl.ligne(prefixe);
  await vis?.fin();
  if (octets === 0) throw refus('export vide');
  return { format, octets, lignes: ctl.lignes };
}
