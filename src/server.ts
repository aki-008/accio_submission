import { createApp } from './app.js';
import { CONFIG } from './config.js';
import { initDb } from './db.js';
import { advanceAllActiveOrders } from './orders.js';

initDb();

const app = createApp();

// Order-status simulator ticker: reads also advance lazily, this keeps SSE/track fresh.
const ticker = setInterval(() => {
  try {
    advanceAllActiveOrders();
  } catch {
    /* simulator must never crash the server */
  }
}, 1000);
ticker.unref();

app.listen(CONFIG.port, () => {
  // eslint-disable-next-line no-console
  console.log(`Twiggy Commerce API listening on http://localhost:${CONFIG.port} (MCP at /mcp, Genie at /genie)`);
});
