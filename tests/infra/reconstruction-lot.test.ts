/**
 * T3-11 — AUT-14 / TST-37 : mise à jour hors ligne par lot signé (signature ET empreintes vérifiées avant toute application,
 * lot altéré refusé avant écriture, rejeu refusé, application idempotente, progressive, avec retour arrière) ;
 * AUT-13 : lot complet (système, images, paquets, versions.lock, outils, procédure) ; BAK-10 : conservation en deux lieux
 * vérifiée chaque trimestre ; ENG-13 : lot publiable seulement après un banc vierge passé.
 * Clés : paires cosign d'essai générées dans le test (jamais une vraie clé). cosign réel (.outils/bin/cosign).
 * Chaque garde a sa MUTATION : le programme est copié, la garde retirée, et le même scénario doit alors être accepté à tort.
 */
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  OUTIL,
  copier,
  def,
  empreinteArbre,
  fabriquer,
  genererCles,
  lancer,
  muter,
  octetAltere,
  sourceLot,
  temp,
} from './outils/lot-essai.js';

let base: string;
let cles: { privee: string; publique: string };
let autres: { privee: string; publique: string };

const lot = (
  nom: string,
  sequence: number,
  marque: string,
  domaines = 'd1,d2,d3',
  cle = cles.privee,
  outil = OUTIL,
): string => {
  const src = sourceLot(join(base, `src-${nom}`), marque);
  const sortie = join(base, `lot-${nom}`);
  const r = fabriquer(outil, src, sortie, cle, { sequence, version: marque, domaines });
  expect(r.code, JSON.stringify(r.sortie)).toBe(0);
  return sortie;
};
const verifier = (l: string, outil = OUTIL, cle = cles.publique) =>
  lancer(outil, 'lot.py', ['verifier', '--lot', l, '--cle', cle]);
const appliquer = (l: string, rac: string, etat: string, outil = OUTIL, extra: string[] = []) =>
  lancer(outil, 'lot.py', ['appliquer', '--lot', l, '--cle', cles.publique, '--racine', rac, '--etat', etat, ...extra]);
const retour = (rac: string, etat: string, extra: string[] = []) =>
  lancer(OUTIL, 'lot.py', ['retour-arriere', '--racine', rac, '--etat', etat, ...extra]);

beforeAll(() => {
  base = temp('lot');
  cles = genererCles(join(base, 'cles'));
  autres = genererCles(join(base, 'autres'), 'autre');
}, 60_000);
afterAll(() => {
  rmSync(base, { recursive: true, force: true });
});

describe('AUT-13 : fabrication du lot signé', () => {
  it('un lot complet est fabriqué, signé et vérifié ; il porte versions.lock, système, images, paquets, outils, procédure', () => {
    const l = lot('ok', 1, 'v1');
    const v = verifier(l);
    expect(v.code).toBe(0);
    expect(v.sortie['valide']).toBe(true);
    const m = JSON.parse(readFileSync(join(l, 'manifeste.json'), 'utf8')) as { fichiers: { categorie: string }[] };
    expect(new Set(m.fichiers.map((f) => f.categorie))).toEqual(
      new Set(['versions.lock', 'image-systeme', 'images', 'paquets', 'outils', 'procedure']),
    );
  });

  it("un lot sans paquets (ou sans versions.lock) n'est pas fabriqué", () => {
    const src = sourceLot(join(base, 'src-incomplet'), 'x');
    rmSync(join(src, 'paquets'), { recursive: true });
    const r = fabriquer(OUTIL, src, join(base, 'lot-incomplet'), cles.privee);
    expect(r.refus).toBe('CATEGORIE_MANQUANTE');
    const src2 = sourceLot(join(base, 'src-sanslock'), 'x');
    rmSync(join(src2, 'versions.lock'));
    expect(fabriquer(OUTIL, src2, join(base, 'lot-sanslock'), cles.privee).refus).toBe('CATEGORIE_MANQUANTE');
  });
});

/** Scénario d'altération réutilisé par les mutations : rend le code de refus de chaque altération (null = acceptée à tort). */
function altérations(outil: string, nom: string, sansEcriture = true): Record<string, string | null> {
  const res: Record<string, string | null> = {};
  const essai = (cle: string, alterer: (l: string) => void): void => {
    const l = lot(`${nom}-${cle}`, 1, `a-${nom}-${cle}`);
    alterer(l);
    const rac = join(base, `rac-${nom}-${cle}`);
    const etat = join(base, `etat-${nom}-${cle}`);
    const r = appliquer(l, rac, etat, outil);
    res[cle] = r.code === 0 ? null : r.refus;
    // Un refus n'écrit RIEN, ni racine ni état.
    if (r.code !== 0 && sansEcriture) expect([existsSync(rac), existsSync(etat)]).toEqual([false, false]);
  };
  essai('octet-contenu', (l) => {
    octetAltere(join(l, 'contenu/images/app.tar'));
  });
  essai('octet-manifeste', (l) => {
    octetAltere(join(l, 'manifeste.json'));
  });
  essai('octet-signature', (l) => {
    octetAltere(join(l, 'manifeste.json.bundle'));
  });
  essai('fichier-en-trop', (l) => {
    writeFileSync(join(l, 'contenu/outils/porte-derobee.sh'), 'x');
  });
  essai('fichier-retire', (l) => {
    rmSync(join(l, 'contenu/paquets/miroir.txt'));
  });
  essai('lien', (l) => {
    symlinkSync('/etc/passwd', join(l, 'contenu/paquets/lien'));
  });
  return res;
}

describe('AUT-14 / TST-37 : un lot altéré est refusé avant toute écriture', () => {
  it("un octet changé (contenu, manifeste, signature), un fichier ajouté, retiré ou un lien : refus, rien n'est écrit", () => {
    expect(altérations(OUTIL, 'ref')).toEqual({
      'octet-contenu': 'EMPREINTE_INVALIDE',
      'octet-manifeste': 'SIGNATURE_INVALIDE',
      'octet-signature': 'SIGNATURE_INVALIDE',
      'fichier-en-trop': 'FICHIER_NON_LISTE',
      'fichier-retire': 'FICHIER_ABSENT',
      lien: 'LIEN_REFUSE',
    });
  });

  it("un lot signé par une AUTRE clé est refusé ; l'absence de cosign refuse (jamais « signature ignorée »)", () => {
    const l = lot('autrecle', 1, 'ac', 'd1', autres.privee);
    expect(verifier(l).refus).toBe('SIGNATURE_INVALIDE');
    const bon = lot('cosign-absent', 1, 'ca', 'd1');
    const r = lancer(OUTIL, 'lot.py', ['verifier', '--lot', bon, '--cle', cles.publique], {
      SOUVERAIN_COSIGN: '',
      PATH: '/usr/local/bin:/usr/bin:/bin',
    });
    expect(r.refus).toBe('COSIGN_ABSENT');
    expect(existsSync(join(bon, 'banc.json'))).toBe(false);
  });

  it("un domaine « .. » dans un manifeste signé (fabriqué par un outil sans garde) est refusé à l'application, rien n'est écrit", () => {
    const mut = muter('lot.py', "or any(not d.replace('-', '').isalnum() for d in domaines)", '');
    const src = sourceLot(join(base, 'src-chemin'), 'c');
    const l = join(base, 'lot-chemin');
    expect(fabriquer(mut, src, l, cles.privee, { domaines: '..' }).code).toBe(0);
    expect(fabriquer(OUTIL, src, join(base, 'lot-chemin2'), cles.privee, { domaines: '..' }).refus).toBe(
      'DOMAINES_INVALIDES',
    );
    const r = appliquer(l, join(base, 'rac-chemin'), join(base, 'etat-chemin'));
    expect(r.refus).toBe('CHEMIN_REFUSE');
    expect(existsSync(join(base, 'rac-chemin'))).toBe(false);
  });
});

describe('AUT-14 : mutations — chaque garde est nécessaire', () => {
  it("signature non vérifiée : sans la garde, le manifeste falsifié (et l'autre clé) est accepté — le scénario d'altération le détecte", () => {
    const mut = muter('lot.py', "    _verifier_signature(cle_pub, chemin, chemin + '.bundle')\n    brut", '    brut');
    const res = altérations(mut, 'mut-sig');
    expect(res['octet-signature']).toBeNull();
    expect(res['octet-manifeste']).not.toBeNull(); // le contenu de l'octet manifeste casse le JSON/empreinte : rattrapé ailleurs
    const l = lot('mut-sig-autrecle', 1, 'ms', 'd1', autres.privee);
    expect(verifier(l, mut).code).toBe(0); // la mutation accepte la signature d'une autre clé : le test réel (SIGNATURE_INVALIDE) la détecte
  });

  it("altération non détectée : sans comparaison d'empreinte, l'octet changé dans le contenu est appliqué", () => {
    const sansPre = muter('lot.py', 'if os.path.getsize(p) != t or sha256_fichier(p) != h:', 'if False:');
    // Reste la relecture après copie : l'octet est vu, mais APRÈS la première écriture (plus « avant écriture »).
    const tardif = altérations(sansPre, 'mut-emp1', false);
    expect(tardif['octet-contenu']).toBe('EMPREINTE_INVALIDE');
    expect(existsSync(join(base, 'rac-mut-emp1-octet-contenu'))).toBe(true);
    const sansTout = muter(
      'lot.py',
      "if sha256_fichier(os.path.join(attente, f['chemin'])) != f['sha256']:",
      'if False:',
      sansPre,
    );
    expect(altérations(sansTout, 'mut-emp2', false)['octet-contenu']).toBeNull();
  });

  it('rejeu accepté : sans la garde de séquence, un lot ancien écrase le plus récent', () => {
    const l2 = lot('rj2', 2, 'v2', 'd1');
    const l1 = lot('rj1', 1, 'v1', 'd1');
    const mut = muter('lot.py', "if cur and cur['sequence'] > m['sequence']:", 'if False:');
    const rac = join(base, 'rac-rj-mut');
    const etat = join(base, 'etat-rj-mut');
    expect(appliquer(l2, rac, etat, mut).code).toBe(0);
    expect(appliquer(l1, rac, etat, mut).code).toBe(0); // accepté à tort par le mutant
    expect(readFileSync(join(rac, 'd1/versions.lock'), 'utf8')).toContain('v1');
  });
});

describe('AUT-14 : rejeu, idempotence, domaines un à un, retour arrière', () => {
  it('un lot plus ancien est refusé sans rien changer ; le même lot réimporté ne change rien (idempotence)', () => {
    const rac = join(base, 'rac-rejeu');
    const etat = join(base, 'etat-rejeu');
    const l2 = lot('rejeu2', 2, 'v2', 'd1,d2');
    const l1 = lot('rejeu1', 1, 'v1', 'd1,d2');
    expect(appliquer(l2, rac, etat).sortie['domaines']).toEqual([
      { domaine: 'd1', statut: 'applique' },
      { domaine: 'd2', statut: 'applique' },
    ]);
    const avant = [empreinteArbre(rac), empreinteArbre(etat)];
    const ancien = appliquer(l1, rac, etat);
    expect([ancien.code, ancien.refus]).toEqual([2, 'LOT_ANCIEN']);
    const meme = appliquer(l2, rac, etat);
    expect(meme.code).toBe(0);
    expect(meme.sortie['domaines']).toEqual([
      { domaine: 'd1', statut: 'deja_applique' },
      { domaine: 'd2', statut: 'deja_applique' },
    ]);
    expect([empreinteArbre(rac), empreinteArbre(etat)]).toEqual(avant);
  });

  it('une même séquence portée par un autre lot signé est refusée (rejeu falsifié)', () => {
    const rac = join(base, 'rac-meme-seq');
    const etat = join(base, 'etat-meme-seq');
    expect(appliquer(lot('ms-a', 5, 'a', 'd1'), rac, etat).code).toBe(0);
    expect(appliquer(lot('ms-b', 5, 'b', 'd1'), rac, etat).refus).toBe('LOT_REJOUE');
  });

  it("l'application avance un domaine à la fois ; une santé en échec au 2e domaine annule le 1er et le 2e", () => {
    const rac = join(base, 'rac-sante');
    const etat = join(base, 'etat-sante');
    expect(appliquer(lot('sante1', 1, 'v1', 'd1,d2,d3'), rac, etat).code).toBe(0);
    const trace = join(base, 'trace-sante.txt');
    const sonde = join(base, 'sonde.sh');
    writeFileSync(sonde, `#!/bin/sh\necho "$1 $(cat "$2/versions.lock" | tail -1)" >> ${trace}\n[ "$1" != d2 ]\n`);
    chmodSync(sonde, 0o755);
    const avant = ['d1', 'd2', 'd3'].map((d) => readFileSync(join(rac, d, 'versions.lock'), 'utf8'));
    const r = appliquer(lot('sante2', 2, 'v2', 'd1,d2,d3'), rac, etat, OUTIL, ['--sante', sonde]);
    expect(r.refus).toBe('SANTE_ECHEC');
    // d1 vu en v2 (sain) puis d2 en échec : d3 n'a JAMAIS été touché ; tout est revenu en v1.
    expect(readFileSync(trace, 'utf8').trim().split('\n')).toEqual(['d1 version = v2', 'd2 version = v2']);
    expect(['d1', 'd2', 'd3'].map((d) => readFileSync(join(rac, d, 'versions.lock'), 'utf8'))).toEqual(avant);
    const e = JSON.parse(readFileSync(join(etat, 'etat.json'), 'utf8')) as {
      domaines: Record<string, { sequence: number }>;
      precedent: object;
    };
    expect(Object.values(e.domaines).map((d) => d.sequence)).toEqual([1, 1, 1]);
    expect(e.precedent).toEqual({ d3: null }); // d3 : jamais touché, son précédent date de la 1re application
    expect(existsSync(join(rac, '.attente-d1'))).toBe(false);
  });

  it("le retour arrière rend l'état précédent ; répété, il ne fait rien ; une première application s'annule en retirant le domaine", () => {
    const rac = join(base, 'rac-retour');
    const etat = join(base, 'etat-retour');
    expect(appliquer(lot('ret1', 1, 'v1', 'd1,d2'), rac, etat).code).toBe(0);
    const apres1 = empreinteArbre(rac);
    expect(appliquer(lot('ret2', 2, 'v2', 'd1,d2'), rac, etat).code).toBe(0);
    expect(readFileSync(join(rac, 'd2/versions.lock'), 'utf8')).toContain('v2');
    const r = retour(rac, etat);
    expect(r.sortie['domaines']).toEqual([
      { domaine: 'd1', statut: 'annule' },
      { domaine: 'd2', statut: 'annule' },
    ]);
    expect(empreinteArbre(rac)).toBe(apres1);
    const deux = retour(rac, etat);
    expect(deux.sortie['domaines']).toEqual([]);
    expect(empreinteArbre(rac)).toBe(apres1);
    // Après le retour arrière, le lot 2 peut de nouveau être appliqué ; le lot 1 reste le courant, jamais un ancien.
    expect(appliquer(lot('ret2b', 2, 'v2', 'd1,d2'), rac, etat).code).toBe(0);
    const vierge = join(base, 'rac-retour-vierge');
    const etatV = join(base, 'etat-retour-vierge');
    expect(appliquer(lot('retv', 1, 'v1', 'd1'), vierge, etatV).code).toBe(0);
    expect(retour(vierge, etatV).sortie['domaines']).toEqual([{ domaine: 'd1', statut: 'annule' }]);
    expect(existsSync(join(vierge, 'd1'))).toBe(false);
  });

  it("les droits d'exécution des outils sont conservés et un domaine inconnu est refusé", () => {
    const rac = join(base, 'rac-droits');
    const l = lot('droits', 1, 'dr', 'd1,d2');
    expect(appliquer(l, rac, join(base, 'etat-droits'), OUTIL, ['--domaines', 'd2']).code).toBe(0);
    expect(existsSync(join(rac, 'd1'))).toBe(false);
    expect(readdirSync(join(rac, 'd2/outils'))).toContain('installer.sh');
    expect(appliquer(l, rac, join(base, 'etat-droits'), OUTIL, ['--domaines', 'd9']).refus).toBe('DOMAINE_INCONNU');
  });
});

describe("ENG-13 : un lot n'est publiable qu'après un banc vierge passé sur CE lot", () => {
  const rapport = (nom: string, o: Record<string, unknown>): string => {
    const p = join(base, `rapport-${nom}.json`);
    writeFileSync(p, JSON.stringify(o));
    return p;
  };
  const attester = (l: string, r: string, outil = OUTIL) =>
    lancer(outil, 'lot.py', [
      'attester-banc',
      '--lot',
      l,
      '--cle',
      cles.publique,
      '--cle-privee',
      cles.privee,
      '--rapport',
      r,
    ]);

  it("sans attestation : non publiable ; avec un rapport conforme du même lot : publiable ; l'attestation ne suit pas un autre lot", () => {
    const l = lot('banc', 1, 'bn', 'd1');
    const h = verifier(l).sortie['empreinte'];
    const exiger = (x: string) =>
      lancer(OUTIL, 'lot.py', ['verifier', '--lot', x, '--cle', cles.publique, '--exiger-banc']);
    expect(exiger(l).refus).toBe('BANC_NON_PASSE');
    const ok = { lot_empreinte: h, statut: 'conforme', reseau_externe: false, machine: 'vierge', duree_secondes: 12 };
    expect(attester(l, rapport('ko1', { ...ok, statut: 'non_conforme' })).refus).toBe('BANC_NON_PASSE');
    expect(attester(l, rapport('ko2', { ...ok, reseau_externe: true })).refus).toBe('BANC_NON_PASSE');
    expect(attester(l, rapport('ko3', { ...ok, lot_empreinte: 'autre' })).refus).toBe('BANC_AUTRE_LOT');
    expect(exiger(l).refus).toBe('BANC_NON_PASSE');
    expect(attester(l, rapport('ok', ok)).code).toBe(0);
    expect(exiger(l).code).toBe(0);
    const autre = lot('banc2', 1, 'bn2', 'd1');
    copier(join(l, 'banc.json'), join(autre, 'banc.json'));
    copier(join(l, 'banc.json.bundle'), join(autre, 'banc.json.bundle'));
    expect(exiger(autre).refus).toBe('BANC_AUTRE_LOT');
    octetAltere(join(l, 'banc.json'));
    expect(exiger(l).refus).toBe('BANC_NON_PASSE');
  });

  it("mutation : si l'attestation accepte un rapport non conforme, le lot serait publié sans banc", () => {
    const mut = muter('lot.py', "r.get('statut') != 'conforme' or ", '');
    const l = lot('banc-mut', 1, 'bm', 'd1');
    const h = verifier(l).sortie['empreinte'];
    const p = rapport('mut', {
      lot_empreinte: h,
      statut: 'non_conforme',
      reseau_externe: false,
      machine: 'vierge',
      duree_secondes: 1,
    });
    expect(attester(l, p, mut).code).toBe(0);
  });
});

describe('BAK-10 : conservation hors ligne du lot et des parts en deux lieux, vérifiée chaque trimestre', () => {
  const sha = (b: string): string => createHash('sha256').update(b).digest('hex');
  function registre(nom: string, o: { jours?: number; lieux?: number } = {}) {
    const l = lot(`cons-${nom}`, 1, 'cons', 'd1');
    const h = verifier(l).sortie['empreinte'] as string;
    const lieux = [];
    for (const n of ['A', 'B'].slice(0, o.lieux ?? 2)) {
      const dl = join(base, `cons-${nom}-${n}`);
      mkdirSync(dl, { recursive: true });
      const lotCopie = copier(l, join(dl, 'lot'));
      const parts = [1, 2].map((i) => {
        const f = join(dl, `part-${String(i)}.txt`);
        writeFileSync(f, `part fictive ${n}${String(i)}`);
        return { id: `${n}${String(i)}`, fichier: f, sha256: sha(`part fictive ${n}${String(i)}`) };
      });
      lieux.push({ nom: n, lot: lotCopie, parts });
    }
    const d = new Date(Date.UTC(2026, 11, 28) - (o.jours ?? 10) * 86_400_000).toISOString().slice(0, 10);
    const reg = { lot_empreinte: h, derniere_verification: d, lieux };
    const p = join(base, `registre-${nom}.json`);
    writeFileSync(p, JSON.stringify(reg));
    return { p, reg, lieux };
  }
  const controle = (outil: string, p: string) =>
    lancer(outil, 'conservation.py', ['--registre', p, '--cle', cles.publique, '--date', '2026-12-28']);
  const codes = (r: ReturnType<typeof controle>) => (r.sortie['ecarts'] as { code: string }[]).map((e) => e.code);

  it("deux lieux conformes et vérifiés depuis moins d'un trimestre : conforme", () => {
    const r = controle(OUTIL, registre('ok').p);
    expect([r.code, r.sortie['conforme']]).toEqual([0, true]);
  });

  it('un seul lieu, un lot altéré, une part altérée, une vérification de plus de 92 jours : écarts', () => {
    expect(codes(controle(OUTIL, registre('un-lieu', { lieux: 1 }).p))).toContain('DEUX_LIEUX_REQUIS');
    expect(codes(controle(OUTIL, registre('echu', { jours: 93 }).p))).toEqual(['VERIFICATION_ECHUE']);
    expect(controle(OUTIL, registre('limite', { jours: 92 }).p).code).toBe(0);
    const a = registre('lot-alt');
    octetAltere(join(def(a.lieux[1]?.lot), 'contenu/images/app.tar'));
    expect(codes(controle(OUTIL, a.p))).toContain('LOT_NON_CONFORME');
    const b = registre('part-alt');
    writeFileSync(def(b.lieux[0]?.parts[1]?.fichier), 'part remplacée');
    expect(controle(OUTIL, b.p).sortie['ecarts']).toEqual([{ code: 'PART_NON_CONFORME', lieu: 'A', part: 'A2' }]);
    const c = registre('part-absente');
    rmSync(def(c.lieux[1]?.parts[0]?.fichier));
    expect(codes(controle(OUTIL, c.p))).toEqual(['PART_NON_CONFORME']);
  });

  it('un lieu qui porte un autre lot (même signé) est détecté', () => {
    const r = registre('lots-diff');
    const autreLot = lot('cons-autre', 2, 'autre', 'd1');
    rmSync(def(r.lieux[1]?.lot), { recursive: true });
    copier(autreLot, def(r.lieux[1]?.lot));
    expect(codes(controle(OUTIL, r.p))).toEqual(expect.arrayContaining(['LOTS_DIFFERENTS', 'LOT_NON_COURANT']));
  });

  it("mutations : sans la règle des deux lieux, sans l'échéance, sans le contrôle des parts, l'écart passe inaperçu", () => {
    const un = registre('mut-un', { lieux: 1 });
    expect(codes(controle(muter('conservation.py', '< 2:', '< 1:'), un.p))).not.toContain('DEUX_LIEUX_REQUIS');
    const echu = registre('mut-echu', { jours: 200 });
    expect(controle(muter('conservation.py', '> TRIMESTRE_JOURS', '> 10**6'), echu.p).code).toBe(0);
    const part = registre('mut-part');
    writeFileSync(def(part.lieux[0]?.parts[0]?.fichier), 'altérée');
    expect(
      controle(muter('conservation.py', "lotmod.sha256_fichier(part['fichier']) == part['sha256']", 'True'), part.p)
        .code,
    ).toBe(0);
  });
});

describe('OBS-08 / AUT-14 : aucune sollicitation du réseau externe par les outils', () => {
  const sources = ['lot.py', 'reconstruire.py', 'conservation.py', 'produire-lot.sh', 'reconstruire-machine-vierge.sh'];
  const INTERDIT =
    /\b(urllib|http\.client|socket|requests|ftplib|smtplib|curl|wget|apt-get|apt |pip |npm |git (clone|fetch|pull)|docker pull|ssh |scp |rsync|nc )\b/;
  it("aucun programme n'appelle de bibliothèque ou d'outil réseau ; le banc tourne avec --network none", () => {
    for (const f of sources) {
      const code = readFileSync(join(OUTIL, f), 'utf8')
        .split('\n')
        .filter((l) => !l.trim().startsWith('#') && !/^\s*(Aucun|""")/.test(l))
        .join('\n');
      // Les docstrings décrivent l'interdit ; seul le code exécutable est contrôlé.
      const sansDoc = code.replace(/"""[\s\S]*?"""/g, '');
      expect(INTERDIT.test(sansDoc), `${f} : ${INTERDIT.exec(sansDoc)?.[0] ?? ''}`).toBe(false);
    }
    expect(readFileSync(join(OUTIL, 'produire-lot.sh'), 'utf8')).toContain('--network none');
  });

  it("mutation : l'ajout d'un appel réseau dans un programme est détecté par ce contrôle", () => {
    const mut = muter('reconstruire.py', 'import json\n', 'import json\nimport urllib.request\n');
    const code = readFileSync(join(mut, 'reconstruire.py'), 'utf8').replace(/"""[\s\S]*?"""/g, '');
    expect(INTERDIT.test(code)).toBe(true);
  });
});
