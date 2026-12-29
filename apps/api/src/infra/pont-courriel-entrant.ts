import net from 'node:net';
import { readFileSync } from 'node:fs';
import tls from 'node:tls';
import type pg from 'pg';
import { TAILLE_MAX_OCTETS } from '../domaine/pont-courriel-message.js';
import {
  destinataireAccepte,
  journaliserRefusEntrant,
  motifFermeture,
  hotePort,
  routerEntrant,
  type ContextePont,
  type LivraisonInterne,
  type MotifRecepteur,
} from '../domaine/pont-courriel.js';
import {
  evaluerAuthenticite,
  normaliserIp,
  resolveurSysteme,
  type PolitiqueAuthenticite,
  type ResolveurDns,
} from './pont-courriel-authenticite.js';

/**
 * D33, E-36 n° 3 (SVC-07, SVC-11, SVC-12, INV-04, INV-07) — RÉCEPTEUR SMTP ENTRANT du pont de courriel : la porte d'entrée
 * réseau de `routerEntrant`. Aucune dépendance : `node:net` et `node:tls`. Aucun composant choisi (ENG-01) : le message
 * accepté est remis par l'interface `LivraisonInterne` (T5-03, ADR-48), jamais interprété ni exécuté.
 *
 * Sûreté : ÉCHEC FERMÉ (pont fermé : 421 dès l'accueil, rien n'est lu ni livré) ; STARTTLS EXIGÉ dès qu'un certificat est
 * fourni ; seuls les alias connus du domaine du relais sont acceptés (550 sinon, même chemin et même durée de réponse
 * quel que soit le motif : pas d'énumération) ; taille, destinataires, durée de session, débit par adresse source et
 * connexions simultanées bornés ; seule la séquence CRLF.CRLF termine un message (pas de contrebande SMTP) ; un message
 * n'est routé qu'APRÈS le point final : une connexion coupée en DATA ne livre RIEN. Toute décision est journalisée
 * (direction ENTRANT), sans corps ni adresse de destinataire. Un 250 perdu en route fait rejouer l'expéditeur : livraison
 * au moins une fois (même fenêtre connue que le sortant).
 */

export interface LimitesRecepteur {
  /** Destinataires acceptés par message. */
  readonly destinatairesMax: number;
  /** Durée maximale d'une connexion (ms). */
  readonly sessionMs: number;
  /** MAIL FROM acceptés par adresse source et par fenêtre. */
  readonly debitMax: number;
  readonly fenetreMs: number;
  readonly messagesParConnexion: number;
  readonly connexionsMax: number;
  readonly connexionsParAdresse: number;
  /** Taille maximale d'un message (octets), alignée sur celle du pont. */
  readonly tailleMax: number;
  /** Durée minimale (ms) de toute réponse à RCPT : même durée pour un alias connu ou inconnu. */
  readonly delaiRcptMs: number;
  readonly erreursMax: number;
}

export const LIMITES_PAR_DEFAUT: LimitesRecepteur = {
  destinatairesMax: 10,
  sessionMs: 300_000,
  debitMax: 30,
  fenetreMs: 60_000,
  messagesParConnexion: 10,
  connexionsMax: 100,
  connexionsParAdresse: 5,
  tailleMax: TAILLE_MAX_OCTETS,
  delaiRcptMs: 100,
  erreursMax: 10,
};

export interface OptionsRecepteur {
  readonly pool: pg.Pool;
  /** Contexte du pont lu à chaque connexion et à chaque message (configuration relue, fermeture réévaluée). */
  readonly contexte: () => ContextePont;
  readonly livraison: LivraisonInterne;
  /** Certificat et clé PEM fournis à l'exécution : leur présence rend STARTTLS obligatoire. */
  readonly tls?: { readonly cle: string; readonly certificat: string };
  /** `none` : aucun contrôle ; `marquer` (défaut) : en-tête Authentication-Results ; `refuser` : rejet. */
  readonly politique?: PolitiqueAuthenticite;
  readonly resolveur?: ResolveurDns;
  readonly limites?: Partial<LimitesRecepteur>;
  /** Routage (par défaut `routerEntrant`) ; substituable seulement par les essais pour observer les appels. */
  readonly router?: typeof routerEntrant;
  readonly maintenant?: () => number;
  /** Erreur technique inattendue (nom seul, jamais un contenu). */
  readonly surErreur?: (e: unknown) => void;
}

export interface Recepteur {
  readonly port: number;
  fermer(): Promise<void>;
}

const attendre = (ms: number): Promise<void> =>
  new Promise((ok) => {
    setTimeout(ok, ms);
  });

/** Retire de l'en-tête les lignes (repliements compris) des noms donnés ; le corps est intact. */
export function retirerEntetes(brut: Buffer, noms: readonly string[]): Buffer {
  const fin = brut.indexOf('\r\n\r\n');
  const tete = (fin < 0 ? brut : brut.subarray(0, fin)).toString('latin1');
  const reste = fin < 0 ? Buffer.alloc(0) : brut.subarray(fin);
  const sortie: string[] = [];
  let sauter = false;
  for (const l of tete.split('\r\n')) {
    if (/^[ \t]/.test(l)) {
      if (!sauter) sortie.push(l);
      continue;
    }
    const nom = l
      .slice(0, Math.max(0, l.indexOf(':')))
      .trim()
      .toLowerCase();
    sauter = noms.includes(nom);
    if (!sauter) sortie.push(l);
  }
  return Buffer.concat([Buffer.from(sortie.join('\r\n'), 'latin1'), reste]);
}

const ADRESSE = /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]{1,64}@[A-Za-z0-9.-]{1,253}$/;
const NOM_HELO = /^[A-Za-z0-9.:[\]-]{1,255}$/;
const FERMETURES = new Set(['CONFIG_ABSENTE', 'SERVICE_INACTIF', 'ARRET_URGENCE']);

interface Reponse {
  readonly code: number;
  readonly texte: string;
  readonly fermer?: boolean;
}

/** Démarre l'écoute. `ecoute.port` 0 : port libre (essais). */
export async function demarrerRecepteur(
  o: OptionsRecepteur,
  ecoute: { readonly hote: string; readonly port: number },
): Promise<Recepteur> {
  const lim: LimitesRecepteur = { ...LIMITES_PAR_DEFAUT, ...o.limites };
  const politique = o.politique ?? 'marquer';
  const resolveur = o.resolveur ?? resolveurSysteme();
  const router = o.router ?? routerEntrant;
  const maintenant = o.maintenant ?? ((): number => Date.now());
  const contexteTls =
    o.tls === undefined
      ? undefined
      : tls.createSecureContext({ key: o.tls.cle, cert: o.tls.certificat, minVersion: 'TLSv1.2' });
  const sockets = new Set<net.Socket>();
  const parAdresse = new Map<string, number>();
  const debit = new Map<string, { instants: number[]; journalise: boolean }>();

  const debitDepasse = (ip: string): { depasse: boolean; premiere: boolean } => {
    const t = maintenant();
    if (debit.size > 10_000) {
      for (const [k, v] of debit) if (v.instants.every((i) => t - i >= lim.fenetreMs)) debit.delete(k);
    }
    const e = debit.get(ip) ?? { instants: [], journalise: false };
    e.instants = e.instants.filter((i) => t - i < lim.fenetreMs);
    if (e.instants.length >= lim.debitMax) {
      const premiere = !e.journalise;
      e.journalise = true;
      debit.set(ip, e);
      return { depasse: true, premiere };
    }
    e.instants.push(t);
    e.journalise = false;
    debit.set(ip, e);
    return { depasse: false, premiere: false };
  };

  const consigner = (
    motif: Parameters<typeof journaliserRefusEntrant>[1]['motif'],
    p: { expediteur?: string; octets?: number } = {},
  ): Promise<void> =>
    journaliserRefusEntrant(o.pool, { motif, ...p }).catch((e: unknown) => {
      o.surErreur?.(e);
    });

  const serveur = net.createServer((brut) => {
    sockets.add(brut);
    let s: net.Socket = brut;
    const ip = normaliserIp(brut.remoteAddress ?? '');
    parAdresse.set(ip, (parAdresse.get(ip) ?? 0) + 1);
    let tampon: Buffer = Buffer.alloc(0);
    let occupe = false;
    let termine = false;
    let securise = false;
    let helo = '';
    let de: string | undefined;
    let destinataires: string[] = [];
    let donnees: Buffer[] | null = null;
    let octets = 0;
    let depasse = false;
    let nbMessages = 0;
    let erreurs = 0;
    let tropJournalise = false;

    const ecrire = (r: Reponse): void => {
      if (s.destroyed) return;
      const lignes = r.texte.split('\n');
      s.write(lignes.map((l, i) => `${String(r.code)}${i < lignes.length - 1 ? '-' : ' '}${l}`).join('\r\n') + '\r\n');
      if (r.fermer === true) {
        termine = true;
        s.end();
      }
    };
    const reinitialiser = (): void => {
      de = undefined;
      destinataires = [];
      donnees = null;
      octets = 0;
      depasse = false;
      tropJournalise = false;
    };
    const liberer = (): void => {
      if (termine && sockets.delete(brut)) {
        const n = (parAdresse.get(ip) ?? 1) - 1;
        if (n <= 0) parAdresse.delete(ip);
        else parAdresse.set(ip, n);
      }
    };
    const minuteur = setTimeout(() => {
      void consigner('SESSION_EXPIREE');
      ecrire({ code: 421, texte: '4.4.2 session trop longue', fermer: true });
      setTimeout(() => {
        brut.destroy();
      }, 500).unref();
    }, lim.sessionMs);
    brut.on('close', () => {
      clearTimeout(minuteur);
      if (donnees !== null) void consigner('TRANSFERT_INTERROMPU', { octets });
      termine = true;
      liberer();
    });
    const surErreurSocket = (): void => {
      brut.destroy();
    };
    brut.on('error', surErreurSocket);

    const accueillir = (): void => {
      const nb = parAdresse.get(ip) ?? 0;
      if (nb > lim.connexionsParAdresse || sockets.size > lim.connexionsMax) {
        void consigner('DEBIT_DEPASSE');
        ecrire({ code: 421, texte: '4.7.0 trop de connexions', fermer: true });
        return;
      }
      void (async () => {
        try {
          const ctx = o.contexte();
          const motif = await motifFermeture(o.pool, ctx);
          if (motif !== null) {
            await consigner(motif);
            ecrire({ code: 421, texte: '4.3.2 service indisponible', fermer: true });
            return;
          }
          ecrire({ code: 220, texte: `${ctx.config.domaineRelais ?? 'relais'} ESMTP pret` });
        } catch (e) {
          o.surErreur?.(e);
          ecrire({ code: 421, texte: '4.3.0 service indisponible', fermer: true });
        }
      })();
    };

    const finDeMessage = async (): Promise<Reponse> => {
      const expediteur = de ?? '';
      const liste = destinataires;
      const trop = depasse;
      const taille = octets;
      const morceaux = donnees ?? [];
      reinitialiser();
      if (trop) {
        await consigner('TAILLE', { expediteur, octets: taille });
        return { code: 552, texte: '5.3.4 message trop grand' };
      }
      let message = Buffer.concat(morceaux);
      const ctx = o.contexte();
      if (politique !== 'none') {
        const v = await evaluerAuthenticite(resolveur, {
          ip,
          helo,
          expediteur,
          message,
          domaineRelais: ctx.config.domaineRelais ?? '',
          maintenant: new Date(maintenant()),
        });
        if (!v.authentifie && politique === 'refuser') {
          await consigner('AUTHENTICITE_ECHEC', { expediteur, octets: taille });
          return v.temporaire
            ? { code: 451, texte: '4.7.0 verification impossible, reessayez plus tard' }
            : { code: 550, texte: '5.7.1 expediteur non authentifie' };
        }
        message = Buffer.concat([
          Buffer.from(`${v.entete}\r\n`, 'latin1'),
          retirerEntetes(message, ['authentication-results']),
        ]);
      }
      let livres = 0;
      let premierRefus: string | undefined;
      for (const dest of liste) {
        const r = await router(o.pool, ctx, o.livraison, { destinataire: dest, expediteur, message });
        if (r.issue === 'LIVRE') livres++;
        else premierRefus ??= r.motif;
      }
      if (livres > 0) return { code: 250, texte: '2.0.0 message accepte' };
      if (premierRefus !== undefined && FERMETURES.has(premierRefus))
        return { code: 421, texte: '4.3.2 service indisponible', fermer: true };
      if (premierRefus === 'TAILLE') return { code: 552, texte: '5.3.4 message trop grand' };
      if (
        premierRefus === 'ALIAS_INCONNU' ||
        premierRefus === 'ARRET_ORGANISATION' ||
        premierRefus === 'ORGANISATION_INACTIVE'
      )
        return { code: 550, texte: '5.1.1 destinataire inconnu' };
      return { code: 554, texte: '5.6.0 message refuse' };
    };

    const commande = async (ligne: string): Promise<Reponse | undefined> => {
      if (ligne.length > 1000) return { code: 500, texte: '5.5.2 ligne trop longue' };
      const mot = /^[A-Za-z]+/.exec(ligne)?.[0]?.toUpperCase() ?? '';
      const arg = ligne.slice(mot.length).trim();
      const mauvais = (r: Reponse): Reponse =>
        ++erreurs > lim.erreursMax ? { code: 421, texte: '4.7.0 trop d erreurs', fermer: true } : r;
      switch (mot) {
        case 'EHLO':
        case 'HELO': {
          if (!NOM_HELO.test(arg)) return mauvais({ code: 501, texte: '5.5.4 nom attendu' });
          helo = arg;
          reinitialiser();
          const nom = o.contexte().config.domaineRelais ?? 'relais';
          if (mot === 'HELO') return { code: 250, texte: nom };
          const lignes = [nom, `SIZE ${String(lim.tailleMax)}`, '8BITMIME'];
          if (contexteTls !== undefined && !securise) lignes.push('STARTTLS');
          return { code: 250, texte: lignes.join('\n') };
        }
        case 'STARTTLS': {
          if (contexteTls === undefined) return mauvais({ code: 502, texte: '5.5.1 STARTTLS non offert' });
          if (securise || arg !== '') return mauvais({ code: 503, texte: '5.5.1 sequence invalide' });
          if (tampon.length > 0) {
            // Commandes glissées derrière STARTTLS : jamais rejouées sous TLS (injection).
            return { code: 421, texte: '4.7.0 sequence invalide', fermer: true };
          }
          ecrire({ code: 220, texte: '2.0.0 pret pour TLS' });
          brut.removeListener('data', surDonnees);
          const t = new tls.TLSSocket(brut, { isServer: true, secureContext: contexteTls });
          t.on('data', surDonnees);
          t.on('error', surErreurSocket);
          s = t;
          securise = true;
          helo = '';
          reinitialiser();
          return;
        }
        case 'MAIL': {
          if (helo === '') return mauvais({ code: 503, texte: '5.5.1 EHLO attendu' });
          if (contexteTls !== undefined && !securise) {
            await consigner('TLS_EXIGE');
            return mauvais({ code: 530, texte: '5.7.0 STARTTLS requis' });
          }
          if (de !== undefined) return mauvais({ code: 503, texte: '5.5.1 une transaction a la fois' });
          const m = /^FROM:\s*<([^<>\s]*)>((?:\s+[A-Za-z0-9]+=\S*)*)\s*$/i.exec(arg);
          if (m === null || (m[1] !== '' && !ADRESSE.test(m[1] as string)))
            return mauvais({ code: 501, texte: '5.1.7 expediteur invalide' });
          const taille = /\sSIZE=(\d+)/i.exec(m[2] ?? '')?.[1];
          if (taille !== undefined && Number(taille) > lim.tailleMax) {
            await consigner('TAILLE', { expediteur: m[1] as string });
            return { code: 552, texte: '5.3.4 message trop grand' };
          }
          if (nbMessages >= lim.messagesParConnexion)
            return { code: 421, texte: '4.7.0 trop de messages sur cette connexion', fermer: true };
          const d = debitDepasse(ip);
          if (d.depasse) {
            if (d.premiere) await consigner('DEBIT_DEPASSE', { expediteur: m[1] as string });
            return { code: 451, texte: '4.7.1 debit depasse, reessayez plus tard' };
          }
          de = (m[1] as string).toLowerCase();
          destinataires = [];
          return { code: 250, texte: '2.1.0 ok' };
        }
        case 'RCPT': {
          if (de === undefined) return mauvais({ code: 503, texte: '5.5.1 MAIL attendu' });
          const m = /^TO:\s*<([^<>\s]+)>(?:\s+[A-Za-z0-9]+=\S*)*\s*$/i.exec(arg);
          if (m === null || !ADRESSE.test(m[1] as string))
            return mauvais({ code: 501, texte: '5.1.3 destinataire invalide' });
          const dest = (m[1] as string).toLowerCase();
          if (destinataires.length >= lim.destinatairesMax) {
            if (!tropJournalise) {
              tropJournalise = true;
              await consigner('TROP_DE_DESTINATAIRES', { expediteur: de });
            }
            return { code: 452, texte: '4.5.3 trop de destinataires' };
          }
          const debut = maintenant();
          let accepte: boolean;
          try {
            accepte = await destinataireAccepte(o.pool, o.contexte(), dest);
          } catch (e) {
            o.surErreur?.(e);
            return { code: 451, texte: '4.3.0 erreur temporaire' };
          }
          const reste = lim.delaiRcptMs - (maintenant() - debut);
          if (reste > 0) await attendre(reste);
          if (!accepte) {
            await consigner('ALIAS_INCONNU', { expediteur: de });
            return mauvais({ code: 550, texte: '5.1.1 destinataire inconnu' });
          }
          if (!destinataires.includes(dest)) destinataires.push(dest);
          return { code: 250, texte: '2.1.5 ok' };
        }
        case 'DATA': {
          if (de === undefined || destinataires.length === 0)
            return mauvais({ code: de === undefined ? 503 : 554, texte: '5.5.1 aucun destinataire valide' });
          if (arg !== '') return mauvais({ code: 501, texte: '5.5.4 pas d argument' });
          donnees = [];
          octets = 0;
          depasse = false;
          nbMessages++;
          return { code: 354, texte: 'envoyez, terminez par <CRLF>.<CRLF>' };
        }
        case 'RSET':
          reinitialiser();
          return { code: 250, texte: '2.0.0 ok' };
        case 'NOOP':
          return { code: 250, texte: '2.0.0 ok' };
        case 'QUIT':
          return { code: 221, texte: '2.0.0 au revoir', fermer: true };
        case 'VRFY':
        case 'EXPN':
          return mauvais({ code: 502, texte: '5.5.1 commande non offerte' });
        default:
          return mauvais({ code: 500, texte: '5.5.1 commande inconnue' });
      }
    };

    const ligneDeDonnees = async (l: Buffer): Promise<void> => {
      if (l.length === 1 && l[0] === 0x2e) {
        const r = await finDeMessage();
        ecrire(r);
        return;
      }
      const utile = l.length > 0 && l[0] === 0x2e ? l.subarray(1) : l;
      octets += utile.length + 2;
      if (octets > lim.tailleMax) {
        depasse = true;
        donnees = [];
      } else if (!depasse) donnees?.push(Buffer.concat([utile, Buffer.from('\r\n')]));
    };

    const pomper = async (): Promise<void> => {
      if (occupe) return;
      occupe = true;
      try {
        for (;;) {
          if (termine || s.destroyed) return;
          const i = tampon.indexOf('\r\n');
          if (i < 0) {
            if (tampon.length > 1_000_000) brut.destroy(); // ligne sans fin : abandon
            return;
          }
          const l = tampon.subarray(0, i);
          tampon = tampon.subarray(i + 2);
          if (donnees !== null) await ligneDeDonnees(l);
          else {
            const r = await commande(l.toString('latin1'));
            if (r !== undefined) ecrire(r);
          }
        }
      } catch (e) {
        o.surErreur?.(e);
        reinitialiser();
        ecrire({ code: 451, texte: '4.3.0 erreur temporaire, reessayez', fermer: false });
      } finally {
        occupe = false;
      }
    };
    function surDonnees(d: Buffer): void {
      tampon = Buffer.concat([tampon, d]);
      void pomper();
    }
    brut.on('data', surDonnees);
    accueillir();
  });

  await new Promise<void>((ok, ko) => {
    serveur.once('error', ko);
    serveur.listen(ecoute.port, ecoute.hote, ok);
  });
  return {
    port: (serveur.address() as net.AddressInfo).port,
    fermer: () =>
      new Promise<void>((ok) => {
        serveur.close(() => {
          ok();
        });
        for (const s of sockets) s.destroy();
      }),
  };
}

// ── Remise dans la boîte interne : LMTP (RFC 2033) vers le serveur de courriel interne ───────────────────────────────

/** Remise LMTP vers `hote:port` du serveur de courriel interne (T5-03, ADR-48) : protocole, pas un composant choisi. */
export function livraisonLmtp(p: { hote: string; port: number; delaiMs?: number }): LivraisonInterne {
  return {
    livrer: ({ boiteInterne, message }) =>
      new Promise<void>((ok, ko) => {
        const sock = net.connect(p.port, p.hote);
        let tampon = '';
        const attendues: ((code: number, ligne: string) => void)[] = [];
        let fini = false;
        const fin = (e?: Error): void => {
          if (fini) return;
          fini = true;
          sock.destroy();
          if (e === undefined) ok();
          else ko(e);
        };
        sock.setTimeout(p.delaiMs ?? 15_000, () => {
          fin(new Error('LMTP : délai dépassé'));
        });
        sock.on('error', fin);
        sock.on('close', () => {
          fin(new Error('LMTP : connexion fermée'));
        });
        const lire = (): Promise<number> =>
          new Promise((r) => {
            attendues.push((c) => {
              r(c);
            });
          });
        sock.on('data', (d: Buffer) => {
          tampon += d.toString('latin1');
          let i: number;
          while ((i = tampon.indexOf('\r\n')) >= 0) {
            const l = tampon.slice(0, i);
            tampon = tampon.slice(i + 2);
            if (/^\d{3} /.test(l)) attendues.shift()?.(Number(l.slice(0, 3)), l);
          }
        });
        void (async () => {
          try {
            const exiger = async (attendu: number, quoi: string): Promise<void> => {
              if ((await lire()) !== attendu) throw new Error(`LMTP : ${quoi} refusé`);
            };
            await exiger(220, 'accueil');
            sock.write('LHLO pont-courriel\r\n');
            await exiger(250, 'LHLO');
            sock.write('MAIL FROM:<>\r\n');
            await exiger(250, 'MAIL');
            sock.write(`RCPT TO:<${boiteInterne}>\r\n`);
            await exiger(250, 'RCPT');
            sock.write('DATA\r\n');
            await exiger(354, 'DATA');
            const texte = message.toString('latin1').replace(/(^|\r\n)\./g, '$1..');
            sock.write(`${texte}${texte.endsWith('\r\n') ? '' : '\r\n'}.\r\n`);
            await exiger(250, 'message');
            sock.write('QUIT\r\n');
            fin();
          } catch (e) {
            fin(e as Error);
          }
        })();
      }),
  };
}

// ── Réglages de l'environnement (références de fichiers, jamais de clé dans le dépôt) ───────────────────────────────

type Env = Readonly<Record<string, string | undefined>>;

export interface ReglagesEntrant {
  readonly ecoute: { hote: string; port: number };
  readonly livraison: { hote: string; port: number };
  readonly tls?: { cle: string; certificat: string };
  readonly politique: PolitiqueAuthenticite;
}

/** Lit les variables du récepteur ; lève (le service ne démarre pas) si une valeur obligatoire manque ou est mal formée. */
export function entrantDeLEnvironnement(env: Env): ReglagesEntrant {
  const v = (n: string): string | undefined => {
    const x = env[n]?.trim();
    return x === undefined || x === '' ? undefined : x;
  };
  const ecoute = hotePort(v('SOUVERAIN_PONT_ENTRANT_ECOUTE'), true);
  if (ecoute === undefined) throw new Error('SOUVERAIN_PONT_ENTRANT_ECOUTE : hôte:port attendu');
  const livraison = hotePort(v('SOUVERAIN_PONT_ENTRANT_LIVRAISON'), true);
  if (livraison === undefined) throw new Error('SOUVERAIN_PONT_ENTRANT_LIVRAISON : hôte:port attendu');
  const pol = v('SOUVERAIN_PONT_ENTRANT_AUTHENTICITE') ?? 'marquer';
  if (pol !== 'none' && pol !== 'marquer' && pol !== 'refuser')
    throw new Error('SOUVERAIN_PONT_ENTRANT_AUTHENTICITE : none, marquer ou refuser');
  const cle = v('SOUVERAIN_PONT_ENTRANT_TLS_CLE');
  const cert = v('SOUVERAIN_PONT_ENTRANT_TLS_CERT');
  if ((cle === undefined) !== (cert === undefined))
    throw new Error('SOUVERAIN_PONT_ENTRANT_TLS_CLE et SOUVERAIN_PONT_ENTRANT_TLS_CERT vont ensemble');
  return {
    ecoute,
    livraison,
    politique: pol,
    ...(cle !== undefined && cert !== undefined
      ? { tls: { cle: readFileSync(cle, 'utf8'), certificat: readFileSync(cert, 'utf8') } }
      : {}),
  };
}

export type { MotifRecepteur };
