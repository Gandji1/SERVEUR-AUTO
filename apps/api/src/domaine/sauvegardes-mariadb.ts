import type { CibleRestauration, ElementRef, SourceSujet } from './sauvegardes.js';
import type { Executeur } from './sauvegardes-sources.js';

const NOM_BASE = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;

/**
 * BAK-02, APP-10 — bases MariaDB : sauvegarde LOGIQUE d'une base (`mariadb-dump`, transaction cohérente, routines et
 * déclencheurs inclus), restaurable seule. Même contrat que SourcePostgresql : `Executeur` exécute la commande là où
 * vit la donnée (conteneur MariaDB), identifiants fournis par l'environnement de ce conteneur, jamais en argument.
 * NON CÂBLÉ dans sauvegardes-env.ts : le mode d'accès aux bases à sauvegarder reste à fixer par le MOA (T3-03).
 */
export class SourceMariadb implements SourceSujet {
  constructor(
    private readonly exec: Executeur,
    private readonly bases: readonly string[],
  ) {
    for (const b of bases) if (!NOM_BASE.test(b)) throw new Error(`nom de base invalide : ${b}`);
  }

  lister(): Promise<readonly ElementRef[]> {
    return Promise.resolve(this.bases.map((nom): ElementRef => ({ nature: 'base-logique', nom })));
  }

  exporter(e: ElementRef): Promise<Uint8Array> {
    if (e.nature !== 'base-logique' || !this.bases.includes(e.nom))
      return Promise.reject(new Error(`élément inconnu : ${e.nature}/${e.nom}`));
    return this.exec.executer([
      'mariadb-dump',
      '--single-transaction',
      '--routines',
      '--triggers',
      '--databases',
      e.nom,
    ]);
  }

  async restaurer(e: ElementRef, octets: Uint8Array, cible: CibleRestauration): Promise<void> {
    if (e.nature !== 'base-logique' || !this.bases.includes(e.nom))
      throw new Error(`restauration directe impossible : ${e.nature}/${e.nom}`);
    if (cible.lieu === 'isole') {
      if (!/^[a-z0-9_]{1,30}$/.test(cible.espace)) throw new Error('espace isolé invalide');
      // Espace isolé : le dump nomme sa base (--databases) ; on le réécrit vers une base propre à l'exercice.
      const iso = `iso_${cible.espace}_${e.nom}`.slice(0, 63);
      const texte = new TextDecoder().decode(octets).replaceAll(`\`${e.nom}\``, `\`${iso}\``);
      await this.exec.executer(['mariadb'], new TextEncoder().encode(texte));
      return;
    }
    // Le dump porte DROP/CREATE DATABASE : la restauration remplace la base en entier.
    await this.exec.executer(['mariadb'], octets);
  }
}
