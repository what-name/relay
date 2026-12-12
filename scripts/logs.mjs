#!/usr/bin/env node
// Inspect full Relay call and visitor logs stored in Cloudflare D1 (relay-logs).
// Usage:
//   node scripts/logs.mjs                  # list 15 most recent calls (with platform, location, referrer)
//   node scripts/logs.mjs visits [N]       # list recent site visits, markdown fetches, and client/WS errors
//   node scripts/logs.mjs errors [N]       # list recent client/WS errors and 429/403 rejections
//   node scripts/logs.mjs latest           # dump full latest call (every turn, sentence, tool call/result, timing)
//   node scripts/logs.mjs latest --all     # also include raw VAD speech_start/pause/resume/speech_end ticks
//   node scripts/logs.mjs <id-prefix>      # dump a specific call by ID prefix
//   node scripts/logs.mjs --local ...      # query local wrangler dev D1 instead of remote prod

import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parsePlatform } from "../src/call-log.js";

const REPO_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const VAD_NOISE = new Set(["speech_start", "pause", "resume", "speech_end", "speech_cancel", "turn_saved", "ws_close"]);

function findWrangler() {
  const candidates = [
    process.env.WRANGLER_BIN,
    resolve(REPO_DIR, "node_modules/.bin/wrangler"),
  ].filter(Boolean);
  for (const c of candidates) {
    if (existsSync(c)) return [c, []];
  }
  return ["npx", ["wrangler"]];
}

function queryD1(sql, isLocal) {
  const [cmd, prefix] = findWrangler();
  const args = [
    ...prefix,
    "d1",
    "execute",
    "relay-logs",
    isLocal ? "--local" : "--remote",
    "--json",
    "--command",
    sql,
  ];
  const out = execFileSync(cmd, args, { cwd: REPO_DIR, env: process.env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  const parsed = JSON.parse(out);
  return parsed[0]?.results || [];
}

function escSql(s) {
  return String(s).replace(/'/g, "''");
}

function formatRelMs(ts, baseTs) {
  const sec = ((ts - baseTs) / 1000).toFixed(2);
  return `+${sec.padStart(6)}s`;
}

function shortRef(ref) {
  if (!ref) return "-";
  try {
    const u = new URL(ref);
    return `${u.hostname}${u.pathname === "/" ? "" : u.pathname}`.slice(0, 24);
  } catch {
    return String(ref).slice(0, 24);
  }
}

function printCallList(rows) {
  if (!rows.length) {
    console.log("No calls logged yet.");
    return;
  }
  console.log("ID         | Started (UTC)       | Platform        | Where           | Dur  | Turns | End          | Ref");
  console.log("-----------+---------------------+-----------------+-----------------+------+-------+--------------+------------------");
  for (const r of rows) {
    const id = String(r.id).slice(0, 10);
    const started = String(r.started_at || "").replace("T", " ").slice(0, 19);
    const plat = String(r.platform || parsePlatform(r.user_agent || "")).slice(0, 15).padEnd(15);
    const where = `${r.city || "?"}, ${r.country || "?"}`.slice(0, 15).padEnd(15);
    const dur = r.duration_sec != null ? `${r.duration_sec}s`.padStart(4) : "live";
    const turns = String(r.turns ?? 0).padStart(5);
    const end = String(r.end_reason || "(active)").slice(0, 12).padEnd(12);
    const ref = shortRef(r.referer);
    console.log(`${id} | ${started} | ${plat} | ${where} | ${dur} | ${turns} | ${end} | ${ref}`);
  }
}

function printSiteEvents(rows) {
  if (!rows.length) {
    console.log("No site events logged yet.");
    return;
  }
  console.log("Time (UTC)          | Kind                     | Platform        | Where           | Ref / Details");
  console.log("--------------------+--------------------------+-----------------+-----------------+---------------------------");
  for (const r of rows) {
    const ts = String(r.ts || "").replace("T", " ").slice(0, 19);
    const kind = String(r.kind || "").slice(0, 24).padEnd(24);
    const plat = String(r.platform || parsePlatform(r.user_agent || "")).slice(0, 15).padEnd(15);
    const where = `${r.city || "?"}, ${r.country || "?"}`.slice(0, 15).padEnd(15);
    const extra = [r.referer ? `ref=${shortRef(r.referer)}` : "", r.data_json || ""].filter(Boolean).join(" ");
    console.log(`${ts} | ${kind} | ${plat} | ${where} | ${extra.slice(0, 100)}`);
  }
}

function printCallDetail(call, events, showAll) {
  const plat = call.platform || parsePlatform(call.user_agent || "");
  console.log(`=== CALL ${call.id} ===`);
  console.log(`Started:   ${call.started_at} (${call.local_time || "unknown local"})`);
  console.log(`Ended:     ${call.ended_at || "(still active / no close)"} · duration=${call.duration_sec ?? "?"}s · reason=${call.end_reason || "?"}`);
  console.log(`Platform:  ${plat}${call.referer ? ` · ref=${call.referer}` : ""}`);
  console.log(`Location:  ${call.city}${call.region ? `, ${call.region}` : ""}, ${call.country} (edge ${call.edge} → server ${call.server}${call.asn_org ? ` · ${call.asn_org}` : ""})`);
  if (call.client_json) console.log(`Client HW: ${call.client_json}`);
  if (call.user_agent) console.log(`UA:        ${call.user_agent}`);
  if (call.stats_json) console.log(`Stats:     ${call.stats_json}`);
  console.log("");

  const baseTs = events[0]?.ts ?? Date.parse(call.started_at);
  for (const ev of events) {
    if (!showAll && VAD_NOISE.has(ev.kind)) continue;
    const t = formatRelMs(ev.ts, baseTs);
    const turn = ev.turn_id ? `[${ev.turn_id}]` : "[--]";
    let data = null;
    if (ev.data_json) {
      try { data = JSON.parse(ev.data_json); } catch { data = ev.data_json; }
    }

    switch (ev.kind) {
      case "session_start":
        console.log(`${t} ${turn} SESSION_START`);
        break;
      case "client_info":
        console.log(`${t} ${turn} CLIENT_INFO: ${ev.data_json}`);
        break;
      case "stt":
        console.log(`${t} ${turn} YOU (${data?.ms ?? "?"}ms${data?.fromFragment ? ", fragment" : ""}): ${ev.text}`);
        break;
      case "prompt":
        console.log(`${t} ${turn} GREETING_PROMPT`);
        break;
      case "tts_sentence":
        console.log(`${t} ${turn} TTS_SENTENCE: ${ev.text}`);
        break;
      case "tool_filler":
        console.log(`${t} ${turn} FILLER: ${ev.text}`);
        break;
      case "tool_call":
        console.log(`${t} ${turn} TOOL_CALL (r${data?.round ?? 0}) ${data?.name}: ${data?.args}`);
        break;
      case "tool_result":
        console.log(`${t} ${turn} TOOL_RESULT ${data?.name} (${data?.ms ?? "?"}ms${data?.reader ? `, ${data.reader}` : ""}${data?.chars ? `, ${data.chars}ch` : ""}):`);
        for (const line of String(ev.text || "").split("\n")) {
          console.log(`              ${line}`);
        }
        break;
      case "tool_error":
        console.log(`${t} ${turn} TOOL_ERROR ${data?.name}: ${ev.text}`);
        break;
      case "turn_done":
        console.log(`${t} ${turn} RELAY_DONE${data?.speculative ? " (speculative)" : ""}: ${ev.text}`);
        if (data?.reasoning) {
          console.log(`              [reasoning] ${String(data.reasoning).replace(/\n/g, " ")}`);
        }
        break;
      case "turn_dropped":
        console.log(`${t} ${turn} DROPPED (${data?.stage}): user=${JSON.stringify(data?.user)} partial_reply=${JSON.stringify(data?.reply)}`);
        break;
      case "turn_interrupted":
        console.log(`${t} ${turn} INTERRUPTED (${data?.stage}): user=${JSON.stringify(data?.user)} partial_reply=${JSON.stringify(data?.reply)}`);
        break;
      case "first_audio_server":
        console.log(`${t} ${turn} SERVER_AUDIO: ${data?.server}ms (stt ${data?.stt} · llm ${data?.llm} · tts ${data?.tts}${data?.trimmedMs ? ` · trimmed ${data.trimmedMs}ms` : ""})`);
        break;
      case "caller_latency":
        console.log(`${t} ${turn} CALLER_HEARD: ${data?.ms}ms`);
        break;
      case "echo_ignored":
        console.log(`${t} ${turn} ECHO_IGNORED: ${ev.text}`);
        break;
      case "fragment_answered":
        console.log(`${t} ${turn} FRAGMENT_ANSWERED: ${ev.text}`);
        break;
      case "error":
      case "alert":
      case "voice_down":
      case "voice_up":
        console.log(`${t} ${turn} ${ev.kind.toUpperCase()}: ${ev.text || JSON.stringify(data)}`);
        break;
      default:
        console.log(`${t} ${turn} ${ev.kind.toUpperCase()}: ${ev.text || ""}${data ? " " + JSON.stringify(data) : ""}`);
    }
  }
}

const rawArgs = process.argv.slice(2);
const isLocal = rawArgs.includes("--local");
const showAll = rawArgs.includes("--all");
const positional = rawArgs.filter((a) => !a.startsWith("--"));
const cmd = positional[0] || "list";

if (cmd === "list" || /^\d+$/.test(cmd)) {
  const limit = Number(cmd === "list" ? positional[1] : cmd) || 15;
  const rows = queryD1(
    `SELECT id, started_at, platform, city, country, duration_sec, referer, user_agent,
            CASE WHEN turns > 0 THEN turns ELSE (SELECT COUNT(DISTINCT turn_id) FROM events WHERE call_id = calls.id AND turn_id IS NOT NULL) END AS turns,
            end_reason
     FROM calls ORDER BY started_at DESC LIMIT ${limit};`,
    isLocal,
  );
  printCallList(rows);
} else if (cmd === "visits" || cmd === "events") {
  const limit = Number(positional[1]) || 25;
  const rows = queryD1(
    `SELECT ts, kind, path, platform, city, country, referer, user_agent, data_json
     FROM site_events ORDER BY id DESC LIMIT ${limit};`,
    isLocal,
  );
  printSiteEvents(rows);
} else if (cmd === "errors") {
  const limit = Number(positional[1]) || 25;
  const rows = queryD1(
    `SELECT ts, kind, path, platform, city, country, referer, user_agent, data_json
     FROM site_events WHERE kind LIKE 'client:%' OR kind LIKE 'ws_%' ORDER BY id DESC LIMIT ${limit};`,
    isLocal,
  );
  printSiteEvents(rows);
} else if (cmd === "latest") {
  const calls = queryD1(`SELECT * FROM calls ORDER BY started_at DESC LIMIT 1;`, isLocal);
  if (!calls.length) {
    console.log("No calls logged yet.");
    process.exit(0);
  }
  const call = calls[0];
  const events = queryD1(
    `SELECT seq, ts, turn_id, kind, text, data_json FROM events WHERE call_id = '${escSql(call.id)}' ORDER BY seq ASC;`,
    isLocal,
  );
  printCallDetail(call, events, showAll);
} else {
  const calls = queryD1(
    `SELECT * FROM calls WHERE id LIKE '${escSql(cmd)}%' ORDER BY started_at DESC LIMIT 1;`,
    isLocal,
  );
  if (!calls.length) {
    console.error(`No call found matching prefix: ${cmd}`);
    process.exit(1);
  }
  const call = calls[0];
  const events = queryD1(
    `SELECT seq, ts, turn_id, kind, text, data_json FROM events WHERE call_id = '${escSql(call.id)}' ORDER BY seq ASC;`,
    isLocal,
  );
  printCallDetail(call, events, showAll);
}
