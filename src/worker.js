// Entry point: serves the frontend (static assets) and hands each call to its own Durable Object.
export { VoiceSession } from "./voice-session.js";

// Deepgram's EU endpoint (speech in and out) is next door in Western Europe, and Cloudflare's
// Middle East hint lands in Europe anyway, so every call runs there.
const REGION = "weur";

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (url.pathname === "/ws" && request.headers.get("Upgrade") === "websocket") {
      const origin = request.headers.get("Origin");
      const allowedOrigin = !origin || origin === url.origin || /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin);
      if (!allowedOrigin) return new Response("Forbidden", { status: 403 });

      if (env.CALL_LIMITER) {
        const ip = request.headers.get("CF-Connecting-IP") || "unknown";
        const { success } = await env.CALL_LIMITER.limit({ key: ip });
        if (!success) return new Response("Too many calls, try again in a minute.", { status: 429 });
      }

      const cf = request.cf || {};
      const headers = new Headers(request.headers);
      headers.set("X-City", cf.city || "");
      headers.set("X-Country", cf.country || "");
      headers.set("X-Colo", cf.colo || "");
      headers.set("X-Timezone", cf.timezone || "UTC");

      const id = env.VOICE_SESSION.newUniqueId();
      const stub = env.VOICE_SESSION.get(id, { locationHint: REGION });
      return stub.fetch(new Request(request, { headers }));
    }

    return new Response("Not Found", { status: 404 });
  },
};
