/**
 * D33, E-36 (SVC-07, SVC-11) — pont de courriel : réécriture des en-têtes, signature DKIM et enregistrements DNS
 * générés. Fonctions pures : aucune entrée-sortie. Les clés DKIM naissent dans l'essai (jamais dans le dépôt, ENG-10).
 */
import { createHash, createPublicKey, createVerify, type KeyObject } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  enregistrementsDns,
  ErreurPont,
  reecrireEntrant,
  reecrireSortant,
  rendreZone,
  separer,
  signerDkim,
} from '../../apps/api/src/domaine/pont-courriel-message.js';
import { aliasLocalDe, elementsManquants, hotePort } from '../../apps/api/src/domaine/pont-courriel.js';
import { cleDkimEphemere, messageInterne } from './pont-courriel-banc.js';

const BOITE = 'awa@societe.interne';
const P = {
  boiteInterne: BOITE,
  aliasAdresse: 'awa.societe@relais.moa.test',
  messageId: '<id-1@relais.moa.test>',
  region: 'mere',
  aliasLocal: 'awa.societe',
  maintenant: new Date('2026-12-28T10:00:00Z'),
};
const texte = (b: Buffer): string => b.toString('latin1');

describe('E-36 n° 1 — alias externe', () => {
  it('SVC-07 : « user@domaine.<ext> » devient « user.domaine » sans extension codée en dur ; la dernière étiquette tombe', () => {
    expect(aliasLocalDe('awa@societe.interne')).toBe('awa.societe');
    expect(aliasLocalDe('awa@societe.autre')).toBe('awa.societe');
    expect(aliasLocalDe('awa@dept.societe.interne')).toBe('awa.dept.societe');
    expect(() => aliasLocalDe('pas-une-adresse')).toThrow();
    expect(() => aliasLocalDe(`${'a'.repeat(60)}@longdomaine.interne`)).toThrow(/64/);
  });
});

describe('E-36 n° 2 — réécriture des en-têtes (SVC-07)', () => {
  const sortie = texte(reecrireSortant(messageInterne({ de: BOITE, a: ['bob@exemple.test'] }), P));

  it('SVC-07 : aucune adresse ni domaine interne dans le message produit, ni dans aucun en-tête', () => {
    const { entetes } = separer(Buffer.from(sortie, 'latin1'));
    const tout = entetes
      .map((e) => `${e.nom}:${e.valeur}`)
      .join('\n')
      .toLowerCase();
    expect(tout).not.toContain(BOITE);
    expect(tout).not.toContain('societe.interne');
    expect(tout).not.toContain('interne.local');
    expect(tout).not.toContain('10.0.0.12');
  });

  it('SVC-07 : liste blanche — Received, X-Originating-IP, X-Mailer, User-Agent, Return-Path, Sender, Bcc et DKIM-Signature d’origine disparaissent', () => {
    const noms = separer(Buffer.from(sortie, 'latin1')).entetes.map((e) => e.nom.toLowerCase());
    for (const interdit of [
      'received',
      'x-originating-ip',
      'x-mailer',
      'user-agent',
      'return-path',
      'sender',
      'bcc',
      'dkim-signature',
    ])
      expect(noms, interdit).not.toContain(interdit);
    expect(noms).toEqual(
      expect.arrayContaining([
        'from',
        'to',
        'subject',
        'date',
        'mime-version',
        'content-type',
        'message-id',
        'x-souverain-origin',
      ]),
    );
  });

  it('SVC-07 : From devient l’alias (nom d’affichage conservé), nouveau Message-ID, origine souveraine unique dans X-Souverain-Origin', () => {
    const e = separer(Buffer.from(sortie, 'latin1')).entetes;
    expect(e.find((x) => x.nom === 'From')?.valeur).toBe('"Awa Diop" <awa.societe@relais.moa.test>');
    expect(e.filter((x) => x.nom.toLowerCase() === 'message-id').map((x) => x.valeur)).toEqual([
      '<id-1@relais.moa.test>',
    ]);
    const origine = e.filter((x) => x.nom.toLowerCase() === 'x-souverain-origin');
    expect(origine.map((x) => x.valeur)).toEqual(['region=mere; alias=awa.societe']);
  });

  it('SVC-07 : le corps est conservé octet pour octet (fins de ligne en CRLF)', () => {
    expect(sortie.endsWith('\r\n\r\nCorps du message.\r\nDeuxième ligne.\r\n'.replace('è', '\u00e8'))).toBe(true);
  });

  it('SVC-07 : un nom d’affichage qui porte une adresse est supprimé (fuite par le nom)', () => {
    const m = Buffer.from(
      texte(messageInterne({ de: BOITE, a: ['bob@exemple.test'] })).replace('"Awa Diop"', `"${BOITE}"`),
      'latin1',
    );
    const e = separer(reecrireSortant(m, P)).entetes;
    expect(e.find((x) => x.nom === 'From')?.valeur).toBe('<awa.societe@relais.moa.test>');
  });

  it('SVC-07 : Reply-To vers la boîte interne est remplacé par l’alias ; References internes retirées, externes gardées', () => {
    const m = messageInterne({
      de: BOITE,
      a: ['bob@exemple.test'],
      extra: [
        `Reply-To: ${BOITE}`,
        'In-Reply-To: <x@mx.societe.interne>',
        'References: <ext1@exemple.test> <x@mx.societe.interne>',
      ],
    });
    const e = separer(reecrireSortant(m, P)).entetes;
    expect(e.find((x) => x.nom === 'Reply-To')?.valeur).toBe('awa.societe@relais.moa.test');
    expect(e.find((x) => x.nom === 'In-Reply-To')).toBeUndefined();
    expect(e.find((x) => x.nom === 'References')?.valeur).toBe('<ext1@exemple.test>');
  });

  it('SVC-07 : échec fermé — un destinataire interne dans To, ou un autre en-tête qui porte le domaine interne, refuse le message', () => {
    const interne = messageInterne({ de: BOITE, a: ['collegue@societe.interne'] });
    expect(() => reecrireSortant(interne, P)).toThrow(ErreurPont);
    try {
      reecrireSortant(interne, P);
    } catch (e) {
      expect((e as ErreurPont).motif).toBe('FUITE_ADRESSE_INTERNE');
    }
    const cc = messageInterne({ de: BOITE, a: ['bob@exemple.test'], extra: ['Cc: autre@societe.interne'] });
    expect(() => reecrireSortant(cc, P)).toThrow(/domaine interne/);
  });

  it('SVC-07 : message sans From, sans en-tête ou mal formé : MESSAGE_INVALIDE', () => {
    for (const brut of ['', 'pas un en-tête\r\n\r\ncorps', 'Subject: x\r\n\r\ncorps', ' continuation\r\n\r\nx'])
      expect(() => reecrireSortant(Buffer.from(brut), P), brut).toThrow(ErreurPont);
  });
});

describe('E-36 n° 3 — réponses externes vers la boîte interne', () => {
  it('SVC-07 : l’alias redevient la boîte interne dans To ; X-Souverain-* reçu de l’extérieur est supprimé ; marque « entrant »', () => {
    const brut = Buffer.from(
      [
        'From: bob@exemple.test',
        'To: awa.societe@relais.moa.test',
        'X-Souverain-Origin: usurpé',
        'Subject: Re: Bonjour',
        '',
        'ok',
        '',
      ].join('\r\n'),
    );
    const e = separer(reecrireEntrant(brut, 'awa.societe@relais.moa.test', BOITE)).entetes;
    expect(e.find((x) => x.nom === 'To')?.valeur).toBe(BOITE);
    expect(e.some((x) => x.nom.toLowerCase() === 'x-souverain-origin')).toBe(false);
    expect(e[0]).toEqual({ nom: 'X-Souverain-Bridge', valeur: 'entrant' });
  });
});

// ── Vérificateur DKIM indépendant du code de signature (RFC 6376, relaxed/relaxed) ────────────────────────────────
function verifierDkim(msg: Buffer, publique: KeyObject): boolean {
  const t = msg.toString('latin1');
  const [tete, ...reste] = t.split('\r\n\r\n');
  const corps = reste.join('\r\n\r\n');
  const lignes: string[] = [];
  for (const l of (tete as string).split('\r\n')) {
    if (/^[ \t]/.test(l)) lignes[lignes.length - 1] = `${lignes[lignes.length - 1] ?? ''}\r\n${l}`;
    else lignes.push(l);
  }
  const canon = (l: string): string => {
    const i = l.indexOf(':');
    return `${l.slice(0, i).toLowerCase()}:${l
      .slice(i + 1)
      .replace(/\r\n/g, '')
      .replace(/[ \t]+/g, ' ')
      .trim()}\r\n`;
  };
  const sig = lignes.find((l) => l.toLowerCase().startsWith('dkim-signature:'));
  if (sig === undefined) return false;
  const tags = Object.fromEntries(
    sig
      .slice(sig.indexOf(':') + 1)
      .replace(/\r\n/g, '')
      .split(';')
      .map((p) => p.trim())
      .filter((p) => p !== '')
      .map((p) => [p.slice(0, p.indexOf('=')).trim(), p.slice(p.indexOf('=') + 1).replace(/\s+/g, '')]),
  ) as Record<string, string>;
  const cb = corps.split('\r\n').map((l) => l.replace(/[ \t]+/g, ' ').replace(/ $/, ''));
  while (cb.length > 0 && cb[cb.length - 1] === '') cb.pop();
  const bh = createHash('sha256')
    .update(cb.length === 0 ? '' : `${cb.join('\r\n')}\r\n`, 'latin1')
    .digest('base64');
  if (bh !== tags['bh']) return false;
  const dispo = lignes.filter((l) => !l.toLowerCase().startsWith('dkim-signature:'));
  let donnees = '';
  for (const nom of (tags['h'] as string).split(':')) {
    const i = dispo.map((l) => l.slice(0, l.indexOf(':')).toLowerCase()).lastIndexOf(nom);
    if (i < 0) continue;
    donnees += canon(dispo.splice(i, 1)[0] as string);
  }
  donnees += canon(sig.replace(/b=[^;]*$/, 'b=')).slice(0, -2);
  return createVerify('RSA-SHA256')
    .update(donnees, 'latin1')
    .verify(publique, tags['b'] as string, 'base64');
}

describe('E-36 n° 1 — DKIM (clé fournie à l’exécution)', () => {
  const k = cleDkimEphemere();
  const reecrit = reecrireSortant(messageInterne({ de: BOITE, a: ['bob@exemple.test'] }), P);
  const p = {
    domaine: 'relais.moa.test',
    selecteur: 'sel1',
    cle: k.privee,
    maintenant: new Date('2026-12-28T10:00:00Z'),
  };

  it('SVC-07 : le message signé se vérifie avec la clé publique DÉDUITE de l’enregistrement DNS généré', () => {
    const signe = signerDkim(reecrit, p);
    expect(texte(signe).startsWith('DKIM-Signature:')).toBe(true);
    const dns = enregistrementsDns(
      { domaineRelais: 'relais.moa.test', hoteRelais: 'mx.moa.test', selecteurDkim: 'sel1' },
      k.privee,
    ).find((r) => r.role === 'DKIM');
    const pub = /p=([A-Za-z0-9+/=]+)/.exec(dns?.valeur ?? '')?.[1] ?? '';
    const cle = createPublicKeyDepuisSpki(pub);
    expect(verifierDkim(signe, cle)).toBe(true);
    expect(texte(signe).replace(/\r\n /g, ' ')).toContain('d=relais.moa.test; s=sel1;');
  });

  it('SVC-07 : un octet du corps ou d’un en-tête signé changé après coup, la vérification échoue', () => {
    const signe = signerDkim(reecrit, p);
    expect(
      verifierDkim(Buffer.from(texte(signe).replace('Corps du message', 'Corps modifié'), 'latin1'), k.publique),
    ).toBe(false);
    expect(
      verifierDkim(Buffer.from(texte(signe).replace('Subject: Bonjour', 'Subject: Autre'), 'latin1'), k.publique),
    ).toBe(false);
  });

  it('SVC-07 : une clé RSA de moins de 2048 bits ne signe pas (CLE_DKIM_INVALIDE)', () => {
    const faible = cleDkimEphemere(1024);
    expect(() => signerDkim(reecrit, { ...p, cle: faible.privee })).toThrow(ErreurPont);
    expect(() => signerDkim(reecrit, { ...p, cle: k.publique })).toThrow(/2048/);
  });
});

const createPublicKeyDepuisSpki = (b64: string): KeyObject =>
  createPublicKey({ key: Buffer.from(b64, 'base64'), format: 'der', type: 'spki' });

describe('E-36 n° 1 — enregistrements DNS générés à partir de la configuration', () => {
  const k = cleDkimEphemere();
  const dns = enregistrementsDns(
    {
      domaineRelais: 'relais.moa.test',
      hoteRelais: 'mx.moa.test',
      selecteurDkim: 'sel1',
      rapportsDmarc: 'dmarc@relais.moa.test',
    },
    k.privee,
  );

  it('SVC-07 : MX, SPF, DKIM et DMARC sont produits, aux bons noms', () => {
    expect(dns.map((r) => [r.role, r.nom])).toEqual([
      ['MX', 'relais.moa.test'],
      ['SPF', 'relais.moa.test'],
      ['DKIM', 'sel1._domainkey.relais.moa.test'],
      ['DMARC', '_dmarc.relais.moa.test'],
    ]);
    expect(dns[0]?.valeur).toBe('10 mx.moa.test.');
    expect(dns[1]?.valeur).toBe('v=spf1 a:mx.moa.test -all');
    expect(dns[3]?.valeur).toBe('v=DMARC1; p=quarantine; adkim=s; aspf=s; pct=100; rua=mailto:dmarc@relais.moa.test');
  });

  it('SVC-07 : l’enregistrement DKIM porte la clé PUBLIQUE ; la clé privée n’apparaît nulle part ; les chaînes TXT tiennent en 255 octets', () => {
    const d = dns.find((r) => r.role === 'DKIM');
    expect(d?.valeur).toMatch(/^v=DKIM1; k=rsa; p=[A-Za-z0-9+/=]{300,}$/);
    expect(d?.chaines?.every((c) => c.length <= 255)).toBe(true);
    expect(d?.chaines?.join('')).toBe(d?.valeur);
    const pubB64 = k.publique.export({ type: 'spki', format: 'der' }).toString('base64');
    expect(d?.valeur).toContain(`p=${pubB64}`);
    const prive = k.privee.export({ type: 'pkcs8', format: 'der' }).toString('base64');
    expect(JSON.stringify(dns) + rendreZone(dns)).not.toContain(prive.slice(40, 120));
    expect(JSON.stringify(dns)).not.toMatch(/PRIVATE/);
    expect(rendreZone(dns)).toContain('sel1._domainkey.relais.moa.test. IN TXT "v=DKIM1; k=rsa; p=');
  });

  it('SVC-07 : la politique DMARC choisie est reprise telle quelle', () => {
    const r = enregistrementsDns(
      { domaineRelais: 'relais.moa.test', hoteRelais: 'mx.moa.test', selecteurDkim: 'sel1', politiqueDmarc: 'reject' },
      k.privee,
    );
    expect(r.find((x) => x.role === 'DMARC')?.valeur).toContain('p=reject');
  });
});

describe('D33 — configuration du MOA : aucune valeur par défaut, mal formée = absente', () => {
  const complete = {
    domaineRelais: 'relais.moa.test',
    machineRelais: 'mx.moa.test:465',
    relaisMedia: 'media-1',
    dkimSelecteur: 'sel1',
    dkimCle: '/run/secrets/dkim.pem',
    proxy: 'proxy-sortie.souverain-sortie:3200',
  };
  it('D33 : vide ou absente, tous les éléments sont nommés manquants', () => {
    expect(elementsManquants(undefined)).toEqual([
      'domaineRelais',
      'machineRelais',
      'relaisMedia',
      'dkimSelecteur',
      'dkimCle',
      'proxy',
    ]);
    expect(elementsManquants({})).toEqual(elementsManquants(undefined));
  });
  it('D33 : complète, rien ne manque ; chaque élément retiré ou invalide est nommé', () => {
    expect(elementsManquants(complete)).toEqual([]);
    expect(elementsManquants({ ...complete, machineRelais: 'mx.moa.test' })).toEqual(['machineRelais']);
    expect(elementsManquants({ ...complete, machineRelais: '10.0.0.1:25' })).toEqual(['machineRelais']);
    expect(elementsManquants({ ...complete, domaineRelais: '192.168.0.1' })).toEqual(['domaineRelais']);
    expect(elementsManquants({ ...complete, relaisMedia: '  ' })).toEqual(['relaisMedia']);
    expect(elementsManquants({ ...complete, proxy: 'proxy:99999' })).toEqual(['proxy']);
    expect(hotePort('mx.moa.test:465')).toEqual({ hote: 'mx.moa.test', port: 465 });
  });
});

describe('ENG-10 — aucune clé ni secret dans le code du pont', () => {
  it('ENG-10 : aucun fichier du pont (code, migrations, outils) ne contient de marque de clé privée ni de valeur de domaine en dur', () => {
    const R = new URL('../../', import.meta.url).pathname;
    const fichiers = [
      'apps/api/src/domaine/pont-courriel.ts',
      'apps/api/src/domaine/pont-courriel-message.ts',
      'apps/api/src/http/pont-courriel.ts',
      'apps/api/src/infra/pont-courriel-env.ts',
      'apps/api/src/infra/pont-courriel-smtp.ts',
      'apps/api/src/outils/pont-courriel.ts',
      ...readdirSync(join(R, 'apps/api/migrations'))
        .filter((f) => /^011[0-3]_/.test(f))
        .map((f) => `apps/api/migrations/${f}`),
    ];
    for (const f of fichiers) {
      const t = readFileSync(join(R, f), 'utf8');
      expect(t, f).not.toMatch(/BEGIN [A-Z ]*PRIVATE KEY/);
      expect(t, f).not.toMatch(/\.(bni|com|org|net)\b/);
    }
  });
});
