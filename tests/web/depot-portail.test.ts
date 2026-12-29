/**
 * APP-03, APP-06 — portail : dépôt de code et de base. SHA-256 incrémental identique à celui de Node (toutes tailles de bloc),
 * tar construit dans le navigateur ACCEPTÉ par le validateur du serveur (dossier, fichiers, nom long, fichier de plus de 8 Gio en
 * en-tête), envoi par parts avec reprise (seules les parts manquantes), nouvelle tentative, refus clair, interruption.
 */
import { createHash, randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { sourceTampon, validerPaquet } from '../../apps/api/src/domaine/paquet-sources.js';
import { LIMITES_ARCHIVE_DEFAUT } from '../../apps/api/src/domaine/source-deploiement.js';
import { ClientApi } from '../../apps/web/src/donnees/api.js';
import { ErreurEnvoi, envoyer, type Progres } from '../../apps/web/src/portail/envoi.js';
import {
  ErreurPaquet,
  cheminDeDossier,
  construireTar,
  enteteTar,
  formatDeNom,
  preparerPaquet,
} from '../../apps/web/src/portail/paquet.js';
import { Sha256, sha256Blob } from '../../apps/web/src/portail/sha256.js';

const hexNode = (b: Buffer): string => createHash('sha256').update(b).digest('hex');
const octets = async (b: Blob): Promise<Buffer> => Buffer.from(await b.arrayBuffer());
const fichier = (nom: string, c: string | Buffer, rel?: string): File => {
  const f = new File([typeof c === 'string' ? c : new Uint8Array(c)], nom);
  if (rel !== undefined) Object.defineProperty(f, 'webkitRelativePath', { value: rel });
  return f;
};

describe('APP-03 — SHA-256 incrémental du navigateur', () => {
  it('APP-03 : identique à Node pour des tailles autour des blocs et des découpes irrégulières', async () => {
    for (const n of [0, 1, 55, 56, 57, 63, 64, 65, 119, 120, 128, 1000, 70_001]) {
      const b = randomBytes(n);
      expect(new Sha256().update(b).hex()).toBe(hexNode(b));
      const s = new Sha256();
      for (let i = 0; i < n; i += 37) s.update(b.subarray(i, Math.min(n, i + 37)));
      expect(s.hex()).toBe(hexNode(b));
    }
    const b = randomBytes(3 * 1024 * 1024 + 5);
    expect(await sha256Blob(new Blob([b]))).toBe(hexNode(b));
  });
});

describe('APP-03 — paquet : dossier, archive ou fichiers ramenés à une archive', () => {
  it('APP-03 : un dossier choisi devient un tar que le serveur valide, la racine du dossier est retirée', async () => {
    const f = [
      fichier('Dockerfile', 'FROM scratch\n', 'projet/Dockerfile'),
      fichier('a.txt', 'a', 'projet/src/sous/a.txt'),
      fichier('b.txt', 'b'.repeat(10_000), 'projet/src/b.txt'),
    ];
    expect(f.map(cheminDeDossier)).toEqual(['Dockerfile', 'src/sous/a.txt', 'src/b.txt']);
    const p = preparerPaquet(f, 'code');
    expect(p).toMatchObject({ format: 'tar', nombre: 3 });
    const inv = await validerPaquet(sourceTampon(await octets(p.blob)), 'tar', { limites: LIMITES_ARCHIVE_DEFAUT });
    expect(inv.fichiers).toBe(3);
    expect(inv.dockerfile).toBe('Dockerfile');
  });

  it('APP-03 : des fichiers simples (sélection multiple) donnent un tar valide ; un doublon est refusé', async () => {
    const p = preparerPaquet([fichier('index.php', '<?php echo 1;'), fichier('style.css', 'a{}')], 'code');
    expect(
      (await validerPaquet(sourceTampon(await octets(p.blob)), 'tar', { limites: LIMITES_ARCHIVE_DEFAUT })).fichiers,
    ).toBe(2);
    expect(() => preparerPaquet([fichier('x', '1'), fichier('x', '2')], 'code')).toThrow(ErreurPaquet);
  });

  it('APP-03 : une archive seule est déposée telle quelle (zip, tar, tar.gz) ; une base est un seul fichier reconnu', () => {
    for (const [nom, fmt] of [
      ['site.zip', 'zip'],
      ['site.TAR', 'tar'],
      ['site.tar.gz', 'tar.gz'],
      ['site.tgz', 'tar.gz'],
    ] as const) {
      const f = fichier(nom, 'x');
      const p = preparerPaquet([f], 'code');
      expect(p.format).toBe(fmt);
      expect(p.blob).toBe(f);
    }
    expect(preparerPaquet([fichier('export.sql.gz', 'x')], 'base').format).toBe('sql.gz');
    expect(preparerPaquet([fichier('d.dump', 'x')], 'base').format).toBe('dump');
    expect(() => preparerPaquet([fichier('a.txt', 'x')], 'base')).toThrow(ErreurPaquet);
    expect(() => preparerPaquet([fichier('a.sql', 'x'), fichier('b.sql', 'x')], 'base')).toThrow(ErreurPaquet);
    expect(() => preparerPaquet([], 'code')).toThrow(ErreurPaquet);
    expect(formatDeNom('archive.rar')).toBeUndefined();
  });

  it('APP-03 : un nom de 180 octets passe par le préfixe ustar ; au-delà de 255, refus clair', async () => {
    const long = `${'d'.repeat(80)}/${'e'.repeat(80)}/fichier.txt`;
    const t = construireTar([{ chemin: long, fichier: new Blob(['x']) }]);
    expect(
      (await validerPaquet(sourceTampon(await octets(t)), 'tar', { limites: LIMITES_ARCHIVE_DEFAUT })).fichiers,
    ).toBe(1);
    expect(() => enteteTar('z'.repeat(300), 1, 0)).toThrow(ErreurPaquet);
  });

  it('APP-03 : l’en-tête d’un fichier de plus de 8 Gio est en base 256 (GNU), lu par le serveur sans plafond de 8 Gio', async () => {
    const e = enteteTar('gros.bin', 9 * 1024 ** 3, 0);
    expect(e[124]).toBe(0x80);
    const taille = e.subarray(125, 136).reduce((s, o) => s * 256 + o, 0);
    expect(taille).toBe(9 * 1024 ** 3);
  });
});

/** Fausse plateforme : mémorise les parts, annonce celles déjà déposées (reprise). */
function plateforme(partieOctets: number, deja: number[] = []) {
  const parts = new Map<number, Buffer>();
  const appels: string[] = [];
  const fetchSimule = (url: string, init?: RequestInit): Promise<Response> => {
    const chemin = url.replace('/api/v1', '');
    appels.push(chemin);
    const corps = init?.body === undefined ? {} : (JSON.parse(init.body as string) as Record<string, unknown>);
    const json = (o: unknown): Promise<Response> =>
      Promise.resolve(
        new Response(JSON.stringify(o), { status: 200, headers: { 'content-type': 'application/json' } }),
      );
    if (chemin === '/depots-sources') {
      const taille = Number(corps['taille']);
      return json({
        id: 'dep-1',
        etat: 'DEMANDE',
        parties: Math.ceil(taille / partieOctets),
        partieOctets,
        partiesDeposees: deja,
      });
    }
    if (chemin.endsWith('/parts/urls'))
      return json({
        parts: (corps['numeros'] as number[]).map((n) => ({
          numero: n,
          taille: 0,
          url: `https://s3.test/${String(n)}`,
        })),
      });
    if (chemin.endsWith('/parts')) {
      return json({ manquantes: [] });
    }
    if (chemin.endsWith('/finaliser')) return json({ id: 'dep-1', etat: 'ENVOYE' });
    if (chemin.endsWith('/verifier')) return json({ id: 'dep-1', etat: 'VERIFIE' });
    return Promise.resolve(new Response('{}', { status: 404 }));
  };
  return { parts, appels, fetchSimule };
}

describe('APP-03 — envoi par parts avec reprise', () => {
  const parties = (taille: number, partie: number): { numero: number; taille: number }[] =>
    Array.from({ length: Math.ceil(taille / partie) }, (_, k) => ({
      numero: k + 1,
      taille: Math.min(partie, taille - k * partie),
    }));

  it('APP-03 : toutes les parts partent, avec leur SHA-256, puis assemblage et vérification ; progression croissante', async () => {
    const contenu = randomBytes(10_500);
    const pf = plateforme(1000);
    const vrai = globalThis.fetch;
    globalThis.fetch = pf.fetchSimule as unknown as typeof fetch;
    try {
      const vus: Progres[] = [];
      const recu = new Map<number, Buffer>();
      // Les URL présignées de la fausse plateforme portent la taille réelle : on la déduit du numéro.
      const urls = pf.fetchSimule;
      globalThis.fetch = ((u: string, i?: RequestInit) => {
        const r = urls(u, i);
        return u.endsWith('/parts/urls')
          ? r.then(async (x) => {
              const j = (await x.json()) as { parts: { numero: number }[] };
              const tailles = parties(contenu.length, 1000);
              return new Response(
                JSON.stringify({ parts: j.parts.map((p) => ({ ...p, taille: tailles[p.numero - 1]?.taille })) }),
              );
            })
          : r;
      }) as typeof fetch;
      const d = await envoyer({
        api: new ClientApi({ jeton: 'j' }),
        organisationId: 'o',
        nature: 'code',
        format: 'tar',
        blob: new Blob([contenu]),
        progres: (p) => vus.push(p),
        put: async (url, corps) => {
          recu.set(Number(url.split('/').pop()), await octets(corps));
          return { ok: true, status: 200 };
        },
      });
      expect(d.etat).toBe('VERIFIE');
      expect(recu.size).toBe(11);
      expect(Buffer.concat([...recu.entries()].sort((a, b) => a[0] - b[0]).map((e) => e[1]))).toEqual(contenu);
      const envois = vus.filter((p) => p.phase === 'envoi').map((p) => p.octets);
      expect(envois).toEqual([...envois].sort((a, b) => a - b));
      expect(envois.at(-1)).toBe(contenu.length);
      expect(vus.map((p) => p.phase)).toContain('verification');
    } finally {
      globalThis.fetch = vrai;
    }
  });

  it('APP-03 : reprise — seules les parts que la plateforme n’a pas sont renvoyées', async () => {
    const contenu = randomBytes(5_000);
    const pf = plateforme(1000, [1, 2, 3]);
    const vrai = globalThis.fetch;
    const envoyees: number[] = [];
    globalThis.fetch = ((u: string, i?: RequestInit) => {
      const r = pf.fetchSimule(u, i);
      return u.endsWith('/parts/urls')
        ? r.then(async (x) => {
            const j = (await x.json()) as { parts: { numero: number }[] };
            return new Response(JSON.stringify({ parts: j.parts.map((p) => ({ ...p, taille: 1000 })) }));
          })
        : r;
    }) as typeof fetch;
    try {
      await envoyer({
        api: new ClientApi({ jeton: 'j' }),
        organisationId: 'o',
        nature: 'code',
        format: 'tar',
        blob: new Blob([contenu]),
        progres: () => undefined,
        put: (url) => {
          envoyees.push(Number(url.split('/').pop()));
          return Promise.resolve({ ok: true, status: 200 });
        },
      });
      expect(envoyees.sort()).toEqual([4, 5]);
      expect(pf.appels.filter((a) => a.endsWith('/urls'))).toHaveLength(1);
    } finally {
      globalThis.fetch = vrai;
    }
  });

  it('APP-03 : une part en 503 est retentée ; un refus 403 du stockage s’arrête avec un message clair ; l’interruption est signalée', async () => {
    const contenu = randomBytes(2_000);
    const base = {
      api: new ClientApi({ jeton: 'j' }),
      organisationId: 'o',
      nature: 'code' as const,
      format: 'tar' as const,
      blob: new Blob([contenu]),
      progres: () => undefined,
      pause: () => Promise.resolve(),
    };
    const vrai = globalThis.fetch;
    const fabrique = (): typeof fetch => {
      const pf = plateforme(1000);
      return ((u: string, i?: RequestInit) => {
        const r = pf.fetchSimule(u, i);
        return u.endsWith('/parts/urls')
          ? r.then(async (x) => {
              const j = (await x.json()) as { parts: { numero: number }[] };
              return new Response(JSON.stringify({ parts: j.parts.map((p) => ({ ...p, taille: 1000 })) }));
            })
          : r;
      }) as typeof fetch;
    };
    try {
      globalThis.fetch = fabrique();
      let essais = 0;
      const d = await envoyer({
        ...base,
        put: () => Promise.resolve(++essais < 3 ? { ok: false, status: 503 } : { ok: true, status: 200 }),
      });
      expect(d.etat).toBe('VERIFIE');
      expect(essais).toBeGreaterThanOrEqual(4);
      globalThis.fetch = fabrique();
      await expect(envoyer({ ...base, put: () => Promise.resolve({ ok: false, status: 403 }) })).rejects.toMatchObject({
        code: 'PART_REFUSEE',
      });
      globalThis.fetch = fabrique();
      const arret = new AbortController();
      arret.abort();
      await expect(
        envoyer({ ...base, signal: arret.signal, put: () => Promise.resolve({ ok: true, status: 200 }) }),
      ).rejects.toBeInstanceOf(ErreurEnvoi);
    } finally {
      globalThis.fetch = vrai;
    }
  });
});
