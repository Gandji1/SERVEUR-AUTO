import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  accessibles,
  appliquer,
  controlerDefinition,
  evenementsPermis,
  MACHINES,
  type DefinitionMachine,
} from '../../contracts/src/machines.js';

const graine = Number(process.env['FC_SEED']);

function parcours(def: DefinitionMachine, evenements: readonly string[]): string {
  let etat = def.initial;
  for (const e of evenements) {
    const r = appliquer(def, etat, e);
    if (!r.ok) throw new Error(r.detail);
    etat = r.etat;
  }
  return etat;
}

describe('ENG-02 — machines à états : contrats sains', () => {
  it.each(Object.entries(MACHINES))('%s : déterministe, sans état inconnu, inaccessible ni impasse', (_, def) => {
    expect(controlerDefinition(def)).toEqual([]);
  });

  it('détecte les défauts d’une définition sabotée', () => {
    const sabotee: DefinitionMachine = {
      machine: 'sabotee',
      version: 1,
      initial: 'A',
      etats: { A: { terminal: false }, B: { terminal: false }, C: { terminal: true }, D: { terminal: false } },
      transitions: [
        { de: ['A'], evenement: 'x', vers: 'B' },
        { de: ['A'], evenement: 'x', vers: 'C' },
        { de: ['C'], evenement: 'y', vers: 'A' },
        { de: ['Z'], evenement: 'z', vers: 'Q' },
      ],
    };
    const anomalies = controlerDefinition(sabotee).join('\n');
    expect(anomalies).toContain('non déterministe : A/x');
    expect(anomalies).toContain("transition depuis l'état terminal C");
    expect(anomalies).toContain('origine inconnue : Z');
    expect(anomalies).toContain('cible inconnue : Q');
    expect(anomalies).toContain('état inaccessible : D');
    expect(anomalies).toContain('impasse : B');
    expect(controlerDefinition({ ...sabotee, initial: 'X' }).join('\n')).toContain('initial inconnu : X');
  });

  it.each(Object.entries(MACHINES))('%s : aucune suite d’événements ne mène hors des états définis', (_, def) => {
    const evenements = [...new Set(def.transitions.map((t) => t.evenement))];
    fc.assert(
      fc.property(fc.array(fc.constantFrom(...evenements), { maxLength: 60 }), (suite) => {
        let etat = def.initial;
        for (const e of suite) {
          const r = appliquer(def, etat, e);
          if (r.ok) etat = r.etat;
          else expect(r.code).toBe('TRANSITION_INTERDITE');
          expect(Object.keys(def.etats)).toContain(etat);
        }
      }),
      { seed: graine, numRuns: 500 },
    );
  });

  it('un état inconnu est signalé comme tel', () => {
    const r = appliquer(MACHINES.nom, 'INEXISTANT', 'reserver');
    expect(r).toMatchObject({ ok: false, code: 'ETAT_INCONNU' });
  });
});

describe('DNS-04 — cycle de vie d’un nom (§9.3, E-21)', () => {
  const nom = MACHINES.nom;

  it('DNS-04 : parcours nominal jusqu’au retour à DISPONIBLE', () => {
    expect(
      parcours(nom, [
        'reserver',
        'attribuer',
        'approcher_echeance',
        'echoir',
        'fin_grace',
        'fin_retention',
        'fin_quarantaine',
      ]),
    ).toBe('DISPONIBLE');
  });

  it('DNS-04 : renouvellement possible depuis EXPIRATION_PROCHE, GRÂCE et RÉTENTION', () => {
    for (const etat of ['EXPIRATION_PROCHE', 'GRACE', 'RETENTION']) {
      expect(appliquer(nom, etat, 'renouveler')).toMatchObject({ ok: true, etat: 'ACTIF' });
    }
    expect(appliquer(nom, 'QUARANTAINE', 'renouveler').ok).toBe(false);
  });

  it('DNS-04 : la quarantaine n’admet aucune action hormis son terme', () => {
    expect(evenementsPermis(nom, 'QUARANTAINE')).toEqual(['fin_quarantaine']);
  });

  it('DNS-04 et E-21 : la suppression passe par la RÉTENTION, jamais directement en quarantaine', () => {
    expect(appliquer(nom, 'ACTIF', 'supprimer')).toMatchObject({ ok: true, etat: 'RETENTION' });
    expect(appliquer(nom, 'SUSPENDU', 'supprimer')).toMatchObject({ ok: true, etat: 'RETENTION' });
  });

  it('DNS-07 : un transfert accepté change la génération et renouvelle les accès (E-15)', () => {
    const r = appliquer(nom, 'TRANSFERT_EN_ATTENTE', 'accepter_transfert');
    expect(r.ok && r.transition.effets).toEqual(['incrementer_generation', 'renouveler_acces']);
    const office = appliquer(nom, 'ACTIF', 'transferer_d_office');
    expect(office.ok && office.transition.role).toBe('super_administrateur');
  });

  it('E-21 : un nom suspendu suit son échéance', () => {
    expect(parcours(nom, ['reserver', 'attribuer', 'suspendre', 'echoir', 'fin_grace'])).toBe('RETENTION');
  });

  it('E-15 : un nom supprimé pour abus est bloqué avant toute quarantaine', () => {
    expect(parcours(nom, ['reserver', 'attribuer', 'supprimer_pour_abus'])).toBe('BLOQUE');
    expect(evenementsPermis(nom, 'BLOQUE')).toEqual(['fin_blocage']);
  });

  it('E-15 §4 (D37) : la fin du blocage mène en revue ; seule une décision du super-administrateur en sort', () => {
    expect(parcours(nom, ['reserver', 'attribuer', 'supprimer_pour_abus', 'fin_blocage'])).toBe('REVUE');
    expect(evenementsPermis(nom, 'REVUE')).toEqual(['clore_revue']);
    const clore = appliquer(nom, 'REVUE', 'clore_revue');
    expect(clore.ok && clore.etat).toBe('QUARANTAINE');
    expect(clore.ok && clore.transition.role).toBe('super_administrateur');
    // Pas d'échéance : la revue ne se termine jamais seule.
    expect(nom.etats['REVUE']?.['duree']).toBeUndefined();
    expect(nom.etats['REVUE']?.['resolution']).toBe('non');
  });

  it('DNS-04 : seuls ACTIF, EXPIRATION_PROCHE, GRÂCE et un transfert en attente résolvent', () => {
    const resolus = Object.entries(nom.etats)
      .filter(([, e]) => e['resolution'] === 'oui')
      .map(([k]) => k)
      .sort();
    expect(resolus).toEqual(['ACTIF', 'EXPIRATION_PROCHE', 'GRACE', 'TRANSFERT_EN_ATTENTE']);
  });
});

describe('APP-02 — cycle de vie d’une application (§10.2, E-22)', () => {
  const app = MACHINES.application;

  it('APP-01 : création asynchrone ; un échec est repris', () => {
    expect(parcours(app, ['provisionner', 'terminer'])).toBe('EN_SERVICE');
    expect(parcours(app, ['provisionner', 'echouer', 'reprendre', 'terminer'])).toBe('EN_SERVICE');
    const echec = appliquer(app, 'PROVISIONNEMENT', 'echouer');
    expect(echec.ok && echec.transition.effets).toEqual(['compenser']);
  });

  it('APP-06 : une mise à jour échouée revient automatiquement à la version précédente', () => {
    expect(parcours(app, ['provisionner', 'terminer', 'mettre_a_jour', 'echouer'])).toBe('RETOUR_ARRIERE');
    expect(parcours(app, ['provisionner', 'terminer', 'mettre_a_jour', 'echouer', 'terminer'])).toBe('EN_SERVICE');
  });

  it('APP-02 : la suppression exige le nom saisi, produit une sauvegarde finale et conserve 30 jours', () => {
    const r = appliquer(app, 'EN_SERVICE', 'supprimer');
    expect(r.ok && r.transition.garde).toBe('nom_saisi');
    expect(r.ok && r.transition.effets).toEqual(['sauvegarde_finale']);
    expect(app.etats['RETENTION']?.['duree']).toBe('P30D');
    expect(appliquer(app, 'RETENTION', 'restaurer')).toMatchObject({ ok: true, etat: 'ARRETEE' });
    expect(appliquer(app, 'SUPPRESSION', 'purger').ok).toBe(false);
  });

  it('ADM-08 : une application suspendue n’est pas publiée et reste restaurable', () => {
    expect(app.etats['SUSPENDUE']?.['publie']).toBe(false);
    expect(appliquer(app, 'SUSPENDUE', 'reactiver')).toMatchObject({ ok: true, etat: 'EN_SERVICE' });
  });

  it('SUPPRIMEE est terminal et atteignable', () => {
    expect(accessibles(app, [app.initial]).has('SUPPRIMEE')).toBe(true);
    expect(evenementsPermis(app, 'SUPPRIMEE')).toEqual([]);
  });
});

describe('CLU-04 — inscription d’un nœud (§7.2, E-20)', () => {
  const noeud = MACHINES.noeud;
  const etats = noeud.etats;

  it('CLU-04 : aucun état antérieur à l’admission réussie ne reçoit charge ni secret', () => {
    for (const e of ['EN_ATTENTE', 'INSCRIT', 'APPROUVE', 'ADMISSION', 'QUARANTAINE']) {
      expect(etats[e]).toMatchObject({ charge: false, secrets: false });
    }
  });

  it('CLU-04 : tout chemin vers ACTIF passe par l’approbation du super-administrateur', () => {
    const sansApprobation: DefinitionMachine = {
      ...noeud,
      transitions: noeud.transitions.filter((t) => t.evenement !== 'approuver'),
    };
    expect(accessibles(sansApprobation, ['EN_ATTENTE']).has('ACTIF')).toBe(false);
    const approuver = noeud.transitions.find((t) => t.evenement === 'approuver');
    expect(approuver?.role).toBe('super_administrateur');
  });

  it('CLU-04 : le jeton d’inscription est contrôlé puis consommé', () => {
    const r = appliquer(noeud, 'EN_ATTENTE', 'inscrire');
    expect(r.ok && r.transition.garde).toBe('jeton_valide_non_consomme');
    expect(r.ok && r.transition.effets).toEqual(['consommer_jeton']);
  });

  it('CLU-08 et E-20 : un nœud injoignable revient cordonné ; la quarantaine révoque et renouvelle', () => {
    expect(appliquer(noeud, 'INJOIGNABLE', 'retrouver_signal')).toMatchObject({ ok: true, etat: 'CORDONNE' });
    const q = appliquer(noeud, 'ACTIF', 'mettre_en_quarantaine');
    expect(q.ok && q.transition.effets).toEqual(['revoquer_identites', 'renouveler_secrets_exposes']);
  });

  it('CLU-05 : le retrait exige la reconstruction des répliques et efface cryptographiquement', () => {
    const r = appliquer(noeud, 'MAINTENANCE', 'retirer');
    expect(r.ok && r.transition.garde).toBe('repliques_reconstruites');
    expect(r.ok && r.transition.effets).toContain('effacement_cryptographique');
    expect(appliquer(noeud, 'ACTIF', 'retirer').ok).toBe(false);
  });
});

describe('APP-01 — tâches à étapes idempotentes', () => {
  const tache = MACHINES.tache;

  it('APP-01 : un échec déclenche une compensation ; une compensation échouée alerte un humain', () => {
    expect(parcours(tache, ['demarrer', 'echouer', 'terminer'])).toBe('COMPENSEE');
    const r = appliquer(tache, 'COMPENSATION', 'echouer');
    expect(r.ok && r.transition.effets).toEqual(['alerte_humaine']);
    expect(appliquer(tache, 'ECHOUEE', 'reprendre')).toMatchObject({ ok: true, etat: 'EN_FILE' });
  });
});
