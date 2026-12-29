import { useState, type ReactElement } from 'react';
import { ROLES, type Role } from '../../../../contracts/src/droits-regles.js';
import { Confirmation } from '../composants/Confirmation.js';
import { Alerte, date, Note, TableDonnees, useLecture, Chargement } from '../composants/Lecture.js';
import { enregistrerFichier } from '../composants/Telechargement.js';
import { messageErreur, type ClientApi, type Page } from '../donnees/api.js';
import { verifierJournal } from '../donnees/audit.js';
import { droitsDuRole } from '../donnees/droits.js';
import type { Peut } from '../donnees/droits-ecrans.js';
import type { EntreeAudit, SessionCompte } from '../donnees/types-api.js';
import { t, tSi } from '../messages.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

/**
 * Sécurité et audit (TDR §11.2, ADM-05, ADM-06, D32) : journal chaîné consultable, exportable et VÉRIFIÉ dans le navigateur ;
 * rôles et droits (table du serveur) ; sessions d'un autre compte (super-administrateur). Comptes et certificats n'ont pas
 * de route : non livrés. Un opérateur ne voit pas les actions des super-administrateurs (condition hors_super_admin).
 */
export function Securite(props: {
  readonly api: ClientApi;
  readonly surJournal: (m: string) => void;
  readonly peut?: Peut;
}): ReactElement {
  const { api, surJournal } = props;
  const peut = props.peut ?? ((): boolean => true);
  const [entrees, setEntrees] = useState<EntreeAudit[] | undefined>();
  const [suivant, setSuivant] = useState<string | null>(null);
  const [depuis, setDepuis] = useState('');
  const [echec, setEchec] = useState<string | undefined>();
  const [verdict, setVerdict] = useState<{ texte: string; ok: boolean } | undefined>();
  const [role, setRole] = useState<Role>('super_administrateur');

  const lirePage = async (curseur: string | null, reset: boolean): Promise<void> => {
    setEchec(undefined);
    try {
      const params = [
        'limite=100',
        ...(curseur === null ? [] : [`curseur=${encodeURIComponent(curseur)}`]),
        ...(depuis === '' ? [] : [`depuis=${encodeURIComponent(new Date(depuis).toISOString())}`]),
      ];
      const p = await api.lire<Page<EntreeAudit>>(`/audit?${params.join('&')}`);
      setEntrees((x) => (reset ? p.elements : [...(x ?? []), ...p.elements]));
      setSuivant(p.suivant);
    } catch (e) {
      setEchec(messageErreur(e, t('commun.lecture_impossible')));
    }
  };
  const exporter = async (): Promise<void> => {
    setEchec(undefined);
    setVerdict(undefined);
    try {
      const brut = await api.texte('/audit/export');
      const r = await verifierJournal(brut);
      setVerdict({
        ok: r.rompueAu === null,
        texte:
          r.rompueAu === null
            ? t('securite.chaine_intacte', { entrees: String(r.entrees) })
            : t('securite.chaine_rompue', { rang: String(r.rompueAu) }),
      });
      enregistrerFichier('journal-audit.ndjson', brut, 'application/x-ndjson');
      surJournal(t('securite.journal_export', { entrees: String(r.entrees) }));
    } catch (e) {
      setEchec(messageErreur(e, t('commun.lecture_impossible')));
    }
  };

  return (
    <>
      <h1>{t('nav.securite')}</h1>
      <Alerte message={echec} />
      <section aria-labelledby="sec-audit">
        <h2 id="sec-audit">{t('securite.audit')}</h2>
        <Note cle="securite.audit_aide" />
        {peut('audit.lire') ? (
          <form
            className="formulaire"
            onSubmit={(e) => {
              e.preventDefault();
              void lirePage(null, true);
            }}
          >
            <div className="champs">
              <label htmlFor="sec-depuis">
                {t('securite.depuis')}
                <input
                  id="sec-depuis"
                  type="datetime-local"
                  value={depuis}
                  onChange={(e) => {
                    setDepuis(e.target.value);
                  }}
                />
              </label>
              <button type="submit" className="principal">
                {t('securite.consulter')}
              </button>
              {peut('audit.exporter') ? (
                <button type="button" onClick={() => void exporter()}>
                  {t('securite.exporter')}
                </button>
              ) : null}
            </div>
          </form>
        ) : (
          <Note cle="commun.role_sans_acces" />
        )}
        {verdict !== undefined ? (
          <p role="status" className={verdict.ok ? '' : 'erreur'}>
            {verdict.texte}
          </p>
        ) : null}
        {entrees === undefined ? null : (
          <TableDonnees<EntreeAudit>
            nom="securite.journal"
            lignes={entrees}
            cle={(e) => e.id}
            vide="securite.journal_vide"
            colonnes={[
              { titre: 'securite.date', entete: true, cellule: (e) => date(e.date) },
              { titre: 'securite.auteur', cellule: (e) => e.auteur },
              { titre: 'securite.action', cellule: (e) => <code>{e.action}</code> },
              { titre: 'securite.ressource', cellule: (e) => e.ressource },
              { titre: 'securite.adresse', cellule: (e) => e.adresse ?? t('commun.tiret') },
              { titre: 'securite.empreinte', cellule: (e) => <code>{e.empreinte.slice(0, 12)}</code> },
            ]}
          />
        )}
        {suivant !== null ? (
          <button type="button" onClick={() => void lirePage(suivant, false)}>
            {t('securite.suite')}
          </button>
        ) : null}
      </section>
      <section aria-labelledby="sec-roles">
        <h2 id="sec-roles">{t('securite.roles')}</h2>
        <Note cle="securite.roles_aide" />
        <label htmlFor="sec-role">
          {t('securite.role')}
          <select
            id="sec-role"
            value={role}
            onChange={(e) => {
              setRole(ROLES.find((r) => r === e.target.value) ?? 'super_administrateur');
            }}
          >
            {ROLES.map((r) => (
              <option key={r} value={r}>
                {t(`role.${r}` as 'role.operateur')}
              </option>
            ))}
          </select>
        </label>
        <TableDonnees<{ action: string; portee: string; conditions: readonly string[] }>
          nom="securite.droits"
          lignes={droitsDuRole(role)}
          cle={(l) => l.action}
          colonnes={[
            { titre: 'securite.action', entete: true, cellule: (l) => <code>{l.action}</code> },
            { titre: 'securite.portee', cellule: (l) => tSi(`portee.${l.portee}`) ?? l.portee },
            {
              titre: 'securite.conditions',
              cellule: (l) => l.conditions.map((c) => tSi(`condition.${c}`) ?? c).join(', ') || t('commun.tiret'),
            },
          ]}
        />
      </section>
      {peut('session.administrer') ? <SessionsDeCompte api={api} surJournal={surJournal} /> : null}
      <Note cle="securite.non_livre" />
    </>
  );
}

/** ADM-05, D32 : sessions d'un autre compte de la plateforme, listées et révoquées par le super-administrateur (action auditée). */
export function SessionsDeCompte(props: {
  readonly api: ClientApi;
  readonly surJournal: (m: string) => void;
}): ReactElement {
  const { api, surJournal } = props;
  const [compte, setCompte] = useState('');
  const [courant, setCourant] = useState<string | undefined>();
  const [aRevoquer, setARevoquer] = useState<SessionCompte | undefined>();
  const [echec, setEchec] = useState<string | undefined>();
  const liste = useLecture(
    () =>
      courant === undefined ? Promise.resolve(undefined) : api.tout<SessionCompte>(`/utilisateurs/${courant}/sessions`),
    courant,
  );
  const revoquer = async (s: SessionCompte): Promise<void> => {
    setEchec(undefined);
    try {
      await api.ecrire(`/utilisateurs/${courant ?? ''}/sessions/${s.id}/actions/revoquer`, {});
      surJournal(t('securite.journal_revoquee'));
      await liste.recharger();
    } catch (e) {
      setEchec(messageErreur(e, t('sessions.revocation_impossible')));
    }
  };
  return (
    <section aria-labelledby="sec-sessions">
      <h2 id="sec-sessions">{t('securite.sessions_compte')}</h2>
      <Alerte message={echec ?? liste.erreur} />
      <form
        className="formulaire"
        onSubmit={(e) => {
          e.preventDefault();
          setCourant(compte.trim());
        }}
      >
        <div className="champs">
          <label htmlFor="sec-compte">
            {t('securite.compte_id')}
            <input
              id="sec-compte"
              value={compte}
              onChange={(e) => {
                setCompte(e.target.value);
              }}
              spellCheck={false}
              autoComplete="off"
            />
          </label>
          <button type="submit" disabled={!UUID.test(compte.trim())}>
            {t('securite.lister_sessions')}
          </button>
        </div>
      </form>
      {courant === undefined ? null : liste.valeur === undefined ? (
        <Chargement />
      ) : (
        <TableDonnees<SessionCompte>
          nom="securite.sessions_compte"
          lignes={liste.valeur}
          cle={(s) => s.id}
          vide="securite.aucune_session"
          colonnes={[
            { titre: 'sessions.ouverte_le', entete: true, cellule: (s) => date(s.creeLe) },
            { titre: 'sessions.derniere_activite', cellule: (s) => date(s.derniereActivite) },
            { titre: 'sessions.adresse', cellule: (s) => s.adresse ?? t('commun.tiret') },
            { titre: 'sessions.navigateur', cellule: (s) => s.agent ?? t('commun.tiret') },
            {
              titre: 'sessions.actions',
              cellule: (s) => (
                <button
                  type="button"
                  className="danger"
                  onClick={() => {
                    setARevoquer(s);
                  }}
                >
                  {t('sessions.revoquer')}
                </button>
              ),
            },
          ]}
        />
      )}
      <Confirmation
        action={t('sessions.revoquer_confirmer')}
        message={t('sessions.confirmer_revocation')}
        ouvert={aRevoquer !== undefined}
        surAnnulation={() => {
          setARevoquer(undefined);
        }}
        surConfirmation={() => {
          const s = aRevoquer;
          setARevoquer(undefined);
          if (s !== undefined) void revoquer(s);
        }}
      />
    </section>
  );
}
