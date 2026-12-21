# Twiggy Genie

Order food from Twiggy through Genie’s web chat or any MCP client that supports Streamable HTTP and bearer headers. Checkout uses the official Round 2 dataset. Orders and delivery are simulated.

## Run locally

Use Node.js 22.18 or newer.

```sh
npm ci
npm start
```

Open `http://localhost:3000`. Choose **Try Genie** to get an isolated demo profile, or sign up to log in again later. The demo search uses a city center until you supply delivery coordinates.

Try: “Something spicy under ₹300 in 30 minutes, no peanuts.” Then say “make it two” or “swap it for something less spicy.” Review the total and say “yes.” Genie streams tool activity, and the order moves through the delivery timeline.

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

The HTTP commerce API exposes `GET /api/restaurants`, `GET /api/restaurants/:id/menu`, `GET /api/cart` and `POST /api/commerce/:tool`. All require a bearer token.

## Tests and evaluations

```sh
npm test
npm run eval
```

The integration test exercises the official SDK’s Streamable HTTP client against a running server. It verifies the eight schemas, bearer auth, isolation, checkout invalidation, expiry, replay protection, budget and allergen checks, and the second approval.

The eval script runs all 40 official intents against a locally started HTTP server. Set `EVAL_BASE_URL` to rerun it against an existing deployment. It follows confirmations, compares saved items against the source catalogue, and includes response streaming in latency. Zero model cost reflects Genie’s local language parser.

| Metric | Local run |
| --- | ---: |
| Task success | 35/40 (87.5%) |
| Measured constraint violations | 0 |
| Average MCP calls per intent | 2.38 |
| Average elapsed time | 323.98 ms |
| Model spend | $0 |

Five strict checks failed on catalogue coverage. The available open restaurants had no paneer biryani in Pune (intent 5), no chicken biryani in Delhi or Pune (15 and 29), and no dessert restaurants in Mumbai or Hyderabad (20 and 34). Genie can propose a safe alternative and only adds it after the user accepts the substitution. Intent 5’s second approval is separately exercised with an available dish in the integration test.

## Deploy

Run the included Dockerfile on a single web service with a persistent disk mounted at `/data`. Ensure the service user can write to the volume. Set the health check to `/api/health`, keep the service running, and set `PUBLIC_ORIGIN` to its public HTTPS origin. Set `TRUST_PROXY_HOPS` only when the provider’s reverse proxy topology is known. For a plain Node deployment, set `DATABASE_PATH` to a writable file on the persistent volume and run `npm start`.

See [ARCHITECTURE.md](ARCHITECTURE.md) for the checkout state machine and data decisions.
