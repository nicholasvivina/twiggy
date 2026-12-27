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
  const allergens = Object.values(chart).join('|');
  const lists = [...text.matchAll(new RegExp(
    `\\b(?:no|without|avoid|allergic to)\\s+(?:any\\s+)?((?:${allergens})\\b(?:(?:\\s*,\\s*(?:and\\s+)?|\\s+and\\s+|\\s+or\\s+)(?:${allergens})\\b)*)`, 'g',
  ))].map(match => match[1]);
  const extraAllergens = Object.entries(chart).filter(([, pattern]) => lists.some(list => new RegExp(`\\b(?:${pattern})\\b`).test(list))
    || new RegExp(`\\b(?:${pattern})[ -]free\\b`).test(text)).map(([allergen]) => allergen);
  const priceMatches = [...text.matchAll(/\b(?:under|below|within|less than|no more than|at most|up to|max(?:imum)?(?: budget)?(?: of)?|budget(?: is| of)?)\s*(?:₹|rs\.?|inr)?\s*(\d[\d,]*)/g)];
  const price = priceMatches.find(match => !/^\s*(?:[- ]?minutes?|mins?|hours?|hrs?)\b/.test(text.slice(match.index + match[0].length)))?.[1]
    ?? text.match(/(?:₹|\brs\.?|\binr)\s*(\d[\d,]*)\s+(?:to spend|budget)\b|\b(\d[\d,]*)\s+(?:rupees|bucks)\s+(?:to spend|budget)\b/)?.slice(1).find(Boolean);
  const eta = text.match(/\b(?:in|within|under|at most|less than|no more than)\s*(\d+)\s*(?:minutes?|mins?)\b/)?.[1]
    ?? (/\b(?:half an hour|half-hour)\b/.test(text) ? '30' : undefined);
  const diet = /\bjain\b/.test(text) ? 'jain' : /\beggetarian\b/.test(text) ? 'eggetarian'
    : /\bnon[- ]?(?:veg|vegetarian)\b/.test(text) ? undefined
    : /\b(?:veg|veggie|vegetarian)\b/.test(text) ? 'veg' : undefined;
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
  const state = await readUser(user);
  const client = await genieClient(user);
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
        if (latest?.offer) {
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
    const editText = latest?.editPending ? text : first.text;
    const edit = /\b(?:swap|replace|make (?:it|that)|change (?:it|that) to|double (?:it|that)|remove|clear cart)\b/.test(editText)
      || (state.cart.length > 0 && /\bless spicy\b/.test(editText));
    if (edit) {
      const current = await call('view_cart');
      const [source, target] = text.split(/\b(?:for|with)\b/, 2);
      const sourceQuery = parseRequest(source).filters.query;
      const item = current.items.find(({ dish }) => sourceQuery && dish.name.toLowerCase().includes(sourceQuery.toLowerCase()))
        ?? (!sourceQuery && current.items.length === 1 ? current.items[0] : null);
      if (/clear cart/.test(text)) {
        for (const { dish } of current.items) await call('add_to_cart', { dishId: dish.id, quantity: 0 });
        return { kind: 'cart', reply: 'Your cart is empty.' };
      }
      if (!item) return { ...ask(current.items.length ? 'Which dish in your cart should I change?' : 'Which dish would you like to add first?'),
        editPending: current.items.length > 0 };
      if (/\bremove\b/.test(text)) {
        const updated = await call('add_to_cart', { dishId: item.dish.id, quantity: 0 });
        return updated.items.length ? await preview() : { kind: 'cart', reply: 'Your cart is empty.' };
      }
      if (/\b(?:swap|replace|less spicy)\b/.test(text)) {
        const query = target ? parseRequest(target).filters.query : undefined;
        const maxSpice = /less spicy/.test(text) ? item.dish.spice_level - 1 : filters.maxSpice;
        if (maxSpice === 0) return ask('That dish is already at the lowest spice level. What would you like instead?');
        const priceCap = constraints.maxPrice ?? state.constraints.maxPrice;
        const restOfCart = current.total - item.dish.price * item.quantity;
        const maxPrice = priceCap === undefined ? undefined : Math.floor((priceCap - restOfCart) / item.quantity);
        if (maxPrice !== undefined && maxPrice < 1) {
          return { kind: 'alternative', reply: 'The other items use up the budget. Which item would you like to change first?' };
        }
        const candidates = await call('search_restaurants', {
          ...state.constraints, ...constraints, extraAllergens: [...(state.constraints.extraAllergens ?? []), ...constraints.extraAllergens],
          restaurantId: current.restaurantId, query, maxSpice, maxPrice,
        });
        const alternative = candidates.restaurants.flatMap(r => r.dishes).find(dish => dish.id !== item.dish.id);
        if (!alternative) return ask('I couldn’t find a matching swap at this restaurant. What else would you like to try?');
        await call('add_to_cart', { ...constraints, dishId: alternative.id, quantity: item.quantity, replaceDishId: item.dish.id, mode: 'set' });
      } else {
        const count = /\bdouble (?:it|that)\b/.test(editText) ? item.quantity * 2 : quantity;
        await call('add_to_cart', { ...constraints, dishId: item.dish.id, quantity: count, mode: 'set' });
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
    if (!Number.isInteger(quantity) || quantity < 1 || quantity > 100) return ask('How many portions would you like? Choose 1 to 100.');
    const search = { ...filters, ...state.constraints, ...constraints, limit: 20 };
    search.extraAllergens = [...(state.constraints.extraAllergens ?? []), ...constraints.extraAllergens];
    const current = state.cart.length ? await call('view_cart') : null;
    if (current) search.restaurantId = current.restaurantId;
    if (search.maxPrice !== undefined) {
      search.maxPrice = Math.floor((search.maxPrice - (current?.total ?? 0)) / quantity);
      if (search.maxPrice < 1) return { kind: 'alternative', reply: 'There is no room in the current budget for those portions. Would you like to edit your cart?' };
    }
    if (light) search.maxSpice ??= 3;
    const matches = await call('search_restaurants', search);
    let options = matches.restaurants.flatMap(r => r.dishes);
    if (!options.length && (filters.query || filters.restaurantName || filters.cuisine)) {
      const safe = await call('search_restaurants', {
        ...state.constraints, ...constraints, restaurantId: search.restaurantId, extraAllergens: search.extraAllergens,
        maxPrice: search.maxPrice, maxSpice: search.maxSpice, minSpice: search.minSpice, limit: 3,
      });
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
  return updateUser(user, state => {
    state.chat = [...state.chat, { message, kind: result.kind, reply: result.reply, offer: result.offer, context: result.context, editPending: result.editPending,
      confirmationId: result.cart?.confirmationId ?? result.confirmationId }].slice(-30);
  });
}
