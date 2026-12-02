/**
 * T1-02 et T1-03 — matériel, inventaire, propriété (INF-01, INF-02, INF-03, INF-04, INV-01, JUR-09) ; locaux,
 * énergie, environnement (INF-07, INF-09, INF-13, INF-14, INF-15, INF-18). Le matériel et les locaux du MOA
 * n'existent pas ici : ces essais contrôlent la FORME de l'inventaire et la présence des procédures, et
 * surtout qu'aucune de ces exigences n'est déclarée « fait » sans sa preuve signée.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse } from 'yaml';
import { describe, expect, it } from 'vitest';

const R = new URL('../../', import.meta.url).pathname;
const lire = (c: string): string => readFileSync(join(R, c), 'utf8');

interface Disque {
  serie: string;
  capacite: string;
  type: string;
  protection_alimentation?: boolean;
}
interface Machine {
  nom: string;
  serie: string;
  proprietaire: string;
  site: string;
  emplacement: string;
  role: string;
  reseau?: string;
  adresse?: string;
  ecc?: boolean;
  gestion_isolee?: boolean;
  disques: Disque[];
  garantie: { fournisseur: string; fin: string };
  mise_en_service: string;
}
interface Inventaire {
  version: number;
  proprietaires_admis: string[];
  profil: string;
  champs_obligatoires: string[];
  machines: Machine[];
  supports: unknown[];
  rechanges: { site: string; pieces: unknown[] }[];
}

const inv = parse(lire('infra/materiel/inventaire.yaml')) as Inventaire;
const sites = (parse(lire('infra/reseau/plan-adressage.yaml')) as { sites: { nom: string }[] }).sites.map((s) => s.nom);

describe('T1-02 — inventaire et propriété : forme et invariants', () => {
  it('INV-01 et JUR-09 : seul le MOA est propriétaire admis, et le registre couvre tous les sites', () => {
    expect(inv.proprietaires_admis).toEqual(['MOA']);
    expect(inv.rechanges.map((r) => r.site).sort()).toEqual([...sites].sort());
    const readme = lire('infra/materiel/README.md');
    // JUR-09 : le rapprochement à une facture au nom du MOA est écrit, et c'est un retrait de production.
    expect(readme).toContain('facture');
    expect(readme).toContain('INV-01');
  });

  it('INF-01 : le profil déclaré est au moins P1 ; un serveur seul reste au laboratoire', () => {
    expect(inv.profil).toMatch(/^P[1-4]$/);
    expect(Number(inv.profil.slice(1))).toBeGreaterThanOrEqual(1);
  });

  it('INF-03 : les champs obligatoires de l’inventaire sont ceux du TDR, et chaque machine les porte', () => {
    for (const champ of ['serie', 'proprietaire', 'emplacement', 'disques', 'garantie', 'mise_en_service']) {
      expect(inv.champs_obligatoires, champ).toContain(champ);
    }
    for (const m of inv.machines) {
      for (const champ of inv.champs_obligatoires) {
        expect(Object.hasOwn(m, champ), `${m.nom} : champ ${champ}`).toBe(true);
      }
      expect(inv.proprietaires_admis, m.nom).toContain(m.proprietaire);
      expect(sites, `${m.nom} : site inconnu du plan d’adressage`).toContain(m.site);
      expect(m.disques.length, `${m.nom} : disques`).toBeGreaterThan(0);
      expect(m.mise_en_service, m.nom).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    }
  });

  it('INF-02 : toute machine inventoriée déclare la mémoire ECC et une interface de gestion isolée', () => {
    for (const m of inv.machines) {
      expect(m.ecc, `${m.nom} : mémoire ECC`).toBe(true);
      expect(m.gestion_isolee, `${m.nom} : interface de gestion isolée`).toBe(true);
      if (/base|données|postgres/i.test(m.role)) {
        expect(
          m.disques.every((d) => d.protection_alimentation === true),
          `${m.nom} : disques à protection d’alimentation`,
        ).toBe(true);
      }
    }
  });

  it('INF-04 : une pièce de rechange critique est prévue par site, et son absence est écrite « non vérifié »', () => {
    const readme = lire('infra/materiel/README.md');
    for (const r of inv.rechanges) {
      if (r.pieces.length === 0) {
        // Rien n'est acheté : l'exigence ne peut pas être prouvée, et le document le dit.
        expect(readme).toContain('INF-04');
        expect(readme.toLowerCase()).toContain('non vérifié');
      }
    }
  });
});

describe('T1-03 — locaux, énergie, environnement : procédures et seuils', () => {
  const doc = lire('docs/exploitation/locaux-energie.md');

  it('INF-07, INF-09, INF-13, INF-14, INF-15, INF-18 : chaque exigence a son attendu, sa preuve et son état', () => {
    for (const id of ['INF-07', 'INF-09', 'INF-13', 'INF-14', 'INF-15', 'INF-18']) {
      const ligne = doc.split('\n').find((l) => l.startsWith(`| ${id} `));
      expect(ligne, `${id} absent du tableau`).toBeTruthy();
      expect((ligne ?? '').split('|').length, `${id} : attendu, preuve et état`).toBeGreaterThanOrEqual(6);
      expect(ligne ?? '', `${id} : état`).toContain('non vérifié');
    }
  });

  it('INF-13 et INF-18 : la coupure de climatisation et chaque capteur ont une procédure à exécuter', () => {
    expect(doc).toContain('Coupure de climatisation');
    expect(doc).toContain('arrêt gracieux');
    for (const capteur of ['température', 'humidité', 'Eau', 'Fumée', 'Porte']) {
      expect(doc, `capteur : ${capteur}`).toContain(capteur);
    }
  });

  it('INF-09 et INF-14 : l’onduleur remonte son état et le groupe électrogène suit D13 et le bilan mesuré', () => {
    expect(doc).toContain('Onduleur');
    expect(doc).toContain('sur batterie');
    expect(doc).toContain('D13');
    expect(doc).toContain('E-08'); // bilan de puissance mesuré avant achat
  });

  it('INF-15 : des seuils d’usure sont proposés et ouvrent un ticket de remplacement préventif', () => {
    expect(doc).toContain("Cycles d'écriture d'un disque");
    expect(doc).toContain('Erreurs mémoire corrigées');
    expect(doc).toContain('AUT-11');
  });
});

describe('T1-01 à T1-03 — aucune exigence déclarée « fait » sans sa preuve', () => {
  it('INF-05 et INF-17 : les exigences qui attendent le banc ne sont pas marquées « fait » dans plan/statut.csv', () => {
    const statut = new Map(
      lire('plan/statut.csv')
        .split('\n')
        .slice(1)
        .filter(Boolean)
        .map((l) => {
          const [id = '', etat = ''] = l.split(',');
          return [id.trim(), etat.trim()];
        }),
    );
    const attendentLeBanc = [
      'INF-01',
      'INF-02',
      'INF-03',
      'INF-04',
      'INF-05',
      'INF-06',
      'INF-07',
      'INF-09',
      'INF-11',
      'INF-12',
      'INF-13',
      'INF-14',
      'INF-15',
      'INF-17',
      'INF-18',
      'INV-01',
      'JUR-09',
      'SEC-01',
    ];
    for (const id of attendentLeBanc) {
      expect(statut.get(id), `${id} : preuve de banc absente, statut`).not.toBe('fait');
    }
  });
});
