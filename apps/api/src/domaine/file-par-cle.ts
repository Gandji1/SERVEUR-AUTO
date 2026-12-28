/**
 * File d'exécution par clé, EN MÉMOIRE (INV-04) : un seul `travail` à la fois pour une clé donnée, les suivants
 * attendent leur tour dans l'ordre d'arrivée. Aucune connexion à la base n'est tenue pendant l'attente ni pendant
 * le travail (un verrou consultatif PostgreSQL tenu pendant une écriture dans le dépôt d'objets occupe une des
 * connexions du pool et saute avec elle quand la base la coupe). L'attente est BORNÉE : au-delà de `attenteMs`,
 * `PublicationOccupee` est levée (le client rejoue ; la réservation est déjà confirmée).
 * Portée : un processus. Entre processus, la cohérence est assurée par la vérification qui suit chaque écriture
 * (`publier` dans envoi-presigne.ts).
 */
export class PublicationOccupee extends Error {
  constructor() {
    super('une publication de la même clé est en cours : rejouez la requête');
    this.name = 'PublicationOccupee';
  }
}

interface Attente {
  reveil: () => void;
}

export class FileParCle {
  private readonly files = new Map<string, Attente[]>();

  async executer<T>(cle: string, attenteMs: number, travail: () => Promise<T>): Promise<T> {
    const file = this.files.get(cle);
    if (file === undefined) {
      this.files.set(cle, []);
    } else {
      await new Promise<void>((ok, ko) => {
        const attente: Attente = {
          reveil: () => {
            clearTimeout(minuterie);
            ok();
          },
        };
        const minuterie = setTimeout(() => {
          const i = file.indexOf(attente);
          if (i >= 0) file.splice(i, 1);
          ko(new PublicationOccupee());
        }, attenteMs);
        file.push(attente);
      });
      // Le tour a été transmis : la clé reste « occupée » sans être libérée entre-temps.
    }
    try {
      return await travail();
    } finally {
      const suivant = this.files.get(cle)?.shift();
      if (suivant !== undefined) suivant.reveil();
      else this.files.delete(cle);
    }
  }
}

/** Clé de la file : locataire, application ET clé de l'objet (jamais moins : une portée plus large sérialise à tort). */
export const cleDeFile = (locataire: string, application: string, cle: string): string =>
  JSON.stringify([locataire, application, cle]);
