// Entry point: Geo-routing and Durable Object instantiation
export { VoiceSession } from './voice-session.js';

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    // WebSocket endpoint
    if (url.pathname === '/ws' && request.headers.get('Upgrade') === 'websocket') {
      // Geo-routing logic
      const country = request.cf?.country || 'US';
      const continent = request.cf?.continent || 'NA';
      const colo = request.cf?.colo || 'unknown';

      console.log(`[Worker] Incoming connection from: ${country} (${continent}), datacenter: ${colo}`);

      // Determine optimal DO location based on user location
      let locationHint = 'enam';  // Default: US East

      if (continent === 'EU' || country === 'GE' || country === 'TR') {
        locationHint = 'weur';  // Western Europe (for Groq Helsinki)
      } else if (continent === 'NA') {
        locationHint = 'enam';  // Eastern North America (for Groq Dallas/Virginia)
      } else if (continent === 'OC') {
        locationHint = 'oc';     // Oceania (for Groq Sydney)
      } else if (continent === 'AS') {
        locationHint = 'wnam';   // Western North America (best for Asia)
      }

      console.log(`[Worker] Using location hint: ${locationHint}`);

      // Create Durable Object with location hint
      const id = env.VOICE_SESSION.newUniqueId({ locationHint });
      const stub = env.VOICE_SESSION.get(id);

      // Pass location metadata to Durable Object via headers
      const modifiedRequest = new Request(request, {
        headers: {
          ...Object.fromEntries(request.headers),
          'X-CF-Country': country,
          'X-CF-Continent': continent,
          'X-CF-Colo': colo,
          'X-DO-Location': locationHint
        }
      });

      return stub.fetch(modifiedRequest);
    }

    return new Response('Not Found', { status: 404 });
  }
};
