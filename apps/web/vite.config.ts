import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

// APP-18 : aucune ressource chargée depuis un domaine extérieur ; tout est empaqueté.
export default defineConfig({
  plugins: [react()],
  base: './',
  build: { outDir: 'dist', assetsInlineLimit: 0, sourcemap: false },
  // Aperçu local : /api est relayé vers le plan de contrôle (infra/dev/apercu.sh), sur la même origine.
  server: { host: '127.0.0.1', port: 5173, strictPort: true, proxy: { '/api': 'http://127.0.0.1:8080' } },
});
