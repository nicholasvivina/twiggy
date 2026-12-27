import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { commerceTools, callCommerce } from './commerce.mjs';
import { RequestError } from './store.mjs';

export function createMcp(user) {
  const server = new McpServer({ name: 'Twiggy Genie', version: '1.0.0' });
  for (const [name, tool] of Object.entries(commerceTools)) {
    server.registerTool(name, {
      description: tool.description, inputSchema: tool.input, outputSchema: tool.output,
      annotations: { readOnlyHint: ['search_restaurants', 'get_menu', 'view_cart', 'track_order'].includes(name) },
    }, async args => {
      try {
        const output = await callCommerce(user, name, args);
        return { structuredContent: output, content: [{ type: 'text', text: JSON.stringify(output) }] };
      } catch (error) {
        if (!(error instanceof RequestError)) throw error;
        return { isError: true, content: [{ type: 'text', text: error.message }] };
      }
    });
  }
  return server;
}

export async function genieClient(user) {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const server = createMcp(user);
  const client = new Client({ name: 'Genie', version: '1.0.0' });
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  return client;
}
