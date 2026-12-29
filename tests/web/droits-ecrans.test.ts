/**
 * A4, ADM-01 — une action n'est proposée que si la table des droits (contracts/droits.yaml) l'accorde au rôle : les écrans
 * sont rendus avec la décision RÉELLE de la table pour chacun des quatre rôles de la plateforme. Le serveur juge en dernier
 * (éprouvé dans tests/e2e/console-*.test.ts) ; ici, ce que l'écran PROPOSE. Les tables d'événements des écrans sont
 * recoupées avec celles de l'API.
 */
import { createElement, type ReactElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { MACHINES } from '../../contracts/src/machines.js';
import { ACTIONS_NOEUD } from '../../apps/api/src/domaine/noeuds.js';
import { Actions } from '../../apps/web/src/composants/Actions.js';
import { ClientApi } from '../../apps/web/src/donnees/api.js';
import { permis, ROLES_PLATEFORME, type RolePlateforme } from '../../apps/web/src/donnees/droits.js';
import { DROIT_NOEUD, filtreActions } from '../../apps/web/src/donnees/droits-ecrans.js';
import { Autonomie } from '../../apps/web/src/ecrans/Autonomie.js';
import { Domaines } from '../../apps/web/src/ecrans/Domaines.js';
import { Facturation } from '../../apps/web/src/ecrans/Facturation.js';
import { Infrastructure } from '../../apps/web/src/ecrans/Infrastructure.js';
import { Securite } from '../../apps/web/src/ecrans/Securite.js';
import { t } from '../../apps/web/src/messages.js';

const api = new ClientApi();
const pas = (): void => undefined;
const rendre = (r: RolePlateforme, ecran: (p: object) => ReactElement): string =>
  renderToStaticMarkup(createElement(ecran as never, { api, surJournal: pas, peut: (a: string) => permis(r, a) }));
const A = (ecran: unknown) => ecran as (p: object) => ReactElement;

describe('ADM-01 — les écrans proposent ce que la table des droits accorde au rôle', () => {
  it('ADM-01 : table des événements de nœud de l’écran = celle de l’API (aucune action oubliée ni inventée)', () => {
    const api = Object.fromEntries(Object.entries(ACTIONS_NOEUD).map(([e, d]) => [e, [d]]));
    expect(DROIT_NOEUD).toEqual(api);
  });

  it('ADM-01 : actions de nœud — le support et l’auditeur n’en voient aucune ; l’opérateur isole mais ne retire pas ; le super-administrateur retire', () => {
    const boutons = (r: RolePlateforme): string[] => {
      // Tous les états de la machine : l'ensemble des actions que ce rôle se voit proposer sur un nœud.
      const html = Object.keys(MACHINES.noeud.etats)
        .map((etat) =>
          renderToStaticMarkup(
            createElement(Actions, {
              machine: MACHINES.noeud,
              etat,
              nom: 'poly-1',
              surAction: pas,
              filtre: filtreActions(DROIT_NOEUD, (a) => permis(r, a)),
            }),
          ),
        )
        .join('');
      return [...html.matchAll(/<button[^>]*>([^<]*)<\/button>/g)].map((m) => m[1] ?? '');
    };
    expect(boutons('support')).toEqual([]);
    expect(boutons('auditeur')).toEqual([]);
    expect(boutons('operateur')).toContain(t('machine.cordonner'));
    expect(boutons('operateur')).not.toContain(t('machine.retirer'));
    expect(boutons('operateur')).not.toContain(t('machine.mettre_en_quarantaine'));
    expect(boutons('super_administrateur')).toContain(t('machine.retirer'));
  });

  it('ADM-01 : Domaines — le formulaire de réservation n’est rendu que pour qui détient domaine.gerer ; le support lit seulement', () => {
    const avec = (r: RolePlateforme): boolean => rendre(r, A(Domaines)).includes(t('domaines.reserver'));
    expect(ROLES_PLATEFORME.map((r) => [r, avec(r)])).toEqual([
      ['super_administrateur', true],
      ['operateur', true],
      ['support', false],
      ['auditeur', false],
    ]);
    expect(rendre('support', A(Domaines))).toContain(t('commun.lecture_seule'));
  });

  it('ADM-01 : Facturation — émission réservée à facturation.gerer (super-administrateur seul)', () => {
    const avec = (r: RolePlateforme): boolean => rendre(r, A(Facturation)).includes(t('facturation.emettre'));
    expect(ROLES_PLATEFORME.filter(avec)).toEqual(['super_administrateur']);
  });

  it('ADM-01 : Autonomie — demande de changement pour super-administrateur et opérateur ; gel pour le super-administrateur seul', () => {
    const demande = ROLES_PLATEFORME.filter((r) => rendre(r, A(Autonomie)).includes(t('autonomie.demander')));
    expect(demande).toEqual(['super_administrateur', 'operateur']);
    const gel = ROLES_PLATEFORME.filter((r) => rendre(r, A(Autonomie)).includes(t('autonomie.gel_declarer')));
    expect(gel).toEqual(['super_administrateur']);
  });

  it('ADM-01 : Infrastructure — le jeton d’inscription est proposé à qui détient jeton_noeud.creer', () => {
    const avec = ROLES_PLATEFORME.filter((r) => rendre(r, A(Infrastructure)).includes(t('infrastructure.jeton_creer')));
    expect(avec).toEqual(['super_administrateur', 'operateur']);
  });

  it('ADM-01 : Sécurité — consultation et export du journal d’audit selon audit.lire et audit.exporter ; sessions d’autres comptes réservées au super-administrateur', () => {
    const consulte = ROLES_PLATEFORME.filter((r) => rendre(r, A(Securite)).includes(t('securite.consulter')));
    expect(consulte).toEqual(['super_administrateur', 'operateur', 'auditeur']);
    const exporte = ROLES_PLATEFORME.filter((r) => rendre(r, A(Securite)).includes(t('securite.exporter')));
    expect(exporte).toEqual(['super_administrateur', 'auditeur']);
    const sessions = ROLES_PLATEFORME.filter((r) => rendre(r, A(Securite)).includes(t('securite.sessions_compte')));
    expect(sessions).toEqual(['super_administrateur']);
    expect(rendre('support', A(Securite))).toContain(t('commun.role_sans_acces'));
  });
});
