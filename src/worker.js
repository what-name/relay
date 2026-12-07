// Entry point: serves the frontend (static assets) and hands each call to its own Durable Object.
export { VoiceSession } from "./voice-session.js";

// Groq (Whisper + Qwen) is fastest from Western Europe in our benchmarks, and Cloudflare's
// Middle East hint lands in Europe anyway, so every call runs there.
const REGION = "weur";

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (url.pathname === "/ws" && request.headers.get("Upgrade") === "websocket") {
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
