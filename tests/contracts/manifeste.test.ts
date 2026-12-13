import { describe, expect, it } from 'vitest';
import {
  millicoeurs,
  octets,
  validerManifeste as validerAvecContexte,
  type Erreur,
  type Quotas,
} from '../../contracts/src/manifeste.js';

const REGISTRE = 'registre.internal';
const LARGES: Quotas = { memoireOctets: 2 ** 50, processeurMillicoeurs: 10 ** 9, disqueOctets: 2 ** 60 };
const validerManifeste = (doc: unknown, quotas: Quotas = LARGES): Erreur[] =>
  validerAvecContexte(doc, { quotas, registreInterne: REGISTRE });

const EMPREINTE = 'a'.repeat(64);

function manifeste(spec: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    apiVersion: 'souverain/v1',
    kind: 'Application',
    metadata: { name: 'boutiquekarim', organization: 'boutique-karim' },
    spec: {
      domain: 'boutiquekarim.bni',
      template: 'web-avec-base',
      class: 'argent',
      region: 'mere',
      source: { image: `registre.internal/boutique-karim/web@sha256:${EMPREINTE}` },
      port: 8080,
      resources: { limits: { cpu: '1', memory: '1Gi' } },
      services: {
        database: { engine: 'postgresql', quota: '5Gi' },
        objects: { quota: '10Gi', maxFileSize: '512Mi' },
        sessions: 'base',
      },
      health: { readiness: '/health/ready', liveness: '/health/live' },
      network: { egress: [] },
      offline: { level: 'aucun' },
      backup: { schedule: 'daily', retentionDays: 30 },
      ...spec,
    },
  };
}

const codes = (doc: unknown, quotas: Quotas = LARGES): string[] => validerManifeste(doc, quotas).map((e) => e.code);

describe('APP-04 — manifeste souverain.yaml validé par schéma', () => {
  it('APP-04 : un manifeste conforme est accepté sans erreur', () => {
    expect(validerManifeste(manifeste())).toEqual([]);
  });

  it('APP-04 : apiVersion et kind sont imposés', () => {
    expect(codes({ ...manifeste(), apiVersion: 'souverain/v2' })).toContain('SCHEMA_CONST');
    expect(codes({ ...manifeste(), kind: 'Deployment' })).toContain('SCHEMA_CONST');
  });

  it('APP-03 : les trois formats de source sont acceptés (image, dépôt Git, archive)', () => {
    expect(codes(manifeste({ source: { git: { repository: 'karim/boutique', commit: 'b'.repeat(40) } } }))).toEqual([]);
    const statique = manifeste({ class: 'statique', source: { archive: { sha256: 'c'.repeat(64) } } });
    const spec = statique['spec'] as Record<string, unknown>;
    for (const champ of ['port', 'resources', 'services', 'health']) Reflect.deleteProperty(spec, champ);
    expect(codes(statique)).toEqual([]);
  });

  it('APP-03 : une source ambiguë (image et dépôt) est refusée', () => {
    const src = { image: `r.internal/a/b@sha256:${EMPREINTE}`, git: { repository: 'a/b', commit: 'b'.repeat(40) } };
    expect(codes(manifeste({ source: src }))).not.toEqual([]);
  });
});

describe('APP-16 — champs inconnus, empreintes et quotas', () => {
  it('APP-16 : tout champ inconnu est refusé, à chaque niveau', () => {
    expect(codes({ ...manifeste(), extra: 1 })).toContain('SCHEMA_ADDITIONALPROPERTIES');
    expect(codes(manifeste({ inconnu: true }))).toContain('SCHEMA_ADDITIONALPROPERTIES');
    expect(codes(manifeste({ backup: { schedule: 'daily', retentionDays: 30, chiffrement: 'non' } }))).toContain(
      'SCHEMA_ADDITIONALPROPERTIES',
    );
  });

  it.each([
    'registre.internal/boutique/web:latest',
    'registre.internal/boutique/web',
    `registre.internal/boutique/web@sha256:${'a'.repeat(63)}`,
    `registre.internal/boutique/web@sha512:${'a'.repeat(64)}`,
    `registre.internal/boutique/web:1.0@sha256:${'A'.repeat(64)}`,
  ])('APP-16 et SEC-11 : image sans empreinte SHA-256 valide refusée (%s)', (image) => {
    expect(codes(manifeste({ source: { image } }))).toContain('SCHEMA_PATTERN');
  });

  const quotas: Quotas = { memoireOctets: octets('1Gi'), processeurMillicoeurs: 1000, disqueOctets: octets('20Gi') };

  it('APP-16 : les ressources dans les quotas sont acceptées', () => {
    expect(codes(manifeste(), quotas)).toEqual([]);
  });

  it('APP-16 : mémoire, processeur ou disque au-delà du quota refusés', () => {
    expect(codes(manifeste({ resources: { limits: { cpu: '1', memory: '2Gi' } } }), quotas)).toContain('QUOTA_MEMOIRE');
    expect(codes(manifeste({ resources: { limits: { cpu: '2', memory: '1Gi' } } }), quotas)).toContain(
      'QUOTA_PROCESSEUR',
    );
    const gros = { database: { engine: 'postgresql', quota: '15Gi' }, objects: { quota: '10Gi' } };
    expect(codes(manifeste({ services: gros }), quotas)).toContain('QUOTA_DISQUE');
  });
});

describe('Règles sémantiques du manifeste', () => {
  it('DAT-07 : SQLite refusé en classes Argent et Or, admis en Bronze', () => {
    const sqlite = { database: { engine: 'sqlite', quota: '1Gi' } };
    expect(codes(manifeste({ services: sqlite }))).toContain('SQLITE_CLASSE');
    expect(codes(manifeste({ class: 'or', services: sqlite }))).toContain('SQLITE_CLASSE');
    expect(codes(manifeste({ class: 'bronze', services: sqlite }))).toEqual([]);
  });

  it('DAT-16 : pas de volume local partagé en Argent et Or', () => {
    const volumes = [{ name: 'fichiers', size: '1Gi', mountPath: '/data' }];
    expect(codes(manifeste({ services: { volumes } }))).toContain('ETAT_LOCAL_PARTAGE');
    expect(codes(manifeste({ class: 'bronze', services: { volumes } }))).toEqual([]);
  });

  it('DAT-16 : en Argent et Or, le lieu des sessions est déclaré, dans la base ou le cache, jamais en mémoire', () => {
    const base = { database: { engine: 'postgresql', quota: '5Gi' } };
    for (const classe of ['argent', 'or']) {
      // Application sans volume dont les sessions vivent en mémoire d'instance : refusée.
      expect(codes(manifeste({ class: classe, services: { ...base, sessions: 'memoire' } }))).toEqual([
        'SESSIONS_EN_MEMOIRE',
      ]);
      // Pas de déclaration : refusée aussi (on ne devine pas).
      expect(codes(manifeste({ class: classe, services: base }))).toEqual(['SESSIONS_NON_DECLAREES']);
      expect(codes(manifeste({ class: classe, services: undefined }))).toContain('SESSIONS_NON_DECLAREES');
      // Sessions dans la base ou dans le cache déclarés : admises ; sans le service correspondant : refusées.
      expect(codes(manifeste({ class: classe, services: { ...base, sessions: 'base' } }))).toEqual([]);
      expect(
        codes(manifeste({ class: classe, services: { ...base, cache: { memory: '64Mi' }, sessions: 'cache' } })),
      ).toEqual([]);
      expect(codes(manifeste({ class: classe, services: { ...base, sessions: 'cache' } }))).toEqual([
        'SESSIONS_SANS_SERVICE',
      ]);
    }
    // Bronze n'est pas concernée.
    expect(codes(manifeste({ class: 'bronze', services: { ...base, sessions: 'memoire' } }))).toEqual([]);
  });

  it('CLU-10 et CLU-15 : limites requises, réservation jamais au-dessus de la limite, α < 1 refusé sans mesures', () => {
    expect(codes(manifeste({ resources: undefined }))).toContain('RESSOURCES_REQUISES');
    const sup = { requests: { cpu: '2', memory: '1Gi' }, limits: { cpu: '1', memory: '1Gi' } };
    expect(codes(manifeste({ resources: sup }))).toContain('RESERVATION_SUPERIEURE');
    const alpha = { requests: { cpu: '500m', memory: '512Mi' }, limits: { cpu: '1', memory: '1Gi' } };
    expect(codes(manifeste({ resources: alpha }))).toContain('ALPHA_NON_MESURE');
    const egal = { requests: { cpu: '500m', memory: '1Gi' }, limits: { cpu: '1', memory: '1Gi' } };
    expect(codes(manifeste({ resources: egal }))).toEqual([]);
  });

  it('Classe statique : ni port, ni ressources, ni services, ni sondes', () => {
    const doc = manifeste({ class: 'statique' });
    expect(codes(doc).filter((c) => c === 'STATIQUE_INCOMPATIBLE')).toHaveLength(4);
  });

  it('Hors statique : port et sondes requis', () => {
    expect(codes(manifeste({ port: undefined }))).toContain('PORT_REQUIS');
    expect(codes(manifeste({ health: undefined }))).toContain('SONDES_REQUISES');
  });

  it('APP-17 : niveaux hors connexion bornés ; le niveau A exige le SDK de synchronisation (E-23)', () => {
    expect(codes(manifeste({ offline: { level: 'X' } }))).toContain('SCHEMA_ENUM');
    expect(codes(manifeste({ offline: { level: 'A', routes: ['/', '/produit/*'] } }))).toContain('SDK_REQUIS');
    expect(codes(manifeste({ offline: { level: 'A', syncSdk: 'souverain-sync/v1', quotaMb: 100 } }))).toEqual([]);
    expect(codes(manifeste({ offline: { level: 'L', routes: ['catalogue'] } }))).toContain('SCHEMA_PATTERN');
  });

  it('BAK-01 : rétention d’au moins 30 jours (§16.1)', () => {
    expect(codes(manifeste({ backup: { schedule: 'daily', retentionDays: 29 } }))).toContain('SCHEMA_MINIMUM');
    expect(codes(manifeste({ backup: { schedule: 'weekly', retentionDays: 30 } }))).toContain('SCHEMA_ENUM');
  });

  it('SVC-11 : chaque sortie déclare un hôte, un port et un motif', () => {
    expect(codes(manifeste({ network: { egress: [{ host: 'api.exemple.org', port: 443 }] } }))).toContain(
      'SCHEMA_REQUIRED',
    );
    const sortie = { host: 'api.exemple.org', port: 443, reason: 'paiement des commandes' };
    expect(codes(manifeste({ network: { egress: [sortie] } }))).toEqual([]);
  });

  it('Un volume ne peut pas être monté sur un chemin système', () => {
    for (const mountPath of ['/proc', '/etc/passwd', '/sys/x', '/dev/sda', '/run/secrets']) {
      expect(
        codes(manifeste({ class: 'bronze', services: { volumes: [{ name: 'v1', size: '1Gi', mountPath }] } })),
      ).toContain('MONTAGE_SYSTEME');
    }
  });
});

describe('Unités de taille et de processeur', () => {
  it('convertit les tailles binaires et les processeurs', () => {
    expect(octets('512Mi')).toBe(512 * 2 ** 20);
    expect(octets('1Ti')).toBe(2 ** 40);
    expect(millicoeurs('250m')).toBe(250);
    expect(millicoeurs('2')).toBe(2000);
  });

  it('refuse les écritures invalides', () => {
    for (const t of ['0Gi', '1G', '1.5Gi', '']) expect(() => octets(t)).toThrow(RangeError);
    for (const c of ['0', '0m', '1.5', '1000']) expect(() => millicoeurs(c)).toThrow(RangeError);
  });
});

describe('APP-16 — précision des erreurs et valeurs limites', () => {
  const q: Quotas = { memoireOctets: octets('1Gi'), processeurMillicoeurs: 1000, disqueOctets: octets('15Gi') };

  it('APP-16 : chaque erreur sémantique désigne son chemin et cite son exigence', () => {
    const cas: [Record<string, unknown>, string, string, string][] = [
      [
        { services: { database: { engine: 'sqlite', quota: '1Gi' } } },
        '/spec/services/database/engine',
        'SQLITE_CLASSE',
        'DAT-07',
      ],
      [
        { services: { volumes: [{ name: 'v1', size: '1Gi', mountPath: '/data' }] } },
        '/spec/services/volumes',
        'ETAT_LOCAL_PARTAGE',
        'DAT-16',
      ],
      [{ offline: { level: 'A' } }, '/spec/offline/syncSdk', 'SDK_REQUIS', 'E-23'],
      [{ resources: undefined }, '/spec/resources', 'RESSOURCES_REQUISES', 'CLU-10'],
      [
        { resources: { requests: { cpu: '1', memory: '512Mi' }, limits: { cpu: '1', memory: '1Gi' } } },
        '/spec/resources/requests/memory',
        'ALPHA_NON_MESURE',
        'CLU-15',
      ],
    ];
    for (const [spec, chemin, code, exigence] of cas) {
      const erreur = validerManifeste(manifeste(spec)).find((e) => e.code === code);
      expect(erreur?.chemin).toBe(chemin);
      expect(erreur?.message).toContain(exigence);
    }
    const sup = { requests: { cpu: '2', memory: '2Gi' }, limits: { cpu: '1', memory: '1Gi' } };
    expect(validerManifeste(manifeste({ resources: sup })).map((e) => e.chemin)).toEqual([
      '/spec/resources/requests/cpu',
      '/spec/resources/requests/memory',
    ]);
    expect(validerManifeste(manifeste({ port: undefined }))[0]).toMatchObject({ chemin: '/spec/port' });
    expect(validerManifeste(manifeste({ health: undefined }))[0]).toMatchObject({ chemin: '/spec/health' });
    const statique = validerManifeste(manifeste({ class: 'statique' })).map((e) => e.chemin);
    expect(statique).toEqual(['/spec/port', '/spec/resources', '/spec/services', '/spec/health']);
  });

  it('APP-16 : erreurs de schéma localisées, toutes rapportées, avec un message', () => {
    const racine = validerManifeste({ kind: 'Application' });
    expect(racine[0]).toMatchObject({ chemin: '/', code: 'SCHEMA_REQUIRED' });
    expect(racine.every((e) => e.message.length > 0)).toBe(true);
    const deux = validerManifeste(manifeste({ class: 'platine', port: 80 })).map((e) => e.chemin);
    expect(deux).toEqual(expect.arrayContaining(['/spec/class', '/spec/port']));
  });

  it('APP-16 : quotas atteints exactement acceptés, dépassés d’une unité refusés', () => {
    const juste = { database: { engine: 'postgresql', quota: '5Gi' }, objects: { quota: '10Gi' }, sessions: 'base' };
    expect(validerManifeste(manifeste({ services: juste }), q)).toEqual([]);
    const egal = { requests: { cpu: '1', memory: '1Gi' }, limits: { cpu: '1', memory: '1Gi' } };
    expect(validerManifeste(manifeste({ resources: egal }), q)).toEqual([]);
    const plus = {
      database: { engine: 'postgresql', quota: '5Gi' },
      objects: { quota: '10241Mi' },
      sessions: 'base',
    };
    expect(validerManifeste(manifeste({ services: plus }), q)).toEqual([
      { chemin: '/spec/services', code: 'QUOTA_DISQUE', message: 'APP-16 : quota disque' },
    ]);
    const mem = validerManifeste(manifeste({ resources: { limits: { cpu: '1001m', memory: '1025Mi' } } }), q);
    expect(mem.map((e) => [e.chemin, e.code])).toEqual([
      ['/spec/resources/limits/memory', 'QUOTA_MEMOIRE'],
      ['/spec/resources/limits/cpu', 'QUOTA_PROCESSEUR'],
    ]);
  });

  it('APP-16 : les volumes comptent dans le quota disque ; les services absents comptent zéro', () => {
    const volumes = [
      { name: 'v1', size: '10Gi', mountPath: '/a' },
      { name: 'v2', size: '6Gi', mountPath: '/b' },
    ];
    expect(codes(manifeste({ class: 'bronze', services: { volumes } }), q)).toEqual(['QUOTA_DISQUE']);
    expect(codes(manifeste({ class: 'bronze', services: { volumes: volumes.slice(0, 1) } }), q)).toEqual([]);
    expect(codes(manifeste({ class: 'bronze', services: undefined, offline: undefined }), q)).toEqual([]);
    const statique = manifeste({ class: 'statique', source: { archive: { sha256: 'c'.repeat(64) } } });
    const spec = statique['spec'] as Record<string, unknown>;
    for (const champ of ['port', 'resources', 'services', 'health']) Reflect.deleteProperty(spec, champ);
    expect(codes(statique, q)).toEqual([]);
  });

  it('les conversions refusent toute écriture partielle', () => {
    for (const t of ['1Gix', 'x1Gi', '1000000Gi']) expect(() => octets(t)).toThrow(/taille invalide : /);
    for (const c of ['1a', '1m0', '1000000m']) expect(() => millicoeurs(c)).toThrow(/processeur invalide : /);
  });
});

describe('APP-03, APP-13, APP-16 — défauts relevés par la vérification indépendante', () => {
  const q: Quotas = { memoireOctets: octets('1Gi'), processeurMillicoeurs: 1000, disqueOctets: octets('15Gi') };

  it('APP-03 et SEC-11 : une image d’un registre externe est refusée, même par empreinte', () => {
    for (const image of [
      `docker.io/library/nginx@sha256:${EMPREINTE}`,
      `ghcr.io/x/y@sha256:${EMPREINTE}`,
      `registre.internal.evil.org/a/b@sha256:${EMPREINTE}`,
    ]) {
      expect(codes(manifeste({ source: { image } }))).toContain('REGISTRE_EXTERNE');
    }
  });

  it('APP-13 : aucun montage ne remonte l’arborescence ni ne vise un chemin système', () => {
    for (const mountPath of ['/../etc/shadow', '/data/../proc', '/./etc', '/data/.', '/data//x']) {
      expect(
        codes(manifeste({ class: 'bronze', services: { volumes: [{ name: 'v1', size: '1Gi', mountPath }] } })),
      ).toContain('SCHEMA_PATTERN');
    }
    for (const mountPath of ['/var', '/usr/local', '/tmp/x', '/root']) {
      expect(
        codes(manifeste({ class: 'bronze', services: { volumes: [{ name: 'v1', size: '1Gi', mountPath }] } })),
      ).toContain('MONTAGE_SYSTEME');
    }
    for (const mountPath of ['/runtime', '/devices', '/system', '/etcd', '/data/uploads']) {
      expect(
        codes(manifeste({ class: 'bronze', services: { volumes: [{ name: 'v1', size: '1Gi', mountPath }] } })),
      ).toEqual([]);
    }
  });

  it('APP-16 : la mémoire du cache compte dans le quota mémoire', () => {
    const services = {
      database: { engine: 'postgresql', quota: '5Gi' },
      cache: { memory: '100Gi' },
      sessions: 'cache',
    };
    expect(codes(manifeste({ services }), q)).toContain('QUOTA_MEMOIRE');
    const petit = { database: { engine: 'postgresql', quota: '5Gi' }, cache: { memory: '64Mi' }, sessions: 'base' };
    expect(codes(manifeste({ resources: { limits: { cpu: '1', memory: '960Mi' } }, services: petit }), q)).toEqual([]);
  });
});
