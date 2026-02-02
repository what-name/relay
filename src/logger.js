export class Logger {
  constructor(context) {
    this.context = context;
    this.location = null;
  }

  setLocation(hint, colo) {
    this.location = `${hint.toUpperCase()}, ${colo.toUpperCase()}`;
  }

  // Log levels
  debug(msg, data) {
    this._log('DEBUG', msg, data);
  }

  info(msg, data) {
    this._log('INFO', msg, data);
  }

  warn(msg, data) {
    this._log('WARN', msg, data);
  }

  error(msg, data) {
    this._log('ERROR', msg, data);
  }

  // Special timing method (keeps ⏱️ emoji)
  timing(label, durationMs, data) {
    const msg = `⏱️ ${label}: ${Math.round(durationMs)}ms`;
    this._log('INFO', msg, data);
  }

  // Critical metric method (keeps 🎯 emoji)
  metric(label, value, unit = 'ms', data) {
    const msg = `🎯 ${label}: ${Math.round(value)}${unit}`;
    this._log('INFO', msg, data);
  }

  // Internal formatter
  _log(level, msg, data) {
    const timestamp = new Date().toISOString().split('T')[1].slice(0, -1); // HH:MM:SS.mmm
    const locationTag = this.location ? ` [${this.location}]` : '';
    const prefix = `[${timestamp}]${locationTag} [${level}] [${this.context}]`;

    if (data !== undefined && data !== null) {
      console.log(`${prefix} ${msg}`, data);
    } else {
      console.log(`${prefix} ${msg}`);
    }
  }
}
