import express from 'express';
import { z, ZodError } from 'zod';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { authenticate, createUser, login, profileSchema, readUser, updateUser, initializeStore, RequestError } from './store.mjs';
import { callCommerce, commerceTools } from './commerce.mjs';
import { createMcp } from './mcp.mjs';
import { rememberTurn, runGenie } from './genie.mjs';

const app = express();
app.disable('x-powered-by');
app.use(express.json({ limit: '32kb' }));
app.use((req, res, next) => {
  res.set({
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'Content-Security-Policy': "default-src 'self'; frame-ancestors 'none'; font-src 'self' https://fonts.gstatic.com; style-src 'self' https://fonts.googleapis.com",
  });
  if (req.path.startsWith('/api/') || req.path === '/mcp') res.set('Cache-Control', 'no-store');
  next();
});

// Correlation ID for tracing requests through logs and error responses.
app.use((req, res, next) => {
  req.requestId = req.get('x-request-id') || randomUUID();
  res.set('X-Request-ID', req.requestId);
  next();
});

const credentials = z.object({
  email: z.string().trim().email().max(254).transform(email => email.toLowerCase()),
  password: z.string().min(8).max(128),
});
const attempts = new Map();

function limitAccountRequests(req, res, next) {
  const now = Date.now();
  const key = req.ip;
  if (attempts.size >= 10000) {
    for (const [address, bucket] of attempts) if (bucket.until <= now) attempts.delete(address);
  }
  if (!attempts.has(key) && attempts.size >= 10000) return res.status(429).json({ error: 'Try signing in again in a minute.' });
  const existing = attempts.get(key);
  const bucket = existing?.until > now ? existing : { until: now + 60000, count: 0 };
  attempts.set(key, bucket);
  if (++bucket.count > 60) return res.status(429).json({ error: 'Try signing in again in a minute.' });
  next();
}
if (process.env.TRUST_PROXY_HOPS) app.set('trust proxy', Number(process.env.TRUST_PROXY_HOPS));

app.get('/api/health', async (_req, res) => {
  await initializeStore();
  res.json({ ok: true });
});
app.post('/api/eval/token', limitAccountRequests, async (req, res) => res.json({ token: await createUser(profileSchema.parse(req.body)) }));
app.post('/api/signup', limitAccountRequests, async (req, res) => {
  const { email, password } = credentials.parse(req.body);
  const profile = profileSchema.parse(req.body.profile);
  res.status(201).json({ token: await createUser(profile, email, password) });
});
app.post('/api/login', limitAccountRequests, async (req, res) => {
  const { email, password } = credentials.parse(req.body);
  res.json({ token: await login(email, password) });
});

async function requireUser(req, _res, next) {
  req.user = await authenticate(req.get('authorization'));
  next();
}

app.all('/mcp', requireUser, async (req, res) => {
  const origin = req.get('origin');
  if (origin && origin !== process.env.PUBLIC_ORIGIN && origin !== `${req.protocol}://${req.get('host')}`) {
    return res.status(403).json({ jsonrpc: '2.0', id: null, error: { code: -32000, message: 'Origin rejected.' } });
  }
  const server = createMcp(req.user);
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  res.on('close', () => { void server.close(); });
  await server.connect(transport);
  await transport.handleRequest(req, res, req.body);
});

// Public tool schema discovery for MCP clients (no auth needed to inspect capabilities).
app.get('/api/mcp-tools', async (_req, res) => {
  const tools = Object.entries(commerceTools).map(([name, tool]) => ({
    name,
    description: tool.description,
    inputSchema: tool.input,
    outputSchema: tool.output,
    readOnly: ['search_restaurants', 'get_menu', 'view_cart', 'track_order'].includes(name),
  }));
  res.json({ tools, count: tools.length });
});

app.use('/api', requireUser);
app.get('/api/profile', async (req, res) => res.json((await readUser(req.user)).profile));
app.put('/api/profile', async (req, res) => {
  const profile = profileSchema.parse(req.body);
  await updateUser(req.user, state => {
    state.profile = profile;
    state.confirmation = null;
    state.cart = [];
    state.constraints = {};
  });
  res.json(profile);
});
app.get('/api/chat', async (req, res) => res.json({
  messages: (await readUser(req.user)).chat.map(({ message, reply, kind, offer, canChangeBudget, canBrowseMore, budgetPrompt, confirmationId, choices, choiceTurnId }) =>
    ({ message, reply, kind, canReviewSubstitute: Boolean(offer), canChangeBudget, canBrowseMore, budgetPrompt, confirmationId, choices, choiceTurnId })),
}));
app.get('/api/cart', async (req, res) => res.json(await callCommerce(req.user, 'view_cart', {})));
app.get('/api/restaurants', async (req, res) => {
  const { cuisine, query, maxPrice, maxEta, minRating } = req.query;
  res.json(await callCommerce(req.user, 'search_restaurants', {
    cuisine, query, maxPrice: maxPrice === undefined ? undefined : Number(maxPrice),
    maxEta: maxEta === undefined ? undefined : Number(maxEta),
    minRating: minRating === undefined ? undefined : Number(minRating),
  }));
});
app.get('/api/restaurants/:id/menu', async (req, res) => res.json(await callCommerce(req.user, 'get_menu', { restaurantId: req.params.id })));
app.post('/api/commerce/:tool', async (req, res) => res.json(await callCommerce(req.user, req.params.tool, req.body ?? {})));

function stream(res) {
  res.set({ 'Content-Type': 'text/event-stream', 'X-Accel-Buffering': 'no', Connection: 'keep-alive' });
  res.flushHeaders();
  return data => {
    if (!res.destroyed && !res.writableEnded) res.write(`data: ${JSON.stringify(data)}\n\n`);
  };
}

app.post('/api/chat', async (req, res) => {
  const { message, approval, selection } = z.object({
    message: z.string().trim().min(1).max(1600),
    approval: z.object({ confirmationId: z.uuid(), kind: z.enum(['preview', 'second_confirmation']) }).optional(),
    selection: z.object({ dishId: z.string().min(1).max(100), turnId: z.uuid() }).optional(),
  }).refine(data => !(data.approval && data.selection)).parse(req.body);
  const turnId = randomUUID();
  const selectedName = await updateUser(req.user, state => {
    if (state.pendingChat?.expiresAt > Date.now()) {
      throw new RequestError('Genie is still replying in another window. Give it a moment, then send your message again.', 409);
    }
    if (approval) {
      const latest = state.chat.at(-1);
      if (latest?.kind !== approval.kind || latest.confirmationId !== approval.confirmationId
        || state.confirmation?.confirmationId !== approval.confirmationId || state.confirmation.expiresAt <= Date.now()) {
        throw new RequestError('Your cart preview has changed or expired. Ask Genie to review your cart before confirming.', 409);
      }
    }
    let chosen;
    if (selection) {
      const latest = state.chat.at(-1);
      chosen = latest?.choices?.find(choice => choice.dishId === selection.dishId);
      if (latest?.choiceTurnId !== selection.turnId || !chosen) {
        throw new RequestError('Those menu choices have changed. Ask Genie to show local dishes again.', 409);
      }
    }
    state.pendingChat = { id: turnId, expiresAt: Date.now() + 90_000 };
    return chosen?.name;
  });
  const emit = stream(res);
  try {
    const answer = await runGenie(req.user, approval ? 'yes' : selectedName ?? message, emit, approval, selection);
    await rememberTurn(req.user, selectedName ?? message, answer, turnId);
    for (const part of answer.reply.match(/\S+\s*/g) ?? []) {
      emit({ type: 'delta', text: part });
      await new Promise(resolve => setTimeout(resolve, 14));
    }
    const cart = await callCommerce(req.user, 'view_cart', {});
    emit({ type: 'done', kind: answer.kind, order: answer.order, reply: answer.reply, cart,
      canReviewSubstitute: Boolean(answer.offer), canChangeBudget: answer.canChangeBudget,
      canBrowseMore: answer.canBrowseMore,
      choices: answer.choices, choiceTurnId: answer.choices?.length ? turnId : undefined,
      budgetPrompt: answer.budgetPrompt, confirmationId: answer.cart?.confirmationId ?? answer.confirmationId });
  } catch (error) {
    console.error(error);
    emit({ type: 'error', message: 'Genie couldn’t finish that request. Try again.' });
  } finally {
    try {
      await updateUser(req.user, state => {
        if (state.pendingChat?.id === turnId) delete state.pendingChat;
      });
    } finally {
      res.end();
    }
  }
});

app.get('/api/order-events/:id', async (req, res) => {
  let order = await callCommerce(req.user, 'track_order', { orderId: req.params.id });
  const emit = stream(res);
  emit({ type: 'order', order });
  if (['DELIVERED', 'CANCELLED'].includes(order.status)) return res.end();
  async function poll() {
    try {
      const current = await callCommerce(req.user, 'track_order', { orderId: req.params.id });
      if (res.destroyed || res.writableEnded) return;
      if (current.status !== order.status) {
        order = current;
        emit({ type: 'order', order });
      }
      if (['DELIVERED', 'CANCELLED'].includes(order.status)) res.end();
      else timer = setTimeout(poll, 1500);
    } catch {
      res.end();
    }
  }
  let timer = setTimeout(poll, 1500);
  res.on('close', () => clearTimeout(timer));
});

app.use(express.static(fileURLToPath(new URL('../public/', import.meta.url))));
app.use((_req, res) => res.status(404).json({ error: 'Route not found.' }));
function structuredError(error, requestId) {
  const validation = error instanceof ZodError;
  const code = validation ? 400 : error.status ?? 500;
  const errCode = validation ? 'VALIDATION_ERROR' : (error.code ?? 'REQUEST_ERROR');
  const message = validation ? error.issues.map(issue => `${issue.path.join('.')}: ${issue.message}`).join(', ')
    : code >= 500 ? 'Unexpected server error.' : error.message;
  return { status: code, errCode, message };
}

app.use((error, req, res, next) => {
  if (res.headersSent) return next(error);
  const { status, errCode, message } = structuredError(error, req.requestId);
  const body = { error: { code: errCode, message, requestId: req.requestId } };
  if (status >= 500) {
    console.error(`[${req.requestId}]`, error);
  }
  if (req.path === '/mcp') {
    if (status === 401) res.set('WWW-Authenticate', 'Bearer');
    return res.status(status).json({
      jsonrpc: '2.0',
      id: req.body?.id ?? null,
      error: { code: -32000, message, data: { code: errCode, requestId: req.requestId } },
    });
  }
  res.status(status).json(body);
});

export { app };
export default app;
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const port = Number(process.env.PORT || 3000);
  app.listen(port, () => console.log(`Twiggy Genie is listening on port ${port}`));
}
