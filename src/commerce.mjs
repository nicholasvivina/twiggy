import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { searchDishes, getDish, getRestaurant, dishRejection, deliveryEta } from './catalogue.mjs';
import { readUser, updateUser, RequestError } from './store.mjs';

const id = z.string().trim().min(1).max(100);
const constraints = {
  maxPrice: z.number().positive().optional(),
  maxEta: z.number().positive().optional(),
  diet: z.enum(['veg', 'jain', 'eggetarian']).optional(),
  extraAllergens: z.array(z.string().trim().min(1).max(50)).max(30).optional(),
};
const dishSchema = z.object({
  id, name: z.string(), restaurant_id: id, veg_type: z.string(), jain_friendly: z.boolean(),
  spice_level: z.number(), allergens: z.array(z.string()), price: z.number(),
  prep_minutes: z.number(), rating: z.number(), eta: z.number(),
});
const cartSchema = z.object({
  items: z.array(z.object({ dish: dishSchema, quantity: z.number().int() })),
  total: z.number(), eta: z.number(), restaurantId: id.nullable(), defaultBudget: z.number(),
});
const orderSchema = z.object({
  orderId: id, cart: cartSchema, placedAt: z.number(), status: z.string(),
});
const statusSteps = ['PLACED', 'ACCEPTED', 'PREPARING', 'OUT_FOR_DELIVERY', 'DELIVERED'];

function status(order) {
  return {
    orderId: order.orderId, cart: order.cart, placedAt: order.placedAt,
    status: order.cancelled ? 'CANCELLED' : statusSteps[Math.min(4, Math.floor((Date.now() - order.placedAt) / 12000))],
  };
}

function cart(state, validate = false) {
  const items = state.cart.map(({ dishId, quantity }) => {
    const dish = getDish(dishId);
    const restaurant = getRestaurant(dish.restaurant_id);
    const eta = deliveryEta(dish, restaurant, state.profile.address);
    if (validate) {
      if (!restaurant.is_open) throw new RequestError('This restaurant is closed.', 409, 'CLOSED_RESTAURANT');
      if (restaurant.city !== state.profile.city) throw new RequestError('This restaurant is outside your delivery city.', 409, 'CITY_MISMATCH');
      const rejection = dishRejection(state.profile, dish, state.constraints.extraAllergens);
      if (rejection === 'DIET') throw new RequestError(`${dish.name} conflicts with your diet.`, 409, 'DIET_CONFLICT');
      if (rejection === 'ALLERGEN') throw new RequestError(`${dish.name} conflicts with an allergen restriction.`, 409, 'ALLERGEN_CONFLICT');
      if (state.constraints.diet && dishRejection({ diet: state.constraints.diet, allergens: [] }, dish)) {
        throw new RequestError(`${dish.name} conflicts with the diet requested for this cart.`, 409, 'DIET_CONFLICT');
      }
      if (eta > state.constraints.maxEta) throw new RequestError(`${dish.name} exceeds your delivery time limit.`, 409, 'ETA_EXCEEDED');
    }
    return { dish: { ...dish, eta }, quantity };
  });
  const total = items.reduce((sum, item) => sum + item.dish.price * item.quantity, 0);
  if (validate && total > state.constraints.maxPrice) throw new RequestError('The cart exceeds your stated budget.', 409, 'BUDGET_EXCEEDED');
  return {
    items, total, eta: Math.max(0, ...items.map(item => item.dish.eta)),
    restaurantId: items[0]?.dish.restaurant_id ?? null, defaultBudget: state.profile.budget,
  };
}

function matches(state, args, options) {
  return searchDishes(state.profile, {
    ...args, extraAllergens: [...(state.constraints.extraAllergens ?? []), ...(args.extraAllergens ?? [])],
  }, options).map(({ dish, restaurant, eta }) => ({ restaurant, dish: { ...dish, eta } }));
}

function findOrder(state, orderId) {
  const order = orderId ? state.orders.find(order => order.orderId === orderId) : state.orders.at(-1);
  if (!order) throw new RequestError('Order not found.', 404, 'ORDER_NOT_FOUND');
  return order;
}

export const commerceTools = {
  search_restaurants: {
    description: 'Find open restaurants with dishes that match the delivery city, profile, and optional filters. Prices are in INR and ETA in minutes.',
    input: z.object({
      ...constraints, cuisine: z.string().optional(), query: z.string().optional(),
      restaurantId: id.optional(), restaurantName: z.string().optional(),
      veg: z.boolean().optional(), vegOnly: z.boolean().optional(),
      distinctDishes: z.boolean().default(false),
      minRating: z.number().min(0).max(5).optional(), minSpice: z.number().min(1).max(5).optional(),
      maxSpice: z.number().min(1).max(5).optional(), limit: z.number().int().min(1).max(30).default(10),
    }),
    output: z.object({ restaurants: z.array(z.object({
      id, name: z.string(), city: z.string(), cuisine: z.string(), rating: z.number(), dishes: z.array(dishSchema),
    })) }),
    async run(user, { limit, veg, vegOnly, distinctDishes, ...filters }) {
      const groups = new Map();
      const displayedNames = new Set();
      const vegFilter = veg === true || vegOnly === true;
      for (const { restaurant, dish } of matches(await readUser(user), { ...filters, veg: vegFilter })) {
        const name = dish.name.toLowerCase().split(' (')[0];
        if (distinctDishes && displayedNames.has(name)) continue;
        if (!groups.has(restaurant.id) && groups.size < limit) groups.set(restaurant.id, { ...restaurant, dishes: [] });
        const group = groups.get(restaurant.id);
        if (group && group.dishes.length < 5) {
          group.dishes.push(dish);
          if (distinctDishes) displayedNames.add(name);
        }
      }
      return { restaurants: [...groups.values()] };
    },
  },
  get_menu: {
    description: 'Get dishes compatible with the current profile from a restaurant. Closed restaurants still show their menu with isOpen false, but cannot take orders.',
    input: z.object({ restaurantId: id, ...constraints, veg: z.boolean().optional(), vegOnly: z.boolean().optional() }),
    output: z.object({ restaurantId: id, name: z.string(), isOpen: z.boolean(), dishes: z.array(dishSchema) }),
    async run(user, { restaurantId, veg, vegOnly, ...filters }) {
      const restaurant = getRestaurant(restaurantId);
      if (!restaurant) throw new RequestError('Restaurant not found.', 404, 'RESTAURANT_NOT_FOUND');
      const vegFilter = veg === true || vegOnly === true;
      return { restaurantId, name: restaurant.name, isOpen: restaurant.is_open,
        dishes: matches(await readUser(user), { ...filters, restaurantId, veg: vegFilter },
          { includeClosed: true }).map(({ dish }) => dish) };
    },
  },
  add_to_cart: {
    description: 'Add a dish or set its quantity. Zero removes it. replaceDishId atomically swaps an existing dish. Pass explicit user budget, ETA and allergens as constraints.',
    input: z.object({ dishId: id, quantity: z.number().int().min(0).max(100).default(1),
      mode: z.enum(['add', 'set']).default('add'), replaceDishId: id.optional(), ...constraints }),
    output: cartSchema,
    run(user, { dishId, quantity, mode, replaceDishId, ...filters }) {
      if (!getDish(dishId)) throw new RequestError('Dish not found.', 404, 'DISH_NOT_FOUND');
      return updateUser(user, state => {
        if (replaceDishId && !state.cart.some(item => item.dishId === replaceDishId)) {
          throw new RequestError('The dish to swap is no longer in your cart.', 409, 'SWAP_TARGET_MISSING');
        }
        if (replaceDishId) state.cart = state.cart.filter(item => item.dishId !== replaceDishId);
        const existing = state.cart.find(item => item.dishId === dishId);
        const count = mode === 'add' && quantity ? quantity + (existing?.quantity ?? 0) : quantity;
        if (count > 100) throw new RequestError('Choose at most 100 portions of a dish.', 409, 'QUANTITY_LIMIT');
        state.cart = state.cart.filter(item => item.dishId !== dishId);
        if (count) state.cart.push({ dishId, quantity: count });
        if (new Set(state.cart.map(item => getDish(item.dishId).restaurant_id)).size > 1) {
          throw new RequestError('One order can contain dishes from one restaurant.', 409, 'SINGLE_RESTAURANT_CART');
        }
        const previous = state.constraints;
        state.constraints = state.cart.length ? {
          ...previous, ...filters,
          extraAllergens: [...new Set([...(previous.extraAllergens ?? []), ...(filters.extraAllergens ?? [])])],
        } : {};
        state.confirmation = null;
        return cart(state, count > 0);
      });
    },
  },
  view_cart: {
    description: 'Read the current cart for this account.',
    input: z.object({}), output: cartSchema,
    run: async user => cart(await readUser(user)),
  },
  preview_order: {
    description: 'Generate an expiring checkout preview. Show its total and wait for explicit user approval. Above INR 2000 ask again and pass highValueConfirmed only after a second approval.',
    input: z.object({}),
    output: cartSchema.extend({ confirmationId: id, expiresAt: z.number(), requiresSecondConfirmation: z.boolean() }),
    run(user) {
      return updateUser(user, state => {
        const preview = cart(state, true);
        if (!preview.items.length) throw new RequestError('Add a dish before previewing checkout.', 409, 'EMPTY_CART');
        const confirmation = { confirmationId: randomUUID(), expiresAt: Date.now() + 5 * 60000,
          requiresSecondConfirmation: preview.total > 2000 };
        state.confirmation = confirmation;
        return { ...preview, ...confirmation };
      });
    },
  },
  place_order: {
    description: 'Place an order after the user has approved the preview. Requires the current confirmation ID and an additional approval above INR 2000.',
    input: z.object({ confirmationId: id, highValueConfirmed: z.boolean().optional() }),
    output: orderSchema,
    async run(user, { confirmationId, highValueConfirmed }) {
      const result = await updateUser(user, state => {
        const confirmation = state.confirmation;
        if (!confirmation || confirmation.confirmationId !== confirmationId) {
          throw new RequestError('Preview the current cart and use its confirmation ID.', 409, 'INVALID_CONFIRMATION');
        }
        if (confirmation.expiresAt <= Date.now()) {
          throw new RequestError('Preview has expired. Generate a new confirmation before placing.', 409, 'EXPIRED_PREVIEW');
        }
        const preview = cart(state, true);
        if (preview.total > 2000 && (!confirmation.firstApproval || highValueConfirmed !== true)) {
          confirmation.firstApproval = true;
          return null;
        }
        const order = { orderId: randomUUID(), cart: preview, placedAt: Date.now(), cancelled: false };
        state.orders.push(order);
        state.cart = [];
        state.constraints = {};
        state.confirmation = null;
        return status(order);
      });
      if (!result) throw new RequestError('This order is above ₹2,000. Ask for a second approval before placing it.', 409, 'HIGH_VALUE_CONFIRMATION_REQUIRED');
      return result;
    },
  },
  track_order: {
    description: 'Get a user-owned order status. Omit orderId to track the latest order.',
    input: z.object({ orderId: id.optional() }),
    output: orderSchema,
    run: async (user, { orderId }) => status(findOrder(await readUser(user), orderId)),
  },
  cancel_order: {
    description: 'Cancel a user-owned order before it goes out for delivery.',
    input: z.object({ orderId: id.optional() }),
    output: orderSchema,
    run(user, { orderId }) {
      return updateUser(user, state => {
        const order = findOrder(state, orderId);
        if (['OUT_FOR_DELIVERY', 'DELIVERED'].includes(status(order).status)) {
          throw new RequestError('This order has already gone out for delivery.', 409, 'ORDER_NOT_CANCELABLE');
        }
        order.cancelled = true;
        return status(order);
      });
    },
  },
};

export async function callCommerce(user, toolName, input) {
  if (!Object.hasOwn(commerceTools, toolName)) throw new RequestError('Tool not found.', 404);
  const tool = commerceTools[toolName];
  return tool.output.parse(await tool.run(user, tool.input.parse(input)));
}
