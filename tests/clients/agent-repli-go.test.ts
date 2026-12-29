/**
 * Repli sous blocage et installation administrée (clients/agent, T4-06) : essais Go lancés et exigés un à un.
 *
 * Identifiants cités : CLI-28 (chaîne de repli dans l'ordre exact : relais de la passerelle, DNS chiffré sur 443, second
 * domaine d'amorçage, distribution hors ligne), CLI-21 (deux domaines d'amorçage indépendants, plusieurs adresses de
 * passerelle, ECH quand la configuration le fournit, aucune promesse de contournement), CLI-03 (fichier d'amorçage signé
 * transmis hors ligne : signature, empreinte, retour en arrière), CLI-05 (aucun nom qui puisse sortir du chemin),
 * CLI-06 et INV-02 (un nom hors extension n'envoie rien), CLI-19 (aucune activation silencieuse sans confirmation
 * visible : refusée sur un appareil ordinaire ou à décision fabriquée), CLI-26 (appareil administré : décision signée
 * du MOA, journal local sans nom résolu, désinstallation complète), CLI-13 (journal sans nom).
 *
 * Le fond est dans les tests Go (vrais serveurs TLS, adresses littérales, blocage par nom de serveur et par port) : ce
 * fichier les lance et exige que chacun nommé ci-dessous ait tourné et réussi (ENG-07).
 */
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { dossierEssai, go, lancer, MODULE } from './outils/agent.js';

const COUVERTURE: Record<string, [string, string][]> = {
  'CLI-28': [
    ['internal/repli', 'TestCLI28_OrdreExactDeLaChaine'],
    ['internal/repli', 'TestCLI28_BlocageTotalChaineObserveeDansLOrdre'],
    ['internal/repli', 'TestCLI28_Etape1ReussitLesSuivantesNeSontPasEssayees'],
    ['internal/repli', 'TestCLI28_Etape1BloqueeParLeNomLeDNSChiffreRepond'],
    ['internal/repli', 'TestCLI28_Etape3SecondDomaineQuandLePremierEtLeDNSSontBloques'],
    ['internal/repli', 'TestCLI28_Etape4DomaineNouveauDuFichierSigneAtteint'],
    ['internal/repli', 'TestCLI28_Etape4AucunFichierOuFichierInvalideEstDit'],
    ['internal/repli', 'TestCLI28_Points443IgnoreLesAutresPortsEtLesPointsLocaux'],
    ['internal/repli', 'TestCLI28_ResolutionChiffreeRendLesAdressesA'],
    ['cmd/souverain-agent', 'TestCLI28_CommandeRepliRelaisDeLaPasserelleN0'],
    ['cmd/souverain-agent', 'TestCLI28_CommandeRepliSecondDomaineQuandLePremierEstBloque'],
    ['cmd/souverain-agent', 'TestCLI28_CommandeRepliToutBloqueDitLaVerite'],
  ],
  'CLI-21': [
    ['internal/repli', 'TestCLI21_UneAdresseDePasserelleMorteLaSuivanteServ'],
    ['internal/repli', 'TestCLI21_ECHInvalideRepliSansECHEtLeDit'],
    ['internal/repli', 'TestCLI21_SansListeECHAucuneTentativeECH'],
    ['internal/config', 'TestCLI21_RepliValide'],
    ['internal/config', 'TestCLI21_RepliRefuseCeQuiAffaiblitLaResilience'],
    ['internal/config', 'TestCLI21_RepliInvalideRefuseLeDocumentEntier'],
    ['cmd/souverain-agent', 'TestCLI21_CommandeRepliSansSectionRepliRefuse'],
  ],
  'CLI-03': [
    ['internal/repli', 'TestCLI03_FichierHorsLigneSigneNommeUnTroisiemeDomaine'],
    ['internal/repli', 'TestCLI03_FichierHorsLigneAltereOuSigneParUneAutreCleRefuse'],
    ['internal/repli', 'TestCLI03_FichierHorsLigneRetourEnArriereEtExtensionSouverainesRefuses'],
    ['cmd/souverain-agent', 'TestCLI03_ImporterRefuseUnFichierNonAuthentique'],
  ],
  'CLI-05': [['internal/repli', 'TestCLI05_NomAccepteSeulementUnNomSansCaractereDeChemin']],
  'CLI-06': [['cmd/souverain-agent', 'TestCLI06_CommandeRepliRefuseUnNomHorsExtensionSansRienEnvoyer']],
  'CLI-19': [
    ['cmd/souverain-agent', 'TestCLI19_ActivationSilencieuseRefuseeSurUnAppareilOrdinaire'],
    ['cmd/souverain-agent', 'TestCLI19_SansReponseLActivationNeSefaitPas'],
    ['cmd/souverain-agent', 'TestCLI19_DecisionNonAuthentiqueRefusee'],
    ['internal/administre', 'TestCLI19_SansDecisionAppareilOrdinaireJamaisSilencieux'],
    ['internal/administre', 'TestCLI19_DecisionFabriqueeParUnVisiteurRefusee'],
    ['internal/administre', 'TestCLI19_ConsentementDeLOrganisationDoitEtreExplicite'],
  ],
  'CLI-26': [
    ['cmd/souverain-agent', 'TestCLI26_AppareilAdministreActivationJournalEtDesinstallationComplete'],
    ['cmd/souverain-agent', 'TestCLI26_SansIndicateurSilencieuxLaQuestionEstPosee'],
    ['internal/administre', 'TestCLI26_DecisionSigneeParLeMOAAcceptee'],
    ['internal/administre', 'TestCLI26_JournalLocalSansNomResoluListeFermee'],
  ],
};

describe('CLI-28 CLI-21 CLI-19 CLI-26 : essais Go du repli et de l’installation administrée', () => {
  let sortie = '';
  beforeAll(() => {
    const r = go(['test', '-count=1', '-v', './...'], { timeout: 900_000 });
    sortie = `${r.stdout}\n${r.stderr}`;
    writeFileSync(join(dossierEssai('agent-repli-go-sortie'), 'go-test.txt'), sortie);
    if (r.status !== 0) throw new Error(`go test en échec :\n${sortie.slice(-6000)}`);
  }, 900_000);

  it('CLI-21 : go vet et gofmt sont propres sur le module', () => {
    expect(go(['vet', './...']).status).toBe(0);
    expect(lancer('gofmt', ['-l', '.'], { cwd: MODULE }).stdout.trim()).toBe('');
  });

  for (const [id, tests] of Object.entries(COUVERTURE)) {
    it(`${id} : chaque essai Go qui la vérifie a tourné et réussi (${String(tests.length)})`, () => {
      for (const [, nom] of tests) {
        expect(sortie, `${nom} absent ou en échec`).toMatch(new RegExp(`--- PASS: ${nom} \\(`));
        expect(sortie).not.toMatch(new RegExp(`--- FAIL: ${nom}\\b`));
      }
    });
  }
});
