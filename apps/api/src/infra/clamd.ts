import { connect } from 'node:net';
import type { AnalyseurAntivirus, ResultatAnalyse } from '../domaine/antivirus.js';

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

export class AnalyseurClamd implements AnalyseurAntivirus {
  constructor(private readonly config: ConfigClamd) {}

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
