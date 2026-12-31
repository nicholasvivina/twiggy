# Twiggy Genie architecture

The browser chat, MCP clients, and REST callers share the same ordering rules. Genie interprets the conversation and decides which tool to call. The commerce layer validates the cart and places the order.

```mermaid
flowchart LR
  Browser[Browser chat] --> Genie[Genie]
  Genie --> Tools[MCP tools]
  Client[External MCP client] --> Tools
  REST[REST API] --> Commerce[Commerce rules]
  Tools --> Commerce
  Commerce --> Catalogue[Round 2 catalogue]
  Commerce --> Store[(SQLite or Neon Postgres)]
```

## How a chat turn works

1. **Understand the request.** Genie reads the message, the current cart, and recent chat context. When a model key is configured, it can interpret free-form phrasing and help rank eligible dishes. Local parsing handles common English and Hinglish requests and takes over if the model fails. Genie validates the model's structured output and gives explicit preferences recognized by the local parser precedence.
2. **Ask when a decision is missing.** “Something nice” needs a preference or a budget. “Make it two” can update a single-item cart directly. If several dishes could be the target, Genie asks which one to change.
3. **Search and preview.** Genie calls the same MCP tools an external client uses. If the dish is unavailable, it can offer a related alternative that still meets the restrictions. Accepting it opens a cart preview. If no eligible option fits, Genie asks what the user wants to change.
4. **Wait for approval.** The user sees the final total, ETA, and listed allergens before Genie calls `place_order`. The browser streams tool activity and simulated delivery updates.

## Why the confirmation ID lives in code

`preview_order` generates a random ID for the signed-in user's current cart. The ID expires after five minutes. Editing the cart invalidates it, and placing the order consumes it in the same database transaction that clears the cart.

For a total above ₹2,000, the first placement attempt records that a second approval is needed. Genie asks the user again before calling `place_order` with the same ID and `highValueConfirmed: true`. External MCP clients follow the same two-step flow.

```mermaid
flowchart LR
  Cart --> Preview
  Preview -->|Cart edited or preview expired| Cart
  Preview -->|Approval up to INR 2,000| Placed
  Preview -->|First approval above INR 2,000| Second[Second approval]
  Second -->|Approved again| Placed
  Second -->|Cart edited or preview expired| Cart
```

## Which rules apply to every client?

| Rule | Where it is enforced |
| --- | --- |
| User isolation | The server resolves the bearer token before creating the MCP handlers. Each tool uses that user's state. |
| Diet and allergens | Catalogue search and checkout check the saved profile. The cart also keeps allergy exclusions and diet restrictions from the conversation. Aliases such as `milk` and `peanuts` map to the catalogue's allergen names. |
| Budget | The usual profile budget guides suggestions. An explicit cart budget caps the whole order. The server checks it when editing, previewing, and placing. |
| Availability and ETA | Search filters open restaurants in the delivery city. A closed restaurant's menu can still be read. ETA uses prep time plus estimated travel from the delivery address or city center. |
| Injected menu text | Search uses structured catalogue fields and drops free-text restaurant descriptions before displaying or ranking results. The model can choose only from eligible dish IDs it receives. |

The delivery simulator derives status from the saved placement time. It advances every 12 seconds through acceptance, preparation, out for delivery, and delivery. Orders can be canceled before they go out for delivery.

## How state is stored

Email accounts use salted scrypt password hashes and expiring bearer sessions. Each user's record holds their profile, cart, current confirmation, orders, and recent chat. Local development uses SQLite transactions. On Neon, PostgreSQL locks the user's row while applying mutations, so simultaneous checkout attempts cannot consume the same preview twice.

Each account holds a short-lived chat reservation in the database. This lets different users chat at the same time and keeps two windows on the same account from editing the conversation at once. The browser's confirmation buttons send the preview ID and approval step they showed, so an old window cannot confirm an updated cart. Sign-in rate limits are still per server instance.

## Where to look

| File | Responsibility |
| --- | --- |
| [`src/genie.mjs`](src/genie.mjs) and [`src/llm.mjs`](src/llm.mjs) | Interpret the request, keep context, and choose the next tool. |
| [`src/mcp.mjs`](src/mcp.mjs) and [`src/server.mjs`](src/server.mjs) | Expose the authenticated MCP tools and HTTP endpoints. |
| [`src/catalogue.mjs`](src/catalogue.mjs) and [`src/commerce.mjs`](src/commerce.mjs) | Find eligible food, manage carts, and validate checkout. |
| [`src/store.mjs`](src/store.mjs) | Store accounts, sessions, and per-user state. |
| [`test/checkout.test.mjs`](test/checkout.test.mjs), [`test/genie.test.mjs`](test/genie.test.mjs), and [`test/hardening.test.mjs`](test/hardening.test.mjs) | Exercise the SDK client, conversation flows, and guardrails. |
| [`scripts/eval.mjs`](scripts/eval.mjs) | Run the official intents and check substitute checkout and follow-ups. |

## An eval failure worth discussing

An early substitute ranker offered Pani Puri when a tree-nut-free dessert under ₹150 was unavailable. The new ranker requires a related dish or cuisine. For that request, Genie now keeps the restriction and asks whether the user wants to raise the budget. The eval still counts this as a strict miss. It credits substitute recovery when accepting the offer creates a preview and separate approval places the same cart within the checked constraints.
