import type { ResultatAnalyse } from './antivirus.js';
import { ErreurMetier } from './erreurs.js';
import type { VisiteurFichier } from './paquet-sources.js';

/**
 * SEC-13 — antivirus EN FLUX pour les dépôts de plusieurs Gio : jamais une archive entière en mémoire. Le contenu de
 * CHAQUE fichier de l'archive passe par une session d'analyse (clamd INSTREAM, infra/clamd.ts) ; clamd borne la taille d'un
 * flux (StreamMaxLength, 4 Gio au plus) : un fichier plus grand est donc analysé par FENÊTRES successives, chacune reprenant
 * la fin de la précédente (recouvrement) pour qu'une signature à cheval sur deux fenêtres soit vue. Refus par défaut : une
 * analyse indisponible n'est jamais « saine ».
 */
export interface SessionAnalyse {
  ecrire(m: Uint8Array): Promise<void>;
  terminer(): Promise<ResultatAnalyse>;
  annuler(): void;
}
export interface AnalyseurFlux {
  ouvrir(): SessionAnalyse;
}

export const FENETRE_ANALYSE_DEFAUT = 1024 * 1024 * 1024;
export const RECOUVREMENT_ANALYSE = 1024 * 1024;

const infecte = (chemin: string, signature: string): ErreurMetier =>
  new ErreurMetier('ARCHIVE_INFECTED', 422, `SEC-13 : fichier infecté (${signature}) : ${chemin} ; rien n’est publié`);
const indisponible = (raison: string): ErreurMetier =>
  new ErreurMetier('ANTIVIRUS_UNAVAILABLE', 503, `SEC-13 : analyse impossible (${raison}) ; rien n’est publié`);

function verdict(chemin: string, r: ResultatAnalyse): void {
  if (r.etat === 'infecte') throw infecte(chemin, r.signature);
  if (r.etat !== 'sain') throw indisponible(r.raison);
}

/** Visiteur d'un fichier : analyse par fenêtres ; lève ARCHIVE_INFECTED (422) ou ANTIVIRUS_UNAVAILABLE (503). */
export function visiteurAntivirus(
  analyseur: AnalyseurFlux | undefined,
  fenetre = FENETRE_ANALYSE_DEFAUT,
  recouvrement = RECOUVREMENT_ANALYSE,
): (chemin: string) => VisiteurFichier {
  return (chemin) => {
    let session: SessionAnalyse | undefined;
    let dansFenetre = 0;
    let queue: Buffer = Buffer.alloc(0);
    const ouvrir = (): SessionAnalyse => {
      if (analyseur === undefined) throw indisponible('aucun analyseur configuré');
      return analyseur.ouvrir();
    };
    return {
      debut() {
        session = ouvrir();
        dansFenetre = 0;
        queue = Buffer.alloc(0);
      },
      async donnees(m) {
        try {
          let reste: Buffer = m;
          while (reste.length > 0) {
            if (session === undefined) throw indisponible('session absente');
            const place = Math.max(fenetre - dansFenetre, 1);
            const part = reste.subarray(0, place);
            await session.ecrire(part);
            dansFenetre += part.length;
            queue = Buffer.concat([queue, part]).subarray(-recouvrement);
            reste = reste.subarray(part.length);
            if (dansFenetre >= fenetre) {
              verdict(chemin, await session.terminer());
              session = ouvrir();
              await session.ecrire(queue);
              dansFenetre = queue.length;
            }
          }
        } catch (e) {
          session?.annuler();
          session = undefined;
          if (e instanceof ErreurMetier) throw e;
          throw indisponible(e instanceof Error ? e.message : 'erreur de l’analyseur');
        }
      },
      async fin() {
        const s = session;
        session = undefined;
        if (s === undefined) throw indisponible('session absente');
        try {
          verdict(chemin, await s.terminer());
        } catch (e) {
          s.annuler();
          if (e instanceof ErreurMetier) throw e;
          throw indisponible(e instanceof Error ? e.message : 'erreur de l’analyseur');
        }
      },
    };
  };
}
