// logger.js — Audit logging.
// Every AI interaction is written as ONE JSON line ("JSON Lines" format) to:
//   - the console (for live debugging)
//   - logs/ai.log (for audit, cost tracking, and later analysis with grep / jq)
//
// Data-retention choice: we never log full message text, only short previews.

import fs from 'node:fs';
import path from 'node:path';

const LOG_DIR = path.join(import.meta.dirname, 'logs');
const LOG_FILE = path.join(LOG_DIR, 'ai.log');
fs.mkdirSync(LOG_DIR, { recursive: true });

export function log(event, data = {}) {
  const line = JSON.stringify({ ts: new Date().toISOString(), event, ...data });
  console.log(line);
  fs.appendFile(LOG_FILE, line + '\n', (err) => {
    if (err) console.error('Failed to write log file:', err.message);
  });
}

// Shorten user text before logging it (avoid storing full conversations).
export function preview(text, max = 80) {
  return text.length > max ? text.slice(0, max) + '…' : text;
}
