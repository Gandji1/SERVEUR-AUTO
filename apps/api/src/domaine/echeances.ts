import { X509Certificate } from 'node:crypto';
import type pg from 'pg';
import { transaction, type Client } from '../donnees/base.js';
import { alerterEcheances, roleDe, type EmettreAlerte } from './pki.js';

/**
 * PKI-05 (branchement de production) : la tâche périodique lit l'inventaire des certificats, évalue chaque
 * échéance (`alerterEcheances`, seuils stricts : 10 jours pour un site, 180 pour une autorité) et n'émet qu'UNE
 * alerte par certificat, seuil et état (INV-07, table alertes_certificats). L'alerte est enregistrée et émise dans
 * la même transaction ; un seul tour à la fois dans la grappe (verrou consultatif de transaction).
 */

/** Inscrit (ou laisse en place) des certificats publics dans l'inventaire ; rend le nombre de nouveaux. */
export async function inscrireCertificats(c: Client, certs: readonly X509Certificate[]): Promise<number> {
  let n = 0;
  for (const cert of certs) {
    const r = await c.query(
      `INSERT INTO inventaire_certificats (empreinte, role, sujet, fin_validite, pem) VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (empreinte) DO NOTHING`,
      [cert.fingerprint256, roleDe(cert), cert.subject, new Date(cert.validTo), cert.toString()],
    );
    n += r.rowCount ?? 0;
  }
  return n;
}

/**
 * Un tour de surveillance. Rend les alertes NOUVELLES émises à ce tour (vide si un autre tour est en cours ou si
 * tout a déjà été signalé). `emettre` est le canal d'alerte existant (journal : astreintes, SEC-07).
 */
export async function surveillerEcheances(
  pool: pg.Pool,
  maintenant: Date,
  emettre: EmettreAlerte,
): Promise<{ message: string; champs: Record<string, unknown> }[]> {
  return transaction(pool, async (c) => {
    const verrou = await c.query<{ ok: boolean }>(
      'SELECT pg_try_advisory_xact_lock(hashtextextended($1, 7260500)) AS ok',
      ['pki-05-echeances'],
    );
    if (verrou.rows[0]?.ok !== true) return [];
    const inventaire = await c.query<{ pem: string }>('SELECT pem FROM inventaire_certificats ORDER BY empreinte');
    const dues: { niveau: 'alerte' | 'erreur'; message: string; champs: Record<string, unknown> }[] = [];
    alerterEcheances(
      inventaire.rows.map((r) => new X509Certificate(r.pem)),
      maintenant,
      (niveau, message, champs) => dues.push({ niveau, message, champs }),
    );
    const nouvelles: { message: string; champs: Record<string, unknown> }[] = [];
    for (const d of dues) {
      const r = await c.query(
        `INSERT INTO alertes_certificats (empreinte, seuil_jours, etat) VALUES ($1, $2, $3)
         ON CONFLICT (empreinte, seuil_jours, etat) DO NOTHING`,
        [d.champs['empreinte'], d.champs['seuilJours'], d.niveau === 'erreur' ? 'expire' : 'alerte'],
      );
      if (r.rowCount === 1) {
        emettre(d.niveau, `${d.message} (PKI-05)`, d.champs);
        nouvelles.push({ message: d.message, champs: d.champs });
      }
    }
    return nouvelles;
  });
}
