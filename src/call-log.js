// Non-blocking persistent call and visitor logger backed by Cloudflare D1 (optional LOGS_DB binding).
// Buffers every event in memory and flushes in batches via ctx.waitUntil() so it adds 0 ms to voice latency.

export function parsePlatform(ua = "") {
  if (!ua) return "Unknown";
  if (/^node\b/i.test(ua)) return "Node";
  if (/curl\//i.test(ua)) return "curl";
  if (/bot|crawler|spider|slurp|facebookexternalhit|twitterbot|linkedinbot|slackbot|discordbot|whatsapp|telegrambot|gptbot|claudebot|perplexity/i.test(ua)) {
    const m = ua.match(/(GPTBot|ClaudeBot|PerplexityBot|Googlebot|Bingbot|Twitterbot|LinkedInBot|Slackbot|Discordbot|TelegramBot|WhatsApp|facebookexternalhit)/i);
    return m ? `Bot (${m[1]})` : "Bot";
  }
  let os = "Other";
  if (/iPhone/i.test(ua)) os = "iOS";
  else if (/iPad/i.test(ua)) os = "iPadOS";
  else if (/Android/i.test(ua)) os = "Android";
  else if (/Macintosh|Mac OS X/i.test(ua)) os = "macOS";
  else if (/Windows/i.test(ua)) os = "Windows";
  else if (/Linux/i.test(ua)) os = "Linux";

  let browser = "Web";
  if (/CriOS|Chrome\//i.test(ua) && !/Edg|OPR/i.test(ua)) browser = "Chrome";
  else if (/FxiOS|Firefox\//i.test(ua)) browser = "Firefox";
  else if (/Edg/i.test(ua)) browser = "Edge";
  else if (/OPR\//i.test(ua)) browser = "Opera";
  else if (/Safari\//i.test(ua) && !/Chrome|CriOS|FxiOS/i.test(ua)) browser = "Safari";
  return `${os} ${browser}`;
}

export function logSiteEvent(ctx, db, { kind, path = null, request = null, data = null }) {
  if (!db) return;
  const cf = request?.cf || {};
  const ua = request?.headers?.get("User-Agent") || "";
  const referer = request?.headers?.get("Referer") || data?.referrer || null;
  let dataJson = null;
  if (data !== null && data !== undefined) {
    try { dataJson = JSON.stringify(data); } catch {}
  }
  const run = db
    .prepare(
      `INSERT INTO site_events (ts, kind, path, platform, city, region, country, edge, asn_org, referer, user_agent, data_json)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(
      new Date().toISOString(),
      kind,
      path,
      parsePlatform(ua),
      cf.city || null,
      cf.region || null,
      cf.country || null,
      cf.colo || null,
      cf.asOrganization || null,
      referer ? String(referer).slice(0, 500) : null,
      ua ? ua.slice(0, 500) : null,
      dataJson,
    )
    .run()
    .catch(() => {});
  ctx?.waitUntil?.(run);
}

export class CallLog {
  constructor(ctx, db, callId, startedAt, log) {
    this.ctx = ctx;
    this.db = db || null;
    this.callId = callId;
    this.startedAt = startedAt;
    this.log = log;
    this.seq = 0;
    this.stmts = [];
    this.inFlight = Promise.resolve();
  }

  start({ platform, city, region, country, edge, server, timezone, localTime, asnOrg, referer, userAgent }) {
    if (!this.db) return;
    this.stmts.push(
      this.db
        .prepare(
          `INSERT OR REPLACE INTO calls
           (id, started_at, platform, city, region, country, edge, server, timezone, local_time, asn_org, referer, user_agent)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .bind(
          this.callId,
          new Date(this.startedAt).toISOString(),
          platform || null,
          city || null,
          region || null,
          country || null,
          edge || null,
          server || null,
          timezone || null,
          localTime || null,
          asnOrg || null,
          referer ? String(referer).slice(0, 500) : null,
          userAgent ? String(userAgent).slice(0, 500) : null,
        ),
    );
    this.record("session_start", {
      data: { platform, city, region, country, edge, server, timezone, localTime, asnOrg, referer, userAgent },
    });
    this.flushSoon();
  }

  setClientInfo(info) {
    if (!this.db) return;
    let json = null;
    try { json = JSON.stringify(info); } catch {}
    const ref = info?.referrer ? String(info.referrer).slice(0, 500) : null;
    this.stmts.push(
      this.db
        .prepare(`UPDATE calls SET client_json = ?, referer = COALESCE(referer, ?) WHERE id = ?`)
        .bind(json, ref, this.callId),
    );
    this.record("client_info", { data: info });
    this.flushSoon();
  }

  checkpoint({ durationSec, turns, stats }) {
    if (!this.db) return;
    let statsJson = null;
    try { statsJson = JSON.stringify(stats); } catch {}
    this.stmts.push(
      this.db
        .prepare(`UPDATE calls SET duration_sec = ?, turns = ?, stats_json = ? WHERE id = ?`)
        .bind(durationSec, turns, statsJson, this.callId),
    );
  }

  record(kind, { turnId = null, text = null, data = null } = {}) {
    if (!this.db) return;
    let json = null;
    if (data !== null && data !== undefined) {
      try { json = JSON.stringify(data); } catch { json = JSON.stringify({ error: "unserializable" }); }
    }
    this.stmts.push(
      this.db
        .prepare(
          `INSERT INTO events (call_id, seq, ts, turn_id, kind, text, data_json)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
        )
        .bind(this.callId, ++this.seq, Date.now(), turnId, kind, text, json),
    );
  }

  finish({ endReason, durationSec, turns, stats, history }) {
    if (!this.db) return;
    this.record("call_end", {
      data: { endReason, durationSec, turns, stats },
    });
    let statsJson = null;
    let historyJson = null;
    try { statsJson = JSON.stringify(stats); } catch {}
    try { historyJson = JSON.stringify(history); } catch {}
    this.stmts.push(
      this.db
        .prepare(
          `UPDATE calls
           SET ended_at = ?, duration_sec = ?, end_reason = ?, turns = ?, stats_json = ?, history_json = ?
           WHERE id = ?`,
        )
        .bind(new Date().toISOString(), durationSec, endReason, turns, statsJson, historyJson, this.callId),
    );
    this.flushSoon();
  }

  flushSoon() {
    if (!this.db || !this.stmts.length) return;
    const run = this.inFlight.then(() => this.#drain());
    this.inFlight = run.catch(() => {});
    this.ctx.waitUntil(this.inFlight);
  }

  async #drain() {
    while (this.stmts.length) {
      const batch = this.stmts.splice(0, 50);
      try {
        await this.db.batch(batch);
      } catch (err) {
        this.log?.error("D1 call log flush failed", err?.message || String(err));
        return;
      }
    }
  }
}
