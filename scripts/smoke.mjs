import assert from 'node:assert/strict';
import { once } from 'node:events';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

const profile = { city: 'Bengaluru', diet: 'veg', allergens: ['peanut'], budget: 500 };
let server;
const client = new Client({ name: 'Twiggy smoke test', version: '1.0.0' });

async function invoke(name, args = {}) {
  const result = await client.callTool({ name, arguments: args });
  assert.ok(!result.isError, `${name}: ${JSON.stringify(result.content)}`);
  return result.structuredContent;
}

try {
  let base = process.env.EVAL_BASE_URL;
  if (!base) {
    process.env.DATABASE_PATH = ':memory:';
    delete process.env.DATABASE_URL;
    const { app } = await import('../src/server.mjs');
    server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    base = `http://127.0.0.1:${server.address().port}`;
  }
  base = base.replace(/\/$/, '');
  const health = await fetch(`${base}/api/health`);
  assert.ok(health.ok, `Health returned HTTP ${health.status}`);
  assert.equal((await health.json()).ok, true);

  const auth = await fetch(`${base}/api/eval/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(profile),
  });
  assert.ok(auth.ok, `Test account creation returned HTTP ${auth.status}`);
  const { token } = await auth.json();
  assert.ok(token, 'No bearer token returned');

  const endpoint = new URL(`${base}/mcp`);
  assert.equal((await fetch(endpoint, { method: 'POST' })).status, 401);
  await client.connect(new StreamableHTTPClientTransport(endpoint, {
    requestInit: { headers: { Authorization: `Bearer ${token}` } },
  }));
  const { tools } = await client.listTools();
  assert.equal(tools.length, 8);
  assert.ok(tools.every(tool => tool.inputSchema && tool.outputSchema));
  console.log('MCP connected and discovered eight typed tools');

  const filters = { maxPrice: 300, maxEta: 60 };
  const { restaurants } = await invoke('search_restaurants', filters);
  const restaurant = restaurants[0];
  assert.ok(restaurant, 'No eligible restaurants');
  assert.equal(restaurant.city, profile.city);
  const menu = await invoke('get_menu', { restaurantId: restaurant.id, ...filters });
  assert.ok(menu.isOpen);
  const dish = menu.dishes[0];
  assert.ok(dish, 'No eligible dishes');
  assert.equal(dish.veg_type, 'veg');
  assert.ok(!dish.allergens.includes('peanut'));
  assert.ok(dish.price <= filters.maxPrice && dish.eta <= filters.maxEta);

  const rejected = await client.callTool({
    name: 'add_to_cart', arguments: { dishId: dish.id, quantity: 1, maxPrice: dish.price / 2 },
  });
  assert.equal(rejected.isError, true, 'Expected a cart over budget to be rejected');
  assert.deepEqual((await invoke('view_cart')).items, []);

  await invoke('add_to_cart', { dishId: dish.id, quantity: 1, ...filters });
  const preview = await invoke('preview_order');
  assert.equal(preview.items[0].dish.id, dish.id);
  assert.equal(preview.total, dish.price);
  const order = await invoke('place_order', { confirmationId: preview.confirmationId });
  assert.deepEqual(order.cart.items, preview.items);
  assert.equal(order.cart.total, preview.total);
  assert.equal((await invoke('track_order', { orderId: order.orderId })).orderId, order.orderId);
  console.log(`MCP smoke test passed against ${base}`);
} catch (error) {
  console.error(`MCP smoke test failed: ${error.message}`);
  process.exitCode = 1;
} finally {
  await client.close();
  server?.closeAllConnections();
  server?.close();
}
