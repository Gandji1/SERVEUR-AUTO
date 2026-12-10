/**
 * T2-04 — PKI-04 : répétition scriptée de la cérémonie des clés (infra/pki/ceremonie.sh, procédure écrite dans
 * docs/securite/ceremonie-cles.md) sur des clés ÉPHÉMÈRES : création de la racine hors ligne et scellement en deux
 * copies, renouvellement d'un intermédiaire, remplacement de la racine, compromission d'un intermédiaire (révocation
 * par liste signée de la racine). Chaque étape est jugée par OpenSSL réel. Le témoin est un libellé consigné au
 * journal : la répétition ne signe ni ne valide rien au nom de quiconque.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { lireContrainte } from '../../apps/api/src/domaine/pki.js';
import { ouvrirAtelier, SCRIPT, type Atelier } from './pki-outils.js';

let a: Atelier;
const verifie = (racines: string[], inter: string | undefined, feuille: string, crl?: string): string => {
  const args = ['verify'];
  // OpenSSL ne lit qu'un fichier de confiance : les racines sont réunies dans un lot (transition à deux racines).
  const lot = join(a.dossier, 'confiance.pem');
  writeFileSync(lot, racines.map((r) => readFileSync(a.pem(r), 'utf8')).join(''));
  args.push('-CAfile', lot);
  if (inter !== undefined) args.push('-untrusted', a.pem(inter));
  if (crl !== undefined) args.push('-crl_check_all', '-CRLfile', join(a.dossier, crl));
  const r = spawnSync('openssl', [...args, a.pem(feuille)], { encoding: 'utf8' });
  return `${r.stdout}${r.stderr}`;
};
const cle = (...c: string[]): string =>
  spawnSync('openssl', ['pkey', '-in', join(a.dossier, ...c, 'cle.pem'), '-pubout', '-passin', `pass:${a.passe}`], {
    encoding: 'utf8',
  }).stdout;

beforeAll(() => {
  a = ouvrirAtelier();
});
afterAll(() => {
  a.nettoyer();
});

describe('PKI-04 — cérémonie des clés (répétition sur clés éphémères)', () => {
  it('PKI-04 : sans témoin, la cérémonie n’a pas lieu', () => {
    const r = spawnSync(SCRIPT, ['racine', a.dossier, 'racine'], {
      encoding: 'utf8',
      env: { ...process.env, TEMOIN: '', PASSE_RACINE: a.passe, CONTRAINTE: 'critical,permitted;DNS:bni' },
    });
    expect(r.status).not.toBe(0);
    expect(r.stderr).toMatch(/TEMOIN/);
    expect(existsSync(join(a.dossier, 'racine'))).toBe(false);
  });

  it('PKI-04 : création de la racine (clé chiffrée, contrainte critique), intermédiaire, feuille ; deux copies scellées identiques, clé retirée du poste', () => {
    a.lancer('racine', ['racine']);
    expect(readFileSync(join(a.dossier, 'racine/cle.pem'), 'utf8')).toContain('ENCRYPTED');
    expect(lireContrainte(a.cert('racine'))?.critique).toBe(true);
    a.lancer('intermediaire', ['racine', 'inter-1']);
    a.lancer('feuille', ['inter-1', 'site-1.bni', 'DNS:site-1.bni']);
    expect(verifie(['racine'], 'inter-1', 'site-1.bni')).toMatch(/: OK/);
    a.lancer('sceller_racine', ['racine']);
    expect(existsSync(join(a.dossier, 'racine/cle.pem'))).toBe(false);
    const cleA = readFileSync(join(a.dossier, 'hors-ligne/lieu-A/cle.pem'));
    expect(cleA.equals(readFileSync(join(a.dossier, 'hors-ligne/lieu-B/cle.pem')))).toBe(true);
    // Sans la clé, plus aucune émission possible depuis le poste en ligne.
    expect(() => {
      a.lancer('intermediaire', ['racine', 'inter-x']);
    }).toThrow();
  });

  it('PKI-04 : la clé de racine scellée est inutilisable sans sa phrase de passe', () => {
    const r = spawnSync(
      'openssl',
      ['pkey', '-in', join(a.dossier, 'hors-ligne/lieu-A/cle.pem'), '-noout', '-passin', 'pass:mauvaise'],
      { encoding: 'utf8' },
    );
    expect(r.status).not.toBe(0);
  });

  it('PKI-04 : renouvellement d’intermédiaire — clé neuve, même contrainte, ancienne chaîne valable jusqu’à son terme', () => {
    a.lancer('sortir_racine', ['racine', 'lieu-B']);
    a.lancer('intermediaire', ['racine', 'inter-2']);
    a.lancer('sceller_racine', ['racine']);
    expect(cle('inter-2')).not.toBe(cle('inter-1'));
    expect(lireContrainte(a.cert('inter-2'))).toEqual(lireContrainte(a.cert('inter-1')));
    // Une feuille neuve vient de l'intermédiaire neuf ; l'ancienne reste valable (recouvrement, pas de coupure).
    a.lancer('feuille', ['inter-2', 'site-2.bni', 'DNS:site-2.bni']);
    expect(verifie(['racine'], 'inter-2', 'site-2.bni')).toMatch(/: OK/);
    expect(verifie(['racine'], 'inter-1', 'site-1.bni')).toMatch(/: OK/);
    // Une feuille ne se vérifie pas avec l'intermédiaire d'un autre.
    expect(verifie(['racine'], 'inter-1', 'site-2.bni')).not.toMatch(/: OK/);
  });

  it('PKI-04 : compromission d’un intermédiaire — la liste signée par la racine le révoque, le nouveau reste valable', () => {
    a.lancer('sortir_racine', ['racine', 'lieu-A']);
    a.lancer('revoquer', ['racine', 'inter-1']);
    a.lancer('sceller_racine', ['racine']);
    // OpenSSL exige une liste par maillon : l'intermédiaire encore sain en publie une, vide.
    a.lancer('liste_vide', ['inter-2']);
    writeFileSync(
      join(a.dossier, 'listes.pem'),
      ['racine', 'inter-2'].map((x) => readFileSync(join(a.dossier, x, 'crl.pem'), 'utf8')).join(''),
    );
    a.lancer('liste_vide', ['inter-1']);
    writeFileSync(
      join(a.dossier, 'listes-1.pem'),
      ['racine', 'inter-1'].map((x) => readFileSync(join(a.dossier, x, 'crl.pem'), 'utf8')).join(''),
    );
    expect(verifie(['racine'], 'inter-1', 'site-1.bni', 'listes-1.pem')).toMatch(/certificate revoked/);
    expect(verifie(['racine'], 'inter-2', 'site-2.bni', 'listes.pem')).toMatch(/: OK/);
    // Témoin : sans la liste, la chaîne compromise passerait encore (la révocation est bien ce qui la refuse).
    expect(verifie(['racine'], 'inter-1', 'site-1.bni')).toMatch(/: OK/);
  });

  it('PKI-04 : remplacement de racine — nouvelle racine, nouvel intermédiaire ; l’ancienne racine retirée de la confiance refuse tout', () => {
    a.lancer('racine', ['racine-2']);
    a.lancer('intermediaire', ['racine-2', 'inter-3']);
    a.lancer('feuille', ['inter-3', 'site-3.bni', 'DNS:site-3.bni']);
    expect(cle('racine-2')).not.toBe(cle('racine'));
    expect(verifie(['racine-2'], 'inter-3', 'site-3.bni')).toMatch(/: OK/);
    // Clients qui n'ont que la nouvelle racine : l'ancienne chaîne est refusée.
    expect(verifie(['racine-2'], 'inter-2', 'site-2.bni')).not.toMatch(/: OK/);
    // Clients qui n'ont que l'ancienne : la nouvelle chaîne est refusée (d'où la diffusion des DEUX racines pendant la transition).
    expect(verifie(['racine'], 'inter-3', 'site-3.bni')).not.toMatch(/: OK/);
    expect(verifie(['racine', 'racine-2'], 'inter-3', 'site-3.bni')).toMatch(/: OK/);
    expect(verifie(['racine', 'racine-2'], 'inter-2', 'site-2.bni')).toMatch(/: OK/);
  });

  it('PKI-04 : le journal consigne chaque étape et le témoin, sans signature ni validation', () => {
    const j = readFileSync(join(a.dossier, 'journal-ceremonie.txt'), 'utf8');
    expect(j).toMatch(/témoin=temoin-essai \| racine racine créée, empreinte [0-9A-F:]{95}/);
    for (const motif of [/2 copies scellées/, /sortie du coffre lieu-B/, /inter-1 révoqué/, /racine racine-2 créée/])
      expect(j).toMatch(motif);
    expect(j).not.toMatch(/Approuvé par|Validé par|signature du MOA/);
    expect(
      j
        .split('\n')
        .filter((l) => l !== '')
        .every((l) => l.includes('témoin=temoin-essai')),
    ).toBe(true);
  });
});
