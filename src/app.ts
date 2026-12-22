import cors from 'cors';
import express, { type NextFunction, type Request, type Response } from 'express';
import fs from 'node:fs';
import path from 'node:path';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';

import { processMessage } from './agent.js';
import {
  createUser, getUserByEmail, getUserByToken, hashPassword, issueToken, updateUserProfile,
  verifyPassword, type CreateUserInput,
} from './auth.js';
import {
  addToCart, clearCart, getMenu, getRestaurant, placeOrder, previewOrder, removeFromCart,
  searchRestaurants, updateCartItem, viewCart,
} from './commerce.js';
import { CITY_CENTERS, llmConfig } from './config.js';
import { getDb } from './db.js';
import { AppError, errorBody } from './errors.js';
import { normalizeAllergens, normalizeCity, normalizeDiet, normalizeAllergen } from './guardrails.js';
import { createMcpServer } from './mcp.js';
import { cancelOrder, getPreferences, listOrders, trackOrder } from './orders.js';
import type { Args, Diet, User } from './types.js';

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      user?: User;
    }
  }
}

function publicUser(user: User): Record<string, unknown> {
  const { password_hash: _ignored, ...rest } = user as User & { password_hash?: string };
  void _ignored;
  return rest;
}

function bearerToken(req: Request): string | null {
  const header = req.get('authorization') ?? '';
  const match = header.match(/^Bearer\s+(.+)$/i);
  return match ? match[1].trim() : null;
}

function requireAuth(req: Request, _res: Response, next: NextFunction): void {
  const user = getUserByToken(bearerToken(req));
  if (!user) {
    next(new AppError('UNAUTHORIZED', 'A valid bearer token is required.', { status: 401 }));
    return;
  }
  req.user = user;
  next();
}

/** Read-only browsing without a token uses a throwaway nonveg profile at Bengaluru centre. */
function optionalAuth(req: Request, _res: Response, next: NextFunction): void {
  const user = getUserByToken(bearerToken(req));
  req.user = user ?? {
    id: -1, email: 'guest@twiggy.local', name: 'Guest', address: '',
    city: 'Bengaluru', lat: CITY_CENTERS.Bengaluru.lat, lng: CITY_CENTERS.Bengaluru.lng,
    diet: 'nonveg', allergens: [], budget: 500, is_eval: false, created_at: new Date(0).toISOString(),
  };
  next();
}

function body(req: Request): Args {
  return (req.body ?? {}) as Args;
}

function queryArgs(req: Request): Args {
  const out: Args = {};
  for (const [k, v] of Object.entries(req.query)) {
    out[k] = Array.isArray(v) ? v[0] : v;
  }
  // Accept ?veg=true / ?open_only=true style booleans and numeric strings (commerce parses both).
  return out;
}

function wrap(handler: (req: Request, res: Response) => unknown) {
  return (req: Request, res: Response, next: NextFunction): void => {
    Promise.resolve(handler(req, res)).catch(next);
  };
}

function parseProfileInput(input: Args): { diet: Diet; allergens: string[]; city: string; budget: number } {
  const diet = normalizeDiet(input.diet) ?? 'nonveg';
  const city = normalizeCity(input.city) ?? (input.city ? String(input.city) : 'Bengaluru');
  const budgetRaw = Number(input.budget);
  return {
    diet,
    allergens: normalizeAllergens(input.allergens ?? []),
    city,
    budget: Number.isFinite(budgetRaw) && budgetRaw > 0 ? budgetRaw : 500,
  };
}

export function createApp(): express.Express {
  const app = express();
  app.use(cors());
  app.use(express.json());

  app.get('/health', (_req, res) => {
    let restaurants = 0;
    let dishes = 0;
    try {
      restaurants = Number((getDb().prepare('SELECT COUNT(*) AS n FROM restaurants').get() as { n: unknown }).n);
      dishes = Number((getDb().prepare('SELECT COUNT(*) AS n FROM dishes').get() as { n: unknown }).n);
    } catch { /* db booting */ }
    const llm = llmConfig();
    res.json({
      ok: true,
      service: 'twiggy-commerce-api',
      restaurants,
      dishes,
      genie_provider: llm.provider,
      llm_model: llm.provider === 'openai' ? llm.model : null,
      llm_base_url: llm.provider === 'openai' ? (llm.baseUrl ?? 'https://api.openai.com/v1') : null,
      time: new Date().toISOString(),
    });
  });

  // Required contract: POST /api/eval/token {diet, allergens, city, budget} -> {token}
  app.post('/api/eval/token', wrap((req, res) => {
    const input = body(req);
    const profile = parseProfileInput(input);
    const email = `eval_${Date.now()}_${Math.random().toString(36).slice(2, 10)}@twiggy.eval`;
    const lat = input.lat !== undefined && Number.isFinite(Number(input.lat)) ? Number(input.lat) : undefined;
    const lng = input.lng !== undefined && Number.isFinite(Number(input.lng)) ? Number(input.lng) : undefined;
    const user = createUser({
      email,
      name: typeof input.name === 'string' ? input.name : 'Eval User',
      address: typeof input.address === 'string' ? input.address : '',
      city: profile.city,
      lat, lng,
      diet: profile.diet,
      allergens: profile.allergens,
      budget: profile.budget,
      is_eval: true,
    });
    const { token, expires_at } = issueToken(user.id);
    res.status(201).json({ token, expires_at, user: publicUser(user) });
  }));

  // --- Auth & profile ---------------------------------------------------------
  app.post('/api/auth/signup', wrap((req, res) => {
    const input = body(req);
    const email = String(input.email ?? '').trim().toLowerCase();
    const password = String(input.password ?? '');
    if (!email.includes('@')) throw new AppError('VALIDATION_ERROR', 'A valid email is required.', { status: 400 });
    if (password.length < 6) throw new AppError('VALIDATION_ERROR', 'Password must be at least 6 characters.', { status: 400 });
    if (getUserByEmail(email)) throw new AppError('EMAIL_TAKEN', 'An account with this email already exists.', { status: 409 });
    const profile = parseProfileInput(input);
    if (input.city && !normalizeCity(input.city)) throw new AppError('VALIDATION_ERROR', `Unknown city: ${String(input.city)}`, { status: 400 });
    const user = createUser({
      email,
      password_hash: hashPassword(password),
      name: typeof input.name === 'string' ? input.name : null,
      address: typeof input.address === 'string' ? input.address : '',
      city: profile.city,
      lat: input.lat !== undefined ? Number(input.lat) : undefined,
      lng: input.lng !== undefined ? Number(input.lng) : undefined,
      diet: profile.diet,
      allergens: profile.allergens,
      budget: profile.budget,
    } satisfies CreateUserInput);
    const { token, expires_at } = issueToken(user.id);
    res.status(201).json({ token, expires_at, user: publicUser(getUserByToken(token) ?? user) });
  }));

  app.post('/api/auth/login', wrap((req, res) => {
    const input = body(req);
    const email = String(input.email ?? '').trim().toLowerCase();
    const password = String(input.password ?? '');
    const user = getUserByEmail(email);
    const row = user
      ? getDb().prepare('SELECT password_hash FROM users WHERE id = ?').get(user.id) as { password_hash: string | null } | undefined
      : undefined;
    if (!user || !verifyPassword(password, row?.password_hash)) {
      throw new AppError('INVALID_CREDENTIALS', 'Invalid email or password.', { status: 401 });
    }
    const { token, expires_at } = issueToken(user.id);
    res.json({ token, expires_at, user: publicUser(user) });
  }));

  app.get('/api/auth/me', requireAuth, wrap((req, res) => {
    res.json({ user: publicUser(req.user as User) });
  }));

  const updateProfile = wrap((req, res) => {
    const input = body(req);
    const patch: Parameters<typeof updateUserProfile>[1] = {};
    if (input.name !== undefined) patch.name = String(input.name);
    if (input.address !== undefined) patch.address = String(input.address);
    if (input.city !== undefined) {
      if (!normalizeCity(input.city)) throw new AppError('VALIDATION_ERROR', `Unknown city: ${String(input.city)}`, { status: 400 });
      patch.city = String(input.city);
    }
    if (input.lat !== undefined) patch.lat = Number(input.lat);
    if (input.lng !== undefined) patch.lng = Number(input.lng);
    if (input.diet !== undefined) patch.diet = normalizeDiet(input.diet) ?? 'nonveg';
    if (input.allergens !== undefined) patch.allergens = normalizeAllergens(input.allergens);
    if (input.budget !== undefined) patch.budget = Number(input.budget);
    const updated = updateUserProfile((req.user as User).id, patch);
    res.json({ user: publicUser(updated as User) });
  });
  app.patch('/api/auth/me', requireAuth, updateProfile);
  app.put('/api/auth/me', requireAuth, updateProfile);
  app.get('/api/profile', requireAuth, wrap((req, res) => res.json({ user: publicUser(req.user as User) })));
  app.patch('/api/profile', requireAuth, updateProfile);

  // --- Restaurants & menus ------------------------------------------------------
  app.get('/api/restaurants', optionalAuth, wrap((req, res) => {
    res.json(searchRestaurants(req.user as User, queryArgs(req)));
  }));
  app.get('/api/restaurants/:id/menu', optionalAuth, wrap((req, res) => {
    res.json(getMenu(req.user as User, { ...queryArgs(req), restaurant_id: req.params.id }));
  }));
  app.get('/api/restaurants/:id', optionalAuth, wrap((req, res) => {
    res.json(getRestaurant(req.user as User, String(req.params.id)));
  }));
  app.get('/api/menu', optionalAuth, wrap((req, res) => {
    res.json(getMenu(req.user as User, queryArgs(req)));
  }));

  // --- Cart ---------------------------------------------------------------------
  app.get('/api/cart', requireAuth, wrap((req, res) => {
    res.json(viewCart(req.user as User));
  }));
  const addItem = wrap((req, res) => {
    res.status(201).json(addToCart(req.user as User, body(req)));
  });
  app.post('/api/cart/items', requireAuth, addItem);
  app.post('/api/cart/add', requireAuth, addItem);
  app.patch('/api/cart/items', requireAuth, wrap((req, res) => {
    res.json(updateCartItem(req.user as User, body(req)));
  }));
  app.delete('/api/cart/items/:dish_id', requireAuth, wrap((req, res) => {
    res.json(removeFromCart(req.user as User, { dish_id: req.params.dish_id }));
  }));
  app.delete('/api/cart/items', requireAuth, wrap((req, res) => {
    res.json(removeFromCart(req.user as User, body(req)));
  }));
  const clear = wrap((req, res) => res.json(clearCart(req.user as User)));
  app.delete('/api/cart', requireAuth, clear);
  app.post('/api/cart/clear', requireAuth, clear);

  // --- Orders ---------------------------------------------------------------------
  app.post('/api/orders/preview', requireAuth, wrap((req, res) => {
    res.json(previewOrder(req.user as User, body(req)));
  }));
  app.post('/api/orders', requireAuth, wrap((req, res) => {
    res.status(201).json(placeOrder(req.user as User, body(req)));
  }));
  app.get('/api/orders', requireAuth, wrap((req, res) => {
    res.json({ orders: listOrders(req.user as User) });
  }));
  app.get('/api/orders/:id/track', requireAuth, wrap((req, res) => {
    res.json(trackOrder(req.user as User, { order_id: req.params.id }));
  }));
  app.get('/api/orders/:id', requireAuth, wrap((req, res) => {
    res.json(trackOrder(req.user as User, { order_id: req.params.id }));
  }));
  app.post('/api/orders/:id/cancel', requireAuth, wrap((req, res) => {
    res.json(cancelOrder(req.user as User, { ...body(req), order_id: req.params.id }));
  }));
  app.get('/api/preferences', requireAuth, wrap((req, res) => {
    res.json(getPreferences(req.user as User));
  }));

  // --- Genie ----------------------------------------------------------------------
  app.post('/api/genie/chat', requireAuth, wrap(async (req, res) => {
    const input = body(req);
    const message = String(input.message ?? input.text ?? '').trim();
    if (!message) throw new AppError('VALIDATION_ERROR', 'message is required.', { status: 400 });
    const sessionId = typeof input.session_id === 'string' ? input.session_id : undefined;
    const wantsStream = String(req.get('accept') ?? '').includes('text/event-stream')
      || input.stream !== false;

    if (!wantsStream) {
      const result = await processMessage(req.user as User, message, sessionId);
      res.json(result);
      return;
    }
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
    });
    const send = (event: string, data: unknown): void => {
      res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    };
    try {
      const result = await processMessage(req.user as User, message, sessionId, (event) => {
        if (event.type === 'tool') send('tool', event.tool_call);
        else if (event.type === 'message') send('message', { text: event.text });
        else if (event.type === 'cart') send('cart', event.cart);
      });
      send('done', result);
    } catch (err) {
      send('error', errorBody(err));
    } finally {
      res.end();
    }
  }));

  // Built React SPA (Vite -> dist-web, base /genie/). Run `npm run build` first.
  const webDist = path.resolve(process.cwd(), 'dist-web');
  const webIndex = path.join(webDist, 'index.html');
  if (fs.existsSync(webIndex)) {
    app.get('/genie', (_req, res) => {
      res.sendFile(webIndex);
    });
    app.use('/genie', express.static(webDist, { index: 'index.html' }));
    app.get('/genie/', (_req, res) => {
      res.sendFile(webIndex);
    });
    // SPA fallback for client-side routes under /genie (skip missing assets).
    app.get(/^\/genie(\/.*)?$/, (req, res, next) => {
      if (path.extname(req.path)) {
        next();
        return;
      }
      res.sendFile(webIndex);
    });
  } else {
    app.get(['/genie', '/genie/'], (_req, res) => {
      res
        .status(503)
        .type('html')
        .send(
          '<!doctype html><meta charset="utf-8"><title>Genie — Twiggy</title>' +
            '<body style="font-family:system-ui;padding:2rem"><h1>Genie UI not built</h1>' +
            '<p>Run <code>npm run build</code> (or <code>npm run dev</code> and open ' +
            '<a href="http://localhost:5173/genie/">http://localhost:5173/genie/</a>).</p></body>',
        );
    });
  }

  app.get('/', (_req, res) => {
    res.redirect('/genie');
  });

  // --- MCP (Streamable HTTP) -------------------------------------------------------
  app.all('/mcp', async (req: Request, res: Response) => {
    const user = getUserByToken(bearerToken(req));
    if (!user) {
      res.status(401).json({
        jsonrpc: '2.0',
        id: (req.body as { id?: unknown } | undefined)?.id ?? null,
        error: { code: -32001, message: 'Unauthorized: a valid bearer token is required for /mcp.' },
      });
      return;
    }
    try {
      const server = createMcpServer(user);
      const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: undefined,
        enableJsonResponse: true,
      });
      res.on('close', () => {
        void transport.close().catch(() => undefined);
        void server.close().catch(() => undefined);
      });
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
    } catch (err) {
      if (!res.headersSent) {
        res.status(500).json({
          jsonrpc: '2.0', id: null,
          error: { code: -32603, message: err instanceof Error ? err.message : 'Internal MCP error' },
        });
      }
    }
  });

  // --- Errors ----------------------------------------------------------------------
  app.use((_req: Request, res: Response) => {
    res.status(404).json({ error: 'NOT_FOUND', message: 'Route not found.' });
  });
  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (err instanceof AppError) {
      res.status(err.status).json(errorBody(err));
      return;
    }
    // normalizeAllergen imported for potential future use in validation messages.
    void normalizeAllergen;
    res.status(500).json(errorBody(err));
  });

  return app;
}
