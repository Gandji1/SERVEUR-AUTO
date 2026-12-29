import { closeSync, fstatSync, openSync, readFileSync, readSync, renameSync, writeFileSync } from 'node:fs';
import type { PorteProxy } from '../domaine/proxy-sortie.js';

/**
 * T5-01, SVC-11 — le proxy de sortie (Squid) vu par ses fichiers : configuration générée, journal d'accès lu à partir du
 * dernier décalage acquitté, rechargement par signal (processus partagé avec le conteneur du proxy). Rien d'autre.
 * Une ligne incomplète (écriture en cours) n'est jamais lue ; un journal tourné (inode changé ou plus court) repart de 0.
 */
export interface FichiersProxy {
  readonly configuration: string;
  readonly journal: string;
  readonly pid: string;
  /** Décalage acquitté du journal (survit au redémarrage du réconciliateur). */
  readonly decalage: string;
  /** Nom de l'instance du proxy, préfixe des clés de source. */
  readonly instance: string;
  readonly lotMaxOctets?: number;
}

interface Decalage {
  readonly inode: number;
  readonly octets: number;
}

function lireDecalage(chemin: string): Decalage {
  try {
    const d = JSON.parse(readFileSync(chemin, 'utf8')) as Partial<Decalage>;
    if (Number.isInteger(d.inode) && Number.isInteger(d.octets) && (d.octets ?? -1) >= 0)
      return { inode: d.inode as number, octets: d.octets as number };
  } catch {
    // Premier tour, ou décalage illisible : on repart du début ; l'ingestion est idempotente (clé de source).
  }
  return { inode: 0, octets: 0 };
}

export function proxyParFichiers(f: FichiersProxy): PorteProxy {
  let enAttente: Decalage | undefined;
  return {
    lireJournal() {
      let fd: number;
      try {
        fd = openSync(f.journal, 'r');
      } catch {
        return Promise.resolve([]);
      }
      try {
        const st = fstatSync(fd);
        const prec = lireDecalage(f.decalage);
        const depart = prec.inode === st.ino && prec.octets <= st.size ? prec.octets : 0;
        const lot = Math.min(st.size - depart, f.lotMaxOctets ?? 4 * 1024 * 1024);
        if (lot <= 0) {
          enAttente = { inode: st.ino, octets: depart };
          return Promise.resolve([]);
        }
        const tampon = Buffer.alloc(lot);
        readSync(fd, tampon, 0, lot, depart);
        const fin = tampon.lastIndexOf(0x0a) + 1;
        const lignes: { cle: string; ligne: string }[] = [];
        let pos = 0;
        while (pos < fin) {
          const nl = tampon.indexOf(0x0a, pos);
          lignes.push({
            cle: `${f.instance}:${String(st.ino)}:${String(depart + pos)}`,
            ligne: tampon.toString('utf8', pos, nl),
          });
          pos = nl + 1;
        }
        enAttente = { inode: st.ino, octets: depart + fin };
        return Promise.resolve(lignes);
      } finally {
        closeSync(fd);
      }
    },
    acquitter() {
      if (enAttente !== undefined) {
        writeFileSync(`${f.decalage}.tmp`, JSON.stringify(enAttente));
        renameSync(`${f.decalage}.tmp`, f.decalage);
      }
      return Promise.resolve();
    },
    ecrireConfiguration(texte) {
      let ancien: string | undefined;
      try {
        ancien = readFileSync(f.configuration, 'utf8');
      } catch {
        ancien = undefined;
      }
      if (ancien === texte) return Promise.resolve(false);
      writeFileSync(`${f.configuration}.tmp`, texte, { mode: 0o644 });
      renameSync(`${f.configuration}.tmp`, f.configuration);
      return Promise.resolve(true);
    },
    recharger() {
      const pid = Number(readFileSync(f.pid, 'utf8').trim());
      if (!Number.isInteger(pid) || pid <= 1) throw new Error('proxy de sortie : fichier de processus invalide');
      process.kill(pid, 'SIGHUP');
      return Promise.resolve();
    },
  };
}
