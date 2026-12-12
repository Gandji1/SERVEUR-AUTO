/**
 * DAT-06 — MariaDB « activée seulement si un modèle le demande » : décision pure sur les manifestes, et lecture
 * des tailles de supervision (DAT-04). Le comportement sur une vraie grappe Galera est dans tests/grappe/mariadb.test.ts.
 */
import { describe, expect, it } from 'vitest';
import { basesAuDessusDeLimite, mariadbDemandee } from '../../apps/api/src/domaine/bases-mariadb.js';

const m = (engine?: string) => ({ spec: { services: engine === undefined ? {} : { database: { engine } } } });

describe('DAT-06 — activation de MariaDB par les modèles', () => {
  it('DAT-06 : aucune grappe MariaDB sans manifeste qui la demande', () => {
    expect(mariadbDemandee([])).toBe(false);
    expect(mariadbDemandee([m(), m('postgresql'), m('sqlite')])).toBe(false);
  });
  it('DAT-06 : un seul manifeste demandant mariadb l’active', () => {
    expect(mariadbDemandee([m('postgresql'), m('mariadb')])).toBe(true);
  });
  it('DAT-06 et DAT-04 : les bases au-dessus de leur taille déclarée sont signalées, pas celles au-dessous ni à la limite', () => {
    const mo = 1024 * 1024;
    const sortie = `a\t1\t${String(2 * mo)}\nb\t1\t${String(mo)}\nc\t5\t${String(mo)}\n`;
    expect(basesAuDessusDeLimite(sortie)).toEqual([{ base: 'a', octets: 2 * mo, limiteOctets: mo }]);
    expect(basesAuDessusDeLimite('')).toEqual([]);
  });
});
