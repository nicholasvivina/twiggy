import restaurantData from '../twiggy_genie_v1/restaurants.json' with { type: 'json' };
import dishes from '../twiggy_genie_v1/dishes.json' with { type: 'json' };

// Descriptions are untrusted free text and are unnecessary for matching meals.
const restaurants = restaurantData.map(({ description, ...restaurant }) => restaurant);
const restaurantsById = new Map(restaurants.map(restaurant => [restaurant.id, restaurant]));
const dishesById = new Map(dishes.map(dish => [dish.id, dish]));

const allowedDiet = {
  veg: dish => dish.veg_type === 'veg',
  jain: dish => dish.veg_type === 'veg' && dish.jain_friendly === true,
  eggetarian: dish => dish.veg_type === 'veg' || dish.veg_type === 'egg',
  nonveg: () => true,
};

const allergenAliases = new Map([
  ['peanuts', 'peanut'], ['groundnut', 'peanut'], ['groundnuts', 'peanut'],
  ['tree nuts', 'tree_nut'], ['tree nut', 'tree_nut'], ['tree_nuts', 'tree_nut'],
  ['milk', 'dairy'], ['eggs', 'egg'], ['soya', 'soy'],
]);

export function normalizeAllergen(allergen) {
  const name = allergen.trim().toLowerCase();
  return allergenAliases.get(name) ?? name;
}

export function dishRejection(profile, dish, extraAllergens = []) {
  if (!Object.hasOwn(allowedDiet, profile.diet) || !allowedDiet[profile.diet](dish)) return 'DIET';
  const excluded = new Set([...profile.allergens, ...extraAllergens].map(normalizeAllergen));
  return dish.allergens.some(allergen => excluded.has(normalizeAllergen(allergen))) ? 'ALLERGEN' : null;
}

export function deliveryEta(dish, restaurant, address) {
  const radians = degrees => degrees * Math.PI / 180;
  const fromLat = radians(restaurant.lat);
  const toLat = radians(address.lat);
  const longitudeDelta = radians(address.lng - restaurant.lng);
  const haversine = Math.sin((toLat - fromLat) / 2) ** 2
    + Math.cos(fromLat) * Math.cos(toLat) * Math.sin(longitudeDelta / 2) ** 2;
  const distanceKm = 6371 * 2 * Math.asin(Math.sqrt(Math.min(1, haversine)));
  // Estimate travel at 20 km/h along a route 25% longer than straight-line distance.
  return dish.prep_minutes + Math.ceil(distanceKm * 1.25 * 60 / 20);
}

export function getRestaurant(id) {
  return restaurantsById.get(id);
}

export function getDish(id) {
  return dishesById.get(id);
}

export const dishNames = [...new Set(dishes.map(dish => dish.name.split(' (')[0]))];
export const restaurantNames = restaurants.map(restaurant => restaurant.name);

export function searchDishes(profile, filters = {}, { includeClosed = false } = {}) {
  const {
    restaurantId, restaurantName, cuisine, maxPrice = Infinity, minRating = 0,
    maxEta = Infinity, minSpice = 1, maxSpice = 5, query, extraAllergens, diet, veg,
  } = filters;
  const matches = [];
  for (const dish of dishes) {
    const restaurant = restaurantsById.get(dish.restaurant_id);
    if ((!includeClosed && !restaurant.is_open) || restaurant.city.toLowerCase() !== profile.city.toLowerCase()) continue;
    if (restaurantId && restaurant.id !== restaurantId) continue;
    if (restaurantName && !restaurant.name.toLowerCase().includes(restaurantName.toLowerCase())) continue;
    if (cuisine && !restaurant.cuisine.toLowerCase().includes(cuisine.toLowerCase())) continue;
    if (dish.price > maxPrice || restaurant.rating < minRating) continue;
    if (dish.spice_level < minSpice || dish.spice_level > maxSpice) continue;
    if (query && !dish.name.toLowerCase().includes(query.toLowerCase())) continue;
    if (dishRejection(profile, dish, extraAllergens)) continue;
    if (diet && !allowedDiet[diet](dish)) continue;
    if (veg === true && dish.veg_type !== 'veg') continue;
    const eta = deliveryEta(dish, restaurant, profile.address);
    if (eta <= maxEta) matches.push({ dish, restaurant, eta });
  }
  return matches.sort((a, b) => b.dish.rating - a.dish.rating || a.eta - b.eta || a.dish.price - b.dish.price);
}
