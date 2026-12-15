/**
 * T2-05 — générateur de configuration des passerelles (PKI-03, PKI-07, PKI-08, SEC-10) : fonctions pures.
 * Le comportement réel (Caddy, Coraza, step-ca, keepalived) est jugé par passerelles-banc.test.ts.
 */
import { createHash } from 'node:crypto';
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  clePrefixe64,
  directivesCorps,
  empreinteRegistre,
  lignesCleDebit,
  nomZoneLimitation,
} from '../../apps/api/src/domaine/passerelles-limites.js';
import {
  controlerCibles,
  portePasserelle,
  SCRIPT_APPLICATION,
  type Executeur,
} from '../../apps/api/src/infra/passerelle-porte.js';
import {
  autoriteInterne,
  controlerRoute,
  derogationValide,
  genererConfiguration,
  niveauxWaf,
  repertoiresAcmeInternesDepuisEnvironnement,
  tourPasserelles,
  type EtatPlanificateur,
  type PortePasserelle,
  type DerogationWaf,
  type RoutePasserelle,
} from '../../apps/api/src/domaine/passerelles.js';

const J = 86_400_000;
const T0 = new Date('2026-12-01T00:00:00Z');
const apres = (jours: number): Date => new Date(T0.getTime() + jours * J);
const route = (o: Partial<RoutePasserelle> = {}): RoutePasserelle => ({
  nom: 'boutique.bni',
  amont: '10.42.0.7:8080',
  enLigneLe: T0,
  niveauCrs: 2,
  websocket: false,
  corpsMaxOctets: 1_048_576,
  debitParMinute: 120,
  actif: true,
  ...o,
});
const derog = (o: Partial<DerogationWaf> = {}): DerogationWaf => ({
  nom: 'boutique.bni',
  niveauBloquantMax: 1,
  motif: 'faux positifs du formulaire de commande',
  approuveePar: 'responsable sécurité (essai)',
  approuveeLe: apres(10),
  valableJusqu: apres(40),
  ...o,
});
const REPERTOIRE_INTERNE = 'https://ca.region-b.bni:9000/acme/acme/directory';
/** Options d'une passerelle dont l'autorité est DÉCLARÉE interne par le déploiement (liste d'environnement). */
const options = (maintenant: Date) => ({
  maintenant,
  socketAdmin: '/run/passerelle/admin.sock',
  dossierJournal: '/var/log/passerelle',
  dossierDonnees: '/data',
  acme: {
    repertoire: REPERTOIRE_INTERNE,
    racine: '/etc/passerelle/racine.pem',
    eab: false,
  },
  repertoiresAcmeInternes: new Set([REPERTOIRE_INTERNE]),
});

describe('SEC-10 / E-10 §5 — niveaux CRS par site', () => {
  it('SEC-10 : à la mise en ligne, le niveau 1 bloque et les niveaux supérieurs sont seulement évalués (détection)', () => {
    const n = niveauxWaf(route({ niveauCrs: 3 }), [], apres(0));
    expect(n).toMatchObject({ blocage: 1, detection: 3, raison: 'mise_en_ligne' });
    expect(niveauxWaf(route({ niveauCrs: 3 }), [], new Date(apres(14).getTime() - 1)).blocage).toBe(1);
  });

  it('SEC-10 : à J+14 pile, les niveaux supérieurs bloquent d’eux-mêmes, et la prochaine bascule est annoncée avant', () => {
    expect(niveauxWaf(route(), [], apres(0)).prochaineBascule).toEqual(apres(14));
    expect(niveauxWaf(route(), [], apres(14))).toMatchObject({ blocage: 2, detection: 2, raison: 'cible_atteinte' });
    expect(niveauxWaf(route(), [], apres(14)).prochaineBascule).toBeNull();
  });

  it('SEC-10 : une dérogation approuvée et datée retient le blocage au niveau indiqué, jusqu’à sa date de fin', () => {
    const d = derog();
    expect(niveauxWaf(route(), [d], apres(20))).toMatchObject({ blocage: 1, raison: 'derogation' });
    expect(niveauxWaf(route(), [d], apres(20)).prochaineBascule).toEqual(apres(40));
    expect(niveauxWaf(route(), [d], apres(40)).blocage).toBe(2);
  });

  it('SEC-10 : une dérogation non approuvée, sans date de fin utile, révoquée, d’un autre site ou pas encore en vigueur est ignorée', () => {
    const cas: DerogationWaf[] = [
      derog({ approuveePar: '  ' }),
      derog({ motif: 'court' }),
      derog({ valableJusqu: apres(14) }),
      derog({ revoqueeLe: apres(15) }),
      derog({ nom: 'autre.bni' }),
      derog({ approuveeLe: apres(30) }),
      derog({ valableJusqu: new Date('invalide') }),
    ];
    for (const d of cas) expect(niveauxWaf(route(), [d], apres(20)).blocage, JSON.stringify(d)).toBe(2);
    expect(derogationValide(derog(), apres(20))).toBe(true);
    // SEC-10 : approbateur et demandeur distincts (droits.yaml : approbation_distincte).
    expect(derogationValide(derog({ demandeePar: 'Alice', approuveePar: ' alice ' }), apres(20))).toBe(false);
    expect(derogationValide(derog({ demandeePar: 'alice', approuveePar: 'bruno' }), apres(20))).toBe(true);
    expect(derogationValide(derog({ niveauBloquantMax: 4 }), apres(20))).toBe(false);
  });

  it('SEC-10 : la dérogation ne peut que retenir le blocage, jamais le relever au-dessus du niveau visé', () => {
    expect(niveauxWaf(route({ niveauCrs: 2 }), [derog({ niveauBloquantMax: 3 })], apres(20)).blocage).toBe(2);
  });

  it('SEC-10 : les niveaux sortent dans la configuration (SecAction CRS), et la régénération est annoncée à J+14', () => {
    const avant = genererConfiguration([route({ niveauCrs: 3 })], [], options(apres(1)));
    expect(avant.caddyfile).toContain('setvar:tx.blocking_paranoia_level=1"');
    expect(avant.caddyfile).toContain('setvar:tx.detection_paranoia_level=3"');
    expect(avant.prochaineGeneration).toEqual(apres(14));
    const plus = genererConfiguration([route({ niveauCrs: 3 })], [], options(apres(15)));
    expect(plus.caddyfile).toContain('setvar:tx.blocking_paranoia_level=3"');
    expect(plus.prochaineGeneration).toBeNull();
    const d = genererConfiguration([route()], [derog({ valableJusqu: apres(30) })], options(apres(20)));
    expect(d.caddyfile).toContain('setvar:tx.blocking_paranoia_level=1"');
    expect(d.prochaineGeneration).toEqual(apres(30));
  });

  it('SEC-10 : une dérogation écartée est signalée, pas ignorée en silence', () => {
    const c = genererConfiguration([route()], [derog({ approuveePar: '' })], options(apres(20)));
    expect(c.anomalies.join()).toContain('dérogation ignorée');
  });
});

describe('PKI-07 — configuration générée depuis le registre, valeurs validées', () => {
  it('PKI-07 / E-14 §1 : l’amont doit être une adresse IP littérale ; un nom, une boucle locale ou une injection sont refusés', () => {
    expect(controlerRoute(route())).toEqual([]);
    expect(controlerRoute(route({ amont: '[2001:db8::7]:8080' }))).toEqual([]);
    for (const amont of [
      'locataire.example:80',
      '127.0.0.1:80',
      '169.254.169.254:80',
      '10.0.0.1',
      '10.0.0.1:99999',
      '10.0.0.1:80\n}',
      '[::1]:80',
    ])
      expect(controlerRoute(route({ amont })).length, amont).toBeGreaterThan(0);
  });

  it('PKI-07 / E-14 §1 : les IPv6 qui enveloppent une IPv4 (mappée, compatible, NAT64) sont jugées sur l’IPv4 ; ::1, fe80::, fc00::/7, 0.0.0.0, 169.254/16, 127/8, 6to4 refusés', () => {
    const refusees = [
      '[::ffff:7f00:1]:80', // 127.0.0.1 mappée
      '[::ffff:a9fe:a9fe]:80', // 169.254.169.254 (métadonnées) mappée
      '[::ffff:127.0.0.1]:80',
      '[::ffff:0:0]:80',
      '[::ffff:e000:1]:80', // 224.0.0.1
      '[0:0:0:0:0:ffff:7f00:1]:80',
      '[::7f00:1]:80', // IPv4-compatible
      '[::]:80',
      '[::1]:80',
      '[0:0:0:0:0:0:0:1]:80',
      '[fe80::1]:80',
      '[febf::1]:80',
      '[fc00::1]:80',
      '[fd12:3456::7]:80',
      '[ff02::1]:80',
      '[64:ff9b::7f00:1]:80', // NAT64 vers 127.0.0.1
      '[64:ff9b::a9fe:a9fe]:80',
      '[::ffff:0:7f00:1]:80', // IPv4 « traduite » (::ffff:0:0:0/96) : 127.0.0.1
      '[::ffff:0:a9fe:a9fe]:80',
      '[0:0:0:0:ffff:0:7f00:1]:80',
      '[::ffff:0:127.0.0.1]:80',
      '[64:ff9b:1::7f00:1]:80', // NAT64 à usage local (64:ff9b:1::/48)
      '[64:ff9b:1:0:0:0:7f00:1]:80',
      '[64:ff9b:1:ffff::1]:80',
      '[2001:0:4136:e378:8000:63bf:3fff:fdd2]:80', // Teredo
      '[fec0::1]:80', // site-local déprécié
      '[100::1]:80', // rejet (RFC 6666)
      '[fe80::1%25eth0]:80', // zone
      '[2002:7f00:1::1]:80', // 6to4
      '0.0.0.0:80',
      '0.1.2.3:80',
      '127.255.255.254:80',
      '169.254.0.1:80',
      '224.0.0.1:80',
      '255.255.255.255:80',
    ];
    for (const amont of refusees) expect(controlerRoute(route({ amont })).length, amont).toBeGreaterThan(0);
    for (const amont of [
      '[::ffff:0a2a:7]:80', // 10.42.0.7 mappée : permise, comme l'IPv4
      '[64:ff9b::a2a:7]:80',
      '[2001:db8::7]:80',
      '[2a01:4f8::1]:80',
      '10.42.0.7:80',
      '172.16.0.1:80',
      '192.168.1.1:80',
    ])
      expect(controlerRoute(route({ amont })), amont).toEqual([]);
  });

  it('PKI-07 : un nom qui ouvrirait une directive (retour à la ligne, accolade, espace) n’entre jamais dans le fichier', () => {
    const mauvais = route({ nom: 'x.bni {\n\tadmin :2019\n}\ny.bni' });
    const c = genererConfiguration([mauvais, route()], [], options(apres(20)));
    expect(c.caddyfile).not.toContain('admin :2019');
    expect(c.caddyfile).toContain('boutique.bni {');
    expect(c.anomalies.join()).toContain('route écartée');
  });

  it('PKI-07 : sortie déterministe et triée ; routes inactives et doublons exclus', () => {
    const a = route({ nom: 'a.bni' });
    const b = route({ nom: 'b.bni' });
    const x = genererConfiguration([b, a, route({ nom: 'c.bni', actif: false }), a], [], options(apres(20)));
    expect(x.caddyfile).toBe(genererConfiguration([a, b], [], options(apres(20))).caddyfile);
    expect(x.caddyfile.indexOf('a.bni {')).toBeLessThan(x.caddyfile.indexOf('b.bni {'));
    expect(x.caddyfile).not.toContain('c.bni');
    expect(x.anomalies.join()).toContain('route en double');
  });

  it('PKI-07 : l’API d’administration n’écoute que sur une socket unix de mode 0700, jamais sur le réseau', () => {
    const c = genererConfiguration([route()], [], options(apres(20))).caddyfile;
    expect(c).toContain('admin unix//run/passerelle/admin.sock|0700');
    expect(c).not.toMatch(/admin\s+(:|localhost|\d)/);
    expect(() => genererConfiguration([route()], [], { ...options(apres(20)), socketAdmin: '/run/x y' })).toThrow();
    expect(() =>
      genererConfiguration([route()], [], { ...options(apres(20)), socketAdmin: '/run/../etc/x' }),
    ).toThrow();
  });

  it('PKI-07 : sans autorité de certificats configurée, aucune configuration n’est produite', () => {
    const { maintenant, socketAdmin, dossierJournal, dossierDonnees } = options(apres(20));
    const sans = { maintenant, socketAdmin, dossierJournal, dossierDonnees };
    expect(() => genererConfiguration([route()], [], sans)).toThrow('aucune autorité');
  });
});

describe('PKI-03 / PKI-08 — contenu de la configuration', () => {
  const c = genererConfiguration([route({ websocket: true })], [], options(apres(20))).caddyfile;

  it('PKI-03 : TLS 1.2 au minimum (1.3 admis), certificats par ACME vers l’autorité de la région, sans DNS-01 (E-18 §3)', () => {
    expect(c).toContain('protocols tls1.2 tls1.3');
    expect(c).toContain('dir https://ca.region-b.bni:9000/acme/acme/directory');
    expect(c).toContain('trusted_roots /etc/passerelle/racine.pem');
    expect(c).not.toMatch(/\bdns\b|disable_http_challenge/);
    expect(c).not.toContain('auto_https off');
  });

  it('PKI-03 : le compte lié (EAB) vient de l’environnement, jamais de la configuration', () => {
    const e = genererConfiguration([route()], [], {
      ...options(apres(20)),
      acme: { ...options(apres(20)).acme, eab: true },
    });
    expect(e.caddyfile).toContain('eab {env.PASSERELLE_EAB_ID} {env.PASSERELLE_EAB_MAC}');
  });

  it('PKI-08 : limite de débit, bornes de taille et de durée, en-têtes de sécurité, journal à conservation limitée', () => {
    expect(c).toContain('events 120');
    expect(c).toContain('max_size 1048576');
    expect(c).toContain('read_header 10s');
    expect(c).toContain('response_header_timeout 60s');
    expect(c).toContain('Strict-Transport-Security');
    expect(c).toContain('X-Content-Type-Options nosniff');
    expect(c).toContain('roll_keep_for 720h');
    expect(c).toContain('request>headers>Authorization delete');
    expect(c).toContain('request>headers>Cookie delete');
  });

  it('PKI-08 : les WebSockets ne passent que pour un site qui les déclare', () => {
    expect(c).not.toContain('@upgrade');
    const sans = genererConfiguration([route({ websocket: false })], [], options(apres(20))).caddyfile;
    expect(sans).toContain('@upgrade header Upgrade *websocket*');
  });

  it('PKI-08 : la conservation du journal est paramétrable', () => {
    const j = genererConfiguration([route()], [], { ...options(apres(20)), conservationJournalHeures: 48 }).caddyfile;
    expect(j).toContain('roll_keep_for 48h');
  });

  it('PKI-08 : le journal tourne aussi à l’âge (roll_interval), pour que la conservation vaille sur un site peu fréquenté', () => {
    expect(c).toContain('roll_interval 24h');
    const j = genererConfiguration([route()], [], { ...options(apres(20)), rotationJournalHeures: 6 }).caddyfile;
    expect(j).toContain('roll_interval 6h');
  });
});

describe('SEC-10 — planificateur : blocage automatique à J+14, horloge injectée', () => {
  it('SEC-10 : sans aucune action humaine, le tour qui atteint J+14 régénère et applique la configuration bloquante', async () => {
    let horloge = apres(1);
    const appliquees: string[] = [];
    const alertes: string[] = [];
    const porte: PortePasserelle = {
      lire: () =>
        Promise.resolve({ routes: [route({ niveauCrs: 3 })], derogations: [], extensionsAlignees: new Set<string>() }),
      appliquer: (c) => {
        appliquees.push(c);
        return Promise.resolve(0);
      },
    };
    const opts = (): Omit<ReturnType<typeof options>, 'maintenant'> => {
      const { maintenant: _m, ...reste } = options(horloge); // eslint-disable-line @typescript-eslint/no-unused-vars
      return reste;
    };
    const tour = (e: EtatPlanificateur): Promise<EtatPlanificateur> =>
      tourPasserelles(
        e,
        porte,
        opts,
        () => horloge,
        (m) => alertes.push(m),
      );
    let etat: EtatPlanificateur = { prochaineGeneration: null, appliquee: false };
    etat = await tour(etat); // premier tour : applique
    expect(appliquees).toHaveLength(1);
    expect(appliquees[0]).toContain('setvar:tx.blocking_paranoia_level=1"');
    expect(etat.prochaineGeneration).toEqual(apres(14));
    horloge = new Date(apres(14).getTime() - 1);
    etat = await tour(etat); // J+14 pas atteint : rien
    expect(appliquees).toHaveLength(1);
    horloge = apres(14);
    etat = await tour(etat); // J+14 atteint : régénère et applique
    expect(appliquees).toHaveLength(2);
    expect(appliquees[1]).toContain('setvar:tx.blocking_paranoia_level=3"');
    expect(etat.prochaineGeneration).toBeNull();
    horloge = apres(30);
    await tour(etat);
    expect(appliquees).toHaveLength(2);
    expect(alertes).toEqual([]);
  });

  it('SEC-10 : une application refusée est alertée et réessayée au tour suivant ; la fin d’une dérogation déclenche aussi une régénération', async () => {
    let horloge = apres(20);
    let code = 3;
    let n = 0;
    const alertes: string[] = [];
    const porte: PortePasserelle = {
      lire: () =>
        Promise.resolve({
          routes: [route()],
          derogations: [derog({ valableJusqu: apres(30) })],
          extensionsAlignees: new Set<string>(),
        }),
      appliquer: () => {
        n++;
        return Promise.resolve(code);
      },
    };
    const opts = (): Omit<ReturnType<typeof options>, 'maintenant'> => {
      const { maintenant: _m, ...reste } = options(horloge); // eslint-disable-line @typescript-eslint/no-unused-vars
      return reste;
    };
    const tour = (e: EtatPlanificateur): Promise<EtatPlanificateur> =>
      tourPasserelles(
        e,
        porte,
        opts,
        () => horloge,
        (m) => alertes.push(m),
      );
    let etat: EtatPlanificateur = { prochaineGeneration: null, appliquee: false };
    etat = await tour(etat);
    expect(alertes).toEqual(['passerelle : configuration non appliquée']);
    code = 0;
    etat = await tour(etat);
    expect(n).toBe(2);
    expect(etat.prochaineGeneration).toEqual(apres(30));
    horloge = apres(30);
    await tour(etat);
    expect(n).toBe(3);
  });
});

describe('DNS-18 (b) — aucun certificat public pour une extension alignée', () => {
  const LETS_ENCRYPT = 'https://acme-v02.api.letsencrypt.org/directory';
  /** Autorité publique : le répertoire n'est pas dans la liste interne (le champ `publique` n'existe plus). */
  const publique = (alignees?: ReadonlySet<string>, repertoire = LETS_ENCRYPT) => ({
    ...options(apres(20)),
    acme: { ...options(apres(20)).acme, repertoire },
    ...(alignees === undefined ? {} : { extensionsAlignees: alignees }),
  });

  it('DNS-18 : une autorité absente de la liste interne est PUBLIQUE : un nom d’extension alignée est écarté et signalé, les autres servis', () => {
    const c = genererConfiguration(
      [route({ nom: 'paiement.nete' }), route({ nom: 'boutique.bni' })],
      [],
      publique(new Set(['nete'])),
    );
    expect(c.caddyfile).not.toContain('paiement.nete');
    expect(c.caddyfile).toContain('boutique.bni');
    expect(c.anomalies.some((a) => a.includes('paiement.nete') && a.includes('DNS-18'))).toBe(true);
  });

  it('DNS-18 : sans aucune déclaration de l’appelant, Let’s Encrypt n’obtient jamais paiement.nete (garde-fou fermé par défaut)', () => {
    const o = {
      maintenant: apres(20),
      socketAdmin: '/run/passerelle/admin.sock',
      dossierJournal: '/var/log/passerelle',
      dossierDonnees: '/data',
      acme: { repertoire: LETS_ENCRYPT, racine: '/etc/ssl/racine.pem', eab: false },
      extensionsAlignees: new Set(['nete']),
    };
    const c = genererConfiguration([route({ nom: 'paiement.nete' })], [], o);
    expect(c.caddyfile).not.toContain('paiement.nete');
    expect(c.anomalies.join('\n')).toContain('DNS-18');
  });

  it('DNS-18 : autorité publique (ou non déclarée interne) sans liste des extensions alignées : refus (échec fermé)', () => {
    expect(() => genererConfiguration([route()], [], publique())).toThrow(/DNS-18/);
    // liste interne vide ou absente : l'autorité de la région elle-même est alors traitée comme publique
    const { repertoiresAcmeInternes: _i, ...sansListe } = options(apres(20)); // eslint-disable-line @typescript-eslint/no-unused-vars
    expect(() => genererConfiguration([route()], [], sansListe)).toThrow(/DNS-18/);
    expect(() => genererConfiguration([route()], [], { ...sansListe, repertoiresAcmeInternes: new Set() })).toThrow(
      /DNS-18/,
    );
  });

  it('DNS-18 : un répertoire voisin de la liste interne (hôte, port, chemin) reste PUBLIC : correspondance à l’identique', () => {
    const interne = new Set([REPERTOIRE_INTERNE]);
    expect(autoriteInterne({ repertoire: REPERTOIRE_INTERNE, racine: '/r', eab: false }, interne)).toBe(true);
    for (const r of [
      'https://ca.region-b.bni:9001/acme/acme/directory',
      'https://ca.region-b.bni.example.org:9000/acme/acme/directory',
      'https://ca.region-b.bni:9000/acme/acme/directory2',
      'https://CA.region-b.bni:9000/acme/acme/directory',
    ])
      expect(autoriteInterne({ repertoire: r, racine: '/r', eab: false }, interne), r).toBe(false);
    expect(autoriteInterne({ repertoire: REPERTOIRE_INTERNE, racine: '/r', eab: false }, undefined)).toBe(false);
  });

  it('DNS-18 : la liste interne vient de la configuration d’environnement ; une valeur mal écrite est refusée', () => {
    const l = repertoiresAcmeInternesDepuisEnvironnement({
      PASSERELLE_ACME_INTERNES: ` ${REPERTOIRE_INTERNE} , https://ca.region-c.bni:9000/acme/acme/directory `,
    });
    expect([...l]).toEqual([REPERTOIRE_INTERNE, 'https://ca.region-c.bni:9000/acme/acme/directory']);
    expect(repertoiresAcmeInternesDepuisEnvironnement({}).size).toBe(0);
    expect(() =>
      repertoiresAcmeInternesDepuisEnvironnement({ PASSERELLE_ACME_INTERNES: 'http://ca:9000/x' }),
    ).toThrow();
  });

  it('DNS-18 : l’autorité interne de la région sert les noms des extensions alignées', () => {
    const c = genererConfiguration([route({ nom: 'paiement.nete' })], [], options(apres(20)));
    expect(c.caddyfile).toContain('paiement.nete');
  });

  it('DNS-18 : le planificateur lit les extensions alignées dans le registre à chaque tour (aucune valeur de l’appelant ne l’emporte)', async () => {
    const appliquees: string[] = [];
    const alertes: string[] = [];
    const porte: PortePasserelle = {
      lire: () =>
        Promise.resolve({
          routes: [route({ nom: 'paiement.nete' }), route({ nom: 'boutique.bni' })],
          derogations: [],
          extensionsAlignees: new Set(['nete']),
        }),
      appliquer: (c) => {
        appliquees.push(c);
        return Promise.resolve(0);
      },
    };
    const opts = () => {
      const { maintenant: _m, repertoiresAcmeInternes: _i, ...reste } = options(apres(20)); // eslint-disable-line @typescript-eslint/no-unused-vars
      // Mauvaise déclaration de l'appelant : liste vide d'extensions alignées.
      return { ...reste, acme: { ...reste.acme, repertoire: LETS_ENCRYPT }, extensionsAlignees: new Set<string>() };
    };
    await tourPasserelles(
      { prochaineGeneration: null, appliquee: false },
      porte,
      opts,
      () => apres(20),
      (m) => alertes.push(m),
    );
    expect(appliquees).toHaveLength(1);
    expect(appliquees[0]).not.toContain('paiement.nete');
    expect(appliquees[0]).toContain('boutique.bni');
    expect(alertes).toEqual(['passerelle : anomalies de configuration']);
  });
});

describe('PKI-08 — zones de limitation injectives, clé IPv6 au /64, borne de corps du pare-feu', () => {
  const zones = (c: string): string[] => [...c.matchAll(/zone (s_[0-9a-f]+) \{/g)].map((m) => m[1] ?? '');

  it('PKI-08 : deux noms distincts (a-b.bni et a.b.bni) ont deux zones distinctes ; le nom de zone est l’hexadécimal du nom', () => {
    const c = genererConfiguration([route({ nom: 'a-b.bni' }), route({ nom: 'a.b.bni' })], [], options(apres(20)));
    const z = zones(c.caddyfile);
    expect(z).toHaveLength(2);
    expect(new Set(z).size).toBe(2);
    expect(nomZoneLimitation('a.b.bni')).toBe(`s_${Buffer.from('a.b.bni').toString('hex')}`);
    fc.assert(
      fc.property(fc.stringMatching(/^[a-z0-9.-]{3,40}$/), fc.stringMatching(/^[a-z0-9.-]{3,40}$/), (x, y) => {
        expect(nomZoneLimitation(x) === nomZoneLimitation(y)).toBe(x === y);
      }),
    );
  });

  /** Forme textuelle canonique de Go (RFC 5952) : minuscules, sans zéros de tête, plus longue plage nulle (≥ 2) en « :: ». */
  const canonique = (g: number[]): string => {
    let meilleur = { debut: -1, long: 0 };
    for (let i = 0; i < 8;) {
      if (g[i] !== 0) {
        i++;
        continue;
      }
      let j = i;
      while (j < 8 && g[j] === 0) j++;
      if (j - i > meilleur.long) meilleur = { debut: i, long: j - i };
      i = j;
    }
    const h = g.map((x) => x.toString(16));
    if (meilleur.long < 2) return h.join(':');
    return `${h.slice(0, meilleur.debut).join(':')}::${h.slice(meilleur.debut + meilleur.long).join(':')}`;
  };

  it('PKI-08 : toute IPv6 (forme canonique) a pour clé son préfixe /64 : deux adresses d’un même /64 partagent la clé, deux /64 distincts ont deux clés', () => {
    const groupe = fc.oneof(fc.constant(0), fc.integer({ min: 0, max: 0xffff }));
    const adresse = fc.array(groupe, { minLength: 8, maxLength: 8 });
    fc.assert(
      fc.property(adresse, adresse, (a, b) => {
        const attendue = (g: number[]): string =>
          g
            .slice(0, 4)
            .map((x) => x.toString(16))
            .join(':');
        expect(clePrefixe64(canonique(a))).toBe(attendue(a));
        // Même /64, autre interface : même clé.
        const memePrefixe = [...a.slice(0, 4), ...b.slice(4)];
        expect(clePrefixe64(canonique(memePrefixe))).toBe(clePrefixe64(canonique(a)));
        if (a.slice(0, 4).join() !== b.slice(0, 4).join())
          expect(clePrefixe64(canonique(b))).not.toBe(clePrefixe64(canonique(a)));
      }),
      { numRuns: 2000 },
    );
    // Cas qui ont déjà trompé des découpages naïfs : abréviation avant, au milieu, après la frontière du /64.
    for (const [ip, cle] of [
      ['2001:db8::1', '2001:db8:0:0'],
      ['2001:db8:0:1::5', '2001:db8:0:1'],
      ['2001:db8::1:0:0:1', '2001:db8:0:0'],
      ['::1', '0:0:0:0'],
      ['::', '0:0:0:0'],
      ['1::', '1:0:0:0'],
      ['1:2:3:4:5:6:7:8', '1:2:3:4'],
      ['1:2:3:4::8', '1:2:3:4'],
      ['1::5:6:7:8', '1:0:0:0'],
      ['0:0:0:1::7:8', '0:0:0:1'],
      ['a:b:c::1:2:3:4', 'a:b:c:0'],
    ] as const)
      expect(clePrefixe64(ip), ip).toBe(cle);
    // IPv4 : la clé est l'adresse elle-même.
    expect(clePrefixe64('203.0.113.9')).toBe('203.0.113.9');
  });

  it('PKI-08 : la configuration génère la clé par `map {remote_host}` et limite sur cette clé', () => {
    const c = genererConfiguration([route()], [], options(apres(20))).caddyfile;
    expect(c).toContain('map {remote_host} {cle_debit} {');
    expect(c).toContain('key {cle_debit}');
    expect(c).not.toContain('key {remote_host}');
    expect(lignesCleDebit('{remote_host}', '\t').at(-2)).toBe('\t\tdefault "{remote_host}"');
  });

  it('PKI-08 : la borne de corps du pare-feu suit celle du site (SecRequestBodyLimit et SecRequestBodyNoFilesLimit), après la configuration recommandée', () => {
    const c = genererConfiguration([route({ corpsMaxOctets: 26_214_400 })], [], options(apres(20))).caddyfile;
    expect(directivesCorps(26_214_400)).toEqual([
      'SecRequestBodyLimit 26214400',
      'SecRequestBodyNoFilesLimit 26214400',
    ]);
    const recommandee = c.indexOf('Include @coraza.conf-recommended');
    expect(recommandee).toBeGreaterThan(0);
    expect(c.indexOf('SecRequestBodyLimit 26214400')).toBeGreaterThan(recommandee);
    expect(c.indexOf('SecRequestBodyNoFilesLimit 26214400')).toBeGreaterThan(recommandee);
    expect(c.indexOf('SecRequestBodyLimit 26214400')).toBeLessThan(c.indexOf('SecRuleEngine On'));
  });
});

describe('SEC-10 / PKI-07 — planificateur : le registre est relu à chaque tour', () => {
  const montage = () => {
    let horloge = apres(1);
    let registre = { routes: [route({ niveauCrs: 3 })], derogations: [] as DerogationWaf[] };
    const appliquees: string[] = [];
    let code = 0;
    const porte: PortePasserelle = {
      lire: () => Promise.resolve({ ...registre, extensionsAlignees: new Set<string>() }),
      appliquer: (c) => {
        appliquees.push(c);
        return Promise.resolve(code);
      },
    };
    const alertes: string[] = [];
    const tour = (e: EtatPlanificateur): Promise<EtatPlanificateur> =>
      tourPasserelles(
        e,
        porte,
        () => {
          const { maintenant: _m, ...reste } = options(horloge); // eslint-disable-line @typescript-eslint/no-unused-vars
          return reste;
        },
        () => horloge,
        (m) => alertes.push(m),
      );
    return {
      tour,
      appliquees,
      alertes,
      horloge: (h: Date) => (horloge = h),
      registre: (r: Partial<typeof registre>) => (registre = { ...registre, ...r }),
      code: (c: number) => (code = c),
    };
  };
  const initial: EtatPlanificateur = { prochaineGeneration: null, appliquee: false };

  it('SEC-10 : une nouvelle route, un site désactivé, une dérogation ajoutée puis révoquée sont appliqués au tour suivant, sans action humaine ; un registre inchangé n’applique rien', async () => {
    const m = montage();
    let e = await m.tour(initial);
    expect(m.appliquees).toHaveLength(1);
    e = await m.tour(e);
    expect(m.appliquees).toHaveLength(1); // inchangé : rien
    m.registre({ routes: [route({ niveauCrs: 3 }), route({ nom: 'neuve.bni' })] });
    e = await m.tour(e);
    expect(m.appliquees).toHaveLength(2);
    expect(m.appliquees[1]).toContain('neuve.bni {');
    m.registre({ routes: [route({ niveauCrs: 3 }), route({ nom: 'neuve.bni', actif: false })] });
    e = await m.tour(e);
    expect(m.appliquees[2]).not.toContain('neuve.bni');
    m.horloge(apres(20));
    m.registre({ routes: [route({ niveauCrs: 3 })], derogations: [derog({ valableJusqu: apres(40) })] });
    e = await m.tour(e);
    expect(m.appliquees[3]).toContain('setvar:tx.blocking_paranoia_level=1"');
    m.registre({ derogations: [derog({ valableJusqu: apres(40), revoqueeLe: apres(20) })] });
    e = await m.tour(e);
    expect(m.appliquees).toHaveLength(5);
    expect(m.appliquees[4]).toContain('setvar:tx.blocking_paranoia_level=3"');
    await m.tour(e);
    expect(m.appliquees).toHaveLength(5);
  });

  it('SEC-10 : un changement dont l’application échoue est alerté puis réessayé au tour suivant, registre inchangé ; J+14 reste appliqué à l’échéance', async () => {
    const m = montage();
    let e = await m.tour(initial);
    m.registre({ routes: [route({ niveauCrs: 3 }), route({ nom: 'neuve.bni' })] });
    m.code(3);
    e = await m.tour(e);
    expect(m.alertes).toEqual(['passerelle : configuration non appliquée']);
    m.code(0);
    e = await m.tour(e);
    expect(m.appliquees).toHaveLength(3);
    expect(m.appliquees[2]).toContain('neuve.bni {');
    m.horloge(apres(14));
    await m.tour(e);
    expect(m.appliquees).toHaveLength(4);
    expect(m.appliquees[3]).toContain('setvar:tx.blocking_paranoia_level=3"');
  });

  it('SEC-10 : l’empreinte du registre change avec toute route ou dérogation, et pas avec l’ordre des clés', () => {
    const a = empreinteRegistre({ routes: [route()], derogations: [derog()] });
    expect(empreinteRegistre({ derogations: [derog()], routes: [route()] })).toBe(a);
    expect(empreinteRegistre({ routes: [route({ debitParMinute: 121 })], derogations: [derog()] })).not.toBe(a);
    expect(empreinteRegistre({ routes: [route()], derogations: [derog({ revoqueeLe: apres(1) })] })).not.toBe(a);
    expect(a).toMatch(/^[0-9a-f]{64}$/);
    expect(createHash('sha256').update('x').digest('hex')).toHaveLength(64);
  });

  it('PKI-07 : la porte lit le registre et lance appliquer.sh sur CHAQUE passerelle de la région (configuration sur l’entrée standard) ; le premier code non nul est rendu', async () => {
    const appels: { argv: readonly string[]; entree: string }[] = [];
    const codes = [0, 3];
    const executer: Executeur = (argv, entree) => {
      appels.push({ argv, entree });
      return Promise.resolve(codes.shift() ?? 0);
    };
    const porte = portePasserelle({
      pool: {} as never,
      region: 'region-b',
      cibles: [
        ['docker', 'exec', '-i', 'gw1'],
        ['kubectl', 'exec', '-i', 'pod', '--'],
      ],
      executer,
    });
    expect(await porte.appliquer('CONFIG')).toBe(3);
    expect(appels.map((a) => a.argv.slice(0, 4))).toEqual([
      ['docker', 'exec', '-i', 'gw1'],
      ['kubectl', 'exec', '-i', 'pod'],
    ]);
    expect(appels.every((a) => a.entree === 'CONFIG' && a.argv.at(-1) === SCRIPT_APPLICATION)).toBe(true);
    expect(SCRIPT_APPLICATION).toContain('appliquer.sh appliquer');
  });

  it('PKI-07 : des cibles vides, mal formées ou contenant un retour à la ligne sont refusées', () => {
    expect(() => controlerCibles([])).toThrow();
    expect(() => controlerCibles([[]])).toThrow();
    expect(() => controlerCibles([['docker', 'exec\n-i']])).toThrow();
    expect(() => controlerCibles('docker exec gw')).toThrow();
    expect(controlerCibles([['docker', 'exec', '-i', 'gw']])).toEqual([['docker', 'exec', '-i', 'gw']]);
  });
});
