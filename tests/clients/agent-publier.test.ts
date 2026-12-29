/**
 * APP-03, APP-06 — « souverain-agent publier » (clients/agent, Go, bibliothèque standard seule) : dossier, archive ou fichiers
 * simples ramenés à UNE archive, liens symboliques refusés, envoi multipartie qui REPREND où il s'est arrêté (seules les parts
 * manquantes sont renvoyées, octets reçus identiques au fichier), refus de la plateforme restitué. Le fond est dans les tests Go
 * (go test, serveur HTTP réel de test) : ce fichier les LANCE et exige que chacun nommé ait réellement tourné.
 */
import { describe, expect, it } from 'vitest';
import { go } from './outils/agent.js';

describe('APP-03, APP-06 — client « publier »', () => {
  const r = go(['test', '-count=1', '-v', './internal/publier/']);
  const sortie = `${r.stdout}${r.stderr}`;
  it('APP-03 : les tests Go du dépôt de code passent', () => {
    expect(r.status, sortie).toBe(0);
  });
  for (const [nom, doc] of [
    [
      'TestPreparerDossierArchiveFichiers',
      'APP-03 : un dossier, une archive et des fichiers simples donnent une archive ; une base se dépose en un fichier',
    ],
    ['TestLienSymboliqueRefuse', 'APP-03 : un lien symbolique est refusé avant l’envoi'],
    [
      'TestPublierReprise',
      'APP-03 : l’envoi reprend, seules les parts manquantes sont renvoyées, les octets reçus sont ceux du fichier',
    ],
    ['TestPublierRefus', 'APP-03 : un refus de la plateforme est restitué avec son code'],
  ] as const)
    it(doc, () => {
      expect(sortie).toMatch(new RegExp(`--- PASS: ${nom} `));
    });
  it('APP-06 : la commande publier est dans l’aide de l’agent', () => {
    const a = go(['run', './cmd/souverain-agent', 'help']);
    expect(`${a.stdout}${a.stderr}`).toMatch(/publier \[options\] CHEMIN/);
  });
});
