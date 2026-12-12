// Entry point: serves the frontend (HTML + LLM-readable markdown) and hands each call to its own Durable Object.
export { VoiceSession } from "./voice-session.js";

// Deepgram's EU endpoint (speech in and out) is next door in Western Europe, and Cloudflare's
// Middle East hint lands in Europe anyway, so every call runs there.
const REGION = "weur";

const MD_MAP = {
  "/": "/index.md",
  "/index.html": "/index.md",
};

function prefersMarkdown(acceptHeader) {
  if (!acceptHeader) return false;
  let mdQ = -1;
  let htmlQ = -1;
  for (const part of acceptHeader.split(",")) {
    const segments = part.trim().split(";");
    const type = segments[0].trim().toLowerCase();
    let q = 1;
    for (let i = 1; i < segments.length; i++) {
      const [k, v] = segments[i].trim().split("=");
      if (k === "q" && v !== undefined) {
        const parsed = parseFloat(v);
        if (!Number.isNaN(parsed)) q = parsed;
      }
    }
    if (type === "text/markdown") mdQ = Math.max(mdQ, q);
    else if (type === "text/html") htmlQ = Math.max(htmlQ, q);
  }
  return mdQ > 0 && mdQ >= htmlQ;
}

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

    if (env.ASSETS) {
      if (url.pathname === "/index.md") {
        const asset = await env.ASSETS.fetch(request);
        const headers = new Headers(asset.headers);
        headers.set("Content-Type", "text/markdown; charset=utf-8");
        headers.set("Link", '</llms.txt>; rel="describedby"');
        return new Response(asset.body, { status: asset.status, headers });
      }

      if (url.pathname === "/llms.txt") {
        const asset = await env.ASSETS.fetch(request);
        const headers = new Headers(asset.headers);
        headers.set("Content-Type", "text/plain; charset=utf-8");
        return new Response(asset.body, { status: asset.status, headers });
      }

      const mdPath = MD_MAP[url.pathname];
      if (mdPath && prefersMarkdown(request.headers.get("Accept"))) {
        const mdUrl = new URL(mdPath, url.origin);
        const asset = await env.ASSETS.fetch(new Request(mdUrl, request));
        const headers = new Headers(asset.headers);
        headers.set("Content-Type", "text/markdown; charset=utf-8");
        headers.set("Vary", "Accept");
        headers.set("Link", '</llms.txt>; rel="describedby"');
        return new Response(asset.body, { status: asset.status, headers });
      }

      const asset = await env.ASSETS.fetch(request);
      if (mdPath) {
        const headers = new Headers(asset.headers);
        headers.set("Vary", "Accept");
        headers.set("Link", `<${mdPath}>; rel="alternate"; type="text/markdown", </llms.txt>; rel="describedby"`);
        return new Response(asset.body, { status: asset.status, headers });
      }
      return asset;
    }

    return new Response("Not Found", { status: 404 });
  },
};
