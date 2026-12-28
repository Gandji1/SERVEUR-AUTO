import { ErreurMetier } from './erreurs.js';
import type { CibleRestauration, ElementRef } from './sauvegardes.js';
import type { Executeur } from './sauvegardes-sources.js';
import type { SourceVerifiable, VerificationElement } from './sauvegardes-restauration.js';

/**
 * BAK-03, BAK-05 (T3-04) — volumes et objets par restic (ADR-17, E-25 §1) : restic chiffre lui-même et envoie
 * directement depuis la grappe vers le dépôt du site de sauvegarde ; aucune copie en clair ne transite par le moteur.
 *
 * Ce que le moteur catalogue pour un jeu de données est le MANIFESTE du jeu (identifiant de l'instantané restic) :
 * il est chiffré (age) et sommé comme tout autre élément, ce qui rattache le volume ou les objets à la sauvegarde
 * de l'application — même instant logique que sa base, ses secrets et sa configuration — et permet de
 * restaurer l'ensemble depuis un seul identifiant de sauvegarde.
 *
 * Le dépôt restic est configuré dans l'environnement du processus que lance l'`Executeur` (RESTIC_REPOSITORY,
 * RESTIC_PASSWORD_FILE ou équivalent) : aucun mot de passe ni URL authentifiée ne passe par une ligne de commande.
 * Côté grappe, l'identité du dépôt est en AJOUT SEUL (infra/backup/restic-ajout-seul.md).
 */

const HEX = /^[0-9a-f]{8,64}$/;
const ESPACE = /^[a-z0-9_]{1,30}$/;

export interface JeuDonnees {
  readonly nature: 'volume' | 'objets';
  readonly nom: string;
  /** Chemin absolu, tel que vu par l'exécuteur, du volume (instantané monté) ou de l'espace d'objets copié. */
  readonly chemin: string;
}

export interface ManifesteRestic {
  readonly restic: 1;
  readonly snapshot: string;
  readonly chemin: string;
}

/** Client restic : exécute le binaire là où vit la donnée (conteneur, pod). */
export class ResticCli {
  constructor(private readonly exec: Executeur) {}

  /** `restic backup` : rend l'identifiant de l'instantané (JSON de fin de commande). */
  async sauvegarder(chemin: string, etiquettes: readonly string[]): Promise<{ snapshot: string; fichiers: number }> {
    const sortie = new TextDecoder().decode(
      await this.exec.executer([
        'restic',
        'backup',
        '--json',
        '--quiet',
        ...etiquettes.flatMap((t) => ['--tag', t]),
        '--',
        chemin,
      ]),
    );
    let resume: { snapshot_id?: unknown; total_files_processed?: unknown } | undefined;
    for (const l of sortie.split('\n')) {
      if (!l.includes('"summary"')) continue;
      try {
        const o = JSON.parse(l) as { message_type?: unknown; snapshot_id?: unknown; total_files_processed?: unknown };
        if (o.message_type === 'summary') resume = o;
      } catch {
        /* ligne non JSON : ignorée, le résumé manquant est refusé plus bas */
      }
    }
    const id = resume?.snapshot_id;
    if (typeof id !== 'string' || !HEX.test(id))
      throw new ErreurMetier('RESTIC_SANS_INSTANTANE', 502, "restic n'a pas rendu d'identifiant d'instantané");
    return { snapshot: id, fichiers: Number(resume?.total_files_processed ?? 0) };
  }

  /**
   * `restic restore <instantané>:<chemin> --target <dest> --verify` : le contenu du dossier sauvegardé est recréé
   * dans `dest`, relu et comparé à l'instantané par restic. `supprimer` retire ce que l'instantané ne contient pas
   * (restauration à l'origine : l'état d'origine REMPLACE le contenu).
   */
  async restaurer(snapshot: string, chemin: string, dest: string, supprimer: boolean): Promise<void> {
    if (!HEX.test(snapshot)) throw new Error('identifiant d’instantané invalide');
    await this.exec.executer([
      'restic',
      'restore',
      `${snapshot}:${chemin}`,
      '--target',
      dest,
      '--verify',
      ...(supprimer ? ['--delete'] : []),
    ]);
  }

  /** Les instantanés du dépôt qui portent cet identifiant : vide si l'instantané n'existe pas (ou plus). */
  async existe(snapshot: string): Promise<boolean> {
    if (!HEX.test(snapshot)) return false;
    try {
      const o = new TextDecoder().decode(await this.exec.executer(['restic', 'snapshots', '--json', snapshot]));
      const l = JSON.parse(o) as unknown;
      return Array.isArray(l) && l.length === 1;
    } catch (e) {
      // restic sort en erreur quand l'instantané n'existe pas : c'est la réponse « absent », pas une panne.
      if (/does not exist|no matching ID found/i.test(e instanceof Error ? e.message : '')) return false;
      throw e;
    }
  }

  /** `restic check --read-data-subset` : lecture et contrôle d'une fraction des données du dépôt. */
  async verifierDepot(fraction = '5%'): Promise<void> {
    await this.exec.executer(['restic', 'check', `--read-data-subset=${fraction}`]);
  }
}

function manifeste(octets: Uint8Array): ManifesteRestic {
  let o: unknown;
  try {
    o = JSON.parse(new TextDecoder().decode(octets));
  } catch {
    throw new ErreurMetier('BACKUP_MANIFESTE_INVALIDE', 422, 'manifeste restic illisible');
  }
  const m = o as Partial<ManifesteRestic> | null;
  if (
    m === null ||
    typeof m !== 'object' ||
    m.restic !== 1 ||
    typeof m.snapshot !== 'string' ||
    !HEX.test(m.snapshot) ||
    typeof m.chemin !== 'string' ||
    !m.chemin.startsWith('/')
  )
    throw new ErreurMetier('BACKUP_MANIFESTE_INVALIDE', 422, 'manifeste restic invalide');
  return m as ManifesteRestic;
}

const destination = (chemin: string, cible: CibleRestauration): string => {
  if (cible.lieu === 'origine') return chemin;
  if (!ESPACE.test(cible.espace)) throw new Error('espace isolé invalide');
  return `${chemin}.isole-${cible.espace}`;
};

/** Volumes et objets d'une application ou de la plateforme, sauvegardés par restic. */
export class SourceRestic implements SourceVerifiable {
  private readonly restic: ResticCli;
  constructor(
    private readonly exec: Executeur,
    private readonly jeux: readonly JeuDonnees[],
    private readonly etiquette: string,
  ) {
    this.restic = new ResticCli(exec);
    for (const j of jeux) {
      if (!/^[A-Za-z0-9_.-]{1,120}$/.test(j.nom)) throw new Error(`nom de jeu invalide : ${j.nom}`);
      if (!j.chemin.startsWith('/') || j.chemin.includes('\0') || j.chemin.split('/').includes('..'))
        throw new Error(`chemin de jeu invalide : ${j.nom}`);
    }
  }

  private jeu(e: ElementRef): JeuDonnees {
    const j = this.jeux.find((x) => x.nature === e.nature && x.nom === e.nom);
    if (j === undefined) throw new Error(`élément inconnu : ${e.nature}/${e.nom}`);
    return j;
  }

  lister(): Promise<readonly ElementRef[]> {
    return Promise.resolve(this.jeux.map((j): ElementRef => ({ nature: j.nature, nom: j.nom })));
  }

  async exporter(e: ElementRef): Promise<Uint8Array> {
    const j = this.jeu(e);
    const r = await this.restic.sauvegarder(j.chemin, [this.etiquette, j.nom]);
    const m: ManifesteRestic = { restic: 1, snapshot: r.snapshot, chemin: j.chemin };
    return new TextEncoder().encode(JSON.stringify(m));
  }

  async restaurer(e: ElementRef, octets: Uint8Array, cible: CibleRestauration): Promise<void> {
    const j = this.jeu(e);
    const m = manifeste(octets);
    if (m.chemin !== j.chemin)
      throw new ErreurMetier('BACKUP_MANIFESTE_INVALIDE', 422, 'chemin du manifeste différent');
    await this.restic.restaurer(m.snapshot, m.chemin, destination(j.chemin, cible), cible.lieu === 'origine');
  }

  /** L'instantané existe encore dans le dépôt ; la relecture comparée au dépôt a été faite par `restore --verify`. */
  async verifier(e: ElementRef, clair: Uint8Array): Promise<VerificationElement> {
    const m = manifeste(clair);
    const present = await this.restic.existe(m.snapshot);
    return {
      element: e.nom,
      conforme: present,
      detail: present
        ? `instantané ${m.snapshot} relu et comparé (restic --verify)`
        : `instantané ${m.snapshot} absent`,
    };
  }

  /** Avant toute écriture : l'instantané à restaurer existe encore dans le dépôt (purge, dépôt vide, mauvais dépôt). */
  async controler(e: ElementRef, clair: Uint8Array): Promise<void> {
    this.jeu(e);
    const m = manifeste(clair);
    if (!(await this.restic.existe(m.snapshot)))
      throw new ErreurMetier('RESTORE_SNAPSHOT_MISSING', 410, `instantané restic absent du dépôt : ${m.snapshot}`);
  }

  async nettoyer(e: ElementRef, cible: CibleRestauration): Promise<void> {
    if (cible.lieu !== 'isole') return;
    const dest = destination(this.jeu(e).chemin, cible);
    // La destination est dérivée du chemin configuré + un espace validé : jamais un chemin saisi.
    await this.exec.executer(['rm', '-rf', '--', dest]);
  }
}
