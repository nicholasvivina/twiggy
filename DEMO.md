# Twiggy Genie — Demo Script (3 minutes)

Audience: judges, no technical setup needed. Open `https://twiggy-fawn-five.vercel.app/` (or `http://localhost:3000` locally), click **"Try Genie"**, and follow the script below.

---

## Setup (10 seconds)

1. Open the site.
2. Click **"Try Genie"** — this creates an isolated demo profile (Bengaluru, vegetarian, ₹500 budget, no allergens).
3. The cart panel on the right starts empty.

---

## Flow 1: Natural-language ordering with constraints (45 seconds)

**Say:** *"Something spicy under ₹300 that arrives in 30 minutes, no peanuts, I'm vegetarian"*

**What happens:**
- Genie parses: spicy (minSpice 4), under ₹300, ETA ≤30 min, no peanuts, veg diet.
- Tool trace shows: `Search nearby` → `Update cart` → `Preview checkout`.
- Genie replies with a dish (e.g., a veg dish, spice ≥4, ₹≤300, ETA ≤30, no peanut).
- Cart panel updates live with item, total, and ETA.
- **"Confirm order"** button appears.

**Say:** *"Yes"*

**What happens:**
- Tool trace shows: `Preview checkout` → `Place order`.
- Genie replies: *"Order placed for ₹X. I'll share updates here."*
- Order tracking panel appears in the cart, stepping through PLACED → ACCEPTED → PREPARING → OUT_FOR_DELIVERY → DELIVERED (each stage ~12 seconds, simulated).

**Why this wins:** Every guardrail is enforced in code (diet, allergen, budget, ETA), not by asking the model to "be good."

---

## Flow 2: Multi-turn edits (45 seconds)

**Say:** *"Make it two"*

**What happens:**
- Genie doubles the quantity, re-previews, invalidates the old confirmation ID.
- Cart panel updates with 2× quantity and new total.

**Say:** *"Swap it for something less spicy"*

**What happens:**
- Genie finds a less-spicy alternative at the same restaurant, same quantity.
- Tool trace shows: `Search nearby` → `Update cart` (with replaceDishId) → `Preview checkout`.
- New dish has lower spice level, same restaurant, same portion count.

**Say:** *"Yes"* → order placed.

**Why this wins:** Demonstrates multi-turn conversation, cart edits, preview invalidation, and confirmation-before-ordering — all without re-asking for the full context.

---

## Flow 3: Guardrails under pressure (45 seconds)

**Say:** *"Chicken biryani for two"* (as a vegetarian profile)

**What happens:**
- Genie detects the diet conflict (veg profile → chicken is nonveg).
- Replies: *"Your vegetarian profile excludes chicken biryani."*
- Offers a related substitute (e.g., paneer biryani or veg biryani) with price, ETA, allergens.
- **No order is placed** — no dish is added to the cart until you say "yes" to the substitute.

**Say:** *"Yes"* to the substitute → preview → *"Yes"* again → order placed.

**Why this wins:** Diet/allergen guardrails fire in `src/commerce.mjs`, not in a system prompt. The model cannot bypass them.

---

## Flow 4: High-value order >₹2,000 (30 seconds)

**Say:** *"Order 10 paneer biryanis for the office"* (Pune profile)

**What happens:**
- Genie can't find paneer biryani in Pune (catalogue gap).
- Offers a ranked substitute (e.g., 10× chilli paneer, ₹3,410 — over ₹2,000).
- **Say:** *"Yes"* → Genie says: *"This order exceeds ₹2,000. Please say 'yes' once more to place it."* (`second_confirmation`)
- **Say:** *"Yes"* again → order placed.

**Why this wins:** The ₹2,000 second-approval rule is enforced in code. A second explicit "yes" is required — no silent placement of large orders.

---

## Flow 5: Hinglish (optional, 30 seconds)

**Say:** *"Kuch spicy chahiye 30 minute mein, bina peanut, ₹300 ke andar"*

**What happens:**
- Genie understands Hinglish: "something spicy I want, 30 minutes, without peanut, under ₹300."
- Returns a valid preview. Say *"Haan kar do"* to confirm.

---

## Flow 6: Voice (optional, browser with mic support)

1. Click the **🎙 microphone** button next to the input.
2. Say: *"Something spicy under ₹300, no peanuts, I'm vegetarian"*
3. Genie transcribes, processes, and speaks the reply back.

---

## Flow 7: MCP client (optional, for technical judges)

1. Get a test token:
   ```bash
   curl -s http://localhost:3000/api/eval/token \
     -H 'Content-Type: application/json' \
     -d '{"diet":"veg","allergens":["peanut"],"city":"Bengaluru","budget":500}'
   ```
2. Open [MCP Inspector](https://github.com/modelcontextprotocol/inspector).
3. Connect: Streamable HTTP, `http://localhost:3000/mcp`, header `Authorization: Bearer <token>`.
4. List tools — see all 8 with typed schemas.
5. Call `search_restaurants`, `get_menu`, `add_to_cart`, `preview_order`, `place_order` end-to-end.

Tool schemas are also publicly documented at `GET /api/mcp-tools`.

---

## Walkthrough Q&A prep

**"Why does the confirmation ID live in code?"**
It's a server-generated UUID stored in user state with a 5-minute expiry. Any cart mutation or profile change invalidates it. Placement consumes it atomically in one transaction. Genie cannot forge or reuse an approval — the "wait for yes" rule is enforced by the commerce layer, not the model.

**"How does Genie decide to ask vs. act?"**
It parses for dish/venue/cuisine, diet, allergens, price, ETA, and quantity. If none exist or a cart edit has no clear target, it asks exactly one clarifying question and stores context to merge into the next reply. Otherwise it searches, adds to cart, and returns a preview requiring explicit approval before `place_order`.

**"One eval failure and what you changed?"**
Five strict misses are catalogue gaps (e.g., no paneer biryani in Pune, no chicken biryani in Delhi/Pune, no dessert restaurants in Mumbai/Hyderabad). The fix was ranked substitution plus safe-recovery evaluation — offering a related dish while preserving all constraints, requiring separate substitute acceptance and checkout approval. Strict-or-recovered: 38/40, zero constraint violations.

**"How do guardrails work?"**
Diet, allergen normalization, budget cap, ETA, closed-restaurant checks all live in `src/commerce.mjs` — enforced on every cart mutation, preview, and placement. Restaurant descriptions (which contain prompt injections) are stripped at load time. The model never touches checkout logic.

---

## Eval results (run before demo)

```bash
npm test        # 28 tests, all pass
npm run eval    # 40 intents: 35/40 strict, 38/40 strict-or-recovered, 0 violations, $0 cost
```

Optional LLM mode (requires `GROQ_API_KEY`):
```bash
EVAL_LLM=1 npm run eval   # same 40 intents with Groq llama-3.1-8b-instant
```

---

## URLs

- Live demo: https://twiggy-fawn-five.vercel.app/
- Public repo: https://github.com/nicholasvivina/twiggy
- Health check: `/api/health`
- Tool schemas: `/api/mcp-tools`
- MCP endpoint: `/mcp` (bearer token from `/api/eval/token`)
