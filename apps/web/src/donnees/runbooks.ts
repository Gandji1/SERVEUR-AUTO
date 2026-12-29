import type { Cle } from '../messages.js';

/**
 * Procédures d'exploitation proposées par situation (écran Maintenance). Chaque entrée renvoie au document du dépôt et liste
 * ce qu'il faut vérifier AVANT d'agir. Un test (tests/web/maintenance-unites.test.ts) contrôle que chaque document existe
 * et que chaque libellé est au catalogue : un renvoi mort est une anomalie, pas un lien cassé découvert en pleine panne.
 */
export interface Procedure {
  readonly id: string;
  readonly situation: Cle;
  /** Chemin relatif à la racine du dépôt. */
  readonly document: string;
  readonly verifications: readonly Cle[];
}

export const PROCEDURES: readonly Procedure[] = [
  {
    id: 'noeud-injoignable',
    situation: 'maint.runbook.noeud_injoignable',
    document: 'docs/exploitation/guides/noeud-injoignable.md',
    verifications: [
      'maint.runbook.noeud_injoignable.v1',
      'maint.runbook.noeud_injoignable.v2',
      'maint.runbook.noeud_injoignable.v3',
    ],
  },
  {
    id: 'noeuds',
    situation: 'maint.runbook.noeuds',
    document: 'docs/exploitation/noeuds.md',
    verifications: ['maint.runbook.noeuds.v1', 'maint.runbook.noeuds.v2'],
  },
  {
    id: 'restauration',
    situation: 'maint.runbook.restauration',
    document: 'docs/exploitation/guides/sauvegarde.md',
    verifications: ['maint.runbook.restauration.v1', 'maint.runbook.restauration.v2', 'maint.runbook.restauration.v3'],
  },
  {
    id: 'rotation-secrets',
    situation: 'maint.runbook.rotation_secrets',
    document: 'docs/securite/ceremonie-cles.md',
    verifications: [
      'maint.runbook.rotation_secrets.v1',
      'maint.runbook.rotation_secrets.v2',
      'maint.runbook.rotation_secrets.v3',
    ],
  },
  {
    id: 'demarrage-froid',
    situation: 'maint.runbook.demarrage_froid',
    document: 'docs/exploitation/demarrage-froid.md',
    verifications: ['maint.runbook.demarrage_froid.v1', 'maint.runbook.demarrage_froid.v2'],
  },
  {
    id: 'disjoncteur',
    situation: 'maint.runbook.disjoncteur',
    document: 'docs/exploitation/guides/remediation-disjoncteur.md',
    verifications: ['maint.runbook.disjoncteur.v1', 'maint.runbook.disjoncteur.v2'],
  },
  {
    id: 'disque',
    situation: 'maint.runbook.disque',
    document: 'docs/exploitation/guides/disque.md',
    verifications: ['maint.runbook.disque.v1', 'maint.runbook.disque.v2'],
  },
  {
    id: 'site-indisponible',
    situation: 'maint.runbook.site_indisponible',
    document: 'docs/exploitation/guides/site-indisponible.md',
    verifications: ['maint.runbook.site_indisponible.v1', 'maint.runbook.site_indisponible.v2'],
  },
  {
    id: 'pont-courriel',
    situation: 'maint.runbook.pont_courriel',
    document: 'docs/exploitation/pont-courriel.md',
    verifications: ['maint.runbook.pont_courriel.v1', 'maint.runbook.pont_courriel.v2'],
  },
  {
    id: 'changements',
    situation: 'maint.runbook.changements',
    document: 'docs/securite/changements.md',
    verifications: ['maint.runbook.changements.v1', 'maint.runbook.changements.v2'],
  },
  {
    id: 'incident',
    situation: 'maint.runbook.incident',
    document: 'docs/exploitation/compte-rendu-incident.md',
    verifications: ['maint.runbook.incident.v1', 'maint.runbook.incident.v2'],
  },
  {
    id: 'assistee-ia',
    situation: 'maint.runbook.assistee_ia',
    document: 'docs/exploitation/maintenance-assistee-par-ia.md',
    verifications: ['maint.runbook.assistee_ia.v1', 'maint.runbook.assistee_ia.v2', 'maint.runbook.assistee_ia.v3'],
  },
];
