# Twiggy Genie

Twiggy Genie is a food-ordering demo for Round 2. Ask for a meal in the browser or use the eight ordering tools from an MCP client. Both use the official six-city catalogue. Orders and deliveries are simulated.

[Live demo](https://twiggy-fawn-five.vercel.app/) · [Public repository](https://github.com/nicholasvivina/twiggy) · [Architecture](ARCHITECTURE.md)

## Try an order

1. Open **Try Genie** and choose a city, diet, allergens, and usual budget.
2. Ask “Something spicy within 60 minutes, no peanuts, dairy or eggs.” Use a Bengaluru vegetarian profile to reproduce the example.
3. Say “make it two.” Check that the preview keeps the dish and updates the total. You can also try “swap it for something less spicy.”
4. Check the total, delivery estimate, and listed allergens, then select **Confirm order**. The delivery timeline appears after checkout.

If a dish is unavailable, **Review substitute** opens a new preview. You approve that preview separately. If the budget is too low, **Change budget** lets you enter a new cap. Orders over ₹2,000 require a second approval.

Try “kuch spicy chahiye, ₹300 ke andar” for a Hinglish request. The microphone supports spoken orders in browsers with the Web Speech API.

Ask for **Karnataka meal ideas**, **Punjabi lunch under ₹300**, or a meal from any Indian state. Genie checks its regional meal guide against eligible menus in your delivery city. Pick a dish to add it to your cart.

Use **Show local dishes** to browse the menu in Bengaluru, Chennai, Delhi, Hyderabad, Mumbai, or Pune. Add a budget or an allergen exclusion to the request. **More dishes** keeps those filters and shows the next set of dish names.

## Run locally

Use Node.js 22.18 or newer.

```sh
npm ci
npm start
```

Open http://localhost:3000. **Try Genie** creates an isolated demo profile. Sign up if you want to log in again later. SQLite works out of the box.

### Enable AI

Copy `.env.example` to `.env.local` and set a provider key. For Groq, set these values and restart the server.

```dotenv
LLM_PROVIDER=groq
GROQ_API_KEY=your_key
LLM_MODEL=openai/gpt-oss-20b
```

For an OpenAI-compatible provider, set `LLM_PROVIDER=openai`, `LLM_API_KEY`, and `LLM_MODEL`. Set `LLM_BASE_URL` for a custom endpoint. Keep credentials in `.env.local`.

With a key configured, Genie can interpret free-form requests in the context of the cart and rank eligible dishes. It falls back to local parsing and ranking when the provider is unavailable, rate-limited, or returns unusable output. Set `GENIE_LLM=off` for local parsing only.

## Try checkout in MCP Inspector

Create a test profile and copy the returned `token`. For a deployed test, set `$base` to your public HTTPS URL.

```powershell
$base = 'http://localhost:3000'
$profile = @{ city = 'Bengaluru'; diet = 'veg'; allergens = @('peanut'); budget = 500 }
$demo = Invoke-RestMethod -Method Post -Uri "$base/api/eval/token" -ContentType 'application/json' -Body ($profile | ConvertTo-Json)
$demo.token
```

In MCP Inspector, choose **Streamable HTTP**, connect to `<base URL>/mcp`, and set the `Authorization` header to `Bearer <token>`. List the tools to confirm there are eight.

| Step | Tool | What to pass |
| --- | --- | --- |
| 1. Find food | `search_restaurants` | Try `{"maxPrice":300,"maxEta":60,"minSpice":4}`. Search filters by item price. |
| 2. Inspect a menu | `get_menu` | Use a `restaurantId` from search. A closed restaurant reports `isOpen: false` and cannot accept orders. |
| 3. Add a dish | `add_to_cart` | Use a returned `dishId` with `quantity: 1` and `maxPrice: 300`. Here the cap applies to the entire cart. |
| 4. Check the cart | `view_cart` | Pass `{}`. |
| 5. Preview checkout | `preview_order` | Pass `{}` and keep the returned `confirmationId`. |
| 6. Place the order | `place_order` | After approval, pass that `confirmationId`. For totals over ₹2,000, wait for the second approval, then send the same ID with `highValueConfirmed: true`. |
| 7. Track it | `track_order` | Pass the `orderId` from checkout. |
| 8. Try cancellation | `cancel_order` | Pass the `orderId` before the order is out for delivery. |

The REST API exposes `GET /api/restaurants`, `GET /api/restaurants/:id/menu`, `GET /api/cart`, and `POST /api/commerce/:tool`. Use the same bearer header.

## Tests and results

```sh
npm test
npm run eval -- --follow-ups
```

The tests cover the MCP connection, user isolation, checkout, and multi-turn ordering. The eval runs the 40 official requests against a local HTTP server. `--follow-ups` adds four conversations covering quantities, allergies, Hinglish, typos, and budget recovery.

| Latest local comparison | Deterministic | Groq with fallback |
| --- | ---: | ---: |
| Strict success | 35/40 | 35/40 |
| Strict success or completed substitute checkout | 38/40 | 38/40 |
| Follow-up conversations | 4/4 | 4/4 |
| Observed constraint violations | 0 | 0 |
| Average elapsed time per official intent | 0.40 s | 1.33 s |

Three strict misses completed checkout with a substitute. Two dessert requests had no eligible option under ₹150 for their profiles. An earlier version offered Pani Puri for one of those requests. Genie now asks whether the user wants to change the budget.

To run the AI comparison in PowerShell, configure the key in `.env.local` first. The report shows successful model parses and rankings. Groq rate-limited some requests in the run above, so the AI results include fallback.

```powershell
$env:EVAL_LLM = '1'
node --env-file-if-exists=.env.local scripts/eval.mjs --follow-ups --pace-ms=6500
Remove-Item Env:EVAL_LLM
```

## Deploy and verify

- **Vercel** uses the included configuration. Connect Neon and set the pooled `DATABASE_URL` and public `PUBLIC_ORIGIN`. The app creates its tables on first connection.
- **Docker** uses the included Dockerfile. Mount a writable persistent volume at `/data` and set `PUBLIC_ORIGIN` to the public HTTPS URL.
- **Verify the deployed revision** with `/api/health`, then repeat the MCP Inspector checkout above against the public URL. To run the eval there, set `EVAL_BASE_URL` to the deployment URL before running `npm run eval`.

For an automated check against the public MCP endpoint, run this in PowerShell. It creates a demo account and places one simulated order.

```powershell
$env:EVAL_BASE_URL = 'https://twiggy-fawn-five.vercel.app'
node scripts/smoke.mjs
Remove-Item Env:EVAL_BASE_URL
```

See the [architecture guide](ARCHITECTURE.md) for how Genie decides when to ask, how the server handles approval, and what the tests cover.
