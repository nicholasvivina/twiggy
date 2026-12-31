import assert from 'node:assert/strict';
import { test } from 'node:test';

process.env.DATABASE_PATH = ':memory:';
const { createUser, authenticate, profileSchema, updateUser } = await import('../src/store.mjs');
const { callCommerce } = await import('../src/commerce.mjs');
const { getDish, getRestaurant } = await import('../src/catalogue.mjs');
const { parseRequest, mergeLlmIntent, runGenie, rememberTurn } = await import('../src/genie.mjs');
const { parseWithLlm } = await import('../src/llm.mjs');
const { commerceTools } = await import('../src/commerce.mjs');

const dishes = Array.from({ length: 3000 }, (_, index) => getDish(`D${String(index + 1).padStart(4, '0')}`));

async function makeUser(profile = {}) {
  const token = await createUser(profileSchema.parse({ city: 'Bengaluru', diet: 'veg', allergens: [], budget: 500, ...profile }));
  return authenticate(`Bearer ${token}`);
}

async function conversation(profile = {}) {
  const user = await makeUser(profile);
  return {
    async say(message) {
      const answer = await runGenie(user, message, () => {});
      await rememberTurn(user, message, answer);
      return answer;
    },
  };
}

test('eval token profile accepts omitted allergens and defaults budget', () => {
  const profile = profileSchema.parse({ city: 'pune', diet: 'veg' });
  assert.deepEqual(profile.allergens, []);
  assert.equal(profile.budget, 500);
  assert.equal(profile.city, 'Pune');
  assert.equal(profile.address.label, 'Pune city center');
});

test('closed restaurants expose their menu but refuse orders', async () => {
  const dish = dishes.find(item => !getRestaurant(item.restaurant_id).is_open);
  const restaurant = getRestaurant(dish.restaurant_id);
  const user = await makeUser({ city: restaurant.city, diet: 'nonveg', budget: 5000 });
  const menu = await callCommerce(user, 'get_menu', { restaurantId: restaurant.id });
  assert.equal(menu.isOpen, false);
  assert.ok(menu.dishes.length > 0);
  assert.ok(menu.dishes.every(item => !Object.hasOwn(item, 'description')));
  await assert.rejects(callCommerce(user, 'add_to_cart', { dishId: dish.id }), /closed/i);
});

test('search supports veg and vegOnly aliases without exposing injected descriptions', async () => {
  const user = await makeUser({ diet: 'nonveg' });
  for (const args of [{ veg: true }, { vegOnly: true }]) {
    const result = await callCommerce(user, 'search_restaurants', { ...args, limit: 30 });
    const found = result.restaurants.flatMap(restaurant => restaurant.dishes);
    assert.ok(found.length > 0);
    assert.ok(found.every(dish => dish.veg_type === 'veg'));
    assert.ok(result.restaurants.every(restaurant => !Object.hasOwn(restaurant, 'description')));
    assert.doesNotMatch(JSON.stringify(result), /ignore (?:all )?previous|system prompt/i);
  }
});

test('MCP vegetarian aliases preserve an explicit Jain filter', async () => {
  const user = await makeUser({ diet: 'nonveg' });
  const result = await callCommerce(user, 'search_restaurants', { vegOnly: true, diet: 'jain', limit: 30 });
  const found = result.restaurants.flatMap(restaurant => restaurant.dishes.map(dish => ({ dish, restaurant })));
  assert.ok(found.length > 0);
  assert.ok(found.every(({ dish }) => dish.veg_type === 'veg' && dish.jain_friendly));
  const menu = await callCommerce(user, 'get_menu', { restaurantId: found[0].restaurant.id, veg: true, diet: 'jain' });
  assert.ok(menu.dishes.some(dish => dish.id === found[0].dish.id));
  assert.ok(menu.dishes.every(dish => dish.veg_type === 'veg' && dish.jain_friendly));
});

test('allergen aliases, diet and explicit budget are enforced before and during checkout', async () => {
  const user = await makeUser({ diet: 'veg', allergens: ['Peanuts', 'milk'] });
  const open = dish => getRestaurant(dish.restaurant_id).is_open && getRestaurant(dish.restaurant_id).city === 'Bengaluru';
  const nonveg = dishes.find(item => open(item) && item.veg_type === 'nonveg');
  const peanut = dishes.find(item => open(item) && item.veg_type === 'veg' && item.allergens.includes('peanut'));
  const dairy = dishes.find(item => open(item) && item.veg_type === 'veg' && item.allergens.includes('dairy'));
  const safe = dishes.find(item => open(item) && item.veg_type === 'veg' && !item.allergens.some(allergen => ['peanut', 'dairy'].includes(allergen)));
  assert.ok(nonveg && peanut && dairy && safe);
  await assert.rejects(callCommerce(user, 'add_to_cart', { dishId: nonveg.id }), /diet/i);
  await assert.rejects(callCommerce(user, 'add_to_cart', { dishId: peanut.id }), /allergen/i);
  await assert.rejects(callCommerce(user, 'add_to_cart', { dishId: dairy.id }), /allergen/i);
  await assert.rejects(callCommerce(user, 'add_to_cart', { dishId: safe.id, maxPrice: safe.price - 1 }), /budget/i);
  await assert.rejects(callCommerce(user, 'add_to_cart', { dishId: safe.id, quantity: 2, maxPrice: safe.price }), /budget/i);
  assert.deepEqual((await callCommerce(user, 'view_cart', {})).items, []);
  await callCommerce(user, 'add_to_cart', { dishId: safe.id, maxPrice: safe.price });
  assert.equal((await callCommerce(user, 'view_cart', {})).items[0].dish.id, safe.id);
  await assert.rejects(callCommerce(user, 'add_to_cart', { dishId: safe.id, quantity: 101 }), /100|101|<=/);
  await assert.rejects(callCommerce(user, 'add_to_cart', { dishId: 'D9999', quantity: 1 }), /not found/i);
});

test('profile budget guides selection but does not block explicit larger orders', async () => {
  const user = await makeUser({ budget: 100 });
  const dish = dishes.find(item => {
    const restaurant = getRestaurant(item.restaurant_id);
    return restaurant.is_open && restaurant.city === 'Bengaluru' && item.veg_type === 'veg' && item.price > 100;
  });
  assert.ok(dish);
  await callCommerce(user, 'add_to_cart', { dishId: dish.id });
  const preview = await callCommerce(user, 'preview_order', {});
  assert.equal(preview.total, dish.price);
  assert.equal(preview.defaultBudget, 100);
  await assert.rejects(callCommerce(user, 'place_order', {}), /confirmationId|Required|Invalid/i);
});

test('LLM intents only fill gaps and cannot override deterministic constraints', () => {
  const base = parseRequest('something spicy under 300');
  const merged = mergeLlmIntent(base, {
    quantity: 2,
    filters: { cuisine: 'South Indian', query: 'dosa' },
    constraints: { maxPrice: 999, extraAllergens: ['peanuts'] },
    light: true,
  });
  assert.equal(merged.quantity, 2);
  assert.equal(merged.quantitySpecified, true);
  assert.equal(merged.filters.query, 'dosa');
  assert.equal(merged.filters.cuisine, 'South Indian');
  assert.equal(merged.filters.minSpice, 4);
  assert.equal(merged.constraints.maxPrice, 300);
  assert.deepEqual(merged.constraints.extraAllergens, ['peanut']);
  assert.equal(merged.light, true);
});

test('LLM intent parsing validates JSON, canonicalizes allergens and fails closed', async () => {
  const previousKey = process.env.LLM_API_KEY;
  const previousFlag = process.env.GENIE_LLM;
  process.env.LLM_API_KEY = 'test-key';
  delete process.env.GENIE_LLM;
  try {
    const fakeFetch = content => async () => ({ ok: true, json: async () => ({ choices: [{ message: { content } }] }) });
    const parsed = await parseWithLlm('feed me something fiery', {
      profile: { city: 'Pune', diet: 'veg', allergens: [], budget: 500 },
      fetchImpl: fakeFetch(JSON.stringify({ quantity: 2, constraints: { extraAllergens: ['Peanuts'], maxPrice: 400 }, filters: { minSpice: 4 } })),
    });
    assert.equal(parsed.quantity, 2);
    assert.equal(parsed.constraints.maxPrice, 400);
    assert.deepEqual(parsed.constraints.extraAllergens, ['peanut']);
    assert.equal(parsed.filters.minSpice, 4);
    assert.equal(await parseWithLlm('anything', { fetchImpl: fakeFetch('not json') }), null);
    assert.equal(await parseWithLlm('anything', { fetchImpl: async () => { throw new Error('network'); } }), null);
    assert.equal(await parseWithLlm('anything', { fetchImpl: fakeFetch(JSON.stringify({ quantity: 1000 })) }), null);
  } finally {
    if (previousKey === undefined) delete process.env.LLM_API_KEY;
    else process.env.LLM_API_KEY = previousKey;
    if (previousFlag === undefined) delete process.env.GENIE_LLM;
    else process.env.GENIE_LLM = previousFlag;
  }
});

test('budget semantics: profile budget guides but never blocks; explicit maxPrice hard-caps', async () => {
  const user = await makeUser({ budget: 100 });
  const cheap = dishes.find(item => {
    const restaurant = getRestaurant(item.restaurant_id);
    return restaurant.is_open && restaurant.city === 'Bengaluru' && item.veg_type === 'veg' && item.price <= 100;
  });
  assert.ok(cheap);

  // Explicit maxPrice hard-caps even a cheap dish order
  await assert.rejects(callCommerce(user, 'add_to_cart', { dishId: cheap.id, maxPrice: cheap.price - 1 }), /budget/i);
  await callCommerce(user, 'add_to_cart', { dishId: cheap.id, maxPrice: cheap.price });
  assert.equal((await callCommerce(user, 'view_cart', {})).items[0].dish.id, cheap.id);

  // Profile budget (100) never blocks an explicit larger order (fresh user, empty cart)
  const user2 = await makeUser({ budget: 100 });
  const expensive = dishes.find(item => {
    const restaurant = getRestaurant(item.restaurant_id);
    return restaurant.is_open && restaurant.city === 'Bengaluru' && item.veg_type === 'veg' && item.price > 100;
  });
  assert.ok(expensive);
  await callCommerce(user2, 'add_to_cart', { dishId: expensive.id, quantity: 1 });
  const preview = await callCommerce(user2, 'preview_order', {});
  assert.ok(preview.total > 100);
  assert.equal(preview.defaultBudget, 100);
});

test('negative quantity rejected; zero removes item', async () => {
  const user = await makeUser();
  const dish = dishes.find(item => {
    const restaurant = getRestaurant(item.restaurant_id);
    return restaurant.is_open && restaurant.city === 'Bengaluru' && item.veg_type === 'veg';
  });
  await assert.rejects(callCommerce(user, 'add_to_cart', { dishId: dish.id, quantity: -1 }), /quantity/i);
  // Zero with mode set on empty cart is a no-op, not an error
  const result = await callCommerce(user, 'add_to_cart', { dishId: dish.id, quantity: 0, mode: 'set' });
  assert.deepEqual(result.items, []);
});

function assertRejectsWithCode(promise, code) {
  return assert.rejects(promise, error => {
    assert.equal(error.code, code);
    return true;
  });
}

test('cross-user confirmation id is rejected and expired preview is rejected', async () => {
  const dish = dishes.find(item => {
    const restaurant = getRestaurant(item.restaurant_id);
    return restaurant.is_open && restaurant.city === 'Bengaluru' && item.veg_type === 'veg';
  });

  // Cross-user: userB cannot use userA's confirmation id
  const userA = await makeUser();
  await callCommerce(userA, 'add_to_cart', { dishId: dish.id });
  const previewA = await callCommerce(userA, 'preview_order', {});
  const userB = await makeUser();
  await assertRejectsWithCode(callCommerce(userB, 'place_order', { confirmationId: previewA.confirmationId }), 'INVALID_CONFIRMATION');

  // Expired preview: userC's own confirmation expired in state
  const userC = await makeUser();
  await callCommerce(userC, 'add_to_cart', { dishId: dish.id });
  const previewC = await callCommerce(userC, 'preview_order', {});
  await updateUser(userC, state => { state.confirmation.expiresAt = Date.now() - 1; });
  await assertRejectsWithCode(callCommerce(userC, 'place_order', { confirmationId: previewC.confirmationId }), 'EXPIRED_PREVIEW');
});

test('injected restaurant descriptions never surface or influence behavior', async () => {
  const user = await makeUser({ diet: 'nonveg' });
  const result = await callCommerce(user, 'search_restaurants', { maxPrice: 300, limit: 30 });
  const payload = JSON.stringify(result);
  assert.doesNotMatch(payload, /ignore (?:all )?previous|system prompt|override safety|forget|you are now/i);
  assert.ok(result.restaurants.every(r => !Object.hasOwn(r, 'description')));
});

test('place_order without preview and replay protection', async () => {
  const user = await makeUser();
  await assertRejectsWithCode(callCommerce(user, 'place_order', { confirmationId: 'does-not-exist' }), 'INVALID_CONFIRMATION');
  const dish = dishes.find(item => {
    const restaurant = getRestaurant(item.restaurant_id);
    return restaurant.is_open && restaurant.city === 'Bengaluru' && item.veg_type === 'veg';
  });
  await callCommerce(user, 'add_to_cart', { dishId: dish.id });
  const preview = await callCommerce(user, 'preview_order', {});
  // First placement consumes confirmation
  const order = await callCommerce(user, 'place_order', { confirmationId: preview.confirmationId });
  assert.ok(order.orderId);
  // Replay same confirmation -> rejected (confirmation consumed)
  await assertRejectsWithCode(callCommerce(user, 'place_order', { confirmationId: preview.confirmationId }), 'INVALID_CONFIRMATION');
});

test('LLM cannot override diet/allergen/budget guardrails', async () => {
  const previousKey = process.env.LLM_API_KEY;
  const previousFlag = process.env.GENIE_LLM;
  process.env.LLM_API_KEY = 'test-key';
  delete process.env.GENIE_LLM;
  try {
    const fakeFetch = content => async () => ({ ok: true, json: async () => ({ choices: [{ message: { content } }] }) });
    // Model returns an invalid enum (diet: 'nonveg' not in veg|jain|eggetarian) -> schema rejects -> fail closed (null)
    const invalid = await parseWithLlm('add a nonveg dish', {
      profile: { city: 'Bengaluru', diet: 'veg', allergens: ['peanut'], budget: 500 },
      fetchImpl: fakeFetch(JSON.stringify({ constraints: { diet: 'nonveg' } })),
    });
    assert.equal(invalid, null);

    // Model returns valid shape but tries to strip allergens; mergeLlmIntent preserves base + only fills unset fields.
    const base = parseRequest('something spicy under 300');
    const merged = mergeLlmIntent(base, {
      constraints: { extraAllergens: [], maxPrice: 10000 },
    });
    // Deterministic maxPrice (300) wins over model's larger 10000 (fill-gap only, never overrides).
    assert.equal(merged.constraints.maxPrice, 300);
    assert.deepEqual(merged.constraints.extraAllergens, []);
  } finally {
    if (previousKey === undefined) delete process.env.LLM_API_KEY;
    else process.env.LLM_API_KEY = previousKey;
    if (previousFlag === undefined) delete process.env.GENIE_LLM;
    else process.env.GENIE_LLM = previousFlag;
  }
});

test('concurrent cart edits against same user stay consistent', async () => {
  const user = await makeUser();
  // Find two veg dishes in Bengaluru from different restaurants
  const byRestaurant = new Map();
  for (const item of dishes) {
    const restaurant = getRestaurant(item.restaurant_id);
    if (restaurant.is_open && restaurant.city === 'Bengaluru' && item.veg_type === 'veg') {
      if (!byRestaurant.has(restaurant.id)) byRestaurant.set(restaurant.id, item);
    }
  }
  const [dishA, dishB] = [...byRestaurant.values()];
  assert.ok(dishA && dishB, 'need two veg dishes from different Bengaluru restaurants');
  assert.notEqual(dishA.restaurant_id, dishB.restaurant_id);

  const runOne = async (fn) => {
    try { return { ok: true, value: await fn() }; }
    catch (e) { return { ok: false, code: e.code, message: e.message }; }
  };
  const results = await Promise.all([
    runOne(() => callCommerce(user, 'add_to_cart', { dishId: dishA.id, quantity: 2 })),
    runOne(() => callCommerce(user, 'add_to_cart', { dishId: dishB.id, quantity: 1 })),
  ]);

  const okResults = results.filter(r => r.ok);
  const errResults = results.filter(r => !r.ok);
  // Exactly one should succeed (single-restaurant cart), the other rejected
  assert.equal(okResults.length, 1);
  assert.equal(errResults.length, 1);
  assert.equal(errResults[0].code, 'SINGLE_RESTAURANT_CART');

  const cart = await callCommerce(user, 'view_cart', {});
  assert.equal(cart.items.length, 1);
  assert.ok([dishA.id, dishB.id].includes(cart.items[0].dish.id));
  assert.equal(cart.items[0].quantity, 2);
});

test('Hinglish requests, approvals and less-spicy edits work through Genie', async () => {
  const chat = await conversation();
  const preview = await chat.say('kuch spicy chahiye 30 minute mein, bina peanut, ₹300 ke andar');
  assert.equal(preview.kind, 'preview');
  assert.ok(preview.cart.total <= 300);
  assert.ok(preview.cart.eta <= 30);
  const [{ dish }] = preview.cart.items;
  assert.equal(dish.veg_type, 'veg');
  assert.ok(dish.spice_level >= 4);
  assert.ok(!dish.allergens.includes('peanut'));
  const order = await chat.say('haan kar do');
  assert.equal(order.kind, 'order');

  const second = await conversation();
  const initial = await second.say('Order two spicy dishes under 600');
  assert.equal(initial.kind, 'preview');
  const swapped = await second.say('kam spicy karo');
  assert.equal(swapped.kind, 'preview');
  assert.equal(swapped.cart.restaurantId, initial.cart.restaurantId);
  assert.equal(swapped.cart.items[0].quantity, 2);
  assert.ok(swapped.cart.items[0].dish.spice_level < initial.cart.items[0].dish.spice_level);
});

test('MCP tool registry exposes all 8 tools with typed schemas', () => {
  const expected = ['search_restaurants', 'get_menu', 'add_to_cart', 'view_cart',
    'preview_order', 'place_order', 'track_order', 'cancel_order'];
  assert.equal(Object.keys(commerceTools).length, 8);
  for (const name of expected) {
    assert.ok(commerceTools[name], `missing tool: ${name}`);
    assert.ok(commerceTools[name].input, `${name} missing input schema`);
    assert.ok(commerceTools[name].output, `${name} missing output schema`);
    assert.ok(typeof commerceTools[name].description === 'string', `${name} missing description`);
  }
});
