import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { readFileSync, readdirSync } from 'node:fs';
import { createHash } from 'node:crypto';

// Writes sw.js, the offline worker, with the exact list of files this build needs.
// Each build gets a new version, so an installed app picks up the update the next time it is opened.
function offlineWorker() {
  return {
    name: 'octavious-offline-worker',
    apply: 'build',
    generateBundle(_, bundle) {
      const built = Object.keys(bundle).filter((f) => !f.endsWith('.map') && !f.endsWith('.woff')); // browsers here use .woff2
      const fromPublic = readdirSync('public').filter((f) => f !== 'robots.txt');
      const files = [...new Set(['index.html', ...built, ...fromPublic])].map((f) => '/' + f);
      const hash = createHash('sha256').update(built.sort().join('|'));
      for (const f of fromPublic.sort()) hash.update(readFileSync('public/' + f));
      const version = hash.digest('hex').slice(0, 12);
      const source = readFileSync('src/sw-template.js', 'utf8')
        .replace('__VERSION__', version)
        .replace('__FILES__', JSON.stringify(files));
      this.emitFile({ type: 'asset', fileName: 'sw.js', source });
    },
  };
}

export default defineConfig({ plugins: [react(), offlineWorker()] });
