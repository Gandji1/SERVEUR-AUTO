/**
 * ADM-02, E-31 §2 — second facteur obligatoire, prouvé par EXÉCUTION : le realm de production importé dans le
 * vrai Keycloak, un vrai navigateur et une clé de sécurité virtuelle (authentificateur WebAuthn de Chromium).
 *  - mot de passe + clé : jeton dont l'acr est « cle-securite », accepté par l'API ;
 *  - mot de passe seul (compte sans clé) : aucun code, aucun enrôlement proposé ;
 *  - demande d'un niveau inférieur (acr_values=mot-de-passe) : la clé reste exigée (minimum du client) ;
 *  - jeton d'un niveau inférieur : refusé par l'API.
 * WebAuthn exige un contexte sûr et un nom d'hôte : Keycloak est joint par « localhost ».
 */
import { createHash, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { chromium, type Browser, type Page } from 'playwright-core';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import { VerificateurOidc } from '../../apps/api/src/http/oidc.js';

const KC = inject('keycloakUrl').replace('127.0.0.1', 'localhost');
const REALM = `plateforme-2fa-${randomBytes(4).toString('hex')}`;
let RETOUR = '';
let retour: Server;
let admin = '';
let navigateur: Browser;
const mdp = `Aa1-${randomBytes(12).toString('hex')}`;
// E-24 §1 : code d'invitation à usage unique remis hors bande ; Keycloak n'en garde que l'empreinte.
const codeInvitation = randomBytes(16).toString('hex');

async function adminJson(chemin: string, methode = 'GET', corps?: unknown): Promise<unknown> {
  const r = await fetch(`${KC}/admin/realms${chemin}`, {
    method: methode,
    headers: { authorization: `Bearer ${admin}`, 'content-type': 'application/json' },
    ...(corps !== undefined ? { body: JSON.stringify(corps) } : {}),
  });
  if (!r.ok) throw new Error(`${methode} ${chemin} : ${String(r.status)} ${await r.text()}`);
  const t = await r.text();
  return t === '' ? undefined : (JSON.parse(t) as unknown);
}

async function creerCompte(login: string, invitation: boolean): Promise<void> {
  await adminJson(`/${REALM}/users`, 'POST', {
    username: login,
    enabled: true,
    emailVerified: true,
    email: `${login}@essai.invalid`,
    firstName: 'Essai',
    lastName: login,
    // E-24 §1 : invitation d'enrôlement posée par un administrateur (72 h au plus ; ici 1 h).
    ...(invitation
      ? {
          attributes: {
            souverain_enrolement_jusqua: [String(Math.floor(Date.now() / 1000) + 3600)],
            souverain_enrolement_empreinte: [createHash('sha256').update(codeInvitation).digest('hex')],
          },
        }
      : {}),
    credentials: [{ type: 'password', value: mdp, temporary: false }],
  });
}

beforeAll(async () => {
  // Adresse de retour du panneau : un vrai serveur (les redirections ne passent pas par page.route).
  retour = createServer((_q, r) => r.writeHead(200, { 'content-type': 'text/plain' }).end('retour'));
  await new Promise<void>((ok) =>
    retour.listen(0, '127.0.0.1', () => {
      ok();
    }),
  );
  RETOUR = `http://localhost:${String((retour.address() as AddressInfo).port)}/connexion/retour`;
  const t = await fetch(`${KC}/realms/master/protocol/openid-connect/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'password',
      client_id: 'admin-cli',
      username: 'admin',
      password: inject('keycloakAdmin'),
    }),
  });
  admin = ((await t.json()) as { access_token: string }).access_token;
  // Realm de PRODUCTION, seuls changent son nom, https (essai local) et l'adresse de retour du panneau.
  const prod = JSON.parse(
    readFileSync(new URL('../../infra/identite/realms/plateforme.json', import.meta.url), 'utf8').replaceAll(
      'https://admin.${DOMAINE_PLATEFORME}/api/v1/connexion/retour',
      RETOUR,
    ),
  ) as Record<string, unknown>;
  await adminJson('', 'POST', { ...prod, realm: REALM, sslRequired: 'none' });
  await creerCompte('enrole', true);
  await creerCompte('sanscle', false);
  await creerCompte('invite2', true);
  await creerCompte('invite3', true);
  navigateur = await chromium.launch({ args: ['--no-proxy-server'] });
}, 120_000);
afterAll(async () => {
  await navigateur.close();
  retour.close();
  await adminJson(`/${REALM}`, 'DELETE').catch(() => undefined);
}, 60_000);

/** Page avec une clé de sécurité virtuelle (vérification de l'utilisateur, présence simulée). */
async function pageAvecCle(): Promise<Page> {
  const page = await (await navigateur.newContext()).newPage();
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('WebAuthn.enable');
  await cdp.send('WebAuthn.addVirtualAuthenticator', {
    options: {
      protocol: 'ctap2',
      transport: 'usb',
      hasResidentKey: true,
      hasUserVerification: true,
      isUserVerified: true,
      automaticPresenceSimulation: true,
    },
  });
  page.on('dialog', (d) => void d.accept('cle-essai'));
  return page;
}

interface Demande {
  readonly url: string;
  readonly verificateur: string;
}
function demande(acrValues?: string): Demande {
  const verificateur = randomBytes(32).toString('base64url');
  const q = new URLSearchParams({
    client_id: 'souverain-panneau',
    response_type: 'code',
    scope: 'openid',
    redirect_uri: RETOUR,
    state: randomBytes(16).toString('hex'),
    code_challenge: createHash('sha256').update(verificateur).digest('base64url'),
    code_challenge_method: 'S256',
    prompt: 'login',
    ...(acrValues !== undefined ? { acr_values: acrValues } : {}),
  });
  return { url: `${KC}/realms/${REALM}/protocol/openid-connect/auth?${q.toString()}`, verificateur };
}

async function motDePasse(page: Page, login: string): Promise<void> {
  await page.waitForSelector('#kc-form-login', { timeout: 20_000 });
  await page.fill('#username', login);
  await page.fill('#password', mdp);
  await page.click('#kc-login');
}

async function echanger(code: string, verificateur: string): Promise<string> {
  const r = await fetch(`${KC}/realms/${REALM}/protocol/openid-connect/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'authorization_code',
      code,
      redirect_uri: RETOUR,
      client_id: 'souverain-panneau',
      code_verifier: verificateur,
    }),
  });
  const j = (await r.json()) as { access_token?: string; error_description?: string };
  if (j.access_token === undefined) throw new Error(`échange refusé : ${j.error_description ?? ''}`);
  return j.access_token;
}

const charge = (jeton: string): Record<string, unknown> =>
  JSON.parse(Buffer.from(jeton.split('.')[1] ?? '', 'base64url').toString()) as Record<string, unknown>;

const verificateurApi = (): VerificateurOidc =>
  new VerificateurOidc([
    {
      issuer: `${KC}/realms/${REALM}`,
      realm: 'plateforme',
      audience: 'souverain-api',
      clients: ['souverain-panneau'],
      acr: ['cle-securite'],
    },
  ]);

describe('ADM-02 et E-31 — second facteur obligatoire (clé de sécurité), par exécution', () => {
  let jetonCle = '';
  let codes: string[] = [];

  it('ADM-02 : mot de passe puis clé enrôlée hors bande → jeton « cle-securite » accepté par l’API', async () => {
    const page = await pageAvecCle();
    const d = demande();
    await page.goto(d.url);
    await motDePasse(page, 'enrole');
    // Enrôlement sur invitation : un faux code est refusé ; le bon code ouvre l'enregistrement de la clé.
    await page.waitForSelector('#souverain-invitation-form', { timeout: 20_000 });
    await page.fill('#codeInvitation', 'faux-code');
    await page.click('#kc-login');
    await page.waitForSelector('#souverain-invitation-form', { timeout: 20_000 });
    expect(await page.locator('#registerWebAuthn').count()).toBe(0);
    await page.fill('#codeInvitation', codeInvitation);
    await page.click('#kc-login');
    await page.waitForSelector('#registerWebAuthn', { timeout: 60_000 });
    await page.click('#registerWebAuthn');
    // Sous la charge de la porte complète, Keycloak met plus de 20 s à enregistrer la clé et à générer les codes
    // (constat du 2026-12-07 : échec en porte, 7/7 seul) : attente allongée, aucune assertion changée.
    // E-24 §2 : codes de secours à usage unique remis à l'enrôlement, affichés une seule fois.
    await page.waitForSelector('#kc-recovery-codes-list', { timeout: 60_000 });
    codes = (await page.locator('#kc-recovery-codes-list li').allInnerTexts()).map((c) =>
      c.replace(/^\d+:\s*/, '').trim(),
    );
    await page.check('#kcRecoveryCodesConfirmationCheck');
    await page.click('#saveRecoveryAuthnCodesBtn');
    await page.waitForURL(`${RETOUR}**`, { timeout: 30_000 });
    const code = new URL(page.url()).searchParams.get('code') ?? '';
    jetonCle = await echanger(code, d.verificateur);
    expect(charge(jetonCle)['acr']).toBe('cle-securite');
    await expect(verificateurApi().verifier(jetonCle)).resolves.toMatchObject({ realm: 'plateforme' });

    // Connexion suivante : mot de passe ET clé à nouveau (prompt=login, âge maximal 0).
    const d2 = demande();
    await page.goto(d2.url);
    await motDePasse(page, 'enrole');
    await page.waitForSelector('#authenticateWebAuthnButton', { timeout: 20_000 });
    await page.click('#authenticateWebAuthnButton');
    await page.waitForURL(`${RETOUR}**`, { timeout: 30_000 });
    const j2 = await echanger(new URL(page.url()).searchParams.get('code') ?? '', d2.verificateur);
    expect(charge(j2)['acr']).toBe('cle-securite');
    const u = (await adminJson(`/${REALM}/users?username=enrole&exact=true`)) as {
      attributes?: Record<string, string[]>;
    }[];
    expect(u[0]?.attributes?.['souverain_enrolement_jusqua']).toBeUndefined();
    expect(u[0]?.attributes?.['souverain_enrolement_empreinte']).toBeUndefined();
    await page.close();
  }, 120_000);

  it('ADM-03 et E-24 : au moins 10 codes de secours distincts ; clé perdue → un code ouvre la session, une seule fois', async () => {
    expect(codes.length).toBeGreaterThanOrEqual(10);
    expect(new Set(codes).size).toBe(codes.length);
    const utiliser = async (code: string): Promise<boolean> => {
      // Navigateur SANS la clé (perdue) : « essayer autrement », puis le code de secours.
      const page = await (await navigateur.newContext()).newPage();
      const d = demande();
      await page.goto(d.url);
      await motDePasse(page, 'enrole');
      await page.click('#try-another-way');
      await page.waitForLoadState('networkidle');
      // Choix « code de secours » : le formulaire dont l'exécution est celle du formulaire de code de secours.
      const executions = (await adminJson(`/${REALM}/authentication/flows/souverain-second-facteur/executions`)) as {
        id: string;
        providerId?: string;
      }[];
      const id = executions.find((e) => e.providerId === 'auth-recovery-authn-code-form')?.id ?? '';
      await page.evaluate((x) => {
        const champ = [...document.querySelectorAll<HTMLInputElement>('input[name="authenticationExecution"]')].find(
          (c) => c.value === x,
        );
        champ?.form?.submit();
      }, id);
      await page.waitForSelector('#recoveryCodeInput', { timeout: 20_000 });
      await page.fill('#recoveryCodeInput', code);
      await page.click('#kc-login');
      await page.waitForLoadState('networkidle');
      const ok = page.url().startsWith(RETOUR);
      if (ok)
        expect(charge(await echanger(new URL(page.url()).searchParams.get('code') ?? '', d.verificateur))['acr']).toBe(
          'cle-securite',
        );
      await page.close();
      return ok;
    };
    expect(await utiliser(codes[0] ?? '')).toBe(true);
    expect(await utiliser(codes[0] ?? '')).toBe(false);
    expect(await utiliser('AAAA-BBBB-CCCC')).toBe(false);
  }, 120_000);

  it('ADM-02 : compte sans clé — le mot de passe seul n’obtient aucun code, et aucun enrôlement n’est offert', async () => {
    const page = await pageAvecCle();
    let code = false;
    page.on('request', (r) => {
      if (r.url().startsWith(RETOUR) && new URL(r.url()).searchParams.has('code')) code = true;
    });
    await page.goto(demande().url);
    await motDePasse(page, 'sanscle');
    await page.waitForLoadState('networkidle');
    expect(await page.locator('body').innerText()).toMatch(/invitation d’enrôlement|enrolment invitation/i);
    expect(await page.locator('#registerWebAuthn').count()).toBe(0);
    expect(page.url().startsWith(RETOUR)).toBe(false);
    expect(code).toBe(false);
    await page.close();
  }, 60_000);

  it('ADM-02 : demander un niveau inférieur (acr_values=mot-de-passe) n’y change rien — la clé reste exigée', async () => {
    const page = await pageAvecCle();
    let code = false;
    page.on('request', (r) => {
      if (r.url().startsWith(RETOUR) && new URL(r.url()).searchParams.has('code')) code = true;
    });
    await page.goto(demande('mot-de-passe').url);
    await motDePasse(page, 'sanscle');
    await page.waitForLoadState('networkidle');
    expect(code).toBe(false);
    await page.close();
  }, 60_000);

  it('ADM-02 : contournement par un autre client ou un niveau inférieur — aucun enrôlement sans code', async () => {
    // Clients actifs du realm RÉELLEMENT importé : le panneau, le collecteur (compte de service), realm-management.
    const clients = (await adminJson(`/${REALM}/clients`)) as { clientId: string; enabled: boolean }[];
    expect(
      clients
        .filter((c) => c.enabled)
        .map((c) => c.clientId)
        .sort(),
    ).toEqual(['realm-management', 'souverain-collecteur-audit', 'souverain-panneau']);
    // Console d'administration du realm (créée par Keycloak) : désactivée.
    const page = await pageAvecCle();
    await page.goto(
      `${KC}/realms/${REALM}/protocol/openid-connect/auth?client_id=security-admin-console&response_type=code&scope=openid&redirect_uri=${encodeURIComponent(`${KC}/admin/${REALM}/console/`)}`,
    );
    expect(await page.locator('#kc-form-login').count()).toBe(0);
    // Panneau, niveau « mot-de-passe » et enrôlement demandé : compte sans clé ni code → refusé ; compte invité
    // → page du code d'invitation, jamais l'enregistrement direct.
    for (const [login, attendu] of [
      ['sanscle', 'refus'],
      ['invite2', 'code'],
    ] as const) {
      const d = demande('mot-de-passe');
      await page.goto(`${d.url}&kc_action=webauthn-register`);
      await motDePasse(page, login);
      await page.waitForLoadState('networkidle');
      expect(await page.locator('#registerWebAuthn').count(), login).toBe(0);
      if (attendu === 'code') expect(await page.locator('#souverain-invitation-form').count()).toBe(1);
      else expect(await page.locator('body').innerText()).toMatch(/invitation d’enrôlement|enrolment invitation/i);
    }
    await page.close();
  }, 120_000);

  it('ADM-02 et E-24 : 5 codes d’invitation faux consomment l’invitation ; un code valide abandonné ne ressert pas', async () => {
    const page = await pageAvecCle();
    await page.goto(demande().url);
    await motDePasse(page, 'invite2');
    for (let i = 0; i < 5; i++) {
      await page.waitForSelector('#souverain-invitation-form', { timeout: 20_000 });
      await page.fill('#codeInvitation', `faux-${String(i)}`);
      await page.click('#kc-login');
    }
    await page.waitForLoadState('networkidle');
    expect(await page.locator('body').innerText()).toMatch(/invitation d’enrôlement|enrolment invitation/i);
    // Même avec le bon code ensuite : plus d'invitation.
    await page.goto(demande().url);
    await motDePasse(page, 'invite2');
    await page.waitForLoadState('networkidle');
    expect(await page.locator('#souverain-invitation-form').count()).toBe(0);
    // Code valide saisi puis page abandonnée avant d'enregistrer la clé : l'invitation est déjà consommée.
    await page.goto(demande().url);
    await motDePasse(page, 'invite3');
    await page.waitForSelector('#souverain-invitation-form', { timeout: 20_000 });
    await page.fill('#codeInvitation', codeInvitation);
    await page.click('#kc-login');
    await page.waitForSelector('#registerWebAuthn', { timeout: 20_000 });
    const autre = await pageAvecCle();
    await autre.goto(demande().url);
    await motDePasse(autre, 'invite3');
    await autre.waitForLoadState('networkidle');
    expect(await autre.locator('#souverain-invitation-form').count()).toBe(0);
    expect(await autre.locator('#registerWebAuthn').count()).toBe(0);
    await autre.close();
    await page.close();
  }, 120_000);

  it('E-31 : l’API refuse un jeton dont le niveau n’est pas « cle-securite »', async () => {
    const v = new VerificateurOidc([
      {
        issuer: `${KC}/realms/${REALM}`,
        realm: 'plateforme',
        audience: 'souverain-api',
        clients: ['souverain-panneau'],
        acr: ['niveau-inexistant'],
      },
    ]);
    await expect(v.verifier(jetonCle)).rejects.toMatchObject({ motif: 'niveau d’authentification insuffisant' });
  });
});
