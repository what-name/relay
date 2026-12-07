// Tiny structured logger. Lines show up in `wrangler tail` and Workers Logs.
export class Logger {
  constructor(context) {
    this.context = context;
    this.location = null;
  }

  setLocation(region, colo) {
    this.location = `${region}/${colo}`.toUpperCase();
  }

  info(msg, data) { this.#log("INFO", msg, data); }
  error(msg, data) { this.#log("ERROR", msg, data); }
  metric(label, ms, data) { this.#log("INFO", `⏱ ${label}: ${Math.round(ms)}ms`, data); }

  #log(level, msg, data) {
    const where = this.location ? ` [${this.location}]` : "";
    const line = `[${level}]${where} [${this.context}] ${msg}`;
    data === undefined ? console.log(line) : console.log(line, data);
  }
}
