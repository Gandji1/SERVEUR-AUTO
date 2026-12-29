import { useState, type ReactElement } from 'react';
import { enregistrerFichier } from '../composants/Telechargement.js';
import { Alerte, Note, TableDonnees } from '../composants/Lecture.js';
import { messageErreur, type ClientApi } from '../donnees/api.js';
import type { Organisation } from '../donnees/types-api.js';
import { t, tSi } from '../messages.js';

interface LigneReleve {
  readonly application: string;
  readonly grandeur: string;
  readonly unite: string;
  readonly echantillons: number;
  readonly moyenne: number;
  readonly maximum: number;
  readonly somme: number;
}

const unitee = (n: number, unite: string): string =>
  unite === 'millicoeur'
    ? t('donnees.millicoeurs', { valeur: n.toLocaleString(t('app.locale')) })
    : t('donnees.octets', { valeur: n.toLocaleString(t('app.locale')) });

/**
 * Données (TDR §11.2, ADM-09) : ce que le plan de contrôle MESURE d'une organisation — mémoire, processeur, stockage, trafic
 * par application. L'inventaire des bases, compartiments et volumes (/databases, /buckets) n'a pas de route : non livré.
 */
export function Donnees(props: { readonly api: ClientApi; readonly organisation: Organisation }): ReactElement {
  const { api, organisation } = props;
  const [depuis, setDepuis] = useState('');
  const [jusqua, setJusqua] = useState('');
  const [lignes, setLignes] = useState<LigneReleve[] | undefined>();
  const [echec, setEchec] = useState<string | undefined>();
  const fenetre = (): string =>
    `depuis=${encodeURIComponent(`${depuis}T00:00:00Z`)}&jusqua=${encodeURIComponent(`${jusqua}T00:00:00Z`)}`;
  const base = `/organizations/${encodeURIComponent(organisation.id)}/consumption`;
  const lire = async (): Promise<void> => {
    setEchec(undefined);
    try {
      const r = await api.lire<{ lignes: LigneReleve[] }>(`${base}?${fenetre()}&format=releve`);
      setLignes(r.lignes);
    } catch (e) {
      setLignes(undefined);
      setEchec(messageErreur(e, t('commun.lecture_impossible')));
    }
  };
  const exporter = async (): Promise<void> => {
    setEchec(undefined);
    try {
      enregistrerFichier('consommation.csv', await api.texte(`${base}?${fenetre()}&format=csv`), 'text/csv');
    } catch (e) {
      setEchec(messageErreur(e, t('commun.lecture_impossible')));
    }
  };
  return (
    <>
      <h1>{t('nav.donnees')}</h1>
      <Note cle="donnees.perimetre" />
      <form
        className="formulaire"
        onSubmit={(e) => {
          e.preventDefault();
          void lire();
        }}
      >
        <div className="champs">
          <label htmlFor="don-depuis">
            {t('donnees.depuis')}
            <input
              id="don-depuis"
              type="date"
              value={depuis}
              onChange={(e) => {
                setDepuis(e.target.value);
              }}
              required
            />
          </label>
          <label htmlFor="don-jusqua">
            {t('donnees.jusqua')}
            <input
              id="don-jusqua"
              type="date"
              value={jusqua}
              onChange={(e) => {
                setJusqua(e.target.value);
              }}
              required
            />
          </label>
          <button type="submit" className="principal">
            {t('donnees.lire')}
          </button>
          <button type="button" disabled={depuis === '' || jusqua === ''} onClick={() => void exporter()}>
            {t('donnees.exporter')}
          </button>
        </div>
      </form>
      <Alerte message={echec} />
      {lignes === undefined ? null : (
        <TableDonnees<LigneReleve>
          nom="donnees.releve"
          lignes={lignes}
          cle={(l) => `${l.application}/${l.grandeur}`}
          vide="donnees.aucune_mesure"
          colonnes={[
            { titre: 'donnees.application', entete: true, cellule: (l) => l.application },
            { titre: 'donnees.grandeur', cellule: (l) => tSi(`grandeur.${l.grandeur}`) ?? l.grandeur },
            { titre: 'donnees.echantillons', cellule: (l) => String(l.echantillons) },
            { titre: 'donnees.moyenne', cellule: (l) => unitee(l.moyenne, l.unite) },
            { titre: 'donnees.maximum', cellule: (l) => unitee(l.maximum, l.unite) },
            {
              titre: 'donnees.somme',
              cellule: (l) => (l.grandeur === 'trafic' ? unitee(l.somme, l.unite) : t('commun.tiret')),
            },
          ]}
        />
      )}
    </>
  );
}
