// =========================================================
// Cloudflare Worker Entry — Origin-Validated WebSocket Router
// =========================================================

export { AuctionRoom } from './auctionRoom.js';

const ALLOWED_ORIGINS = new Set([
  'https://ipl2026auctionarena.netlify.app',
  'https://ipl2026auctionarena.vercel.app',
  'https://ipl2026auction-arena.vercel.app',
  'https://ipl-auction-2026.vercel.app',
  'http://localhost:8080',
  'http://127.0.0.1:8080',
  'http://localhost:5500',
  'http://127.0.0.1:5500'
]);

function isAllowedOrigin(origin, env) {
  if (!origin) return false;
  if (ALLOWED_ORIGINS.has(origin)) return true;
  if (env && typeof env.EXTRA_ALLOWED_ORIGINS === 'string') {
    const extras = env.EXTRA_ALLOWED_ORIGINS.split(',').map((s) => s.trim()).filter(Boolean);
    if (extras.includes(origin)) return true;
  }
  return false;
}

function corsHeaders(origin, env) {
  return {
    'Access-Control-Allow-Origin': isAllowedOrigin(origin, env) && origin ? origin : 'https://ipl2026auctionarena.vercel.app',
    'Access-Control-Allow-Methods': 'GET, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    'X-Content-Type-Options': 'nosniff'
  };
}

export default {
  async fetch(request, env) {
    const origin = request.headers.get('Origin') || '';
    const headers = corsHeaders(origin, env);

    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers });
    }

    const url = new URL(request.url);

    if (url.pathname === '/health') {
      return Response.json(
        { ok: true, service: 'ipl-auction-2026-worker', hibernation: true },
        { headers }
      );
    }

    const wsMatch = url.pathname.match(/^\/ws\/([A-Za-z0-9_-]{3,16})$/);
    if (wsMatch) {
      if (!origin || !isAllowedOrigin(origin, env)) {
        return new Response('Forbidden origin.', { status: 403, headers });
      }
      if (request.headers.get('Upgrade') !== 'websocket') {
        return new Response('Expected WebSocket upgrade.', { status: 426, headers });
      }
      const roomCode = wsMatch[1].toUpperCase();
      const id = env.AUCTION_ROOMS.idFromName(roomCode);
      const stub = env.AUCTION_ROOMS.get(id);
      return stub.fetch(request);
    }

    return new Response('Not Found', { status: 404, headers });
  }
};
