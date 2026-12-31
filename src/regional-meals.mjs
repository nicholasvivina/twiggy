// Meal ideas for interpreting requests. Only catalogue search can establish availability.
export const stateMeals = {
  'Andhra Pradesh': ['Pesarattu', 'Pulihora', 'Gongura Rice'],
  'Arunachal Pradesh': ['Thukpa', 'Bamboo Shoot Rice', 'Momos'],
  Assam: ['Khar', 'Masor Tenga', 'Pitha'],
  Bihar: ['Litti Chokha', 'Sattu Paratha', 'Chana Ghugni'],
  Chhattisgarh: ['Chila', 'Fara', 'Bafauri'],
  Goa: ['Goan Fish Curry', 'Xacuti', 'Poi'],
  Gujarat: ['Undhiyu', 'Kadhi Khichdi', 'Dhokla'],
  Haryana: ['Bajra Khichdi', 'Bajra Roti', 'Kadhi'],
  'Himachal Pradesh': ['Madra', 'Siddu', 'Rajma Chawal'],
  Jharkhand: ['Dhuska', 'Litti Chokha', 'Rugra Curry'],
  Karnataka: ['Bisi Bele Bath', 'Masala Dosa', 'Idli Sambar'],
  Kerala: ['Appam', 'Puttu', 'Idiyappam'],
  'Madhya Pradesh': ['Poha', 'Dal Bafla', 'Bhutte Ka Kees'],
  Maharashtra: ['Misal Pav', 'Pav Bhaji', 'Vada Pav'],
  Manipur: ['Kangshoi', 'Eromba', 'Singju'],
  Meghalaya: ['Jadoh', 'Pukhlein', 'Tungrymbai'],
  Mizoram: ['Bai', 'Sawhchiar', 'Bamboo Shoot Rice'],
  Nagaland: ['Galho', 'Bamboo Shoot Curry', 'Smoked Pork'],
  Odisha: ['Dalma', 'Pakhala', 'Santula'],
  Punjab: ['Chole Bhature', 'Dal Makhani', 'Sarson Ka Saag'],
  Rajasthan: ['Dal Baati Churma', 'Gatte Ki Sabzi', 'Ker Sangri'],
  Sikkim: ['Momos', 'Thukpa', 'Gundruk Soup'],
  'Tamil Nadu': ['Pongal', 'Idli Sambar', 'Curd Rice'],
  Telangana: ['Hyderabadi Biryani', 'Bagara Rice', 'Mirchi Ka Salan'],
  Tripura: ['Gudok', 'Mosdeng', 'Wahan Mosdeng'],
  Uttarakhand: ['Aloo Gutke', 'Bhatt Ki Churkani', 'Mandua Roti'],
  'Uttar Pradesh': ['Tehri', 'Aloo Puri', 'Kachori Sabzi'],
  'West Bengal': ['Luchi Alur Dom', 'Shukto', 'Macher Jhol'],
};

const aliases = {
  Andhra: 'Andhra Pradesh', Assamese: 'Assam', Bihari: 'Bihar', Goan: 'Goa',
  Gujarati: 'Gujarat', Haryanvi: 'Haryana', Himachali: 'Himachal Pradesh',
  Kannadiga: 'Karnataka', Malayali: 'Kerala', Maharashtrian: 'Maharashtra',
  Manipuri: 'Manipur', Mizo: 'Mizoram', Naga: 'Nagaland', Odia: 'Odisha',
  Orissa: 'Odisha', Oriya: 'Odisha', Punjabi: 'Punjab', Rajasthani: 'Rajasthan',
  Sikkimese: 'Sikkim', Tamil: 'Tamil Nadu', Bengal: 'West Bengal', Bengali: 'West Bengal',
};

const regionNames = Object.entries({
  ...Object.fromEntries(Object.keys(stateMeals).map(state => [state, state])),
  ...aliases,
}).sort(([a], [b]) => b.length - a.length);

export function mealRegion(text) {
  if (!/\b(?:food|meals?|thali|cuisine|breakfast|lunch|dinner|dishes|khana)\b/i.test(text)) return undefined;
  const words = text.replaceAll('-', ' ');
  return regionNames.find(([label]) => new RegExp(`\\b${label.replaceAll(' ', '\\s+')}\\b`, 'i').test(words))?.[1];
}
