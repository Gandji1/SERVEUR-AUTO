/**
 * APP-07 : « le transcodage est limité par une file à concurrence bornée pour ne jamais priver les sites de
 * processeur » (ADR-41 : FFmpeg dans des tâches isolées à priorité basse). `FileTranscodage` n'exécute jamais plus de
 * `concurrence` tâches à la fois, les autres attendent en file (FIFO) ; la file elle-même est bornée (refus plutôt que
 * mémoire sans fin). Le lancement effectif (processus ffmpeg sous `nice`) est une porte injectée.
 */
export const CONCURRENCE_TRANSCODAGE = 2;
export const FILE_TRANSCODAGE_MAX = 100;

/** Profils de sortie (§10.4) : 240p à 1080p, segments HLS. */
export const PROFILS_TRANSCODAGE = {
  '240p': { hauteur: 240, debitVideo: '400k' },
  '360p': { hauteur: 360, debitVideo: '800k' },
  '480p': { hauteur: 480, debitVideo: '1400k' },
  '720p': { hauteur: 720, debitVideo: '2800k' },
  '1080p': { hauteur: 1080, debitVideo: '5000k' },
} as const;
export type ProfilTranscodage = keyof typeof PROFILS_TRANSCODAGE;

/**
 * Arguments de FFmpeg pour un profil : sortie HLS, segments de 4 s, un seul thread par tâche (le processeur est celui
 * d'une tâche de priorité basse, jamais plus). Fonction pure.
 */
export function argumentsFfmpeg(profil: ProfilTranscodage, entree: string, dossierSortie: string): string[] {
  const p = PROFILS_TRANSCODAGE[profil];
  if (!/^[A-Za-z0-9._/-]+$/.test(entree) || !/^[A-Za-z0-9._/-]+$/.test(dossierSortie))
    throw new RangeError('chemin refusé');
  return [
    '-nostdin',
    '-hide_banner',
    '-loglevel',
    'error',
    '-y',
    '-i',
    entree,
    '-threads',
    '1',
    '-vf',
    `scale=-2:${String(p.hauteur)}`,
    '-c:v',
    'libx264',
    '-b:v',
    p.debitVideo,
    '-preset',
    'veryfast',
    '-c:a',
    'aac',
    '-f',
    'hls',
    '-hls_time',
    '4',
    '-hls_playlist_type',
    'vod',
    '-hls_segment_filename',
    `${dossierSortie}/seg-%03d.ts`,
    `${dossierSortie}/index.m3u8`,
  ];
}

export class FileTranscodage<T = void> {
  private actives = 0;
  private maxObserve = 0;
  private suspendue = false;
  private readonly attente: (() => void)[] = [];

  constructor(
    private readonly lancer: (tache: string) => Promise<T>,
    readonly concurrence: number = CONCURRENCE_TRANSCODAGE,
    private readonly tailleMax: number = FILE_TRANSCODAGE_MAX,
  ) {
    if (!Number.isInteger(concurrence) || concurrence < 1) throw new RangeError('concurrence : entier au moins 1');
  }

  /** Plus grand nombre de tâches vues en cours en même temps. */
  get maximumObserve(): number {
    return this.maxObserve;
  }
  get enCours(): number {
    return this.actives;
  }
  get enAttente(): number {
    return this.attente.length;
  }

  get estSuspendue(): boolean {
    return this.suspendue;
  }

  /**
   * INF-10 (délestage) : plus aucune tâche ne démarre ; les tâches en cours se terminent, les autres restent en file (rien
   * n'est perdu ni supprimé).
   */
  suspendre(): void {
    this.suspendue = true;
  }

  /** Reprise : les tâches en attente démarrent, dans la limite de la concurrence. */
  reprendre(): void {
    this.suspendue = false;
    while (this.actives < this.concurrence) {
      const suivante = this.attente.shift();
      if (suivante === undefined) return;
      this.actives++;
      suivante();
    }
  }

  async soumettre(tache: string): Promise<T> {
    if (this.attente.length >= this.tailleMax) throw new Error('file de transcodage pleine : tâche refusée');
    if (this.suspendue || this.actives >= this.concurrence) await new Promise<void>((ok) => this.attente.push(ok));
    else this.actives++;
    this.maxObserve = Math.max(this.maxObserve, this.actives);
    try {
      return await this.lancer(tache);
    } finally {
      const suivante = this.suspendue ? undefined : this.attente.shift();
      // La place libérée passe directement à la tâche suivante : le nombre de tâches actives ne dépasse jamais la borne.
      if (suivante === undefined) this.actives--;
      else suivante();
    }
  }
}
