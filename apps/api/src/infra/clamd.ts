import { connect } from 'node:net';
import type { AnalyseurAntivirus, ResultatAnalyse } from '../domaine/antivirus.js';
import type { AnalyseurFlux, SessionAnalyse } from '../domaine/analyse-flux.js';

/**
 * Adaptateur clamd (ClamAV, ADR-34 brouillon) : protocole INSTREAM sur TCP. Le fichier est envoyé en
 * morceaux précédés de leur longueur ; clamd répond « stream: OK », « stream: <signature> FOUND » ou « ERROR ».
 * Tout ce qui n'est pas un « OK » net est traité par le domaine comme un refus : connexion impossible,
 * délai dépassé, taille au-delà de StreamMaxLength, réponse inattendue → « indisponible ».
 */
export interface ConfigClamd {
  readonly hote: string;
  readonly port: number;
  readonly delaiMs?: number;
}

const MORCEAU = 64 * 1024;

export class AnalyseurClamd implements AnalyseurAntivirus, AnalyseurFlux {
  constructor(private readonly config: ConfigClamd) {}

  /**
   * Session INSTREAM EN FLUX (dépôts de plusieurs Gio) : les morceaux sont écrits au fil de l'eau, avec contre-pression.
   * `terminer()` rend le verdict ; tout ce qui n'est pas un « OK » net vaut « indisponible » (refus par défaut).
   */
  ouvrir(): SessionAnalyse {
    const delai = this.config.delaiMs ?? 30_000;
    let reponse = '';
    let erreur: string | undefined;
    let ferme = false;
    let avertir: (() => void) | undefined;
    const s = connect({ host: this.config.hote, port: this.config.port });
    s.setTimeout(delai, () => {
      erreur = 'délai de clamd dépassé';
      s.destroy();
    });
    s.on('error', (e) => {
      erreur = `clamd injoignable : ${e.message}`;
    });
    s.on('data', (b) => {
      reponse += b.toString('utf8');
    });
    s.on('close', () => {
      ferme = true;
      avertir?.();
    });
    s.write('zINSTREAM\0');
    const ecrire = (b: Buffer): Promise<void> =>
      new Promise((ok, ko) => {
        if (erreur !== undefined || s.destroyed) {
          ko(new Error(erreur ?? 'connexion à clamd fermée'));
          return;
        }
        if (s.write(b)) ok();
        else
          s.once('drain', () => {
            if (erreur !== undefined) ko(new Error(erreur));
            else ok();
          });
      });
    return {
      async ecrire(octets) {
        for (let i = 0; i < octets.length; i += MORCEAU) {
          const m = octets.subarray(i, i + MORCEAU);
          const taille = Buffer.alloc(4);
          taille.writeUInt32BE(m.length);
          await ecrire(taille);
          await ecrire(Buffer.from(m.buffer, m.byteOffset, m.byteLength));
        }
      },
      async terminer(): Promise<ResultatAnalyse> {
        if (erreur === undefined && !s.destroyed) s.write(Buffer.alloc(4)); // longueur nulle : fin du flux
        if (!ferme) await new Promise<void>((ok) => (avertir = ok));
        if (erreur !== undefined) return { etat: 'indisponible', raison: erreur };
        const texte = reponse.replace(/\0/g, '').trim();
        const inf = /^stream: (.+) FOUND$/.exec(texte);
        if (inf?.[1]) return { etat: 'infecte', signature: inf[1] };
        if (texte === 'stream: OK') return { etat: 'sain' };
        return { etat: 'indisponible', raison: `réponse de clamd : ${texte || 'vide'}` };
      },
      annuler() {
        s.destroy();
      },
    };
  }

  analyser(octets: Uint8Array): Promise<ResultatAnalyse> {
    const delai = this.config.delaiMs ?? 30_000;
    return new Promise((resoudre) => {
      let fini = false;
      let reponse = '';
      const terminer = (r: ResultatAnalyse): void => {
        if (fini) return;
        fini = true;
        s.destroy();
        resoudre(r);
      };
      const s = connect({ host: this.config.hote, port: this.config.port });
      s.setTimeout(delai, () => {
        terminer({ etat: 'indisponible', raison: 'délai de clamd dépassé' });
      });
      s.on('error', (e) => {
        terminer({ etat: 'indisponible', raison: `clamd injoignable : ${e.message}` });
      });
      s.on('data', (b) => {
        reponse += b.toString('utf8');
      });
      s.on('close', () => {
        const texte = reponse.replace(/\0/g, '').trim();
        const infecte = /^stream: (.+) FOUND$/.exec(texte);
        if (infecte?.[1]) terminer({ etat: 'infecte', signature: infecte[1] });
        else if (texte === 'stream: OK') terminer({ etat: 'sain' });
        else terminer({ etat: 'indisponible', raison: `réponse de clamd : ${texte || 'vide'}` });
      });
      s.on('connect', () => {
        s.write('zINSTREAM\0');
        for (let i = 0; i < octets.length; i += MORCEAU) {
          const m = octets.subarray(i, i + MORCEAU);
          const taille = Buffer.alloc(4);
          taille.writeUInt32BE(m.length);
          s.write(taille);
          s.write(m);
        }
        s.write(Buffer.alloc(4)); // longueur nulle : fin du flux
      });
    });
  }
}
