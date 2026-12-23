// Vercel serverless entrypoint.
//
// `npm run build` compiles the server to `dist/` and the UI to `dist-web/`;
// vercel.json rewrites /api/*, /mcp and /health to this function, which simply
// hands the request to the same Express app that `src/server.ts` listens()
// with locally. The dataset (twiggy_genie_v1/) and dist-web/ are bundled into
// the function via `includeFiles` in vercel.json, so seedIfEmpty() and the
// relative `process.cwd()` paths in src/ keep working from the function root.
import { createApp } from '../dist/app.js';
import { CONFIG } from '../dist/config.js';
import { initDb } from '../dist/db.js';

let appPromise = null;

function getApp() {
  appPromise ??= (async () => {
    try {
      initDb();
    } catch {
      // Read-only deployment filesystem: retry on the writable /tmp volume.
      CONFIG.dbPath = '/tmp/twiggy.db';
      initDb({ dbPath: '/tmp/twiggy.db' });
    }
    return createApp();
  })();
  return appPromise;
}

export default async function handler(req, res) {
  const app = await getApp();
  return app(req, res);
}
