import { dishNames, getDish, normalizeAllergen, restaurantNames } from './catalogue.mjs';
import { chooseCatalogueDish, llmConfigured, parseWithLlm } from './llm.mjs';
import { genieClient } from './mcp.mjs';
import { readUser, updateUser, RequestError } from './store.mjs';

const money = amount => '₹' + amount.toLocaleString('en-IN');
const quantities = {
  one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, ten: 10,
  ek: 1, do: 2, teen: 3, char: 4, chaar: 4, paanch: 5, chhe: 6, che: 6,
};
const cuisines = ['south indian', 'north indian', 'chinese', 'street food', 'healthy', 'seafood'];
const orderedNames = names => [...names].sort((a, b) => b.length - a.length);
const menuNames = orderedNames(dishNames);
const venues = orderedNames(restaurantNames);
const checkoutApproval = /^(?:yes(?:[ ,]+(?:please|place (?:the |my )?order|confirm|go ahead))?|ok(?:ay)?(?:[ ,]+please)?|yeah|yep|sure|confirm|place (?:the |my )?order|go ahead|haan(?:\s+(?:ji|please))?|han|ha|theek hai|thik hai|kar do|haan kar do|order kar do)[.! ]*$/i;
const reviewSubstitute = /^review substitute[.! ]*$/i;

// Category map: keyword → preferred substitute dishes when the exact item isn't available.
const categoryMap = {
  biryani: ['biryani', 'pulao', 'rice'],
  rice: ['rice', 'pulao', 'biryani'],
  dosa: ['dosa', 'uttapam'],
  idli: ['idli', 'medu vada'],
  upma: ['upma'],
  'fried rice': ['fried rice', 'noodles', 'manchurian'],
  noodles: ['noodles', 'fried rice', 'manchurian'],
  manchurian: ['manchurian', 'noodles'],
  paneer: ['paneer', 'butter masala', 'kadai paneer'],
  chicken: ['chicken', 'butter chicken', 'chettinad chicken'],
  mutton: ['mutton', 'biryani', 'rogan josh'],
  prawn: ['prawn', 'fish', 'seafood'],
  fish: ['fish', 'prawn', 'seafood'],
  egg: ['egg', 'omelette'],
  thali: ['thali'],
  chaat: ['pani puri', 'bhel puri', 'dabeli', 'sprouts chaat', 'pav bhaji', 'vada pav'],
  street: ['pani puri', 'bhel puri', 'dabeli', 'sprouts chaat', 'pav bhaji', 'vada pav'],
  dessert: ['rasmalai', 'gulab jamun', 'fruit custard', 'chocolate brownie', 'peanut chikki'],
  sweet: ['rasmalai', 'gulab jamun', 'fruit custard', 'chocolate brownie', 'peanut chikki'],
  salad: ['paneer tikka salad', 'quinoa salad'],
  healthy: ['millet khichdi', 'quinoa salad', 'sprouts chaat'],
  'south indian': ['dosa', 'idli', 'uttapam', 'medu vada', 'rasmalai'],
  'north indian': ['paneer butter masala', 'kadai paneer', 'butter chicken', 'aloo paratha', 'dal makhani', 'rogan josh'],
  chinese: ['noodles', 'fried rice', 'manchurian', 'schezwan fried rice'],
  'street food': ['pani puri', 'bhel puri', 'dabeli', 'sprouts chaat', 'pav bhaji', 'vada pav'],
};
const dishKeywords = Object.keys(categoryMap).sort((a, b) => b.length - a.length);
const hasPhrase = (text, phrase) => ` ${text.replace(/[^a-z0-9]+/g, ' ')} `.includes(` ${phrase.replace(/[^a-z0-9]+/g, ' ')} `);

// Simple Levenshtein distance for typo tolerance on short inputs.
function editDistance(a, b) {
  const m = a.length, n = b.length;
  const dp = Array.from({ length: m + 1 }, (_, i) => [i]);
  for (let j = 1; j <= n; j++) dp[0][j] = j;
  for (let i = 1; i <= m; i++) {
    for (let j = 1; j <= n; j++) {
      dp[i][j] = a[i - 1] === b[j - 1]
        ? dp[i - 1][j - 1]
        : 1 + Math.min(dp[i - 1][j], dp[i][j - 1], dp[i - 1][j - 1]);
    }
  }
  return dp[m][n];
}

export function parseRequest(message) {
  const text = message.toLowerCase()
    .replace(/\b(?:biryani|biriyani)s?\b/g, 'biryani')
    .replace(/\bpizas?\b/g, 'pizza')
    .replace(/prawns/g, 'prawn');

  const number = text.match(/(?:make (?:it|that)|change (?:it|that) to|for|order|add|get me)\s+(one|two|three|four|five|six|ten|ek|do|teen|char|chaar|paanch|chhe|che|\d{1,3})\b/)?.[1];
  const portionEdit = text.match(/\b(one|two|three|four|five|six|ten|\d{1,3})\s+(?:portions?|servings?)\s+of\s+(?:it|that)\b/);
  const count = number ?? portionEdit?.[1];
  const chart = { peanut: 'peanuts?|groundnuts?', tree_nut: 'tree[ _-]nuts?', dairy: 'dairy|milk',
    egg: 'eggs?', gluten: 'gluten', soy: 'soy|soya', shellfish: 'shellfish' };
  const allergens = Object.values(chart).join('|');
  const exclusion = new RegExp(
    `\\b(?:no|without|avoid|allergic to|bina)\\s+(?:any\\s+)?((?:${allergens})\\b(?:(?:\\s*,\\s*(?:and\\s+)?|\\s+and\\s+|\\s+or\\s+)(?:${allergens})\\b)*)`, 'g',
  );
  const lists = [...text.matchAll(exclusion)].map(match => match[1]);
  const dishText = text.replace(exclusion, ' ').replace(new RegExp(
    `\\b(?:${allergens})(?:[ -]free|\\s+(?:nahi|nahin|mat))\\b`, 'g',
  ), ' ').trim();
  const extraAllergens = Object.entries(chart).filter(([, pattern]) => lists.some(list => new RegExp(`\\b(?:${pattern})\\b`).test(list))
    || new RegExp(`\\b(?:${pattern})[ -]free\\b`).test(text)
    || new RegExp(`\\b(?:${pattern})\\s+(?:nahi|nahin|mat)\\b`).test(text)).map(([allergen]) => allergen);
  const priceMatches = [...text.matchAll(/\b(?:under|below|within|less than|no more than|at most|up to|max(?:imum)?(?: budget)?(?: of)?|budget(?: is| of)?)\s*(?:₹|rs\.?|inr)?\s*(\d[\d,]*)/g)];
  const price = priceMatches.find(match => !/^\s*(?:[- ]?minutes?|mins?|hours?|hrs?)\b/.test(text.slice(match.index + match[0].length)))?.[1]
    ?? text.match(/(?:₹|\brs\.?|\binr)\s*(\d[\d,]*)\s+(?:to spend|budget)\b|\b(\d[\d,]*)\s+(?:rupees|bucks)\s+(?:to spend|budget)\b/)?.slice(1).find(Boolean)
    ?? text.match(/\b(?:₹|rs\.?|inr)?\s*(\d[\d,]*)\s*(?:rupees?|rupaye?)?\s*(?:se kam|ke andar)\b/)?.[1];
  const eta = text.match(/\b(?:in|within|under|at most|less than|no more than)\s*(\d+)\s*(?:minutes?|mins?)\b/)?.[1]
    ?? text.match(/\b(\d+)\s*(?:minutes?|mins?)\s*(?:mein|me|me)\b/)?.[1]
    ?? (/\b(?:half an hour|half-hour|aadha ghanta)\b/.test(text) ? '30' : undefined);
  const diet = /\bjain\b/.test(text) ? 'jain' : /\beggetarian\b/.test(text) ? 'eggetarian'
    : /\bnon[- ]?(?:veg|vegetarian)\b/.test(text) ? undefined
    : /\b(?:veg|veggie|vegetarian|shakahari)\b/.test(text) ? 'veg' : undefined;
  const cuisine = cuisines.find(cuisine => text.includes(cuisine)) ?? (/\bdesserts?\b/.test(text) ? 'Desserts' : undefined);

  // Exact dish-name match from catalogue.
  let query = menuNames.find(name => hasPhrase(dishText, name.toLowerCase()))
    ?? ['chicken biryani', 'prawn curry', 'paneer biryani', 'egg fried rice', 'pizza']
      .find(name => hasPhrase(dishText, name));

  // Typo tolerance: if input is short and no exact match, find closest dish name.
  if (!query && dishText.length >= 4 && dishText.length <= 25) {
    let best, bestDist = 3;
    for (const name of dishNames) {
      const dist = editDistance(dishText, name.toLowerCase());
      if (dist < bestDist) { best = name; bestDist = dist; }
      else if (dist === bestDist) best = undefined;
    }
    if (best) query = best;
  }

  if (!query && !cuisine) query = dishKeywords.find(keyword => hasPhrase(dishText, keyword));

  const restaurantName = venues.find(name => text.includes(name.toLowerCase())) ?? text.match(/\bfrom ([a-z][a-z ]+ \d+)\b/)?.[1];
  const maxSpice = /less spicy|mild|not spicy|low spice|less hot|milder|kam spicy|kam teekha/.test(text) ? 2 : undefined;
  const minSpice = !maxSpice && /\bspicy\b|\bteekha\b|\btikha\b|\bfiery\b|\bhot\b/.test(text) ? 4 : undefined;
  return {
    text, quantity: quantities[count] ?? (count ? Number(count) : 1), quantitySpecified: Boolean(count),
    portionEdit: Boolean(portionEdit),
    filters: { restaurantName, cuisine, query, maxSpice, minSpice },
    constraints: Object.fromEntries(Object.entries({ maxPrice: price ? Number(price.replaceAll(',', '')) : undefined,
      maxEta: eta ? Number(eta) : undefined, diet, extraAllergens }).filter(([, value]) => value !== undefined)),
    light: /\blight\b|\bhalka\b/.test(text),
  };
}

export function hasSpecificRequest(parsed) {
  return Object.values(parsed.filters).some(value => value !== undefined)
    || Boolean(parsed.constraints.diet) || (parsed.constraints.extraAllergens ?? []).length > 0
    || parsed.constraints.maxEta !== undefined || parsed.constraints.maxPrice !== undefined || parsed.light;
}

export function mergeLlmIntent(base, llm) {
  const filters = { ...base.filters };
  for (const [key, value] of Object.entries(llm.filters ?? {})) {
    if (value !== undefined && filters[key] === undefined) filters[key] = value;
  }
  const constraints = { ...base.constraints };
  for (const [key, value] of Object.entries(llm.constraints ?? {})) {
    if (value === undefined) continue;
    if (key === 'extraAllergens') {
      constraints.extraAllergens = [...new Set([...(base.constraints.extraAllergens ?? []), ...value].map(normalizeAllergen))];
    } else if (constraints[key] === undefined) constraints[key] = value;
  }
  return {
    ...base,
    quantity: base.quantitySpecified ? base.quantity : (llm.quantity ?? base.quantity),
    quantitySpecified: base.quantitySpecified || llm.quantity !== undefined,
    filters, constraints,
    light: base.light || Boolean(llm.light),
    action: llm.action,
    excludeTerms: llm.excludeTerms ?? base.excludeTerms ?? [],
    suggestions: llm.suggestions ?? base.suggestions ?? [],
  };
}

async function parseRequestSmart(message, { profile, context, base }) {
  const trimmed = message.trim();
  if (!llmConfigured() || checkoutApproval.test(trimmed) || reviewSubstitute.test(trimmed)
    || /^(?:₹|rs\.?\s*|inr\s*)?\d[\d,]*[.!]?$/i.test(trimmed)) return base;
  if (/\b(?:track|cancel|clear cart|start over|order next|order again|remove)\b/.test(message.toLowerCase())) return base;
  const llm = await parseWithLlm(message, { profile, context });
  if (!llm) return base;
  // A usual budget is a ranking preference. Require language indicating a cap
  // before converting an AI price interpretation into a checkout constraint.
  if (!/(?:₹|\brs\.?\s*\d|\binr\b|\b(?:budget|rupees?|rupaye?|bucks|spend|under|below|less than|at most|maximum|aas paas|ke andar|se kam)\b)/i.test(message)
    && llm.constraints) delete llm.constraints.maxPrice;
  return { ...mergeLlmIntent(base, llm), modelParsed: true };
}

function previewText(preview) {
  const items = preview.items.map(({ dish, quantity }) => `${quantity} × ${dish.name}`).join(', ');
  const budget = preview.total > preview.defaultBudget
    ? ` That is above your usual ${money(preview.defaultBudget)} budget.` : '';
  const allergens = [...new Set(preview.items.flatMap(({ dish }) => dish.allergens))];
  return `Your cart has ${items}. Total ${money(preview.total)}, estimated delivery ${preview.eta} min. Listed allergens: ${allergens.join(', ') || 'none listed'}.${budget} Say “yes” to confirm.`;
}

// Rank substitutes: prefer same category (biryani→biryani/rice), then same cuisine,
// then budget fit, rating, ETA, price. Falls back to category keywords when no
// word overlap exists (e.g. chicken biryani blocked by veg profile → paneer biryani).
function rankSubstitutes(restaurants, filters, quantity, budget, isExcluded, excludeIds) {
  const words = value => new Set((value ?? '').toLowerCase().match(/[a-z]+/g) ?? []);
  const query = filters.query?.toLowerCase() ?? '';
  const requested = words(query);
  const excludeIdSet = new Set(excludeIds);

  const related = dishKeywords.filter(keyword => hasPhrase(query, keyword)
    || keyword === filters.cuisine?.toLowerCase()
    || (keyword === 'dessert' && (filters.cuisine?.toLowerCase() === 'desserts'
      || categoryMap.dessert.some(name => hasPhrase(query, name)))))
    .flatMap(keyword => categoryMap[keyword]);

  const candidates = restaurants.flatMap(restaurant => restaurant.dishes.map(dish => {
    if (excludeIdSet.has(dish.id) || isExcluded(dish)) return null;
    const dishWords = words(dish.name);
    const overlap = [...requested].filter(word => dishWords.has(word)).length;
    const sameCuisine = Boolean(filters.cuisine && restaurant.cuisine.toLowerCase().includes(filters.cuisine.toLowerCase()));
    const sameRestaurant = Boolean(filters.restaurantName && restaurant.name.toLowerCase().includes(filters.restaurantName.toLowerCase()));
    const inCategory = related.some(name => hasPhrase(dish.name.toLowerCase(), name));
    const relevance = overlap * 4 + Number(sameCuisine) * 2 + Number(inCategory) * 3;
    return { dish, restaurant, relevance: relevance + Number(sameRestaurant && (!filters.query && !filters.cuisine || relevance > 0)),
      withinUsualBudget: Number(dish.price * quantity <= budget) };
  })).filter(Boolean);

  return candidates.filter(candidate => candidate.relevance > 0)
    .sort((a, b) => b.relevance - a.relevance || b.withinUsualBudget - a.withinUsualBudget
    || b.dish.rating - a.dish.rating || a.dish.eta - b.dish.eta || a.dish.price - b.dish.price);
}

export async function runGenie(user, message, emit) {
  const state = await readUser(user);
  const latest = state.chat.at(-1);
  const bareBudget = message.trim().match(/^(?:₹|rs\.?\s*|inr\s*)?(\d[\d,]*)(?:\s+rupees)?[.!]?$/i)?.[1];
  const budgetAnswer = bareBudget && (latest?.budgetPrompt || latest?.recoveryContext)
    ? `budget ${bareBudget}` : message;
  const first = parseRequest(budgetAnswer);
  const context = {
    previousRequest: latest?.message.slice(0, 400),
    previousReply: latest?.reply?.slice(0, 500),
    cart: state.cart.slice(0, 10).map(({ dishId, quantity }) => ({ dish: getDish(dishId)?.name, quantity })),
    preferences: latest?.recoveryContext ?? state.constraints,
  };
  const base = latest?.kind === 'question' && !checkoutApproval.test(message.trim())
    && !/\b(?:track|cancel|clear cart)\b/.test(first.text)
    ? parseRequest(`${latest.context ?? latest.message} ${budgetAnswer}`) : first;
  const clarified = await parseRequestSmart(budgetAnswer, { profile: state.profile, context, base });
  const previous = latest?.recoveryContext;
  const { text, quantity, quantitySpecified, filters, constraints, light, action, excludeTerms, modelParsed } = previous
    && !/\b(?:track|cancel|clear cart|start over)\b/.test(first.text) && !checkoutApproval.test(message.trim())
    ? {
        ...clarified,
        quantity: clarified.quantitySpecified ? clarified.quantity : previous.quantity,
        filters: { ...previous.filters, ...(clarified.filters.query ? { cuisine: undefined } : {}),
          ...(clarified.filters.cuisine ? { query: undefined } : {}),
          ...Object.fromEntries(Object.entries(clarified.filters).filter(([, value]) => value !== undefined)) },
        constraints: { ...previous.constraints, ...clarified.constraints,
          extraAllergens: [...new Set([...(previous.constraints?.extraAllergens ?? []), ...(clarified.constraints.extraAllergens ?? [])])] },
        light: clarified.light || previous.light,
        excludeTerms: [...new Set([...(previous.excludeTerms ?? []), ...(clarified.excludeTerms ?? [])])],
      } : clarified;
  for (const key of ['maxPrice', 'maxEta', 'diet']) {
    if (state.constraints[key] !== undefined && first.constraints[key] === undefined) {
      constraints[key] = state.constraints[key];
    }
  }
  const client = await genieClient(user);
  const isExcluded = dish => (excludeTerms ?? []).some(term => hasPhrase(dish.name.toLowerCase(), term.toLowerCase()));
  async function choose(dishes, portions) {
    if (!modelParsed || dishes.length < 2) return dishes[0];
    const shortlist = dishes.slice(0, 6).map(dish => ({
      dishId: dish.id, name: dish.name, total: dish.price * portions, eta: dish.eta, allergens: dish.allergens,
    }));
    const selected = await chooseCatalogueDish(message, shortlist);
    return dishes.find(dish => dish.id === selected.dishId);
  }
  const ask = (reply, opts = {}) => ({ kind: 'question', reply, context: latest?.kind === 'question'
    ? `${latest.context ?? latest.message} ${message}`.slice(-1600) : message,
    ...opts });
  async function call(name, args = {}, label) {
    const result = await client.callTool({ name, arguments: JSON.parse(JSON.stringify(args)) });
    emit({ type: 'tool', name, label, ok: !result.isError });
    if (result.isError) throw new RequestError(result.content[0].text, 409);
    return result.structuredContent;
  }
  async function preview() {
    const cart = await call('preview_order');
    return { kind: 'preview', reply: previewText(cart), cart };
  }
  async function acceptSubstitute() {
    await call('add_to_cart', latest.offer);
    return await preview();
  }
  try {
    if (/^(?:can (?:we|i) )?(?:order next|order again|start (?:a )?new order)[?!. ]*$/.test(first.text)) {
      return { ...ask('Yes. What would you like to order next?'), context: undefined, budgetPrompt: true };
    }
    if (reviewSubstitute.test(message.trim())) {
      if (latest?.offer) return await acceptSubstitute();
      return state.cart.length ? await preview() : ask('What would you like to order?');
    }
    if (checkoutApproval.test(message.trim())) {
      const confirmation = state.confirmation;
      if (!confirmation || latest?.confirmationId !== confirmation.confirmationId) {
        if (latest?.offer) return await acceptSubstitute();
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
    const modelSwap = state.cart.length > 0 && action === 'swap';
    const edit = modelSwap || (state.cart.length > 0 && (first.portionEdit || (action === 'edit_cart' && quantitySpecified)))
      || /\b(?:swap|switch|replace|make (?:it|that)|change (?:it|that) to|double (?:it|that)|remove|clear cart)\b/.test(editText)
      || (state.cart.length > 0 && /\b(?:less spicy|less hot|milder|kam spicy|kam teekha)\b/.test(editText));
    if (edit) {
      const current = await call('view_cart');
      const [source, target] = text.split(/\b(?:for|with)\b/, 2);
      const sourceQuery = modelSwap && current.items.length === 1 ? undefined : parseRequest(source).filters.query;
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
      if (modelSwap || /\b(?:swap|switch|replace|less spicy|less hot|milder|kam spicy|kam teekha)\b/.test(text)) {
        const query = target ? parseRequest(target).filters.query : modelSwap ? filters.query : undefined;
        const count = quantitySpecified ? quantity : item.quantity;
        if (!Number.isInteger(count) || count < 1 || count > 100) return ask('How many portions would you like? Choose 1 to 100.');
        const maxSpice = /less spicy|less hot|milder|kam spicy|kam teekha/.test(text) ? item.dish.spice_level - 1 : filters.maxSpice;
        if (maxSpice === 0) return ask('That dish is already at the lowest spice level. What would you like instead?');
        const priceCap = constraints.maxPrice ?? state.constraints.maxPrice;
        const restOfCart = current.total - item.dish.price * item.quantity;
        const maxPrice = priceCap === undefined ? undefined : Math.floor((priceCap - restOfCart) / count);
        if (maxPrice !== undefined && maxPrice < 1) {
          return { kind: 'alternative', reply: 'The other items use up the budget. Which item would you like to change first?' };
        }
        const candidates = await call('search_restaurants', {
          ...state.constraints, ...constraints, extraAllergens: [...(state.constraints.extraAllergens ?? []), ...constraints.extraAllergens],
          restaurantId: current.restaurantId, query, maxSpice, maxPrice, cuisine: filters.cuisine,
        });
        const alternative = await choose(candidates.restaurants.flatMap(r => r.dishes)
          .filter(dish => !current.items.some(item => item.dish.id === dish.id) && !isExcluded(dish)), count);
        if (!alternative) return ask('I couldn’t find a matching swap at this restaurant. What else would you like to try?');
        await call('add_to_cart', { ...constraints, dishId: alternative.id, quantity: count, replaceDishId: item.dish.id, mode: 'set' });
      } else {
        const count = /\bdouble (?:it|that)\b/.test(editText) ? item.quantity * 2 : quantity;
        await call('add_to_cart', { ...constraints, dishId: item.dish.id, quantity: count, mode: 'set' });
      }
      return await preview();
    }
    if (/\b(?:usual|last order|same again)\b/.test(text) && state.orders.length) {
      const previousOrder = state.orders.findLast(order => !order.cancelled);
      if (previousOrder && !state.cart.length && previousOrder.cart.items.length === 1) {
        const [{ dish, quantity: count }] = previousOrder.cart.items;
        await call('add_to_cart', { dishId: dish.id, quantity: count, ...constraints });
        return await preview();
      }
    }
    const specific = hasSpecificRequest({ filters, constraints, light });
    if (!specific) return { ...ask('What kind of food would you like, or what’s your budget?'), budgetPrompt: true };
    if (!Number.isInteger(quantity) || quantity < 1 || quantity > 100) return ask('How many portions would you like? Choose 1 to 100.');
    const search = { ...filters, ...state.constraints, ...constraints, limit: 20 };
    const recoveryContext = { quantity, filters, constraints, light, excludeTerms };
    const canChangeBudget = search.maxPrice !== undefined;
    search.extraAllergens = [...(state.constraints.extraAllergens ?? []), ...constraints.extraAllergens];
    const current = state.cart.length ? await call('view_cart') : null;
    if (current) search.restaurantId = current.restaurantId;
    if (search.maxPrice !== undefined) {
      search.maxPrice = Math.floor((search.maxPrice - (current?.total ?? 0)) / quantity);
      if (search.maxPrice < 1) return { kind: 'alternative', recoveryContext, canChangeBudget,
        reply: 'Those portions exceed the current budget. What total budget would you like to use?' };
    }
    if (light) search.maxSpice ??= 3;
    const matches = await call('search_restaurants', search);
    const options = matches.restaurants.flatMap(r => r.dishes).filter(dish => !isExcluded(dish));
    if (action === 'show_options' && options.length) {
      const names = [...new Set(options.map(dish => dish.name))].slice(0, 3);
      return ask(`Available options include ${names.join(', ')}. Which dish would you like?`, { recoveryContext });
    }
    if (!options.length && (filters.query || filters.restaurantName || filters.cuisine)) {
      const safe = await call('search_restaurants', {
        ...state.constraints, ...constraints, restaurantId: search.restaurantId, extraAllergens: search.extraAllergens,
        maxPrice: search.maxPrice, maxSpice: search.maxSpice, minSpice: search.minSpice, limit: 20,
      }, 'Check similar dishes');
      const ranked = rankSubstitutes(safe.restaurants, filters, quantity, state.profile.budget,
        isExcluded, state.cart.map(item => item.dishId));
      const diet = state.profile.diet;
      const profileBlocksMeat = diet !== 'nonveg' && /\b(?:chicken|mutton|prawn|fish)\b/i.test(filters.query ?? '');
      const subject = filters.query ?? filters.cuisine ?? `food from ${filters.restaurantName}`;
      const explanation = profileBlocksMeat
        ? `Your ${{ veg: 'vegetarian', jain: 'Jain', eggetarian: 'eggetarian' }[diet]} profile excludes ${subject}.`
        : `I couldn’t find ${subject} within your restrictions.`;
      if (!ranked.length) {
        return {
          kind: 'alternative', recoveryContext, canChangeBudget,
          reply: `${explanation} ${canChangeBudget ? 'What total budget would you like to use?' : 'What other dish would you like to try?'}`,
        };
      }
      const selected = await choose(ranked.filter(entry => entry.relevance === ranked[0].relevance
        && entry.withinUsualBudget === ranked[0].withinUsualBudget).map(entry => entry.dish), quantity);
      const alternative = ranked.find(entry => entry.dish.id === selected.id);
      const { dish, restaurant } = alternative;
      const allergens = dish.allergens?.length ? dish.allergens.join(', ') : 'none listed';
      const subtotal = money(dish.price * quantity);
      return {
        kind: 'alternative',
        offer: { ...constraints, dishId: dish.id, quantity },
        recoveryContext, canChangeBudget,
        reply: `${explanation} I can offer ${quantity} × ${dish.name} from ${restaurant.name} for ${subtotal}, estimated in ${dish.eta} min. Listed allergens: ${allergens}. Say “yes” to add it and review your cart.`,
      };
    }
    if (!options.length) return {
      kind: 'alternative', recoveryContext, canChangeBudget,
      reply: canChangeBudget ? 'I couldn’t find a dish within those limits. What total budget would you like to use?'
        : 'I couldn’t find a dish within those limits. Which preference can I adjust?',
    };
    const affordable = options.filter(dish => dish.price * quantity <= state.profile.budget);
    const chosen = await choose(affordable.length ? affordable : options, quantity);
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
    state.chat = [...state.chat, { message, kind: result.kind, reply: result.reply, offer: result.offer, context: result.context,
      editPending: result.editPending, recoveryContext: result.recoveryContext, budgetPrompt: result.budgetPrompt,
      canChangeBudget: result.canChangeBudget,
      confirmationId: result.cart?.confirmationId ?? result.confirmationId }].slice(-30);
  });
}
