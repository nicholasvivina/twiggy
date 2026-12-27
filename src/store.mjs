import { DatabaseSync } from 'node:sqlite';
import { randomUUID, randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import pg from 'pg';

const schema = `
  CREATE TABLE IF NOT EXISTS users (
    id TEXT PRIMARY KEY, email TEXT UNIQUE, password TEXT, state TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS sessions (
    token TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id), expires BIGINT NOT NULL
  );
`;
const usePostgres = Boolean(process.env.DATABASE_URL) && process.env.DATABASE_PATH !== ':memory:';
if (process.env.VERCEL && !usePostgres) throw new Error('Set DATABASE_URL for this deployment.');
const pool = usePostgres ? new pg.Pool({
  connectionString: process.env.DATABASE_URL, max: 5, connectionTimeoutMillis: 10000,
  allowExitOnIdle: true,
}) : null;
pool?.on('error', () => console.error('An idle PostgreSQL connection was closed.'));
const db = pool ? null : new DatabaseSync(process.env.DATABASE_PATH || 'twiggy.sqlite');
db?.exec('PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;');
db?.exec(schema);
let initialization;

async function initializePostgres() {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock($1)', [613064829]);
    await client.query(schema);
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

export function initializeStore() {
  if (!pool) return Promise.resolve();
  initialization ??= initializePostgres().catch(error => {
    initialization = undefined;
    throw error;
  });
  return initialization;
}

function querySqlite(sql, values) {
  const statement = db.prepare(sql.replace(/\$\d+/g, '?'));
  return /^SELECT\b/i.test(sql) ? statement.get(...values) : statement.run(...values);
}

async function query(sql, ...values) {
  await initializeStore();
  if (!pool) return querySqlite(sql, values);
  return (await pool.query(sql, values)).rows[0];
}

const centers = {
  Bengaluru: [12.9716, 77.5946], Mumbai: [19.076, 72.8777], Delhi: [28.6139, 77.209],
  Hyderabad: [17.385, 78.4867], Chennai: [13.0827, 80.2707], Pune: [18.5204, 73.8567],
};
export const profileSchema = z.object({
  diet: z.enum(['veg', 'jain', 'eggetarian', 'nonveg']),
  allergens: z.array(z.string().trim().min(1).max(50)).max(30).default([]),
  city: z.string().trim().transform(city => Object.keys(centers).find(name => name.toLowerCase() === city.toLowerCase()) ?? city)
    .refine(city => Object.hasOwn(centers, city), 'Choose one of the six supported cities'),
  budget: z.number().int().positive().max(100000).default(500),
  address: z.object({ label: z.string().trim().min(1).max(200), lat: z.number().min(-90).max(90), lng: z.number().min(-180).max(180) }).optional(),
}).transform(profile => {
  const [lat, lng] = centers[profile.city];
  return { ...profile, address: profile.address ?? { label: profile.city + ' city center', lat, lng } };
});

export class RequestError extends Error {
  constructor(message, status = 400, code = 'REQUEST_ERROR') {
    super(message);
    this.status = status;
    this.code = code;
  }
}

function passwordHash(password, salt) {
  return scryptSync(password, salt, 64);
}

async function session(id) {
  const token = randomBytes(32).toString('base64url');
  await query('INSERT INTO sessions VALUES ($1, $2, $3)', token, id, Date.now() + 7 * 86400000);
  return token;
}

export async function createUser(profile, email = null, password = null) {
  const id = randomUUID();
  const salt = randomBytes(16).toString('hex');
  const credential = password ? salt + ':' + passwordHash(password, salt).toString('hex') : null;
  const state = { profile, cart: [], constraints: {}, orders: [], confirmation: null, chat: [] };
  try {
    await query('INSERT INTO users VALUES ($1, $2, $3, $4)', id, email, credential, JSON.stringify(state));
  } catch (error) {
    if (error.errcode === 2067 || error.code === '23505') throw new RequestError('This email already has an account.', 409);
    throw error;
  }
  return session(id);
}

export async function login(email, password) {
  const user = await query('SELECT id, password FROM users WHERE email = $1', email);
  const [salt, hash] = user?.password?.split(':') ?? ['missing', '0'.repeat(128)];
  if (!timingSafeEqual(passwordHash(password, salt), Buffer.from(hash, 'hex')) || !user) {
    throw new RequestError('Email or password is incorrect.', 401);
  }
  return session(user.id);
}

export async function authenticate(header = '') {
  const token = /^Bearer ([A-Za-z0-9_-]+)$/i.exec(header)?.[1];
  const session = token && await query('SELECT user_id FROM sessions WHERE token = $1 AND expires > $2', token, Date.now());
  if (!session) throw new RequestError('A valid bearer token is required.', 401);
  return session.user_id;
}

export async function readUser(id) {
  const row = await query('SELECT state FROM users WHERE id = $1', id);
  return JSON.parse(row.state);
}

export async function updateUser(id, change) {
  const select = 'SELECT state FROM users WHERE id = $1';
  const update = 'UPDATE users SET state = $1 WHERE id = $2';
  if (pool) {
    await initializeStore();
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const { rows: [row] } = await client.query(select + ' FOR UPDATE', [id]);
      const state = JSON.parse(row.state);
      const result = change(state);
      await client.query(update, [JSON.stringify(state), id]);
      await client.query('COMMIT');
      return result;
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }
  db.exec('BEGIN IMMEDIATE');
  try {
    const state = JSON.parse(querySqlite(select, [id]).state);
    const result = change(state);
    querySqlite(update, [JSON.stringify(state), id]);
    db.exec('COMMIT');
    return result;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}
