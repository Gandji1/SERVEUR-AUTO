/**
 * ADM-01 et E-32 — oracle INDÉPENDANT de contracts/droits.yaml : le tableau du TDR §4 (« Action | SA | Op | Sup |
 * Aud | Prop | Dév ») transcrit à la main, cellule par cellule, puis comparé à la décision réelle. Une erreur dans
 * la table (ex. support qui supprime un locataire) fait échouer ce test, ce que le test générique ne peut pas voir.
 */
import { describe, expect, it } from 'vitest';
import { autoriser, type Condition, type Role } from '../../contracts/src/droits.js';

const ORG = '0190a0b0-0000-7000-8000-00000000000a';
const AUTRE = '0190a0b0-0000-7000-8000-00000000000b';
const PLATEFORME: readonly Role[] = ['super_administrateur', 'operateur', 'support', 'auditeur'];

/** Attendu : non (refus), oui (sans condition), ou les conditions exactes exigées. */
type Attendu = 'non' | 'oui' | readonly Condition[];

function decision(role: Role, action: string, cible = ORG): Attendu {
  const organisationId = PLATEFORME.includes(role) ? null : ORG;
  const d = autoriser([{ role, organisationId }], action, { organisationId: cible });
  if (!d.permis) return 'non';
  return d.conditions.length === 0 ? 'oui' : [...d.conditions].sort();
}

// TDR §4, transcrit à la main, corrigé par l'erratum E-32 qui prime (CLAUDE.md, priorité 1) :
//  - E-32 §4 : supprimer un locataire est une action destructive globale à double approbation ;
//  - E-32 §3 et mission du développeur (TDR §4 : « les applications autorisées ») : le développeur n'agit que
//    sur délégation du propriétaire (lecture la plus protectrice, ENG-11) ; il crée dans les quotas.
const TDR: readonly (readonly [string, string, Partial<Record<Role, Attendu>>])[] = [
  [
    'Gérer nœuds et régions',
    'noeud.approuver',
    {
      super_administrateur: 'oui',
      operateur: 'non',
      support: 'non',
      auditeur: 'non',
      proprietaire: 'non',
      developpeur: 'non',
    },
  ],
  [
    'Gérer nœuds (maintenance)',
    'noeud.maintenance',
    {
      super_administrateur: 'oui',
      operateur: 'oui',
      support: 'non',
      auditeur: 'non',
      proprietaire: 'non',
      developpeur: 'non',
    },
  ],
  ['Gérer nœuds (lire)', 'noeud.lire', { auditeur: 'oui', support: 'non', proprietaire: 'non', developpeur: 'non' }],
  [
    'Créer un locataire',
    'organisation.creer',
    {
      super_administrateur: 'oui',
      operateur: 'oui',
      support: 'non',
      auditeur: 'non',
      proprietaire: 'non',
      developpeur: 'non',
    },
  ],
  [
    'Suspendre un locataire',
    'organisation.suspendre',
    {
      super_administrateur: 'oui',
      operateur: 'oui',
      support: 'non',
      auditeur: 'non',
      proprietaire: 'non',
      developpeur: 'non',
    },
  ],
  ['Locataires (Aud : lire)', 'organisation.lire', { auditeur: 'oui' }],
  [
    'Supprimer un locataire',
    'organisation.supprimer',
    {
      super_administrateur: ['double_approbation'],
      operateur: 'non',
      support: 'non',
      auditeur: 'non',
      proprietaire: 'non',
      developpeur: 'non',
    },
  ],
  [
    'Créer une application',
    'application.creer',
    {
      super_administrateur: 'oui',
      operateur: 'oui',
      support: 'non',
      auditeur: 'non',
      proprietaire: ['dans_les_quotas'],
      developpeur: ['dans_les_quotas', 'delegation'],
    },
  ],
  [
    'Démarrer, arrêter',
    'application.demarrer_arreter',
    {
      super_administrateur: 'oui',
      operateur: 'oui',
      support: 'non',
      auditeur: 'non',
      proprietaire: 'oui',
      developpeur: ['delegation'],
    },
  ],
  [
    'Redémarrer',
    'application.redemarrer',
    {
      super_administrateur: 'oui',
      operateur: 'oui',
      support: 'oui',
      auditeur: 'non',
      proprietaire: 'oui',
      developpeur: ['delegation'],
    },
  ],
  [
    'Gérer domaines et DNS',
    'domaine.gerer',
    {
      super_administrateur: 'oui',
      operateur: 'oui',
      support: 'non',
      auditeur: 'non',
      proprietaire: 'oui',
      developpeur: 'non',
    },
  ],
  ['Domaines (lire)', 'domaine.lire', { support: 'oui', auditeur: 'oui', developpeur: 'oui' }],
  [
    'Restaurer une sauvegarde',
    'sauvegarde.restaurer',
    {
      super_administrateur: 'oui',
      operateur: 'oui',
      support: 'non',
      auditeur: 'non',
      proprietaire: 'oui',
      developpeur: 'non',
    },
  ],
  [
    'Télécharger une sauvegarde',
    'sauvegarde.telecharger',
    {
      super_administrateur: 'oui',
      operateur: ['approbation_distincte'],
      support: 'non',
      auditeur: 'non',
      proprietaire: 'oui',
      developpeur: 'non',
    },
  ],
  [
    'Lire le journal d’audit',
    'audit.lire',
    {
      super_administrateur: 'oui',
      operateur: ['hors_super_admin'],
      support: 'non',
      auditeur: 'oui',
      proprietaire: 'oui',
      developpeur: 'non',
    },
  ],
  [
    'Gérer plans, factures, paiements',
    'facturation.gerer',
    {
      super_administrateur: 'oui',
      operateur: 'non',
      support: 'non',
      auditeur: 'non',
      proprietaire: 'non',
      developpeur: 'non',
    },
  ],
  [
    'Facturation (lire)',
    'facturation.lire',
    { auditeur: 'oui', proprietaire: 'oui', operateur: 'non', support: 'non', developpeur: 'non' },
  ],
  [
    'Traiter un signalement d’abus',
    'abus.traiter',
    {
      super_administrateur: 'oui',
      operateur: 'oui',
      support: 'oui',
      auditeur: 'non',
      proprietaire: 'non',
      developpeur: 'non',
    },
  ],
  [
    'Approuver une sortie (SVC-11)',
    'sortie.approuver',
    {
      super_administrateur: 'oui',
      operateur: 'oui',
      support: 'non',
      auditeur: 'non',
      proprietaire: 'non',
      developpeur: 'non',
    },
  ],
  ['Demander une sortie', 'sortie.demander', { proprietaire: 'oui' }],
  // Cellules « Lire » de l'auditeur (TDR §4 : lecture seule) et journaux du développeur (sur délégation, E-32 §3).
  ['Applications (Aud : lire)', 'application.lire', { auditeur: 'oui' }],
  ['Abus (Aud : lire)', 'abus.lire', { auditeur: 'oui' }],
  ['Sorties (Aud : lire)', 'sortie.lire', { auditeur: 'oui' }],
  ['Journaux d’application', 'application.journaux', { auditeur: 'non', developpeur: ['delegation'] }],
];

describe('ADM-01 — table des droits conforme au TDR §4 (oracle écrit à la main)', () => {
  for (const [ligne, action, attendus] of TDR)
    it(`ADM-01 : « ${ligne} » (${action})`, () => {
      for (const [role, attendu] of Object.entries(attendus) as [Role, Attendu][])
        expect(decision(role, action), `${action} / ${role}`).toEqual(attendu);
    });

  it('ADM-01 et E-32 : un rôle de locataire n’agit jamais hors de son organisation', () => {
    for (const [, action] of TDR)
      for (const role of ['proprietaire', 'developpeur'] as const)
        expect(decision(role, action, AUTRE), `${action} / ${role}`).toBe('non');
  });
});
