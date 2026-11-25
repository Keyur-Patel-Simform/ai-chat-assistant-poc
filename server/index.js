// index.js — Express backend.
// The browser talks ONLY to this server. This server talks to the AI provider.
// That keeps the API key secret and lets us validate/limit input before
// spending any free-tier quota.

import express from 'express';
import crypto from 'node:crypto';
import { streamChat, summarizeConversation, toFriendlyError, config } from './ai.js';
import { log, preview } from './logger.js';

const PORT = Number(process.env.PORT ?? 3001);
const MAX_HISTORY = Number(process.env.MAX_HISTORY_MESSAGES ?? 12);
const MAX_INPUT_CHARS = Number(process.env.MAX_INPUT_CHARS ?? 2000);
// Free-tier usage costs $0. We don't track paid prices (out of scope), so when
// FREE_TIER=false the cost is reported as unknown (null) rather than guessed.
const FREE_TIER = process.env.FREE_TIER !== 'false';

const app = express();
app.use(express.json({ limit: '100kb' }));

// Public, non-secret settings the UI needs. NEVER include the API key here.
app.get('/api/config', (req, res) => {
  res.json({ model: config.model, freeTier: FREE_TIER, maxInputChars: MAX_INPUT_CHARS, fewShot: config.fewShot });
});

// Returns an error message string if the body is invalid, otherwise null.
// Chat needs the last message to be the user's; a summary does not.
function validate(messages, { lastMustBeUser = true } = {}) {
  if (!Array.isArray(messages) || messages.length === 0) {
    return '"messages" must be a non-empty array.';
  }
  for (const m of messages) {
    if (!['user', 'assistant'].includes(m?.role) || typeof m.content !== 'string') {
      return 'Each message needs a role ("user" or "assistant") and string content.';
    }
    if (m.role === 'user' && m.content.length > MAX_INPUT_CHARS) {
      return `Messages must be at most ${MAX_INPUT_CHARS} characters.`;
    }
  }
  const last = messages.at(-1);
  if (lastMustBeUser && (last.role !== 'user' || !last.content.trim())) {
    return 'The last message must be a non-empty user message.';
  }
  return null;
}

// Sliding window: only send the most recent messages to save tokens.
// We only keep role + content (drop any extra fields the client sent).
function toHistory(messages) {
  return messages.slice(-MAX_HISTORY).map(({ role, content }) => ({ role, content }));
}

app.post('/api/chat', async (req, res) => {
  const requestId = crypto.randomUUID().slice(0, 8);
  const { messages } = req.body ?? {};

  const error = validate(messages);
  if (error) return res.status(400).json({ error });

  const history = toHistory(messages);

  log('chat.request', {
    requestId,
    model: config.model,
    messageCount: history.length,
    droppedMessages: messages.length - history.length,
    lastUserMessage: preview(history.at(-1).content),
  });

  // --- Server-Sent Events (SSE) ---
  // We keep the HTTP response open and write small "events" as they happen:
  //   event: token\ndata: {"text":"Hel"}\n\n
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    Connection: 'keep-alive',
  });
  const send = (event, data) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);

  // If the user closes the tab mid-answer, stop the model call (saves quota).
  const abort = new AbortController();
  res.on('close', () => {
    if (!res.writableEnded) {
      abort.abort();
      log('chat.aborted', { requestId, reason: 'client disconnected' });
    }
  });

  try {
    const result = await streamChat(history, {
      requestId,
      signal: abort.signal,
      onToken: (text) => send('token', { text }),
      onToolCall: (call) => send('tool', call),
    });
    send('usage', { ...result.usage, estimatedCostUsd: FREE_TIER ? 0 : null });
    send('done', { finishReason: result.finishReason });
  } catch (err) {
    if (abort.signal.aborted) return; // client is gone, nothing to send
    const friendly = toFriendlyError(err);
    // Log the RAW error (for debugging) but send the FRIENDLY one to the user.
    log('chat.error', { requestId, status: err.status, code: friendly.code, message: err.message });
    send('error', friendly);
  }
  res.end();
});

// STRUCTURED OUTPUT: a normal (non-streaming) JSON endpoint.
// Returns { summary: {title, summary, keyPoints, sentiment, followUpQuestion}, usage }.
app.post('/api/summary', async (req, res) => {
  const requestId = crypto.randomUUID().slice(0, 8);
  const { messages } = req.body ?? {};

  const error = validate(messages, { lastMustBeUser: false });
  if (error) return res.status(400).json({ error });

  const history = toHistory(messages);
  log('summary.request', {
    requestId,
    model: config.model,
    messageCount: history.length,
    droppedMessages: messages.length - history.length,
  });

  try {
    const { summary, usage } = await summarizeConversation(history, { requestId });
    res.json({ summary, usage: { ...usage, estimatedCostUsd: FREE_TIER ? 0 : null } });
  } catch (err) {
    const friendly = toFriendlyError(err);
    log('summary.error', { requestId, status: err.status, code: friendly.code, message: err.message });
    // 429 stays 429 so clients can back off; anything else upstream is a 502 (bad gateway).
    res.status(friendly.code === 'rate_limit' ? 429 : 502).json({ error: friendly.message, code: friendly.code });
  }
});

app.listen(PORT, () => {
  console.log(`✅ Server running on http://localhost:${PORT}  (model: ${config.model})`);
});
