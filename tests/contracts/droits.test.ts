/**
 * ADM-01 et E-32 — matrice rôles × actions × locataires générée et vérifiée entièrement contre la table
 * versionnée (contracts/droits.yaml) : refus par défaut, cloisonnement par organisation, rôles plateforme
 * sans organisation, conditions rendues avec la décision.
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { autoriser, lireTable, ROLES, TABLE_DROITS, type Attribution, type Role } from '../../contracts/src/droits.js';

const SOURCE = readFileSync(new URL('../../contracts/droits.yaml', import.meta.url), 'utf8');
const A = '0190a0b0-0000-7000-8000-00000000000a';
const B = '0190a0b0-0000-7000-8000-00000000000b';
const PLATEFORME: readonly Role[] = ['super_administrateur', 'operateur', 'support', 'auditeur'];
const attribution = (role: Role): Attribution => ({ role, organisationId: PLATEFORME.includes(role) ? null : A });

describe('ADM-01 — matrice complète des droits', () => {
  it('ADM-01 : chaque combinaison rôle × action × cible suit exactement la table, et rien d’autre', () => {
    const cibles = [
      { nom: 'organisation du rôle', cible: { organisationId: A } },
      { nom: 'autre organisation', cible: { organisationId: B } },
      { nom: 'plateforme', cible: { organisationId: null } },
      { nom: 'objet propre', cible: { organisationId: null, propre: true } },
    ];
    let combinaisons = 0;
    for (const [action, regles] of TABLE_DROITS.actions)
      for (const role of ROLES)
        for (const { nom, cible } of cibles) {
          combinaisons++;
          const r = regles.get(role);
          const plateforme = PLATEFORME.includes(role);
          const attendu =
            r !== undefined &&
            (r.portee === 'globale'
              ? plateforme
              : r.portee === 'organisation'
                ? nom === 'organisation du rôle'
                : nom === 'objet propre');
          const d = autoriser([attribution(role)], action, cible);
          expect(d.permis, `${role} ${action} ${nom}`).toBe(attendu);
          if (d.permis) expect(d.conditions).toEqual(r?.conditions);
        }
    expect(combinaisons).toBe(TABLE_DROITS.actions.size * ROLES.length * cibles.length);
    // E-32 §2 : actions que la table du TDR omettait (déployer, membres, secrets, quotas, disjoncteur,
    // changement, dérogation SEC-10, suppression d'application, jeton de nœud).
    for (const a of [
      'application.deployer',
      'membre.gerer',
      'secret.gerer',
      'quota.gerer',
      'disjoncteur.lever',
      'changement.approuver',
      'derogation.approuver',
      'application.supprimer',
      'jeton_noeud.creer',
      // Postes d'amélioration (IA sous contrôle) : jetons à portée réduite, réservés aux super-administrateurs.
      'poste_amelioration.gerer',
    ])
      expect(TABLE_DROITS.actions.has(a), a).toBe(true);
  });

  it('ADM-01 : refus par défaut — action inconnue, aucun rôle, rôle hors de son realm', () => {
    expect(autoriser([attribution('super_administrateur')], 'action.inconnue', { organisationId: null }).permis).toBe(
      false,
    );
    expect(autoriser([], 'organisation.lire', { organisationId: A }).permis).toBe(false);
    // Un rôle locataire sans organisation, ou un rôle plateforme rattaché à une organisation, ne vaut rien.
    expect(
      autoriser([{ role: 'proprietaire', organisationId: null }], 'organisation.lire', { organisationId: null }).permis,
    ).toBe(false);
    expect(
      autoriser([{ role: 'operateur', organisationId: A }], 'organisation.lire', { organisationId: A }).permis,
    ).toBe(false);
  });

  it('E-32 : décisions caractéristiques du TDR §4 et de l’erratum', () => {
    const sa = attribution('super_administrateur');
    expect(autoriser([sa], 'organisation.supprimer', { organisationId: A })).toEqual({
      permis: true,
      role: 'super_administrateur',
      conditions: ['double_approbation'],
    });
    expect(autoriser([attribution('operateur')], 'organisation.supprimer', { organisationId: A }).permis).toBe(false);
    expect(autoriser([attribution('support')], 'application.suspendre', { organisationId: A })).toMatchObject({
      permis: true,
      conditions: ['revue_24h'],
    });
    expect(autoriser([attribution('support')], 'application.supprimer', { organisationId: A }).permis).toBe(false);
    expect(autoriser([attribution('operateur')], 'sauvegarde.telecharger', { organisationId: A })).toMatchObject({
      conditions: ['approbation_distincte'],
    });
    expect(autoriser([attribution('developpeur')], 'application.creer', { organisationId: A })).toMatchObject({
      conditions: ['dans_les_quotas', 'delegation'],
    });
    expect(autoriser([attribution('auditeur')], 'domaine.gerer', { organisationId: A }).permis).toBe(false);
    expect(autoriser([attribution('proprietaire')], 'domaine.gerer', { organisationId: B }).permis).toBe(false);
    // Plusieurs rôles : la décision la moins conditionnée l'emporte.
    expect(
      autoriser([attribution('developpeur'), attribution('proprietaire')], 'application.deployer', {
        organisationId: A,
      }),
    ).toEqual({
      permis: true,
      role: 'proprietaire',
      conditions: [],
    });
  });

  it('E-32 : la table est lue strictement — rôle, portée, condition ou clé inconnus, portée globale locataire', () => {
    expect(() => lireTable(SOURCE)).not.toThrow();
    const cas: [string, string][] = [
      [
        SOURCE.replace('noeud.lire:\n    super_administrateur: globale', 'noeud.lire:\n    stagiaire: globale'),
        'rôle inconnu',
      ],
      [
        SOURCE.replace(
          'noeud.approuver:\n    super_administrateur: globale',
          'noeud.approuver:\n    super_administrateur: partout',
        ),
        'portée inconnue',
      ],
      [SOURCE.replace('[double_approbation] }', '[peut_etre] }'), 'condition inconnue'],
      [
        SOURCE.replace(
          'delegation.gerer:\n    proprietaire: organisation',
          'delegation.gerer:\n    proprietaire: globale',
        ),
        'jamais de portée globale',
      ],
      [
        SOURCE.replace(
          'noeud.retirer:\n    super_administrateur: { portee: globale,',
          'noeud.retirer:\n    super_administrateur: { portee: globale, extra: 1,',
        ),
        'clé inconnue',
      ],
      [SOURCE.replace('version: 1', 'version: 2'), 'version attendue'],
      [SOURCE.replace('auditeur: { realm: plateforme', 'auditeur: { realm: locataires'), 'realm attendu'],
    ];
    for (const [source, message] of cas) expect(() => lireTable(source), message).toThrow(message);
  });

  it('CNT-01 et SEC-07 : au moins deux super-administrateurs exigés ; second facteur WebAuthn pour la plateforme', () => {
    expect(SOURCE).toMatch(
      /super_administrateur: \{ realm: plateforme, minimum_titulaires: 2, second_facteur: webauthn \}/,
    );
    for (const r of PLATEFORME)
      expect(SOURCE).toMatch(new RegExp(`${r}: \\{ realm: plateforme[^}]*second_facteur: webauthn`));
  });
});
