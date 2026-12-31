import assert from 'node:assert/strict';
import { test } from 'node:test';

process.env.DATABASE_PATH = ':memory:';
const { createUser, authenticate, profileSchema, readUser } = await import('../src/store.mjs');
const { runGenie, rememberTurn, parseRequest } = await import('../src/genie.mjs');
const { mealRegion, stateMeals } = await import('../src/regional-meals.mjs');

async function conversation(profile = {}) {
  const token = await createUser(profileSchema.parse({ city: 'Bengaluru', diet: 'veg', allergens: [], budget: 500, ...profile }));
  const user = await authenticate(`Bearer ${token}`);
  return {
    state: () => readUser(user),
    async say(message) {
      const answer = await runGenie(user, message, () => {});
      await rememberTurn(user, message, answer);
      return answer;
    },
  };
}

test('Genie separates ETA from budget and keeps allergy exclusions when quantities change', async () => {
  const chat = await conversation();
  const initial = await chat.say('Something spicy within 60 minutes, no peanuts, dairy and eggs');
  assert.equal(initial.kind, 'preview');
  assert.ok(initial.cart.total > 60);
  assert.ok(initial.cart.eta <= 60);
  for (const allergen of ['peanut', 'dairy', 'egg']) assert.ok(!initial.cart.items[0].dish.allergens.includes(allergen));
  const updated = await chat.say('make it two');
  assert.equal(updated.kind, 'preview');
  assert.equal(updated.cart.items[0].quantity, 2);
  assert.equal(updated.cart.items[0].dish.id, initial.cart.items[0].dish.id);
  assert.notEqual(updated.cart.confirmationId, initial.cart.confirmationId);
  assert.deepEqual((await chat.state()).orders, []);
  assert.equal((await chat.say('yes')).kind, 'order');
});

test('Genie understands nut-free, named allergies and hour-based delivery limits', async () => {
  const chat = await conversation();
  const preview = await chat.say('Something spicy, nut-free, within an hour. I have an egg allergy.');
  assert.equal(preview.kind, 'preview');
  assert.ok(preview.cart.eta <= 60);
  assert.deepEqual((await chat.state()).constraints.extraAllergens, ['peanut', 'tree_nut', 'egg']);
  assert.equal((await chat.state()).constraints.maxEta, 60);
  assert.equal((await chat.state()).constraints.maxPrice, undefined);
  assert.ok(preview.cart.items.every(({ dish }) => !dish.allergens.some(allergen => ['peanut', 'tree_nut', 'egg'].includes(allergen))));
});

test('an unavailable dish requires separate approvals for a substitute and checkout', async () => {
  const chat = await conversation({ city: 'Delhi', diet: 'nonveg' });
  const offer = await chat.say('Chicken biriyani for two');
  assert.equal(offer.kind, 'alternative');
  assert.match(offer.reply, /₹.*estimated in \d+ min\. Listed allergens:/);
  const preview = await chat.say('Review substitute');
  assert.equal(preview.kind, 'preview');
  assert.equal(preview.cart.items[0].quantity, 2);
  assert.equal((await chat.say('Review substitute')).kind, 'preview');
  assert.deepEqual((await chat.state()).orders, []);
  assert.equal((await chat.say('yes')).kind, 'order');
});

test('a bare number answers a budget prompt', async () => {
  const chat = await conversation();
  assert.equal((await chat.say('something nice')).kind, 'question');
  const preview = await chat.say('1000');
  assert.equal(preview.kind, 'preview');
  assert.ok(preview.cart.total <= 1000);
  assert.deepEqual((await chat.state()).orders, []);
});

test('unsupported pizza spellings get a direct answer without an unrelated offer', async () => {
  const chat = await conversation();
  for (const request of ['piza', 'pizza']) {
    const answer = await chat.say(request);
    assert.equal(answer.kind, 'alternative');
    assert.match(answer.reply, /couldn’t find pizza/i);
    assert.equal(answer.offer, undefined);
  }
  assert.deepEqual((await chat.state()).cart, []);
});

test('typos in full requests preserve the dish and its constraints', async () => {
  const parsed = parseRequest('Can I get masla dosa under ₹500, no peanuts?');
  assert.equal(parsed.filters.query.toLowerCase(), 'masala dosa');
  assert.equal(parsed.constraints.maxPrice, 500);
  assert.deepEqual(parsed.constraints.extraAllergens, ['peanut']);
  assert.equal(parseRequest('smaosa chahiye').filters.query.toLowerCase(), 'samosa');
  assert.equal(parseRequest('Can I get litti chokha under ₹500?').filters.query, 'litti chokha');
  assert.equal(parseRequest('hello').filters.query, undefined);
  const chat = await conversation();
  const regional = await chat.say('Can I get litti chokha under ₹500?');
  assert.equal(regional.kind, 'alternative');
  assert.match(regional.reply, /couldn’t find litti chokha/i);
  assert.equal(regional.canChangeBudget, false);
  assert.deepEqual((await chat.state()).cart, []);
});

test('regional meal guides cover all states and show real local options before adding anything', async () => {
  assert.equal(Object.keys(stateMeals).length, 28);
  for (const state of Object.keys(stateMeals)) assert.equal(mealRegion(`${state} meal ideas`), state);
  assert.equal(mealRegion('Punjabi lunch'), 'Punjab');
  const chat = await conversation();
  const guide = await chat.say('Karnataka meal ideas under ₹300, no peanuts');
  assert.equal(guide.kind, 'question');
  assert.match(guide.reply, /I found .*masala dosa/i);
  assert.deepEqual((await chat.state()).cart, []);
  const selected = await chat.say('Masala Dosa');
  assert.equal(selected.kind, 'preview');
  assert.ok(selected.cart.total <= 300);
  assert.deepEqual((await chat.state()).constraints.extraAllergens, ['peanut']);
  const unavailable = await (await conversation()).say('Odia meal ideas');
  assert.equal(unavailable.kind, 'question');
  assert.match(unavailable.reply, /couldn’t find.*Odisha.*Dalma/i);
});

test('all six cities show local choices and Chennai can browse chicken on an unrestricted profile', async () => {
  for (const city of ['Bengaluru', 'Chennai', 'Delhi', 'Hyderabad', 'Mumbai', 'Pune']) {
    const chat = await conversation({ city });
    const options = await chat.say('Show local dishes under ₹500, no peanuts');
    assert.equal(options.kind, 'question');
    assert.match(options.reply, new RegExp(`available in ${city}`, 'i'));
    assert.equal(options.canBrowseMore, true);
    const more = await chat.say('More dishes');
    assert.match(more.reply, /more dishes available/i);
    assert.notEqual(more.reply, options.reply);
    for (const reply of [options.reply, more.reply]) {
      const prices = [...reply.matchAll(/₹([\d,]+)/g)].map(match => Number(match[1].replaceAll(',', '')));
      assert.ok(prices.length > 0 && prices.every(price => price <= 500));
    }
    assert.deepEqual((await chat.state()).cart, []);
  }
  const guest = await conversation({ city: 'Chennai', diet: 'nonveg' });
  const chicken = await guest.say('chicken');
  assert.equal(chicken.kind, 'question');
  assert.match(chicken.reply, /chicken/i);
  assert.deepEqual((await guest.state()).cart, []);
  assert.equal(parseRequest('peper chicken').filters.query, 'pepper chicken');
});

test('a short reply selects the listed menu item and another restaurant leaves the cart intact', async () => {
  const guest = await conversation({ diet: 'nonveg' });
  const chicken = await guest.say('chicken');
  const listed = chicken.reply.match(/(Chettinad Chicken[^,]*?) \(₹([\d,]+)\)/i);
  assert.ok(listed, chicken.reply);
  const selected = await guest.say('Chettinad');
  assert.equal(selected.kind, 'preview');
  assert.equal(selected.cart.items[0].dish.name, listed[1]);
  assert.equal(selected.cart.total, Number(listed[2].replaceAll(',', '')));

  const other = await conversation({ diet: 'nonveg' });
  const start = await other.say('Something spicy under ₹300');
  assert.equal(start.kind, 'preview');
  const before = (await other.state()).cart;
  const requested = await other.say('Butter Chicken');
  assert.equal(requested.kind, 'alternative');
  assert.match(requested.reply, /I found Butter Chicken at .*each order uses one restaurant/i);
  assert.equal(requested.offer, undefined);
  assert.deepEqual((await other.state()).cart, before);
});

test('messy follow-ups update portions and check new restrictions against the existing cart', async () => {
  const chat = await conversation();
  const first = await chat.say('hey can i get pav baji under 700');
  assert.equal(first.kind, 'preview');
  const edited = await chat.say('actually, two portions please');
  assert.equal(edited.kind, 'preview');
  assert.deepEqual(edited.cart.items.map(item => [item.dish.id, item.quantity]), [[first.cart.items[0].dish.id, 2]]);
  const compatible = await chat.say('oh and skip peanuts');
  assert.equal(compatible.kind, 'preview');
  assert.equal(compatible.cart.total, edited.cart.total);
  assert.deepEqual((await chat.state()).constraints.extraAllergens, ['peanut']);
  const conflict = await chat.say('actually skip dairy too');
  assert.equal(conflict.kind, 'alternative');
  assert.match(conflict.reply, /allergen restriction/i);
  assert.deepEqual((await chat.state()).cart.map(item => [item.dishId, item.quantity]), [[first.cart.items[0].dish.id, 2]]);
  assert.equal((await chat.state()).confirmation, null);
  assert.equal((await chat.say('review cart')).kind, 'alternative');
  assert.deepEqual((await chat.state()).orders, []);
});

test('a new dish request replaces an earlier failed search without adding unrelated food', async () => {
  const chat = await conversation();
  assert.equal((await chat.say('I want biriyani')).kind, 'alternative');
  const samosa = await chat.say('samosa');
  assert.equal(samosa.kind, 'alternative');
  assert.match(samosa.reply, /couldn’t find samosa/i);
  assert.deepEqual((await chat.state()).cart, []);
  assert.equal((await chat.say('Veg noodles')).kind, 'preview');
  const cart = (await chat.state()).cart;
  const sambar = await chat.say('sambar');
  assert.equal(sambar.kind, 'alternative');
  assert.match(sambar.reply, /couldn’t find sambar/i);
  assert.deepEqual((await chat.state()).cart, cart);
  assert.equal((await chat.say('hello')).kind, 'question');
  assert.deepEqual((await chat.state()).cart, cart);
});

test('a vegetarian profile explains the chicken conflict and offers only a related rice dish', async () => {
  const chat = await conversation();
  const answer = await chat.say('chicken biriyani for two');
  assert.equal(answer.kind, 'alternative');
  assert.match(answer.reply, /vegetarian profile excludes chicken biryani/i);
  assert.match(answer.reply, /2 × .*rice/i);
  assert.doesNotMatch(answer.reply, /Dabeli/i);
  assert.equal((await chat.say('can we order next')).reply, 'Yes. What would you like to order next?');
  assert.deepEqual((await chat.state()).orders, []);
});

test('Genie handles a request for a friend without relaxing the current profile', async () => {
  const chat = await conversation();
  assert.equal((await chat.say('masala dosa')).kind, 'preview');
  const before = await chat.state();
  assert.equal((await chat.say('chicken biriyani')).kind, 'alternative');
  const followUp = await chat.say('but still i want');
  assert.match(followUp.reply, /chicken biryani.*separate Try Genie profile/i);
  assert.match((await chat.say('it is for my friend')).reply, /own allergens/i);
  assert.match((await chat.say('chicken biryani for my friend')).reply, /separate Try Genie profile/i);
  const after = await chat.state();
  assert.deepEqual(after.cart, before.cart);
  assert.deepEqual(after.profile, before.profile);
  assert.deepEqual(after.orders, []);
});

test('acknowledgements and unavailable rice requests leave the cart alone', async () => {
  const chat = await conversation();
  const start = await chat.say('idli');
  assert.equal(start.kind, 'preview');
  assert.equal((await chat.say('ok')).confirmationId, start.cart.confirmationId);
  assert.deepEqual((await chat.state()).orders, []);
  assert.equal((await chat.say('chicken biriyani')).kind, 'alternative');
  const acknowledgement = await chat.say('ok');
  assert.equal(acknowledgement.kind, 'question');
  assert.equal(acknowledgement.cart, undefined);
  const before = (await chat.state()).cart;
  const curdRice = await chat.say('curd rice');
  assert.equal(curdRice.kind, 'alternative');
  assert.match(curdRice.reply, /couldn’t find curd rice/i);
  assert.deepEqual((await chat.state()).cart, before);
  const vegBiryani = parseRequest('veg biriyani');
  assert.equal(vegBiryani.filters.query, 'biryani');
  assert.equal(vegBiryani.constraints.diet, 'veg');
  const search = await chat.say('veg biriyani');
  assert.doesNotMatch(search.reply, /egg biryani/i);
  assert.deepEqual((await chat.state()).orders, []);
});

test('a substitute sharing the requested ingredient wins over an unrelated dish', async () => {
  const chat = await conversation({ city: 'Pune' });
  const offer = await chat.say('Order 10 paneer biryanis for the office');
  assert.equal(offer.kind, 'alternative');
  assert.match(offer.reply, /10 × .*paneer/i);
  assert.deepEqual((await chat.state()).cart, []);
  const preview = await chat.say('yes');
  assert.equal(preview.kind, 'preview');
  assert.equal(preview.cart.items[0].quantity, 10);
  assert.ok(preview.cart.total > 2000);
  assert.equal((await chat.say('yes')).kind, 'second_confirmation');
  assert.deepEqual((await chat.state()).orders, []);
  assert.equal((await chat.say('yes')).kind, 'order');
});

test('raising the budget after no match preserves the requested diet, exclusions and portions', async () => {
  const chat = await conversation({ diet: 'nonveg' });
  const unavailable = await chat.say('Order two spicy vegetarian dishes under 10, no peanuts or dairy');
  assert.equal(unavailable.kind, 'alternative');
  assert.deepEqual((await chat.state()).cart, []);
  const preview = await chat.say('Make the budget 500');
  assert.equal(preview.kind, 'preview');
  const [{ dish, quantity }] = preview.cart.items;
  assert.equal(quantity, 2);
  assert.equal(dish.veg_type, 'veg');
  assert.ok(dish.spice_level >= 4 && preview.cart.total <= 500);
  assert.ok(!dish.allergens.some(allergen => ['peanut', 'dairy'].includes(allergen)));
  assert.deepEqual((await chat.state()).orders, []);
});

test('a quantity clarification keeps the requested portions when a dish is named', async () => {
  const chat = await conversation();
  assert.equal((await chat.say('make it two')).kind, 'question');
  const preview = await chat.say('Pav Bhaji under 500');
  assert.equal(preview.kind, 'preview');
  assert.equal(preview.cart.items[0].quantity, 2);
  assert.ok(preview.cart.total <= 500);
});

test('less spicy swaps keep the restaurant, portion count and budget', async () => {
  const chat = await conversation();
  const initial = await chat.say('Order two spicy dishes under 600');
  assert.equal(initial.kind, 'preview');
  const swap = await chat.say('swap it for something less spicy');
  assert.equal(swap.kind, 'preview');
  assert.equal(swap.cart.restaurantId, initial.cart.restaurantId);
  assert.equal(swap.cart.items[0].quantity, 2);
  assert.ok(swap.cart.items[0].dish.spice_level < initial.cart.items[0].dish.spice_level);
  assert.ok(swap.cart.total <= 600);
  assert.notEqual(swap.cart.confirmationId, initial.cart.confirmationId);
});

test('unfamiliar budget and quantity phrasing still respects checkout constraints', async () => {
  const chat = await conversation({ diet: 'nonveg' });
  const initial = await chat.say('Can you find me a veggie lunch for less than 300 rupees with no peanuts or milk?');
  assert.equal(initial.kind, 'preview');
  assert.ok(initial.cart.total <= 300);
  assert.equal(initial.cart.items[0].dish.veg_type, 'veg');
  assert.ok(!initial.cart.items[0].dish.allergens.some(allergen => ['peanut', 'dairy'].includes(allergen)));
  const edit = await chat.say('double it');
  if (initial.cart.total * 2 > 300) {
    assert.equal(edit.kind, 'alternative');
    assert.equal((await chat.state()).cart[0].quantity, 1);
  } else {
    assert.equal(edit.kind, 'preview');
    assert.equal(edit.cart.items[0].quantity, 2);
  }
  assert.deepEqual((await chat.state()).orders, []);
});

test('half an hour and change it to two work in one conversation', async () => {
  const chat = await conversation();
  const preview = await chat.say('I have 600 rupees to spend. I need something that gets here in half an hour');
  assert.equal(preview.kind, 'preview');
  assert.ok(preview.cart.eta <= 30);
  const edited = await chat.say('change it to 2');
  assert.equal(edited.kind, 'preview');
  assert.equal(edited.cart.items[0].quantity, 2);
  assert.ok(edited.cart.total <= 600);
  assert.equal((await chat.say('yes')).kind, 'order');
});

test('Genie uses model context for an edit and validates ranked catalogue IDs', async t => {
  const settings = { LLM_PROVIDER: 'openai', LLM_API_KEY: 'test-key', GENIE_LLM: 'on' };
  const previous = Object.fromEntries(Object.keys(settings).map(key => [key, process.env[key]]));
  Object.assign(process.env, settings);
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (_url, request) => {
    const input = JSON.parse(JSON.parse(request.body).messages[1].content);
    requests.push(input);
    const output = input.candidates ? { dishId: 'not-in-the-catalogue' }
      : input.context.cart.length ? { action: 'edit_cart', quantity: 3, constraints: { maxPrice: 99999 } }
      : { action: 'order' };
    return { ok: true, json: async () => ({ choices: [{ message: { content: JSON.stringify(output) } }] }) };
  });
  const chat = await conversation();
  const before = await chat.say('Something spicy within 60 minutes under 900, no peanuts');
  assert.equal(before.kind, 'preview');
  assert.ok(requests.some(request => request.candidates?.length > 1));
  const after = await chat.say('I need enough of the same dish for a trio. Can we update that?');
  assert.equal(after.kind, 'preview');
  assert.equal(after.cart.items[0].dish.id, before.cart.items[0].dish.id);
  assert.equal(after.cart.items[0].quantity, 3);
  assert.equal((await chat.state()).constraints.maxPrice, 900);
  assert.deepEqual((await chat.state()).constraints.extraAllergens, ['peanut']);
  assert.equal(requests.at(-1).context.cart[0].dish, before.cart.items[0].dish.name);
  assert.match(requests.at(-1).context.previousReply, /listed allergens/i);
  assert.deepEqual((await chat.state()).orders, []);
});
