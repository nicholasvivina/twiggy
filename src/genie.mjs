import { dishNames, restaurantNames } from './catalogue.mjs';
import { genieClient } from './mcp.mjs';
import { readUser, updateUser, RequestError } from './store.mjs';

const money = amount => '₹' + amount.toLocaleString('en-IN');
const quantities = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, ten: 10 };
const cuisines = ['south indian', 'north indian', 'chinese', 'street food', 'healthy', 'seafood'];
const orderedNames = names => [...names].sort((a, b) => b.length - a.length);
const menuNames = orderedNames(dishNames);
const venues = orderedNames(restaurantNames);
const checkoutApproval = /^(?:yes(?:[ ,]+(?:please|place (?:the |my )?order|confirm|go ahead))?|confirm|place (?:the |my )?order|go ahead|haan|han|ha|kar do|haan kar do)[.! ]*$/i;

function parseRequest(message) {
  const text = message.toLowerCase().replace(/biryanis/g, 'biryani').replace(/prawns/g, 'prawn');
  const number = text.match(/(?:make (?:it|that)|change (?:it|that) to|for|order|add|get me)\s+(one|two|three|four|five|six|ten|\d{1,3})\b/)?.[1];
  const chart = { peanut: 'peanuts?|groundnuts?', tree_nut: 'tree[ _-]nuts?', dairy: 'dairy|milk',
    egg: 'eggs?', gluten: 'gluten', soy: 'soy|soya', shellfish: 'shellfish' };
  const extraAllergens = Object.entries(chart).filter(([, pattern]) => new RegExp(
    `(?:no|without|avoid|allergic to)\\s+(?:any\\s+)?(?:${pattern})\\b|\\b(?:${pattern})[ -]free\\b`, 'i',
  ).test(text)).map(([allergen]) => allergen);
  const price = text.match(/(?:under|below|within|up to|max(?:imum)?(?: budget)?(?: of)?|budget(?: is| of)?)\s*(?:₹|rs\.?|inr)?\s*([\d,]+)/)?.[1];
  const eta = text.match(/(?:in|within|under|at most)\s*(\d+)\s*(?:minutes?|mins?|min)\b/)?.[1];
  const diet = /\bjain\b/.test(text) ? 'jain' : /\beggetarian\b/.test(text) ? 'eggetarian'
    : /\bnon[- ]?(?:veg|vegetarian)\b/.test(text) ? undefined
    : /\b(?:veg|vegetarian)\b/.test(text) ? 'veg' : undefined;
  const cuisine = cuisines.find(cuisine => text.includes(cuisine)) ?? (/\bdesserts?\b/.test(text) ? 'Desserts' : undefined);
  const restaurantName = venues.find(name => text.includes(name.toLowerCase())) ?? text.match(/\bfrom ([a-z][a-z ]+ \d+)\b/)?.[1];
  const query = menuNames.find(name => text.includes(name.toLowerCase()))
    ?? ['chicken biryani', 'prawn curry', 'paneer biryani', 'egg fried rice', 'biryani', 'dosa', 'paneer', 'fried rice', 'noodles']
      .find(name => text.includes(name));
  const maxSpice = /less spicy|mild|not spicy|low spice/.test(text) ? 2 : undefined;
  const minSpice = !maxSpice && /\bspicy\b|\bteekha\b/.test(text) ? 4 : undefined;
  return {
    text, quantity: quantities[number] ?? (number ? Number(number) : 1),
    filters: { restaurantName, cuisine, query, maxSpice, minSpice },
    constraints: Object.fromEntries(Object.entries({ maxPrice: price ? Number(price.replaceAll(',', '')) : undefined,
      maxEta: eta ? Number(eta) : undefined, diet, extraAllergens }).filter(([, value]) => value !== undefined)),
    light: /\blight\b/.test(text),
  };
}

function previewText(preview) {
  const items = preview.items.map(({ dish, quantity }) => `${quantity} × ${dish.name}`).join(', ');
  const budget = preview.total > preview.defaultBudget
    ? ` That is above your usual ${money(preview.defaultBudget)} budget.` : '';
  return `Your cart has ${items}. Total ${money(preview.total)}, estimated delivery ${preview.eta} min.${budget} Say “yes” to confirm.`;
}

export async function runGenie(user, message, emit) {
  const client = await genieClient(user);
  const state = readUser(user);
  const first = parseRequest(message);
  const latest = state.chat.at(-1);
  const { text, quantity, filters, constraints, light } = latest?.kind === 'question' && !checkoutApproval.test(message.trim())
    && !/\b(?:track|cancel|clear cart)\b/.test(first.text)
    ? parseRequest(`${latest.context ?? latest.message} ${message}`) : first;
  const ask = reply => ({ kind: 'question', reply, context: latest?.kind === 'question'
    ? `${latest.context ?? latest.message} ${message}`.slice(-1600) : message });
  async function call(name, args = {}) {
    const result = await client.callTool({ name, arguments: JSON.parse(JSON.stringify(args)) });
    emit({ type: 'tool', name, ok: !result.isError });
    if (result.isError) throw new RequestError(result.content[0].text, 409);
    return result.structuredContent;
  }
  async function preview() {
    const cart = await call('preview_order');
    return { kind: 'preview', reply: previewText(cart), cart };
  }
  try {
    if (checkoutApproval.test(message.trim())) {
      const confirmation = state.confirmation;
      if (!confirmation || latest?.confirmationId !== confirmation.confirmationId) {
        if (latest?.offer && !state.cart.length) {
          await call('add_to_cart', latest.offer);
          return await preview();
        }
        return state.cart.length ? await preview() : ask('What would you like to order?');
      }
      try {
        const order = await call('place_order', {
          confirmationId: confirmation.confirmationId,
          highValueConfirmed: latest.kind === 'second_confirmation',
        });
        return { kind: 'order', order, reply: `Order placed for ${money(order.cart.total)}. I’ll share updates here.` };
      } catch (error) {
        if (error.message.includes('second approval')) return {
          kind: 'second_confirmation', confirmationId: confirmation.confirmationId,
          reply: 'This order exceeds ₹2,000. Please say “yes” once more to place it.',
        };
        if (confirmation.expiresAt <= Date.now()) return await preview();
        throw error;
      }
    }
    if (/\b(?:track|status|where is)\b.*(?:order|food)|^track\b/.test(text)) {
      const order = await call('track_order');
      return { kind: 'tracking', order, reply: `Your order status is ${order.status.toLowerCase().replaceAll('_', ' ')}.` };
    }
    if (/\bcancel\b.*\border\b/.test(text)) {
      const order = await call('cancel_order');
      return { kind: 'cancelled', order, reply: 'Your order has been cancelled.' };
    }
    if (/\b(?:swap|replace|less spicy|make (?:it|that)|remove|clear cart)\b/.test(first.text)) {
      const current = await call('view_cart');
      const item = current.items.find(({ dish }) => filters.query && dish.name.toLowerCase().includes(filters.query.toLowerCase()))
        ?? (current.items.length === 1 ? current.items[0] : null);
      if (/clear cart/.test(text)) {
        for (const { dish } of current.items) await call('add_to_cart', { dishId: dish.id, quantity: 0 });
        return { kind: 'cart', reply: 'Your cart is empty.' };
      }
      if (!item) return ask(current.items.length ? 'Which dish in your cart should I change?' : 'Which dish would you like to add first?');
      if (/\bremove\b/.test(text)) {
        const updated = await call('add_to_cart', { dishId: item.dish.id, quantity: 0 });
        return updated.items.length ? await preview() : { kind: 'cart', reply: 'Your cart is empty.' };
      }
      if (/\b(?:swap|replace|less spicy)\b/.test(text)) {
        const target = text.split(/\b(?:for|with)\b/).at(-1);
        const query = target !== text ? parseRequest(target).filters.query : undefined;
        const maxSpice = /less spicy/.test(text) ? item.dish.spice_level - 1 : filters.maxSpice;
        if (maxSpice === 0) return ask('That dish is already at the lowest spice level. What would you like instead?');
        const candidates = await call('search_restaurants', {
          ...state.constraints, ...constraints, extraAllergens: [...(state.constraints.extraAllergens ?? []), ...constraints.extraAllergens],
          restaurantId: current.restaurantId, query, maxSpice,
        });
        const alternative = candidates.restaurants.flatMap(r => r.dishes).find(dish => dish.id !== item.dish.id);
        if (!alternative) return ask('I couldn’t find a matching swap at this restaurant. What else would you like to try?');
        await call('add_to_cart', { ...constraints, dishId: alternative.id, quantity: item.quantity, replaceDishId: item.dish.id, mode: 'set' });
      } else {
        await call('add_to_cart', { ...constraints, dishId: item.dish.id, quantity, mode: 'set' });
      }
      return await preview();
    }
    if (/\b(?:usual|last order|same again)\b/.test(text) && state.orders.length) {
      const previous = state.orders.findLast(order => !order.cancelled);
      if (previous && !state.cart.length && previous.cart.items.length === 1) {
        const [{ dish, quantity: count }] = previous.cart.items;
        await call('add_to_cart', { dishId: dish.id, quantity: count, ...constraints });
        return await preview();
      }
    }
    const specific = Object.values(filters).some(value => value !== undefined)
      || constraints.diet || constraints.extraAllergens.length || constraints.maxEta || constraints.maxPrice || light;
    if (!specific) return ask('What kind of food would you like, or what’s your budget?');
    const search = { ...filters, ...constraints, limit: 20 };
    if (constraints.maxPrice) search.maxPrice = Math.floor(constraints.maxPrice / quantity);
    if (light) search.maxSpice ??= 3;
    const matches = await call('search_restaurants', search);
    let options = matches.restaurants.flatMap(r => r.dishes);
    if (!options.length && (filters.query || filters.restaurantName || filters.cuisine)) {
      const safe = await call('search_restaurants', { ...constraints, maxPrice: search.maxPrice, limit: 3 });
      options = safe.restaurants.flatMap(r => r.dishes);
      const alternative = options[0];
      return { kind: 'alternative', offer: alternative ? { ...constraints, dishId: alternative.id, quantity } : undefined, reply: alternative
        ? `I couldn’t find a match for that request within your restrictions. Would you like ${quantity} × ${alternative.name} for ${money(alternative.price * quantity)} instead?`
        : 'I couldn’t find a match within your restrictions. What else would you like to try?' };
    }
    if (!options.length) return { kind: 'alternative', reply: 'I couldn’t find a dish within those limits. Which preference can I adjust?' };
    const chosen = options.find(dish => dish.price * quantity <= state.profile.budget) ?? options[0];
    await call('add_to_cart', { dishId: chosen.id, quantity, ...constraints });
    return await preview();
  } catch (error) {
    if (!(error instanceof RequestError)) throw error;
    return { kind: 'alternative', reply: error.message };
  } finally {
    await client.close();
  }
}

export function rememberTurn(user, message, result) {
  updateUser(user, state => {
    state.chat = [...state.chat, { message, kind: result.kind, reply: result.reply, offer: result.offer, context: result.context,
      confirmationId: result.cart?.confirmationId ?? result.confirmationId }].slice(-30);
  });
}
