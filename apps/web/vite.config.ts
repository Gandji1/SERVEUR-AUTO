import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

// APP-18 : aucune ressource chargée depuis un domaine extérieur ; tout est empaqueté.
// T1-10 et docs/securite/verrouillage.md : la source de démonstration n'existe qu'en mode « demonstration »
// (aperçu publié, essais) ; toute autre construction parle au plan de contrôle et n'en contient rien.
export default defineConfig(({ mode }) => {
  if (!['demonstration', 'production', 'development'].includes(mode))
    throw new Error(`mode de construction inconnu : ${mode}`);
  return {
    plugins: [react()],
    base: './',
    build: {
      outDir: 'dist',
      assetsInlineLimit: 0,
      sourcemap: false,
      // Deux entrées : la console de la plateforme (session) et le portail locataire (jeton d'API).
      rollupOptions: { input: { index: 'index.html', portail: 'portail.html' } },
    },
    // Aperçu local : /api est relayé vers le plan de contrôle (infra/dev/apercu.sh), sur la même origine.
    server: { host: '127.0.0.1', port: 5173, strictPort: true, proxy: { '/api': 'http://127.0.0.1:8080' } },
  };
});
