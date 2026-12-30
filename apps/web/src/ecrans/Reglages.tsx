import { useState, type ReactElement } from 'react';
import { Confirmation } from '../composants/Confirmation.js';
import { Alerte, date, Note, TableDonnees, useLecture } from '../composants/Lecture.js';
import { messageErreur, type ClientApi } from '../donnees/api.js';
import type { Peut } from '../donnees/droits-ecrans.js';
import type { Reglage, ReglageHistorique } from '../donnees/types-api.js';
import { t } from '../messages.js';

/** Droit exigé (contracts/droits.yaml) pour modifier ou restaurer ; la lecture exige le même (super-administrateur). */
export const DROIT_REGLAGES = 'plateforme.configurer';

/** Résultat de la validation d'une saisie : la valeur à envoyer, ou le message (catalogue français) à afficher. */
export type Saisie = { readonly valeur: number | string } | { readonly erreur: string };

/**
 * Validation côté écran, miroir du schéma du serveur (type, bornes, énumération) : elle évite un aller-retour inutile, mais
 * le serveur juge en dernier (422 SETTING_VALUE_INVALID).
 */
export function validerSaisie(r: Pick<Reglage, 'type' | 'min' | 'max' | 'valeurs'>, brut: string): Saisie {
  if (r.type === 'enumeration')
    return (r.valeurs ?? []).includes(brut) ? { valeur: brut } : { erreur: t('reglages.erreur.enumeration') };
  if (!/^-?\d{1,10}$/.test(brut.trim())) return { erreur: t('reglages.erreur.entier') };
  const n = Number(brut.trim());
  if ((r.min !== undefined && n < r.min) || (r.max !== undefined && n > r.max))
    return { erreur: t('reglages.erreur.bornes', { min: String(r.min ?? ''), max: String(r.max ?? '') }) };
  return { valeur: n };
}

export const motifValide = (m: string): boolean => m.trim().length >= 3 && m.trim().length <= 500;

const texte = (v: number | string | null): string => (v === null ? t('commun.tiret') : String(v));

/**
 * Réglages de la plateforme (P0-1, ADM-07) : liste fermée, édition validée avec motif, historique en ajout seul, retour à une
 * version antérieure après confirmation. Tout est au clavier (boutons, champs et boîte de dialogue natifs). Le serveur
 * applique le changement à chaud : aucun redémarrage, aucun site hébergé n'est interrompu.
 */
export function Reglages(props: {
  readonly api: ClientApi;
  readonly surJournal: (m: string) => void;
  readonly peut?: Peut;
}): ReactElement {
  const { api, surJournal } = props;
  const peut = props.peut ?? ((): boolean => true);
  const modifiable = peut(DROIT_REGLAGES);
  const liste = useLecture(() => api.lire<{ elements: Reglage[] }>('/settings').then((p) => p.elements));
  const [choisi, setChoisi] = useState<string | undefined>();
  const [brut, setBrut] = useState('');
  const [motif, setMotif] = useState('');
  const [echec, setEchec] = useState<string | undefined>();
  const [aRestaurer, setARestaurer] = useState<ReglageHistorique | undefined>();
  const reglage = (liste.valeur ?? []).find((r) => r.cle === choisi);
  const historique = useLecture(
    () =>
      choisi === undefined
        ? Promise.resolve([] as ReglageHistorique[])
        : api
            .lire<{ elements: ReglageHistorique[] }>(`/settings/${encodeURIComponent(choisi)}/historique?limite=50`)
            .then((p) => p.elements),
    choisi ?? '',
  );

  const ouvrir = (r: Reglage): void => {
    setChoisi(r.cle);
    setBrut(String(r.valeur));
    setMotif('');
    setEchec(undefined);
  };
  const recharger = async (): Promise<void> => {
    await liste.recharger();
    await historique.recharger();
  };
  /** Conflit de version : l'écran se recharge pour montrer la valeur en vigueur (jamais d'écrasement silencieux). */
  const echouer = async (e: unknown): Promise<void> => {
    setEchec(messageErreur(e, t('commun.action_impossible')));
    await recharger();
  };

  const enregistrer = async (): Promise<void> => {
    if (reglage === undefined) return;
    const s = validerSaisie(reglage, brut);
    if ('erreur' in s) {
      setEchec(s.erreur);
      return;
    }
    if (!motifValide(motif)) {
      setEchec(t('reglages.erreur.motif'));
      return;
    }
    setEchec(undefined);
    try {
      const r = await api.remplacer<Reglage>(`/settings/${encodeURIComponent(reglage.cle)}`, {
        valeur: s.valeur,
        version: reglage.version,
        motif: motif.trim(),
      });
      surJournal(t('reglages.journal_modifie', { cle: r.cle, valeur: String(r.valeur), version: String(r.version) }));
      setMotif('');
      await recharger();
    } catch (e) {
      await echouer(e);
    }
  };

  const restaurer = async (h: ReglageHistorique): Promise<void> => {
    if (reglage === undefined) return;
    setARestaurer(undefined);
    setEchec(undefined);
    try {
      const r = await api.ecrire<Reglage>(`/settings/${encodeURIComponent(reglage.cle)}/actions/restaurer`, {
        version: h.version,
        versionAttendue: reglage.version,
        motif: t('reglages.restaurer.motif', { version: String(h.version) }),
      });
      surJournal(t('reglages.journal_restaure', { cle: r.cle, version: String(h.version), valeur: String(r.valeur) }));
      setBrut(String(r.valeur));
      await recharger();
    } catch (e) {
      await echouer(e);
    }
  };

  return (
    <>
      <h1>{t('nav.reglages')}</h1>
      <Alerte message={echec ?? liste.erreur} />
      <Note cle="reglages.intro" />
      {!modifiable ? <Note cle="reglages.role_sans_droit" /> : null}
      <section aria-labelledby="reg-liste">
        <h2 id="reg-liste">{t('reglages.liste')}</h2>
        <TableDonnees<Reglage>
          nom="reglages.liste"
          lignes={liste.valeur}
          cle={(r) => r.cle}
          vide="reglages.aucun"
          colonnes={[
            { titre: 'reglages.colonne.cle', entete: true, cellule: (r) => <code>{r.cle}</code> },
            {
              titre: 'reglages.colonne.valeur',
              cellule: (r) => `${String(r.valeur)}${r.unite === undefined ? '' : ` ${r.unite}`}`,
            },
            { titre: 'reglages.colonne.defaut', cellule: (r) => String(r.defaut) },
            {
              titre: 'reglages.colonne.version',
              cellule: (r) => (r.version === 0 ? t('reglages.jamais_modifie') : String(r.version)),
            },
            {
              titre: 'reglages.colonne.modifie',
              cellule: (r) => (r.modifiePar === null ? t('commun.tiret') : `${r.modifiePar} · ${date(r.modifieLe)}`),
            },
            {
              titre: 'reglages.colonne.actions',
              cellule: (r) => (
                <button
                  type="button"
                  aria-label={t('reglages.modifier_cle', { cle: r.cle })}
                  aria-pressed={choisi === r.cle}
                  onClick={() => {
                    ouvrir(r);
                  }}
                >
                  {t('reglages.modifier')}
                </button>
              ),
            },
          ]}
        />
      </section>
      {reglage !== undefined ? (
        <>
          <section aria-labelledby="reg-form">
            <form
              className="formulaire"
              onSubmit={(e) => {
                e.preventDefault();
                void enregistrer();
              }}
            >
              <h2 id="reg-form">{t('reglages.formulaire', { cle: reglage.cle })}</h2>
              <p className="discret">{reglage.effet}</p>
              {reglage.type === 'entier' ? (
                <p className="discret">
                  {t('reglages.bornes', {
                    min: String(reglage.min ?? ''),
                    max: String(reglage.max ?? ''),
                    unite: reglage.unite ?? '',
                  })}
                </p>
              ) : null}
              <p className="discret">{t('reglages.version_lue', { version: String(reglage.version) })}</p>
              <div className="champs">
                <label htmlFor="reg-valeur">
                  {t('reglages.valeur')}
                  {reglage.type === 'enumeration' ? (
                    <select
                      id="reg-valeur"
                      value={brut}
                      disabled={!modifiable}
                      onChange={(e) => {
                        setBrut(e.target.value);
                      }}
                    >
                      {(reglage.valeurs ?? []).map((v) => (
                        <option key={v} value={v}>
                          {v}
                        </option>
                      ))}
                    </select>
                  ) : (
                    <input
                      id="reg-valeur"
                      inputMode="numeric"
                      autoComplete="off"
                      value={brut}
                      disabled={!modifiable}
                      onChange={(e) => {
                        setBrut(e.target.value);
                      }}
                    />
                  )}
                </label>
                <label htmlFor="reg-motif">
                  {t('reglages.motif')}
                  <input
                    id="reg-motif"
                    autoComplete="off"
                    maxLength={500}
                    value={motif}
                    disabled={!modifiable}
                    onChange={(e) => {
                      setMotif(e.target.value);
                    }}
                  />
                </label>
              </div>
              <div className="boutons">
                {modifiable ? <button type="submit">{t('reglages.enregistrer')}</button> : null}
                <button
                  type="button"
                  onClick={() => {
                    setChoisi(undefined);
                  }}
                >
                  {t('reglages.fermer')}
                </button>
              </div>
            </form>
          </section>
          <section aria-labelledby="reg-histo">
            <h2 id="reg-histo">{t('reglages.historique', { cle: reglage.cle })}</h2>
            <Alerte message={historique.erreur} />
            <TableDonnees<ReglageHistorique>
              nom="reglages.historique_vide"
              lignes={historique.valeur}
              cle={(h) => String(h.version)}
              vide="reglages.historique_vide"
              colonnes={[
                { titre: 'reglages.colonne.version', entete: true, cellule: (h) => String(h.version) },
                { titre: 'securite.date', cellule: (h) => date(h.creeLe) },
                { titre: 'reglages.historique.ancienne', cellule: (h) => texte(h.ancienneValeur) },
                { titre: 'reglages.historique.nouvelle', cellule: (h) => texte(h.nouvelleValeur) },
                { titre: 'securite.auteur', cellule: (h) => h.auteur },
                {
                  titre: 'reglages.historique.motif',
                  cellule: (h) =>
                    h.restaureDepuis === null
                      ? h.motif
                      : t('reglages.historique.motif_restaure', { motif: h.motif, version: String(h.restaureDepuis) }),
                },
                {
                  titre: 'reglages.colonne.actions',
                  cellule: (h) =>
                    modifiable && h.version !== reglage.version ? (
                      <button
                        type="button"
                        aria-label={t('reglages.restaurer_version', { version: String(h.version) })}
                        onClick={() => {
                          setARestaurer(h);
                        }}
                      >
                        {t('reglages.restaurer')}
                      </button>
                    ) : null,
                },
              ]}
            />
          </section>
          <Confirmation
            ouvert={aRestaurer !== undefined}
            nom={reglage.cle}
            action={t('reglages.restaurer.titre', { version: String(aRestaurer?.version ?? ''), cle: reglage.cle })}
            message={t('reglages.restaurer.message', { valeur: String(aRestaurer?.nouvelleValeur ?? '') })}
            surConfirmation={() => {
              if (aRestaurer !== undefined) void restaurer(aRestaurer);
            }}
            surAnnulation={() => {
              setARestaurer(undefined);
            }}
          />
        </>
      ) : null}
    </>
  );
}
