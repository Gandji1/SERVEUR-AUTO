/** PRF-04 — la capacité montante mesurée de chaque région est AFFICHÉE au tableau ; jamais un 0 trompeur. */
import { renderToStaticMarkup } from 'react-dom/server';
import { createElement } from 'react';
import { describe, expect, it } from 'vitest';
import { MESURES_MONTANTES_DEMONSTRATION, montanteRegion } from '../../apps/web/src/donnees/demonstration.js';
import { Tableau } from '../../apps/web/src/ecrans/Tableau.js';
import { t } from '../../apps/web/src/messages.js';
import { capaciteMontanteRegion } from '../../contracts/src/montant.js';

const rendre = (demonstration: boolean): string =>
  renderToStaticMarkup(createElement(Tableau, { flux: [], clients: 0, demonstration }));

describe('PRF-04 — affichage de la capacité montante par région', () => {
  it('PRF-04 : en démonstration, la valeur affichée est celle de montant.ts, en Mbit/s, avec le total', () => {
    const mere = MESURES_MONTANTES_DEMONSTRATION.find((r) => r.region === 'mère');
    const c = capaciteMontanteRegion(mere?.mesures ?? []);
    // minimum des séries par liaison, arrondi inférieur : 938 + 487 ; après perte de la plus grande : 487
    expect(c.totalMbps).toBe(1425);
    expect(c.apresPerteMbps).toBe(487);
    const html = rendre(true);
    expect(html).toContain(t('unite.mbps', { valeur: '487' }));
    expect(html).toContain(t('unite.mbps', { valeur: '1425' }));
    expect(html).toContain(t('tableau.montante.region', { region: 'mère' }));
  });

  it('PRF-04 : la démonstration est étiquetée comme telle (sorties fabriquées)', () => {
    expect(rendre(true)).toContain(t('tableau.montante.demonstration'));
  });

  it('PRF-04 : une région sans mesure affiche « — » et « non mesuré », jamais 0 Mbit/s', () => {
    expect(montanteRegion([])).toBeUndefined();
    const html = rendre(true);
    expect(html).toContain(t('tableau.montante.region', { region: 'région-nord' }));
    expect(html).not.toContain(t('unite.mbps', { valeur: '0' }));
    expect(html).toContain('—');
  });

  it('PRF-04 : en mode réel, aucune valeur n’est inventée : « — » et « non mesuré »', () => {
    const html = rendre(false);
    expect(html).toContain(t('tableau.montante'));
    expect(html).toContain(t('tableau.montante.non_mesure'));
    expect(html).not.toContain('Mbit/s');
    expect(html).not.toContain(t('tableau.montante.demonstration'));
  });
});
