import assert from 'node:assert/strict';
import { test } from 'node:test';

process.env.DATABASE_PATH = ':memory:';
const { createUser, authenticate, profileSchema } = await import('../src/store.mjs');
const { callCommerce } = await import('../src/commerce.mjs');
const { getDish, getRestaurant } = await import('../src/catalogue.mjs');
const { parseRequest, mergeLlmIntent, runGenie, rememberTurn } = await import('../src/genie.mjs');
const { parseWithLlm } = await import('../src/llm.mjs');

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
