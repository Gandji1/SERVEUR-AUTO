/**
 * T1-01 — réseau, adressage et bordure. Les équipements du MOA n'existent pas ici : ces essais contrôlent la
 * COHÉRENCE des fichiers de configuration (INF-05, INF-06, INF-11, INF-12, INF-17, SEC-01), jamais le
 * comportement d'un routeur. Les preuves qui comptent (balayage externe, bascule, capture réseau) se font sur
 * le banc et restent « non vérifié » : voir infra/reseau/README.md.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse } from 'yaml';
import { describe, expect, it } from 'vitest';

const R = new URL('../../', import.meta.url).pathname;
const lire = (c: string): string => readFileSync(join(R, c), 'utf8');

interface Reseau {
  nom: string;
  role: string;
  plage4: string;
  plage6: string;
  attribution: 'statique' | 'dynamique';
  vlan: number;
}
interface Site {
  nom: string;
  region: string;
  prefixe4: string;
  prefixe6: string;
}
interface Fixe {
  nom: string;
  hote: string;
  role: string;
}
interface Plan {
  version: number;
  ula: string;
  reserve: { plage: string; motif: string }[];
  sites: Site[];
  reseaux: Reseau[];
  fixes: Record<string, Fixe[]>;
  dynamique: { reseau: string; plage: string }[];
}
interface Flux {
  politique: string;
  admis: { nom: string; protocoles: string[]; ports: number[]; destination: string; remarque?: string }[];
  jamais_publics: { service: string; ports: number[]; remarque?: string }[];
}

const plan = parse(lire('infra/reseau/plan-adressage.yaml')) as Plan;
const flux = parse(lire('infra/reseau/flux-publics.yaml')) as Flux;

/** Deuxième octet du /16 d'un site : il remplace le « X » des plages du plan. */
const octet = (s: Site): string => s.prefixe4.split('.')[1] ?? '';
const pourSite = (plage: string, s: Site): string =>
  plage.replace(/\bX\b/g, octet(s)).replace('10.X.', `10.${octet(s)}.`);
const en32 = (a: string): number =>
  a
    .split('.')
    .map(Number)
    .reduce((n, o) => n * 256 + o, 0);
/** Intervalle [debut, fin] d'un CIDR IPv4. */
const bornes = (cidr: string): [number, number] => {
  const [a = '', m = '32'] = cidr.split('/');
  const taille = 2 ** (32 - Number(m));
  const debut = en32(a);
  return [debut, debut + taille - 1];
};
const chevauche = (x: string, y: string): boolean => {
  const [a1, a2] = bornes(x);
  const [b1, b2] = bornes(y);
  return a1 <= b2 && b1 <= a2;
};
const dans = (adresse: string, cidr: string): boolean => {
  const [d, f] = bornes(cidr);
  const a = en32(adresse);
  return a >= d && a <= f;
};

const v4 = (p: string): boolean => /^\d+\.\d+\.\d+\.\d+\/\d+$/.test(p);

describe('T1-01 — plan d’adressage (INF-17, INF-12) : cohérence des fichiers', () => {
  it('INF-17 : les quatre réseaux logiques du §5.4 sont déclarés, chacun avec sa plage et son réseau virtuel', () => {
    const noms = plan.reseaux.map((r) => r.nom);
    for (const attendu of ['public', 'grappe', 'stockage', 'gestion']) expect(noms).toContain(attendu);
    const vlans = plan.reseaux.map((r) => r.vlan);
    expect(new Set(vlans).size, 'un réseau virtuel par réseau logique (D20)').toBe(vlans.length);
    for (const r of plan.reseaux) {
      expect(r.role.length, r.nom).toBeGreaterThan(0);
      expect(['statique', 'dynamique']).toContain(r.attribution);
    }
    expect(plan.sites.length, 'au moins deux sites (D5)').toBeGreaterThanOrEqual(2);
  });

  it('INF-17 : aucune plage du plan n’empiète sur les plages internes de la grappe ni sur la simulation', () => {
    const reserves = plan.reserve.map((x) => x.plage).filter(v4);
    expect(reserves).toContain('10.42.0.0/16');
    expect(reserves).toContain('10.43.0.0/16');
    // Les plages réservées sont bien celles de la configuration de la grappe (lab/banc/k3s-config.yaml).
    const k3s = lire('lab/banc/k3s-config.yaml');
    expect(k3s).toContain('10.42.0.0/16');
    expect(k3s).toContain('10.43.0.0/16');
    for (const s of plan.sites) {
      expect(v4(s.prefixe4), s.nom).toBe(true);
      for (const res of reserves) expect(chevauche(s.prefixe4, res), `${s.nom} ⊄ ${res}`).toBe(false);
      for (const r of plan.reseaux) {
        const p = pourSite(r.plage4, s);
        if (!v4(p)) continue; // réseau « public » : adresses de l'opérateur, hors de ce plan
        expect(chevauche(p, s.prefixe4), `${r.nom}@${s.nom} dans le /16 du site`).toBe(true);
        for (const res of reserves) expect(chevauche(p, res), `${r.nom}@${s.nom} ⊄ ${res}`).toBe(false);
      }
    }
  });

  it('INF-12 et INF-17 : l’attribution dynamique est réservée au réseau des usagers et aux postes d’administration', () => {
    const dynamiques = plan.reseaux.filter((r) => r.attribution === 'dynamique').map((r) => r.nom);
    expect(dynamiques.sort()).toEqual(['administration-postes', 'usagers']);
    expect(plan.dynamique.map((d) => d.reseau).sort()).toEqual(['administration-postes', 'usagers']);
    // Une seule plage dynamique par réseau, et elle tient dans la plage du réseau.
    for (const d of plan.dynamique) {
      const r = plan.reseaux.find((x) => x.nom === d.reseau);
      expect(r, d.reseau).toBeTruthy();
      const [debut = '', fin = ''] = d.plage.split(' - ').map((x) => x.trim());
      for (const s of plan.sites) {
        const plage = pourSite(r?.plage4 ?? '', s);
        expect(dans(pourSite(debut, s), plage), `${debut}@${s.nom}`).toBe(true);
        expect(dans(pourSite(fin, s), plage), `${fin}@${s.nom}`).toBe(true);
      }
    }
  });

  it('INF-17 : les adresses fixes sont uniques, dans leur réseau, et hors des plages dynamiques', () => {
    const vues = new Set<string>();
    for (const [reseau, entrees] of Object.entries(plan.fixes)) {
      const r = plan.reseaux.find((x) => x.nom === reseau);
      expect(r, `réseau inconnu : ${reseau}`).toBeTruthy();
      expect(r?.attribution, reseau).toBe('statique');
      for (const e of entrees) {
        expect(vues.has(e.hote), `adresse en double : ${e.hote}`).toBe(false);
        vues.add(e.hote);
        expect(e.role.length, e.nom).toBeGreaterThan(0);
        for (const s of plan.sites) {
          const adresse = pourSite(e.hote, s);
          expect(dans(adresse, pourSite(r?.plage4 ?? '', s)), `${e.nom}@${s.nom}`).toBe(true);
          for (const d of plan.dynamique) {
            const rd = plan.reseaux.find((x) => x.nom === d.reseau);
            expect(dans(adresse, pourSite(rd?.plage4 ?? '', s)), `${e.nom} dans une plage dynamique`).toBe(false);
          }
        }
      }
    }
  });

  it('AUT-01 et INF-12 : le socle simulé emploie les adresses fixes du plan (socles, miroirs)', () => {
    const zone = lire('infra/socle/socle/site.zone');
    const mere = plan.sites.find((s) => s.nom === 'mere-a');
    expect(mere, 'site mere-a').toBeTruthy();
    for (const nom of ['socle-a', 'socle-b', 'miroir-a', 'miroir-b']) {
      const e = (plan.fixes['gestion'] ?? []).find((x) => x.nom === nom);
      expect(e, nom).toBeTruthy();
      const adresse = pourSite(e?.hote ?? '', mere as Site);
      // « miroir-a » et « miroir-b » partagent le nom « miroir » dans la zone (deux enregistrements A).
      expect(zone, `${nom} → ${adresse}`).toContain(adresse);
    }
  });
});

describe('T1-01 — bordure : refus par défaut (INF-05, SEC-01) : cohérence des fichiers', () => {
  /** Ports cités dans la colonne « Port » du tableau des flux entrants publics du §5.4 du TDR. */
  const portsDuTdr = (): Set<number> => {
    const tdr = lire('docs/tdr/SouverainNet_TDR_v2.1.md');
    const section = tdr.slice(tdr.indexOf('### 5.4 Réseau'), tdr.indexOf('### 5.5'));
    const ports = new Set<number>();
    for (const ligne of section.split('\n')) {
      if (!ligne.startsWith('|') || /^\|\s*(Flux|-)/.test(ligne)) continue;
      const colonne = ligne.split('|')[2] ?? '';
      for (const m of colonne.matchAll(/\b(\d{2,5})\b/g)) ports.add(Number(m[1]));
    }
    return ports;
  };

  it('INF-05 et SEC-01 : la politique est le refus par défaut et la liste des flux admis couvre le §5.4', () => {
    expect(flux.politique).toBe('refus-par-defaut');
    const admis = new Set(flux.admis.flatMap((a) => a.ports));
    const attendus = portsDuTdr();
    expect(attendus.size, 'ports lus dans le §5.4').toBeGreaterThanOrEqual(6);
    for (const p of attendus) expect(admis.has(p), `port ${String(p)} du §5.4 absent des flux admis`).toBe(true);
    // Un port admis que le §5.4 ne chiffre pas n'est toléré que pour WireGuard, qui y figure sans numéro.
    for (const a of flux.admis) {
      for (const p of a.ports) {
        if (attendus.has(p)) continue;
        expect(a.protocoles, `${a.nom} (port ${String(p)})`).toEqual(['udp']);
        expect(`${a.nom} ${a.remarque ?? ''}`.toLowerCase(), `${a.nom} (port ${String(p)})`).toContain('wireguard');
      }
    }
  });

  it('INF-05 et SEC-01 : aucun service interne ne figure parmi les flux admis', () => {
    const admis = new Set(flux.admis.flatMap((a) => a.ports));
    const internes = ['SSH', 'API Kubernetes', 'PostgreSQL', 'panneau de la plateforme'];
    for (const nom of internes) {
      const s = flux.jamais_publics.find((x) => x.service === nom);
      expect(s, `${nom} doit figurer parmi les services jamais publics`).toBeTruthy();
    }
    for (const s of flux.jamais_publics) {
      for (const p of s.ports) expect(admis.has(p), `${s.service} : port ${String(p)} admis en bordure`).toBe(false);
    }
    expect(flux.jamais_publics.find((x) => x.service === 'SSH')?.ports, 'INF-05 : aucun SSH public').toContain(22);
  });

  it('INF-06 : le fichier des flux n’ouvre que WireGuard pour l’administration, jamais le port SSH (preuve de banc : capture réseau)', () => {
    const ssh = flux.admis.filter((a) => a.ports.includes(22));
    expect(ssh, 'aucun flux public vers le port 22').toHaveLength(0);
    const admin = flux.admis.find((a) => /administration/i.test(a.nom));
    expect(admin, 'flux d’administration distante').toBeTruthy();
    expect(admin?.protocoles).toEqual(['udp']);
    expect((admin?.remarque ?? '').toLowerCase()).toContain('ssh');
  });

  it('INF-11 : le plan déclare deux équipements de bordure, deux commutateurs et une adresse virtuelle (la bascule reste à prouver sur banc)', () => {
    const gestion = plan.fixes['gestion'] ?? [];
    expect(gestion.filter((e) => /^routeur-/.test(e.nom)).length).toBeGreaterThanOrEqual(2);
    expect(gestion.filter((e) => /^commutateur-/.test(e.nom)).length).toBeGreaterThanOrEqual(2);
    // Une adresse virtuelle porte la bascule : sans elle, la redondance n'est pas joignable.
    expect(gestion.some((e) => /virtuelle/.test(e.nom))).toBe(true);
    // La bascule elle-même est une preuve de banc : le README l'écrit « non vérifié ».
    const readme = lire('infra/reseau/README.md');
    expect(readme).toContain('INF-11');
    expect(readme.toLowerCase()).toContain('non vérifié');
  });
});
