"""Tests des garde-fous eux-mêmes : un contrôle non testé n'est pas un contrôle."""
import json, os, pathlib, shutil, subprocess, sys, tempfile, unittest

R = pathlib.Path(__file__).resolve().parents[2]

class Base(unittest.TestCase):
    def setUp(self):
        self.t = tempfile.TemporaryDirectory()
        self.d = pathlib.Path(self.t.name) / 'k'
        shutil.copytree(R, self.d, ignore=shutil.ignore_patterns('__pycache__', '.git', 'node_modules', 'wt'))
        # état neuf, indépendant de l'avancement réel du dépôt
        for p in (self.d / 'tests').iterdir():
            if p.name != 'kit':
                shutil.rmtree(p) if p.is_dir() else p.unlink()
        s = self.d / 'plan/statut.csv'
        lignes = s.read_text().splitlines()
        s.write_text('\n'.join([lignes[0]] + [l.split(',')[0] + ',a_faire' for l in lignes[1:]]) + '\n')
    def tearDown(self):
        self.t.cleanup()

class Garde(Base):
    def run_guard(self, outil, entree, brut=None):
        data = brut if brut is not None else json.dumps({'tool_name': outil, 'tool_input': entree, 'cwd': str(self.d)})
        return subprocess.run([sys.executable, '-B', str(self.d / '.claude/hooks/guard.py')], input=data,
                              text=True, capture_output=True, env={**os.environ, 'CLAUDE_PROJECT_DIR': str(self.d)}).returncode
    def test_chemins_proteges(self):
        for p in ('docs/tdr/x.md', '.claude/settings.json', 'tools/trace.py', 'plan/exigences.csv', 'Makefile',
                  '.env', 'a/.env.local', 'secrets/k', 'src/../docs/tdr/x.md', '../dehors.txt'):
            self.assertEqual(self.run_guard('Write', {'file_path': str(self.d / p), 'content': 'x'}), 2, p)
    def test_ecriture_normale(self):
        for p in ('apps/api/a.ts', 'plan/statut.csv', 'Makefile.projet', 'tests/unit/a.test.ts'):
            self.assertEqual(self.run_guard('Write', {'file_path': str(self.d / p), 'content': 'x'}), 0, p)
    def test_cle_privee(self):
        c = '-----BEGIN ' + 'PRIVATE KEY-----'
        self.assertEqual(self.run_guard('Write', {'file_path': str(self.d / 'a.pem'), 'content': c}), 2)
    def test_commandes_refusees(self):
        for c in ('git commit --no-verify -m x', 'git push --force origin main', 'git -C . push -f',
                  'rm -rf /', 'kubectl --context prod delete ns a', 'ssh root@prod-1 ls',
                  'echo x > tools/trace.py', 'sed -i s/a/b/ .claude/settings.json', 'rm Makefile', 'cat a >> ./docs/tdr/x.md'):
            self.assertEqual(self.run_guard('Bash', {'command': c}), 2, c)
    def test_commandes_admises(self):
        for c in ('make verifier', 'git push origin t1', 'cat docs/tdr/x.md', 'rm -rf /tmp/build',
                  'echo x >> Makefile.projet', 'grep -r DNS docs/tdr/ 2>/dev/null',
                  'grep DNS docs/tdr/x.md > /tmp/r.txt'):
            self.assertEqual(self.run_guard('Bash', {'command': c}), 0, c)
    def test_echec_ferme(self):
        self.assertEqual(self.run_guard('', {}, brut='pas du json'), 2)

class Trace(Base):
    def trace(self, *a):
        return subprocess.run([sys.executable, '-B', str(self.d / 'tools/trace.py'), *a], capture_output=True, text=True)
    def statut(self, i, s):
        p = self.d / 'plan/statut.csv'
        p.write_text(p.read_text().replace(f'{i},a_faire', f'{i},{s}'))
    def test_etat_neuf_conforme(self):
        self.assertEqual(self.trace().returncode, 0, self.trace().stdout)
    def test_fait_sans_test_refuse_puis_admis(self):
        self.statut('DNS-06', 'fait')
        self.assertEqual(self.trace().returncode, 1)
        f = self.d / 'tests/integration'; f.mkdir(parents=True)
        (f / 'noms.test.ts').write_text('// DNS-06 réservation atomique\n')
        self.assertEqual(self.trace().returncode, 0)
    def test_test_ignore_refuse(self):
        f = self.d / 'tests/unit'; f.mkdir(parents=True)
        (f / 'a.test.ts').write_text('it.' + 'skip("x", () => {})\n')
        self.assertEqual(self.trace().returncode, 1)
    def test_preuve_signee(self):
        self.statut('JUR-03', 'fait')
        p = self.d / 'preuves/JUR-03.md'
        p.write_text('Résultat :\nValidé par :\n')
        self.assertEqual(self.trace().returncode, 1)
        p.write_text('Résultat : avis rendu\nValidé par : juriste\n')
        self.assertEqual(self.trace().returncode, 0)
    def test_invariant_sans_derogation(self):
        self.statut('INV-01', 'derogation')
        (self.d / 'preuves/INV-01.md').write_text('Dérogation signée par : x\n')
        self.assertEqual(self.trace().returncode, 1)
    def test_porte_fermee(self):
        self.assertEqual(self.trace('--porte', 'L0').returncode, 1)
    def test_tdr_modifie(self):
        p = self.d / 'docs/tdr/SouverainNet_TDR_v2.1.md'
        p.write_text(p.read_text() + '\n')
        self.assertEqual(self.trace().returncode, 1)
    def test_exigence_effacee(self):
        p = self.d / 'plan/statut.csv'
        p.write_text(p.read_text().replace('DNS-06,a_faire\n', ''))
        self.assertEqual(self.trace().returncode, 1)

if __name__ == '__main__':
    unittest.main()
