# Twiggy Genie

Order food from Twiggy through Genie’s web chat or any MCP client that supports Streamable HTTP and bearer headers. Checkout uses the official Round 2 dataset. Orders and delivery are simulated.

[Live demo](https://twiggy-fawn-five.vercel.app/) · [Public repository](https://github.com/nicholasvivina/twiggy)

## Round 2 requirements

| Requirement | What to try |
| --- | --- |
| M1 · Auth and profile | Sign up or log in, then set your delivery city or coordinates, diet, allergens, and usual budget. |
| M2 · Commerce | Search the six-city catalogue, build a cart, place a simulated order, and watch it progress to delivery. |
| M3 · MCP | Connect a Streamable HTTP client to `/mcp` with a user bearer token. Discover the eight typed tools and try the preview-to-order flow. |
| M4 · Genie | Ask for a meal, change the quantity or swap a dish, review the new cart, and approve it before placing the order. |
| M5 · Guardrails | Try a dish that conflicts with the profile, a cart over the explicit budget, an expired preview, or an order above ₹2,000. |
| M6 · Evals | Run `npm run eval` to measure all 40 official intents and see strict success and safe substitution results. |

Genie also streams tool activity, supports a simple reorder from order history, displays live updates for simulated deliveries, understands common Hinglish ordering phrases, and offers optional voice ordering (speech in and spoken replies) in browsers with the Web Speech API. An optional LLM intent layer can extract free-form preferences while all checkout guardrails remain enforced in code.

## Run locally

Use Node.js 22.18 or newer.

```sh
npm ci
npm start
```

Open `http://localhost:3000`. Choose **Try Genie** to get an isolated demo profile, or sign up to log in again later. The demo search uses a city center until you supply delivery coordinates.

Try: “Something spicy under ₹300 in 30 minutes, no peanuts.” Then say “make it two” or “swap it for something less spicy.” Review the total and say “yes.” Genie streams tool activity, and the order moves through the delivery timeline. Hinglish also works, for example “kuch spicy chahiye 30 minute mein, bina peanut, ₹300 ke andar” followed by “haan kar do.” In supported browsers, tap the microphone to order by voice and hear Genie’s reply.

### Optional LLM intent parsing (Groq ready)

Genie uses a deterministic local parser by default so evals stay reproducible at zero model cost. To let an LLM fill in unfamiliar phrasing, set:

**Groq (recommended):**
```sh
LLM_PROVIDER=groq
GROQ_API_KEY=gsk_...          # from https://console.groq.com
LLM_MODEL=llama-3.1-8b-instant   # fast, free-tier friendly, 128k context
```

**OpenAI-compatible:**
```sh
LLM_PROVIDER=openai
LLM_API_KEY=...            # or OPENAI_API_KEY
LLM_MODEL=gpt-4o-mini
LLM_BASE_URL=https://api.openai.com/v1
```

Set `GENIE_LLM=off` to force the deterministic parser. The model only extracts structured preferences (dish, cuisine, price, ETA, diet, allergens, quantity); it never places orders, and any output that fails schema validation or the request fails is ignored in favor of the deterministic parse. Allergen, diet, budget, confirmation and high-value rules stay in the commerce layer.

## Connect an MCP client

Create a fresh user and get a test bearer token. Replace the base URL with the deployed HTTPS address when testing remotely.

```sh
curl -s http://localhost:3000/api/eval/token \
  -H 'Content-Type: application/json' \
  -d '{"diet":"veg","allergens":["peanut"],"city":"Bengaluru","budget":500}'
```

In MCP Inspector select **Streamable HTTP**, enter `http://localhost:3000/mcp`, and set the authorization header to `Bearer YOUR_TOKEN`. For a remote endpoint use the same path on the HTTPS host. An example client configuration follows.

```json
{
  "mcpServers": {
    "twiggy": {
      "url": "http://localhost:3000/mcp",
      "headers": { "Authorization": "Bearer YOUR_TOKEN" }
    }
  }
}
```

| Tool | Example arguments |
| --- | --- |
| `search_restaurants` | `{"maxPrice":300,"maxEta":30,"minSpice":4}` |
| `get_menu` | `{"restaurantId":"R001"}` |
| `add_to_cart` | `{"dishId":"D0001","quantity":1,"maxPrice":300}` |
| `view_cart` | `{}` |
| `preview_order` | `{}` |
| `place_order` | `{"confirmationId":"<from preview_order>"}` |
| `track_order` | `{"orderId":"<from place_order>"}` |
| `cancel_order` | `{"orderId":"<from place_order>"}` |

Use a dish ID from an eligible menu. For orders above ₹2,000, show the additional confirmation request after the first approved placement call. After the user approves again, call `place_order` with the same ID and `highValueConfirmed: true`.

`get_menu` returns a restaurant's profile-compatible menu even while it is closed, with `isOpen: false`; adding any dish from it is rejected. `search_restaurants` and `get_menu` also accept `veg: true` or `vegOnly: true` as shorthand for `diet: "veg"`. A profile's usual budget guides selection and produces a warning when exceeded; an explicit `maxPrice` on the request caps the cart total on every mutation, preview and placement.

The HTTP commerce API exposes `GET /api/restaurants`, `GET /api/restaurants/:id/menu`, `GET /api/cart` and `POST /api/commerce/:tool`. All require a bearer token.

## Tests and evaluations

```sh
npm test
npm run eval
```

The integration test exercises the official SDK’s Streamable HTTP client against a running server. It verifies the eight schemas, bearer auth, isolation, checkout invalidation, expiry, replay protection, budget and allergen checks, and the second approval. `test/genie.test.mjs` covers multi-turn Genie edits, substitutions, clarifications and high-value confirmation, while `test/hardening.test.mjs` covers closed menus, `veg` aliases, injection stripping, allergen aliases, explicit budget caps, optional LLM fail-closed behavior, and Hinglish requests/approvals.

The eval script runs all 40 official intents against a locally started HTTP server. Set `EVAL_BASE_URL` to rerun it against an existing deployment. It follows confirmations, compares saved items against the source catalogue, and includes response streaming in latency. Zero model cost reflects Genie’s local language parser; the optional LLM layer is off unless configured.

| Metric | Local run | Production run |
| --- | ---: | ---: |
| Strict task success | 35/40 (87.5%) | 35/40 (87.5%) |
| Substitute checkout success on strict misses | 3/5 | 3/5 |
| Strict success or completed substitute checkout | 38/40 (95%) | 38/40 (95%) |
| Measured constraint violations across both checks | 0 | 0 |
| Average MCP calls per strict intent | 2.38 | 2.38 |
| Average elapsed time per strict intent | 373.13 ms | 1,069.10 ms |
| Model spend | $0 | $0 |

Five strict checks failed on catalogue coverage. The available open restaurants had no paneer biryani in Pune (intent 5), no chicken biryani in Delhi or Pune (15 and 29), and no dessert restaurants in Mumbai or Hyderabad (20 and 34).

The `safeRecovery` report follows the five strict misses. For each actionable substitute, it checks that acceptance produces a populated preview, checkout requires separate approval, totals above ₹2,000 require an additional approval, and the placed order matches the preview and respects dietary, allergen, and explicit price constraints. Intents 5, 15 and 29 completed substitute checkout. Intents 20 and 34 had no relevant actionable substitute within their dessert, budget and tree-nut-free constraints. Recovery calls and latency are reported per case.

## Deploy

For Vercel, import the repository as an Express project and connect your Neon database through Vercel Storage. Confirm the project exposes the pooled Postgres URL as `DATABASE_URL`. The Vercel configuration uses Singapore (`sin1`). The app creates its user and session tables when it first connects. The deployed `/api/health` endpoint checks database initialization.

For local testing against Neon, put the pooled URL in the gitignored `.env.local` file and run `npm start`. Local startup falls back to SQLite when `DATABASE_URL` is absent. The local SQLite database and the Neon database hold independent accounts and orders.

On PowerShell, run the MCP integration test against the configured Postgres branch with:

```powershell
$env:TEST_POSTGRES = '1'
node --env-file=.env.local --test test/checkout.test.mjs
Remove-Item Env:TEST_POSTGRES
```

Run the included Dockerfile on a single web service with a persistent disk mounted at `/data`. Ensure the service user can write to the volume. Set the health check to `/api/health`, keep the service running, and set `PUBLIC_ORIGIN` to its public HTTPS origin. Set `TRUST_PROXY_HOPS` only when the provider’s reverse proxy topology is known. For a plain Node deployment, set `DATABASE_PATH` to a writable file on the persistent volume and run `npm start`.

See [ARCHITECTURE.md](ARCHITECTURE.md) for the checkout state machine and data decisions.

## Structured error codes

All `/mcp` and `/api/commerce/:tool` failures return a machine-readable `code` plus an `X-Request-ID` correlation header for debugging:

| Code | Meaning |
|---|---|
| `DISH_NOT_FOUND` | Dish ID doesn't exist |
| `RESTAURANT_NOT_FOUND` | Restaurant ID doesn't exist |
| `ORDER_NOT_FOUND` | Order ID doesn't exist |
| `CLOSED_RESTAURANT` | Restaurant is closed |
| `CITY_MISMATCH` | Restaurant outside delivery city |
| `DIET_CONFLICT` | Dish conflicts with profile/cart diet |
| `ALLERGEN_CONFIRMATION` | Dish conflicts with an allergen |
| `ETA_EXCEEDED` | Delivery ETA over limit |
| `BUDGET_EXCEEDED` | Cart exceeds explicit `maxPrice` |
| `EMPTY_CART` | Nothing to preview |
| `INVALID_CONFIRMATION` | Unknown/missing confirmation ID |
| `EXPIRED_PREVIEW` | Confirmation ID expired (5 minutes) |
| `HIGH_VALUE_CONFIRMATION_REQUIRED` | Order >₹2,000 needs second approval |
| `QUANTITY_LIMIT` | More than 100 portions |
| `SWAP_TARGET_MISSING` | Dish to swap no longer in cart |
| `SINGLE_RESTAURANT_CART` | One restaurant per cart |
| `ORDER_NOT_CANCELABLE` | Already out for delivery/delivered |
| `VALIDATION_ERROR` | Malformed input |

Every error response includes `"requestId"` (matching `X-Request-ID`) so you can correlate client reports with server logs.

## Hidden-test readiness (15 MCP tasks)

`test/hardening.test.mjs` mirrors the hidden-test checklist: allergen aliases (`Peanuts`, `milk`), cross-user confirmation IDs, expired previews, replay protection, negative quantities, closed-restaurant menus, injected restaurant descriptions, explicit budget caps, and LLM fail-closed behavior. Run `npm test` to verify.

## Production note: single-instance vs multi-instance

Rate limiting (`/api/login`, `/api/signup`, `/api/eval/token`) and per-user chat-turn coordination are in-memory per server instance. That's fine for single-instance deployments (SQLite, Docker). On Vercel serverless functions (multiple instances), move these into shared storage (Redis/KV) before production traffic. The checkout state machine itself is safe across instances: Neon uses `FOR UPDATE` row locks, SQLite uses `BEGIN IMMEDIATE`.

## Rubric mapping & walkthrough

| Rubric area | Points | Where it’s shown |
|---|---:|---|
| Auth & data model | 10 | `src/store.mjs` — scrypt+salt, timing-safe compare, expiring bearer tokens, per-user state, Postgres row locks / SQLite immediate transactions |
| Commerce API | 15 | `src/commerce.mjs` — filters, Haversine ETA, closed-restaurant block, single-restaurant cart, expiry, replay protection, >₹2,000 second approval |
| MCP server | 20 | `src/mcp.mjs` + `src/server.mjs` — Streamable HTTP at `/mcp`, Zod input/output schemas, bearer-per-user binding, real MCP SDK client test |
| Agent quality | 20 | `src/genie.mjs` — multi-turn edits, clarifying questions, preview → “yes” → order, high-value confirmation, substitutes, reorder |
| Guardrails | 15 | `src/catalogue.mjs` / `src/commerce.mjs` — diet, allergen normalization, budget cap on every mutation, confirmation ID required/expiring, injection-stripped restaurant data |
| Evals | 10 | `scripts/eval.mjs` — 40 intents end-to-end, violations, calls, latency, $0 cost; `test/hardening.test.mjs` — hidden-test-style adversarial cases |
| Engineering | 10 | CI workflow, Dockerfile, Vercel deploy, `ARCHITECTURE.md`, tests, CSP headers |

**Walkthrough answers**
- *Why does the confirmation ID live in code?* It’s a server-generated UUID stored in user state with a 5-minute expiry, invalidated by any cart mutation or profile change, and consumed atomically on placement. Genie cannot forge or reuse an approval — the “wait for yes” rule is enforced by the commerce layer, not the model.
- *How does Genie decide to ask vs. act?* It parses for dish/venue/cuisine, diet, allergens, price, ETA and quantity. If none exist or a cart edit has no clear target, it asks exactly one question and stores context to merge into the next reply; otherwise it searches, adds and returns a preview requiring explicit approval before `place_order`.
- *One eval failure and what changed:* five strict misses are catalogue gaps (e.g., no paneer biryani in Pune, no chicken biryani in Delhi/Pune, no dessert restaurants in Mumbai/Hyderabad). The fix was ranked substitution plus safe-recovery evaluation — offering a related dish while preserving constraints, requiring separate substitute acceptance and checkout approval — lifting strict-or-recovered to 38/40 with zero constraint violations.

## How to improve Twiggy

1. **Broaden language coverage.** Extend the optional schema-constrained LLM intent parser and deterministic fallback with more Hinglish, regional-language and longer-conversation coverage, and add LLM-on eval runs alongside the zero-cost baseline. Keep diet, allergens, budgets, and checkout enforcement in the commerce layer.
2. **Improve substitutions.** Rank alternatives by cuisine, dish type, spice, and price. When none fits, ask which flexible preference the user wants to change while retaining diet and allergy restrictions. Expand the evals with adversarial and multi-turn requests.
3. **Improve delivery estimates.** Add address geocoding and road-based travel times. Compare those estimates against the current distance model and track ETA error.
4. **Harden production operations.** Move rate limits and chat-turn coordination into shared storage, add monitoring for checkout and MCP failures, and run an automated smoke test after each production deploy.
