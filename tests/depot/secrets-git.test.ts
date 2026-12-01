/**
 * SEC-02 (ADR-40) — aucun secret en clair dans Git : tout fichier *.secret.yaml suivi est chiffré par SOPS
 * (bloc sops avec destinataire age et MAC, valeurs data/stringData sous la forme ENC[…]).
 */
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { parseAllDocuments } from 'yaml';
import { describe, expect, it } from 'vitest';

const R = new URL('../../', import.meta.url).pathname;

/** Motifs de refus d'un fichier de secret ; vide si le fichier est chiffré par SOPS. */
export function refusSecret(texte: string): string[] {
  const refus: string[] = [];
  for (const d of parseAllDocuments(texte)) {
    const o = d.toJS() as Record<string, unknown> | null;
    if (o === null) continue;
    const sops = o['sops'] as { age?: unknown[]; mac?: string } | undefined;
    if (sops === undefined) refus.push('bloc sops absent');
    else {
      if (!Array.isArray(sops.age) || sops.age.length === 0) refus.push('aucun destinataire age');
      if (typeof sops.mac !== 'string' || !sops.mac.startsWith('ENC[')) refus.push('MAC absent');
    }
    for (const champ of ['data', 'stringData'])
      for (const [cle, v] of Object.entries((o[champ] ?? {}) as Record<string, unknown>))
        if (typeof v !== 'string' || !v.startsWith('ENC[')) refus.push(`${champ}.${cle} en clair`);
  }
  return refus;
}

/** Un document YAML du fichier est-il un Secret Kubernetes (quelle que soit la forme du texte) ? */
export function estSecret(texte: string): boolean {
  return parseAllDocuments(texte).some((d) => {
    try {
      return (d.toJS() as { kind?: unknown } | null)?.kind === 'Secret';
    } catch {
      return false;
    }
  });
}

describe('SEC-02 — secrets suivis par Git', () => {
  it('SEC-02 : le contrôle refuse un secret en clair ou sans bloc sops (témoins)', () => {
    for (const forme of ['kind: Secret', 'kind: "Secret"', "kind: 'Secret'", 'kind: Secret # commentaire'])
      expect(estSecret(`apiVersion: v1\n${forme}\nstringData: { a: b }\n`), forme).toBe(true);
    expect(estSecret('kind: ConfigMap\n---\nkind: Secret\n')).toBe(true);
    expect(estSecret('kind: ConfigMap\n')).toBe(false);
    expect(refusSecret('kind: Secret\nstringData:\n  mdp: abc\n')).toEqual([
      'bloc sops absent',
      'stringData.mdp en clair',
    ]);
    expect(
      refusSecret(
        'kind: Secret\nstringData:\n  mdp: ENC[AES256_GCM,data:x]\nsops:\n  age:\n    - recipient: age1x\n  mac: ENC[AES256_GCM,data:y]\n',
      ),
    ).toEqual([]);
    expect(
      refusSecret(
        'kind: Secret\ndata:\n  mdp: ENC[a]\n  autre: clair\nsops:\n  age: [{ recipient: a }]\n  mac: ENC[m]\n',
      ),
    ).toEqual(['data.autre en clair']);
  });

  it('SEC-02 : tout *.secret.yaml et tout document kind: Secret suivis par Git sont chiffrés par SOPS', () => {
    const suivis = execFileSync('git', ['ls-files', '-z'], { cwd: R, encoding: 'utf8' })
      .split('\0')
      .filter((f) => /\.ya?ml$/.test(f))
      .filter((f) => /\.secret\.ya?ml$/.test(f) || estSecret(readFileSync(`${R}${f}`, 'utf8')));
    const ecarts = suivis.flatMap((f) => refusSecret(readFileSync(`${R}${f}`, 'utf8')).map((m) => `${f} : ${m}`));
    expect(ecarts).toEqual([]);
  });
});
