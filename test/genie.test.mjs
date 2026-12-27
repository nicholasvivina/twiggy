import assert from 'node:assert/strict';
import { test } from 'node:test';

process.env.DATABASE_PATH = ':memory:';
const { createUser, authenticate, profileSchema, readUser } = await import('../src/store.mjs');
const { runGenie, rememberTurn } = await import('../src/genie.mjs');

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

test('an unavailable dish requires separate approvals for a substitute and checkout', async () => {
  const chat = await conversation({ city: 'Delhi', diet: 'nonveg' });
  assert.equal((await chat.say('Chicken biryani for two')).kind, 'alternative');
  const preview = await chat.say('yes');
  assert.equal(preview.kind, 'preview');
  assert.equal(preview.cart.items[0].quantity, 2);
  assert.deepEqual((await chat.state()).orders, []);
  assert.equal((await chat.say('yes')).kind, 'order');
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
