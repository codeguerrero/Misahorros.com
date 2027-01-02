import { badRequest } from './errors.js';

// Server-side id generation, mirroring src/utils.js's `generateId` so ids
// stay in the same `prefix_hex8` shape whether created by the client
// (legacy import payloads) or by the API itself. Uses Web Crypto (native in
// Cloudflare Workers and Node 20+).
export function generateId(prefix = 'id') {
  return `${prefix}_${crypto.randomUUID().slice(0, 8)}`;
}

// Safely parses a JSON request body for Hono handlers: returns `{}` for an
// empty body (matching Express's `express.json()` behavior) and throws a
// structured 400 ApiError on malformed JSON.
export async function readJsonBody(c) {
  const text = await c.req.text();
  if (!text) return {};
  try {
    return JSON.parse(text);
  } catch {
    throw badRequest('Invalid JSON body', 'body');
  }
}
