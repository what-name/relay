// Non-blocking persistent call logger backed by Cloudflare D1 (optional LOGS_DB binding).
// Buffers every event in memory and flushes in batches via ctx.waitUntil() so it adds 0 ms to voice latency.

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

  start({ city, country, edge, server, localTime, userAgent }) {
    if (!this.db) return;
    this.stmts.push(
      this.db
        .prepare(
          `INSERT OR REPLACE INTO calls (id, started_at, city, country, edge, server, local_time, user_agent)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .bind(
          this.callId,
          new Date(this.startedAt).toISOString(),
          city || null,
          country || null,
          edge || null,
          server || null,
          localTime || null,
          userAgent || null,
        ),
    );
    this.record("session_start", { data: { city, country, edge, server, localTime, userAgent } });
    this.flushSoon();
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
