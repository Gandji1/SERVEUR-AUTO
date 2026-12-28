import { spawn } from 'node:child_process';
import { mkdirSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import type { CibleRestauration, ElementRef, SourceSujet } from './sauvegardes.js';
import type { SourceVerifiable, VerificationElement } from './sauvegardes-restauration.js';

/**
 * Sources de données des sauvegardes (BAK-02, BAK-08). Chaque source rend le CLAIR d'un élément ; le chiffrement
 * et le dépôt appartiennent au moteur (sauvegardes.ts) : aucune source n'écrit hors du site.
 */

/** Exécute une commande là où vit la donnée (conteneur, pod PostgreSQL…) : entrée standard, sortie standard. */
export interface Executeur {
  executer(argv: readonly string[], entree?: Uint8Array): Promise<Uint8Array>;
}

const NOM_BASE = /^[a-z_][a-z0-9_]{0,62}$/;

/** Exécution locale d'une commande (aucun shell : arguments séparés). */
export function executerLocal(argv: readonly string[], entree?: Uint8Array): Promise<Uint8Array> {
  return new Promise((ok, ko) => {
    const [cmd, ...args] = argv;
    if (cmd === undefined) {
      ko(new Error('commande vide'));
      return;
    }
    const p = spawn(cmd, args, { stdio: ['pipe', 'pipe', 'pipe'] });
    const sortie: Buffer[] = [];
    const erreur: Buffer[] = [];
    p.stdout.on('data', (b: Buffer) => sortie.push(b));
    p.stderr.on('data', (b: Buffer) => erreur.push(b));
    p.on('error', ko);
    p.on('close', (code) => {
      if (code === 0) ok(new Uint8Array(Buffer.concat(sortie)));
      else ko(new Error(`${cmd} : code ${String(code)} ${Buffer.concat(erreur).toString('utf8').slice(0, 300)}`));
    });
    p.stdin.on('error', () => undefined);
    p.stdin.end(entree ?? new Uint8Array());
  });
}

/**
 * BAK-02 — bases PostgreSQL : sauvegarde LOGIQUE d'une base (pg_dump, format personnalisé) : restaurable seule
 * (une base), sans toucher aux autres bases de la grappe. La sauvegarde PHYSIQUE de la grappe
 * (pg_basebackup, base de la restauration à un instant donné) est un élément « base-physique » nommé d'après la
 * grappe ; les journaux (WAL) sont archivés à part (archiverJournaux).
 */
export class SourcePostgresql {
  constructor(
    private readonly exec: Executeur,
    private readonly bases: readonly string[],
    private readonly grappePhysique?: string,
  ) {
    for (const b of bases) if (!NOM_BASE.test(b)) throw new Error(`nom de base invalide : ${b}`);
  }

  lister(): readonly ElementRef[] {
    return [
      ...this.bases.map((nom): ElementRef => ({ nature: 'base-logique', nom })),
      ...(this.grappePhysique === undefined
        ? []
        : [{ nature: 'base-physique', nom: this.grappePhysique } satisfies ElementRef]),
    ];
  }

  async exporter(e: ElementRef): Promise<Uint8Array> {
    if (e.nature === 'base-logique') return this.exec.executer(['pg_dump', '-Fc', '--no-owner', '-d', e.nom]);
    if (e.nature === 'base-physique' && e.nom === this.grappePhysique) {
      // Copie de base complète (-X fetch : les journaux nécessaires à la cohérence sont inclus), rendue en archive.
      const rep = `/tmp/bak-${String(Date.now())}-${String(Math.floor(Math.random() * 1e9))}`;
      await this.exec.executer(['pg_basebackup', '-D', rep, '-Fp', '-X', 'fetch', '-c', 'fast']);
      try {
        return await this.exec.executer(['tar', '-cf', '-', '-C', rep, '.']);
      } finally {
        await this.exec.executer(['rm', '-rf', rep]);
      }
    }
    throw new Error(`élément inconnu : ${e.nature}/${e.nom}`);
  }

  async restaurer(e: ElementRef, octets: Uint8Array, cible: CibleRestauration): Promise<void> {
    if (e.nature !== 'base-logique' || !this.bases.includes(e.nom))
      throw new Error(`restauration directe impossible : ${e.nature}/${e.nom}`);
    let base = e.nom;
    if (cible.lieu === 'isole') {
      if (!/^[a-z0-9_]{1,30}$/.test(cible.espace)) throw new Error('espace isolé invalide');
      base = `iso_${cible.espace}_${e.nom}`.slice(0, 63);
      await this.exec.executer(['createdb', base]);
    }
    await this.exec.executer(['pg_restore', '--clean', '--if-exists', '--no-owner', '-d', base], octets);
  }
}

/** BAK-08 — dossiers de configuration (règles d'alerte, tableaux de bord, inventaire) et du registre d'images. */
export class SourceDossiers {
  constructor(private readonly dossiers: Readonly<Record<string, string>>) {
    for (const nom of Object.keys(dossiers)) if (!/^[A-Za-z0-9_.-]{1,120}$/.test(nom)) throw new Error('nom invalide');
  }

  lister(): readonly ElementRef[] {
    return Object.keys(this.dossiers).map((nom): ElementRef => ({ nature: 'archive-dossier', nom }));
  }

  private dossier(e: ElementRef): string {
    const d = this.dossiers[e.nom];
    if (e.nature !== 'archive-dossier' || d === undefined) throw new Error(`élément inconnu : ${e.nature}/${e.nom}`);
    return d;
  }

  private destination(e: ElementRef, cible: CibleRestauration): string {
    const d = this.dossier(e);
    return cible.lieu === 'origine' ? d : `${d}.isole-${cible.espace.replace(/[^a-z0-9_]/g, '')}`;
  }

  /** Archive déterministe d'un dossier (ordre, dates et propriétaires normalisés) : la même donnée donne la même somme. */
  private archiver(dossier: string): Promise<Uint8Array> {
    return executerLocal([
      'tar',
      '--sort=name',
      '--mtime=@0',
      '--owner=0',
      '--group=0',
      '--numeric-owner',
      '-cf',
      '-',
      '-C',
      dossier,
      '.',
    ]);
  }

  exporter(e: ElementRef): Promise<Uint8Array> {
    return this.archiver(this.dossier(e));
  }

  async restaurer(e: ElementRef, octets: Uint8Array, cible: CibleRestauration): Promise<void> {
    const dest = this.destination(e, cible);
    mkdirSync(dest, { recursive: true });
    // Restauration complète : l'état d'origine remplace le contenu, il ne s'y ajoute pas.
    for (const f of readdirSync(dest)) rmSync(join(dest, f), { recursive: true, force: true });
    await executerLocal(['tar', '-xf', '-', '-C', dest], octets);
  }

  /** Relecture comparée : l'archive déterministe du dossier restauré a la même somme que la sauvegarde. */
  async verifier(e: ElementRef, clair: Uint8Array, cible: CibleRestauration): Promise<VerificationElement> {
    const somme = (o: Uint8Array): string => createHash('sha256').update(o).digest('hex');
    const conforme = somme(await this.archiver(this.destination(e, cible))) === somme(clair);
    return {
      element: e.nom,
      conforme,
      detail: conforme ? 'dossier identique à la sauvegarde' : 'dossier différent de la sauvegarde',
    };
  }

  nettoyer(e: ElementRef, cible: CibleRestauration): Promise<void> {
    if (cible.lieu === 'isole') rmSync(this.destination(e, cible), { recursive: true, force: true });
    return Promise.resolve();
  }
}

/** Dossiers sauvegardés, restaurables ET contrôlables (exercices de restauration, BAK-06). */
export const dossiersVerifiables = (s: SourceDossiers): SourceVerifiable => ({
  lister: () => Promise.resolve(s.lister()),
  exporter: (e) => s.exporter(e),
  restaurer: (e, o, c) => s.restaurer(e, o, c),
  verifier: (e, o, c) => s.verifier(e, o, c),
  nettoyer: (e, c) => s.nettoyer(e, c),
});

export const sourcePour = (s: SourcePostgresql | SourceDossiers): SourceSujet => ({
  lister: () => Promise.resolve(s.lister()),
  exporter: (e) => s.exporter(e),
  restaurer: (e, o, c) => s.restaurer(e, o, c),
});

/** Plusieurs sources d'un même sujet (par exemple la base et la configuration d'une application). */
export function combiner(...sources: readonly SourceSujet[]): SourceSujet {
  const choisir = async (e: ElementRef): Promise<SourceSujet> => {
    for (const s of sources) if ((await s.lister()).some((x) => x.nature === e.nature && x.nom === e.nom)) return s;
    throw new Error(`élément inconnu : ${e.nature}/${e.nom}`);
  };
  return {
    lister: async () => (await Promise.all(sources.map((s) => s.lister()))).flat(),
    exporter: async (e) => (await choisir(e)).exporter(e),
    restaurer: async (e, o, c) => (await choisir(e)).restaurer(e, o, c),
  };
}

/**
 * BAK-08 — la configuration de la supervision d'un dépôt : tout `infra/supervision` (règles d'alerte Prometheus et de
 * l'observateur, Alertmanager, Alloy, Loki, objectifs de service, rapport) et l'inventaire (`infra/materiel`).
 * Les TABLEAUX DE BORD : Grafana n'est pas déployé (infra/supervision/README.md), il n'existe donc aucun dossier à
 * sauvegarder ; dès qu'il existera, son dossier de provisionnement se passe en second argument (élément
 * « tableaux-de-bord »). Tant qu'il est absent, l'écart est exact : règles et inventaire seuls sont couverts.
 */
export function sourceSupervision(racine: string, tableauxDeBord?: string): SourceDossiers {
  return new SourceDossiers({
    supervision: join(racine, 'infra/supervision'),
    inventaire: join(racine, 'infra/materiel'),
    ...(tableauxDeBord !== undefined ? { 'tableaux-de-bord': tableauxDeBord } : {}),
  });
}
