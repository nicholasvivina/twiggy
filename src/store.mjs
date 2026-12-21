import { DatabaseSync } from 'node:sqlite';
import { randomUUID, randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';

const db = new DatabaseSync(process.env.DATABASE_PATH || 'twiggy.sqlite');
db.exec(`
  PRAGMA journal_mode = WAL;
  PRAGMA busy_timeout = 5000;
  CREATE TABLE IF NOT EXISTS users (
    id TEXT PRIMARY KEY, email TEXT UNIQUE, password TEXT, state TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS sessions (
    token TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id), expires INTEGER NOT NULL
  );
`);

const centers = {
  Bengaluru: [12.9716, 77.5946], Mumbai: [19.076, 72.8777], Delhi: [28.6139, 77.209],
  Hyderabad: [17.385, 78.4867], Chennai: [13.0827, 80.2707], Pune: [18.5204, 73.8567],
};
export const profileSchema = z.object({
  diet: z.enum(['veg', 'jain', 'eggetarian', 'nonveg']),
  allergens: z.array(z.string().trim().min(1).max(50)).max(30),
  city: z.string().trim().transform(city => Object.keys(centers).find(name => name.toLowerCase() === city.toLowerCase()) ?? city)
    .refine(city => Object.hasOwn(centers, city), 'Choose one of the six supported cities'),
  budget: z.number().int().positive().max(100000).default(500),
  address: z.object({ label: z.string().trim().min(1).max(200), lat: z.number().min(-90).max(90), lng: z.number().min(-180).max(180) }).optional(),
}).transform(profile => {
  const [lat, lng] = centers[profile.city];
  return { ...profile, address: profile.address ?? { label: profile.city + ' city center', lat, lng } };
});

export class RequestError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.status = status;
  }
}

function passwordHash(password, salt) {
  return scryptSync(password, salt, 64);
}

function session(id) {
  const token = randomBytes(32).toString('base64url');
  db.prepare('INSERT INTO sessions VALUES (?, ?, ?)').run(token, id, Date.now() + 7 * 86400000);
  return token;
}

export function createUser(profile, email = null, password = null) {
  const id = randomUUID();
  const salt = randomBytes(16).toString('hex');
  const credential = password ? salt + ':' + passwordHash(password, salt).toString('hex') : null;
  const state = { profile, cart: [], constraints: {}, orders: [], confirmation: null, chat: [] };
  try {
    db.prepare('INSERT INTO users VALUES (?, ?, ?, ?)').run(id, email, credential, JSON.stringify(state));
  } catch (error) {
    if (error.errcode === 2067) throw new RequestError('This email already has an account.', 409);
    throw error;
  }
  return session(id);
}

export function login(email, password) {
  const user = db.prepare('SELECT id, password FROM users WHERE email = ?').get(email);
  const [salt, hash] = user?.password?.split(':') ?? ['missing', '0'.repeat(128)];
  if (!timingSafeEqual(passwordHash(password, salt), Buffer.from(hash, 'hex')) || !user) {
    throw new RequestError('Email or password is incorrect.', 401);
  }
  return session(user.id);
}

export function authenticate(header = '') {
  const token = /^Bearer ([A-Za-z0-9_-]+)$/i.exec(header)?.[1];
  const session = token && db.prepare('SELECT user_id FROM sessions WHERE token = ? AND expires > ?').get(token, Date.now());
  if (!session) throw new RequestError('A valid bearer token is required.', 401);
  return session.user_id;
}

export function readUser(id) {
  return JSON.parse(db.prepare('SELECT state FROM users WHERE id = ?').get(id).state);
}

export function updateUser(id, change) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const state = readUser(id);
    const result = change(state);
    db.prepare('UPDATE users SET state = ? WHERE id = ?').run(JSON.stringify(state), id);
    db.exec('COMMIT');
    return result;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}
