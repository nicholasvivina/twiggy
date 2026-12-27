import assert from 'node:assert/strict';

// Production smoke test: runs a full checkout flow against a deployed Twiggy instance
// using the REST commerce API (same business logic as MCP tools).
//
// Usage:
//   EVAL_BASE_URL=https://twiggy-fawn-five.vercel.app node scripts/smoke.test.mjs
//
// Exits non-zero on any failure (suitable for post-deploy verification or CI).

const base = process.env.EVAL_BASE_URL;
if (!base) {
  console.error('Set EVAL_BASE_URL to your deployed Twiggy URL (e.g. https://app.vercel.app)');
  process.exit(1);
}

async function post(path, body, token) {
  const headers = { 'Content-Type': 'application/json' };
  if (token) headers.Authorization = `Bearer ${token}`;
  const response = await fetch(base + path, { method: 'POST', headers, body: JSON.stringify(body) });
  if (!response.ok) {
    const text = await response.text().catch(() => '');
    throw new Error(`POST ${path}: ${response.status} ${text}`);
  }
  return response.json();
}

const profile = { city: 'Bengaluru', diet: 'veg', allergens: ['peanut'], budget: 500 };

try {
  // 1. Health
  const health = await (await fetch(base + '/api/health')).json();
  assert.equal(health.ok, true, 'health check failed');
  console.log('✓ /api/health ok');

  // 2. Create test user (MCP bearer token)
  const { token } = await post('/api/eval/token', profile);
  assert.ok(typeof token === 'string' && token.length > 0, 'no token returned');
  console.log('✓ /api/eval/token issued bearer token');

  // 3. Search restaurants (REST)
  const search = await post('/api/commerce/search_restaurants', { maxPrice: 300, limit: 5 }, token);
  assert.ok(Array.isArray(search.restaurants) && search.restaurants.length > 0, 'no restaurants');
  console.log(`✓ search_restaurants ok (${search.restaurants.length} restaurants)`);

  // 4. Get menu from first restaurant
  const first = search.restaurants[0];
  const menu = await post('/api/commerce/get_menu', { restaurantId: first.id }, token);
  assert.ok(Array.isArray(menu.dishes) && menu.dishes.length > 0, 'no dishes');
  console.log(`✓ get_menu ok (${menu.dishes.length} dishes from ${first.name})`);

  // 5. Add a compatible dish to cart
  const dish = menu.dishes.find(d => d.veg_type === 'veg' && !d.allergens.includes('peanut'));
  assert.ok(dish, 'no veg peanut-free dish found');
  const cart = await post('/api/commerce/add_to_cart', { dishId: dish.id, quantity: 1 }, token);
  assert.equal(cart.items.length, 1, 'cart should have 1 item');
  console.log(`✓ add_to_cart ok (${cart.items[0].dish.name})`);

  // 6. Preview checkout (confirmation ID)
  const preview = await post('/api/commerce/preview_order', {}, token);
  assert.ok(preview.confirmationId, 'no confirmation ID');
  assert.equal(preview.items.length, 1, 'preview should have 1 item');
  console.log(`✓ preview_order ok (confirmation ID, total ₹${preview.total})`);

  // 7. Place order
  const order = await post('/api/commerce/place_order', { confirmationId: preview.confirmationId }, token);
  assert.ok(order.orderId, 'no order ID');
  assert.equal(order.status, 'PLACED', 'order should be PLACED');
  console.log(`✓ place_order ok (${order.orderId}, status ${order.status})`);

  // 8. Track order
  const tracked = await post('/api/commerce/track_order', { orderId: order.orderId }, token);
  assert.equal(tracked.orderId, order.orderId, 'tracked order ID mismatch');
  console.log(`✓ track_order ok (status ${tracked.status})`);

  console.log('\nSmoke test PASSED — full checkout flow works against', base);
  process.exit(0);
} catch (error) {
  console.error('\nSmoke test FAILED:', error.message);
  process.exit(1);
}
