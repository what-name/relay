// Entry point: serves the frontend (HTML + LLM-readable markdown), logs site visits/client errors,
// and hands each call to its own Durable Object.
export { VoiceSession } from "./voice-session.js";
import { logSiteEvent } from "./call-log.js";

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

function isAllowedOrigin(request, url) {
  const origin = request.headers.get("Origin");
  return !origin || origin === url.origin || /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin);
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    // Client-side error & pre-call failure telemetry (e.g., mic permission denied, VAD load error, WS error)
    if (url.pathname === "/api/client-log" && request.method === "POST") {
      if (!isAllowedOrigin(request, url)) return new Response("Forbidden", { status: 403 });
      try {
        const raw = (await request.text()).slice(0, 4096);
        const body = JSON.parse(raw);
        const kind = typeof body.kind === "string" ? `client:${body.kind.slice(0, 64)}` : "client:event";
        logSiteEvent(ctx, env.LOGS_DB, { kind, path: "/api/client-log", request, data: body });
      } catch {}
      return new Response(null, { status: 204 });
    }

    if (url.pathname === "/ws" && request.headers.get("Upgrade") === "websocket") {
      if (!isAllowedOrigin(request, url)) {
        logSiteEvent(ctx, env.LOGS_DB, { kind: "ws_origin_blocked", path: "/ws", request, data: { origin: request.headers.get("Origin") } });
        return new Response("Forbidden", { status: 403 });
      }

      if (env.CALL_LIMITER) {
        const ip = request.headers.get("CF-Connecting-IP") || "unknown";
        const { success } = await env.CALL_LIMITER.limit({ key: ip });
        if (!success) {
          logSiteEvent(ctx, env.LOGS_DB, { kind: "ws_rate_limited", path: "/ws", request });
          return new Response("Too many calls, try again in a minute.", { status: 429 });
        }
      }

      const cf = request.cf || {};
      const headers = new Headers(request.headers);
      headers.set("X-City", cf.city || "");
      headers.set("X-Region", cf.region || "");
      headers.set("X-Country", cf.country || "");
      headers.set("X-Colo", cf.colo || "");
      headers.set("X-Timezone", cf.timezone || "UTC");
      headers.set("X-Asn-Org", cf.asOrganization || "");
      headers.set("X-Referer", request.headers.get("Referer") || "");

      const id = env.VOICE_SESSION.newUniqueId();
      const stub = env.VOICE_SESSION.get(id, { locationHint: REGION });
      return stub.fetch(new Request(request, { headers }));
    }

    if (env.ASSETS) {
      if (url.pathname === "/index.md") {
        if (request.method === "GET") {
          logSiteEvent(ctx, env.LOGS_DB, { kind: "markdown_fetch", path: "/index.md", request });
        }
        const asset = await env.ASSETS.fetch(request);
        const headers = new Headers(asset.headers);
        headers.set("Content-Type", "text/markdown; charset=utf-8");
        headers.set("Link", '</llms.txt>; rel="describedby"');
        return new Response(asset.body, { status: asset.status, headers });
      }

      if (url.pathname === "/llms.txt") {
        if (request.method === "GET") {
          logSiteEvent(ctx, env.LOGS_DB, { kind: "llms_fetch", path: "/llms.txt", request });
        }
        const asset = await env.ASSETS.fetch(request);
        const headers = new Headers(asset.headers);
        headers.set("Content-Type", "text/plain; charset=utf-8");
        return new Response(asset.body, { status: asset.status, headers });
      }

      const mdPath = MD_MAP[url.pathname];
      if (mdPath && prefersMarkdown(request.headers.get("Accept"))) {
        if (request.method === "GET") {
          logSiteEvent(ctx, env.LOGS_DB, { kind: "markdown_fetch", path: url.pathname, request, data: { via: "accept_header" } });
        }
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
        if (request.method === "GET") {
          logSiteEvent(ctx, env.LOGS_DB, { kind: "page_visit", path: url.pathname, request });
        }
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
