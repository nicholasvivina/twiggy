import assert from 'node:assert/strict';
import { once } from 'node:events';
import { test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

if (process.env.TEST_POSTGRES === '1') assert.ok(process.env.DATABASE_URL, 'Set DATABASE_URL before running PostgreSQL tests.');
else process.env.DATABASE_PATH = ':memory:';
const { app } = await import('../src/server.mjs');
const { authenticate, updateUser } = await import('../src/store.mjs');
const { getDish, getRestaurant } = await import('../src/catalogue.mjs');

test('overlapping chats isolate accounts and stale preview buttons cannot order', async t => {
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const profile = { city: 'Bengaluru', diet: 'veg', allergens: [], budget: 500 };
  async function post(path, data, token) {
    return fetch(base + path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      body: JSON.stringify(data),
    });
  }
  async function done(response) {
    assert.equal(response.status, 200);
    return (await response.text()).split('\n').filter(line => line.startsWith('data: '))
      .map(line => JSON.parse(line.slice(6))).find(event => event.type === 'done');
  }
  const { token } = await (await post('/api/eval/token', profile)).json();
  const { token: other } = await (await post('/api/eval/token', profile)).json();
  const first = await post('/api/chat', { message: 'Pav Bhaji' }, token);
  const [overlap, independent] = await Promise.all([
    post('/api/chat', { message: 'Make it two' }, token),
    post('/api/chat', { message: 'Could you help?' }, other),
  ]);
  assert.equal(overlap.status, 409);
  await overlap.json();
  const otherResult = await done(independent);
  assert.equal(otherResult.kind, 'question');
  assert.equal(otherResult.budgetPrompt, true);
  assert.deepEqual(otherResult.cart.items, []);
  const original = await done(first);
  assert.equal(original.kind, 'preview');
  const updated = await done(await post('/api/chat', { message: 'Make it two' }, token));
  assert.equal(updated.cart.items[0].quantity, 2);
  const stale = await post('/api/chat', { message: 'yes', approval: { kind: 'preview', confirmationId: original.confirmationId } }, token);
  assert.equal(stale.status, 409);
  await stale.json();
  const placed = await done(await post('/api/chat', {
    message: 'yes', approval: { kind: 'preview', confirmationId: updated.confirmationId },
  }, token));
  assert.equal(placed.kind, 'order');
  assert.equal(placed.order.cart.items[0].quantity, 2);

  const menu = await done(await post('/api/chat', { message: 'Show local dishes under 300' }, other));
  const choice = menu.choices[0];
  const selection = { dishId: choice.dishId, turnId: menu.choiceTurnId };
  assert.equal(menu.cart.items.length, 0);
  const chosen = await done(await post('/api/chat', { message: choice.name, selection }, other));
  assert.equal(chosen.kind, 'preview');
  assert.equal(chosen.order, undefined);
  assert.equal(chosen.cart.items[0].dish.id, choice.dishId);
  assert.equal(chosen.cart.total, choice.total);
  const repeated = await post('/api/chat', { message: choice.name, selection }, other);
  assert.equal(repeated.status, 409);
  await repeated.json();
});

test('remote MCP checkout enforces profile, cart ownership, confirmation and retry rules', async t => {
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;
  t.after(() => { server.closeAllConnections(); server.close(); });
  const create = async profile => {
    const response = await fetch(base + '/api/eval/token', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(profile),
    });
    assert.equal(response.status, 200);
    const { token } = await response.json();
    const client = new Client({ name: 'Twiggy integration test', version: '1.0.0' });
    await client.connect(new StreamableHTTPClientTransport(new URL(base + '/mcp'), {
      requestInit: { headers: { Authorization: `Bearer ${token}` } },
    }));
    t.after(() => client.close());
    return { client, token };
  };
  const profile = { city: 'Bengaluru', diet: 'veg', allergens: ['Peanuts'], budget: 500 };
  const { client, token } = await create(profile);
  const { client: outsider } = await create(profile);
  const { tools } = await client.listTools();
  assert.equal(tools.length, 8);
  assert.ok(tools.every(tool => tool.inputSchema && tool.outputSchema));
  assert.equal((await fetch(base + '/mcp', { method: 'POST' })).status, 401);
  const invoke = (name, args = {}, owner = client) => owner.callTool({ name, arguments: args });
  const ok = async (name, args, owner) => {
    const result = await invoke(name, args, owner);
    assert.ok(!result.isError, JSON.stringify(result.content));
    return result.structuredContent;
  };
  const rejected = async (name, args, owner) => assert.equal((await invoke(name, args, owner)).isError, true);

  for (let index = 1; index <= 3000; index++) {
    const dish = getDish(`D${String(index).padStart(4, '0')}`);
    const restaurant = getRestaurant(dish.restaurant_id);
    if (restaurant.city !== profile.city || !restaurant.is_open || dish.veg_type !== 'veg' || !dish.allergens.includes('peanut')) continue;
    await rejected('add_to_cart', { dishId: dish.id });
    break;
  }
  const menus = await ok('search_restaurants', { maxPrice: 300 });
  const [dish] = menus.restaurants.flatMap(restaurant => restaurant.dishes);
  assert.ok(dish && dish.veg_type === 'veg' && !dish.allergens.includes('peanut'));
  assert.ok(menus.restaurants.every(restaurant => !Object.hasOwn(restaurant, 'description')));
  const fixtures = Array.from({ length: 3000 }, (_, index) => getDish(`D${String(index + 1).padStart(4, '0')}`));
  const closed = fixtures.find(item => {
    const restaurant = getRestaurant(item.restaurant_id);
    return restaurant.city === profile.city && !restaurant.is_open && item.veg_type === 'veg';
  });
  const nonveg = fixtures.find(item => {
    const restaurant = getRestaurant(item.restaurant_id);
    return restaurant.city === profile.city && restaurant.is_open && item.veg_type === 'nonveg';
  });
  assert.ok(closed && nonveg);
  await rejected('add_to_cart', { dishId: closed.id });
  await rejected('add_to_cart', { dishId: nonveg.id });
  await rejected('place_order', { confirmationId: 'missing' });
  await rejected('add_to_cart', { dishId: dish.id, maxPrice: dish.price - 1 });
  await ok('add_to_cart', { dishId: dish.id });
  const preview = await ok('preview_order');
  await rejected('place_order', { confirmationId: preview.confirmationId }, outsider);
  await ok('add_to_cart', { dishId: dish.id, quantity: 2, mode: 'set' });
  await rejected('place_order', { confirmationId: preview.confirmationId });
  const expiring = await ok('preview_order');
  const userId = await authenticate(`Bearer ${token}`);
  await updateUser(userId, state => { state.confirmation.expiresAt = Date.now() - 1; });
  await rejected('place_order', { confirmationId: expiring.confirmationId });
  await ok('add_to_cart', { dishId: dish.id, quantity: Math.floor(2000 / dish.price) + 1, mode: 'set' });
  const bulk = await ok('preview_order');
  assert.equal(bulk.requiresSecondConfirmation, true);
  await rejected('place_order', { confirmationId: bulk.confirmationId, highValueConfirmed: true });
  const approved = { confirmationId: bulk.confirmationId, highValueConfirmed: true };
  const attempts = await Promise.all([invoke('place_order', approved), invoke('place_order', approved)]);
  const placed = attempts.filter(result => !result.isError);
  assert.equal(placed.length, 1);
  const order = placed[0].structuredContent;
  await rejected('place_order', { confirmationId: bulk.confirmationId, highValueConfirmed: true });
  await rejected('track_order', { orderId: order.orderId }, outsider);
  assert.equal((await ok('track_order', { orderId: order.orderId })).status, 'PLACED');
  for (const [elapsed, expected] of [[13000, 'ACCEPTED'], [25000, 'PREPARING'], [37000, 'OUT_FOR_DELIVERY'], [49000, 'DELIVERED']]) {
    await updateUser(userId, state => { state.orders.at(-1).placedAt = Date.now() - elapsed; });
    assert.equal((await ok('track_order', { orderId: order.orderId })).status, expected);
  }
  await rejected('cancel_order', { orderId: order.orderId });
  await updateUser(userId, state => { state.orders.at(-1).placedAt = Date.now(); });
  assert.equal((await ok('cancel_order', { orderId: order.orderId })).status, 'CANCELLED');
  assert.deepEqual((await ok('view_cart')).items, []);
});
