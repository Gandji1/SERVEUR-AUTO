/**
 * T2-08 — contrôles des fichiers reçus (DAT-11, DAT-12), fonctions pures. Le type est lu dans les OCTETS :
 * un envoi hostile déclare ce qu'il veut, et un exécutable est refusé quoi qu'il déclare.
 */
import { describe, expect, it } from 'vitest';
import {
  controlerEnvoi,
  envoisAAbandonner,
  EXPIRATION_ENVOI_INACHEVE_H,
  executable,
  typeReel,
  type Limites,
} from '../../apps/api/src/domaine/medias.js';

const o = (...x: number[]): Uint8Array => new Uint8Array(x);
const avec = (octets: number[], taille: number): Uint8Array => {
  const u = new Uint8Array(taille);
  u.set(octets.slice(0, taille));
  return u;
};
const limites = (p: Partial<Limites> = {}): Limites => ({
  fichierOctets: 1024,
  applicationUtiliseOctets: 0,
  applicationOctets: 10_240,
  locataireUtiliseOctets: 0,
  locataireOctets: 102_400,
  ...p,
});
const JPEG = [0xff, 0xd8, 0xff, 0xe0];
const PNG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

/** En-tête PE minimal réel : « MZ », e_lfanew (0x3C) = 0x80, signature « PE\0\0 » à cet offset. */
const vraiPe = (): Uint8Array => {
  const u = new Uint8Array(0x100);
  u.set([0x4d, 0x5a, 0x90, 0x00]);
  u[0x3c] = 0x80;
  u.set([0x50, 0x45, 0x00, 0x00], 0x80);
  return u;
};

describe('DAT-11 — type réel, jamais le type déclaré', () => {
  it('DAT-11 : le type est lu dans les octets ; les types admis sont reconnus', () => {
    expect(typeReel(o(...JPEG))).toBe('image/jpeg');
    expect(typeReel(o(...PNG))).toBe('image/png');
    expect(typeReel(o(0x47, 0x49, 0x46, 0x38, 0x39, 0x61))).toBe('image/gif');
    expect(typeReel(o(0x25, 0x50, 0x44, 0x46, 0x2d, 0x31))).toBe('application/pdf');
    expect(typeReel(o(0x1a, 0x45, 0xdf, 0xa3))).toBe('video/webm');
    expect(typeReel(new TextEncoder().encode('bonjour'))).toBe('text/plain');
    // Octets arbitraires : aucun type admis, donc refus plutôt que « application/octet-stream ».
    expect(typeReel(o(0x00, 0x01, 0x02, 0x03))).toBeNull();
  });

  it('DAT-11 : un exécutable est refusé quel que soit le type qu’il déclare', () => {
    const cas: [string, number[]][] = [
      ['ELF', [0x7f, 0x45, 0x4c, 0x46, 0x02]],
      ['PE', Array.from(vraiPe())],
      ['Mach-O', [0xcf, 0xfa, 0xed, 0xfe]],
      ['script', [0x23, 0x21, 0x2f, 0x62, 0x69, 0x6e]],
      ['archive Java', [0x50, 0x4b, 0x03, 0x04]],
    ];
    for (const [nom, octets] of cas) {
      expect(executable(o(...octets)), nom).toBe(nom);
      // Déclaré « image/png », il est refusé pour ce qu'il EST, pas pour ce qu'il dit.
      const r = controlerEnvoi(o(...octets), 'image/png', limites());
      expect(r, nom).toEqual({ refus: { code: 'TYPE_EXECUTABLE', format: nom } });
    }
  });

  it('DAT-11 : « MZ » seul n’est pas un exécutable (texte « MZ-100 manuel »), un vrai PE l’est', () => {
    const texte = new TextEncoder().encode('MZ-100 manuel de l’utilisateur');
    expect(executable(texte)).toBeNull();
    expect(typeReel(texte)).toBe('text/plain');
    expect(controlerEnvoi(texte, 'text/plain', limites())).toEqual({ type: 'text/plain' });
    // « MZ » suivi d'un e_lfanew qui ne désigne pas « PE\0\0 » : pas un PE.
    const faux = vraiPe();
    faux.fill(0, 0x80, 0x84);
    expect(executable(faux)).toBeNull();
    // e_lfanew hors du tampon : pas un PE, et pas d'erreur.
    const dehors = vraiPe();
    dehors[0x3f] = 0xff;
    expect(executable(dehors)).toBeNull();
    expect(executable(vraiPe())).toBe('PE');
  });

  it('DAT-11 : un type déclaré qui ne correspond pas au type réel est refusé', () => {
    expect(controlerEnvoi(o(...JPEG), 'image/png', limites())).toEqual({
      refus: { code: 'TYPE_DECLARE_FAUX', declare: 'image/png', reel: 'image/jpeg' },
    });
    expect(controlerEnvoi(o(...JPEG), 'image/jpeg', limites())).toEqual({ type: 'image/jpeg' });
  });

  it('DAT-11 : une application n’accepte que les types qu’elle déclare', () => {
    expect(controlerEnvoi(o(...PNG), 'image/png', limites({ typesAdmis: ['image/jpeg'] }))).toEqual({
      refus: { code: 'TYPE_NON_ADMIS', type: 'image/png' },
    });
    expect(controlerEnvoi(o(...PNG), 'image/png', limites({ typesAdmis: ['image/png'] }))).toEqual({
      type: 'image/png',
    });
  });
});

describe('DAT-12 — limites par fichier, par application et par locataire', () => {
  it('DAT-12 : un fichier au-delà de sa limite est refusé, à l’octet près', () => {
    expect(controlerEnvoi(avec(JPEG, 1024), 'image/jpeg', limites())).toEqual({ type: 'image/jpeg' });
    expect(controlerEnvoi(avec(JPEG, 1025), 'image/jpeg', limites())).toEqual({
      refus: { code: 'FICHIER_TROP_GRAND', limite: 1024 },
    });
  });

  it('DAT-12 : le quota de l’application borne le total, pas seulement le fichier', () => {
    const l = limites({ applicationUtiliseOctets: 10_000, applicationOctets: 10_240 });
    expect(controlerEnvoi(avec(JPEG, 240), 'image/jpeg', l)).toEqual({ type: 'image/jpeg' });
    expect(controlerEnvoi(avec(JPEG, 241), 'image/jpeg', l)).toEqual({
      refus: { code: 'QUOTA_APPLICATION', limite: 10_240 },
    });
  });

  it('DAT-12 : le quota du locataire borne toutes ses applications ensemble', () => {
    const l = limites({ locataireUtiliseOctets: 102_000, locataireOctets: 102_400 });
    expect(controlerEnvoi(avec(JPEG, 400), 'image/jpeg', l)).toEqual({ type: 'image/jpeg' });
    expect(controlerEnvoi(avec(JPEG, 401), 'image/jpeg', l)).toEqual({
      refus: { code: 'QUOTA_LOCATAIRE', limite: 102_400 },
    });
  });

  it('DAT-12 : les envois inachevés sont abandonnés passé le délai, et pas avant', () => {
    const maintenant = new Date('2026-12-03T12:00:00Z');
    const h = (n: number): Date => new Date(maintenant.getTime() - n * 3600_000);
    const envois = [
      { cle: 'recent', identifiant: 'u1', debut: h(1) },
      { cle: 'limite', identifiant: 'u2', debut: h(EXPIRATION_ENVOI_INACHEVE_H) },
      { cle: 'vieux', identifiant: 'u3', debut: h(72) },
    ];
    expect(envoisAAbandonner(envois, maintenant).map((e) => e.cle)).toEqual(['limite', 'vieux']);
    // Le délai est paramétrable : un service qui admet des envois plus longs le dit.
    expect(envoisAAbandonner(envois, maintenant, 96)).toEqual([]);
  });
});
