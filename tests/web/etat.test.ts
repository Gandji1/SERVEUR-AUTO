/** ADM-07 — la pastille d'état affiche le libellé du catalogue, jamais le code brut de la machine à états. */
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { Etat } from '../../apps/web/src/composants/Etat.js';

describe('ADM-07 — rendu des états', () => {
  it('ADM-07 : un état connu est rendu par son libellé français', () => {
    const html = renderToStaticMarkup(createElement(Etat, { valeur: 'CORDONNE' }));
    expect(html).toContain('isolé (cordon)');
    expect(html).not.toContain('CORDONNE');
    expect(renderToStaticMarkup(createElement(Etat, { valeur: 'SUSPENDUE' }))).toContain('>suspendue<');
  });
});
