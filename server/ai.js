// ai.js — Everything that talks to the AI model lives here.
//
// We use the OFFICIAL OpenAI SDK but point it at Groq's OpenAI-compatible
// endpoint. Switching provider/model = changing .env, not code.

import OpenAI, { APIConnectionError, APIUserAbortError } from 'openai';
import { log, preview } from './logger.js';
import { tools, runTool } from './tools.js';
import { buildSystemPrompt, SUMMARY_PROMPT, SUMMARY_SCHEMA, validateSummary } from './prompts.js';

// Safety net: max model calls per user message (1 answer + up to 3 tool rounds).
const MAX_MODEL_CALLS = 4;

export const config = {
  model: process.env.AI_MODEL || 'openai/gpt-oss-120b',
  temperature: Number(process.env.AI_TEMPERATURE ?? 0.7),
  maxTokens: Number(process.env.AI_MAX_TOKENS ?? 1024),
  reasoningEffort: process.env.AI_REASONING_EFFORT || 'low',
  fewShot: process.env.FEW_SHOT !== 'false', // few-shot examples in the system prompt
};

if (!process.env.GROQ_API_KEY) {
  throw new Error('GROQ_API_KEY is missing. Copy .env.example to .env and add your key.');
}

const client = new OpenAI({
  apiKey: process.env.GROQ_API_KEY, // stays on the server, never sent to the browser
  baseURL: process.env.AI_BASE_URL || 'https://api.groq.com/openai/v1',
  maxRetries: 0, // SDK retries off: withRetry() below handles retry-after, logging and fail-fast
});

// ---------------------------------------------------------------------------
// RETRY WITH EXPONENTIAL BACKOFF
// ---------------------------------------------------------------------------
const MAX_RETRIES = Number(process.env.MAX_RETRIES ?? 3);
// If the provider says "wait longer than this", it's usually the DAILY limit:
// retrying won't help, so we fail fast and tell the user.
const MAX_RETRY_AFTER_SECONDS = 20;

// Only retry errors that might succeed on a second try.
function isRetryable(err) {
  if (err instanceof APIUserAbortError) return false; // we cancelled it ourselves
  if (err instanceof APIConnectionError) return true; // network blip
  return err.status === 429 || err.status >= 500; // rate limit or provider error
  // NOT retried: 400 (bad request), 401 (bad key), 404 (bad model), 413 (too big)
}

// The provider tells us how long to wait in the `retry-after` header (seconds).
function getRetryAfterSeconds(err) {
  const value = err.headers?.get?.('retry-after');
  const seconds = Number(value);
  return value != null && Number.isFinite(seconds) ? seconds : null;
}

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener('abort', () => {
      clearTimeout(timer);
      reject(new Error('Request aborted'));
    }, { once: true });
  });
}

/**
 * Run `fn`; on a retryable error wait and try again:
 *   attempt 1 fails → wait ~1s → attempt 2 fails → wait ~2s → … ~4s
 * Uses the provider's `retry-after` when given, otherwise 2^n seconds
 * plus random "jitter" (so many clients don't all retry at the same instant).
 */
async function withRetry(fn, { requestId, signal }) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await fn();
    } catch (err) {
      const retryAfter = getRetryAfterSeconds(err);
      const waitTooLong = retryAfter !== null && retryAfter > MAX_RETRY_AFTER_SECONDS;
      if (!isRetryable(err) || attempt >= MAX_RETRIES || waitTooLong || signal?.aborted) throw err;

      const backoffMs = 1000 * 2 ** attempt + Math.random() * 250;
      const waitMs = retryAfter !== null ? retryAfter * 1000 : backoffMs;
      log('ai.retry', {
        requestId,
        attempt: attempt + 1,
        status: err.status ?? 'network',
        retryAfter,
        waitMs: Math.round(waitMs),
        reason: preview(err.message, 120),
      });
      await sleep(waitMs, signal);
    }
  }
}

// Turn provider errors into clear, user-facing messages (no stack traces).
export function toFriendlyError(err) {
  if (err.friendly) return err.friendly; // our own errors already carry a friendly message
  const retryAfter = getRetryAfterSeconds(err);
  if (err.status === 401) {
    return { code: 'invalid_api_key', message: 'Invalid API key. Check GROQ_API_KEY in server/.env.' };
  }
  if (err.status === 429) {
    const when = retryAfter ? `in ${formatSeconds(retryAfter)}` : 'in a moment';
    return {
      code: 'rate_limit',
      retryAfterSeconds: retryAfter,
      message: `Free-tier rate limit reached. Please try again ${when}.`,
    };
  }
  if (err.status === 413) {
    return { code: 'too_large', message: 'Request too large for the free-tier token limit. Clear the conversation and try again.' };
  }
  if (err.status === 404) {
    return { code: 'model_not_found', message: `Model "${config.model}" not found. Check AI_MODEL in server/.env.` };
  }
  if (err instanceof APIConnectionError) {
    return { code: 'network', message: "Couldn't reach the AI provider. Check your internet connection." };
  }
  if (err.status >= 500) {
    return { code: 'provider_error', message: 'The AI provider is having problems. Please try again shortly.' };
  }
  return { code: 'unknown', message: err.message };
}

function formatSeconds(s) {
  return s < 60 ? `${Math.ceil(s)}s` : `${Math.floor(s / 60)}m ${Math.ceil(s % 60)}s`;
}

// Convert the provider's usage object into our own simple shape.
function toUsage(u) {
  return {
    promptTokens: u?.prompt_tokens ?? 0,
    completionTokens: u?.completion_tokens ?? 0,
    reasoningTokens: u?.completion_tokens_details?.reasoning_tokens ?? 0,
    totalTokens: u?.total_tokens ?? 0,
  };
}

function addUsage(total, u) {
  if (!u) return total;
  return {
    promptTokens: total.promptTokens + u.promptTokens,
    completionTokens: total.completionTokens + u.completionTokens,
    reasoningTokens: total.reasoningTokens + u.reasoningTokens,
    totalTokens: total.totalTokens + u.totalTokens,
  };
}

/**
 * ONE streamed call to the model.
 * Forwards each text piece to `onToken` as it arrives. If the model asks for
 * tools instead of answering, collects those tool calls. Returns a summary
 * once the stream ends.
 */
async function streamOnce(messages, { onToken, signal, requestId }) {
  // Only the START of the request is retried. Once tokens have been sent to
  // the user we can't "un-send" them, so mid-stream errors are not retried.
  const stream = await withRetry(() => client.chat.completions.create(
    {
      model: config.model,
      messages,
      tools, // tell the model which tools exist
      tool_choice: 'auto', // the model decides: answer directly OR call a tool
      temperature: config.temperature,
      max_tokens: config.maxTokens,
      reasoning_effort: config.reasoningEffort,
      stream: true,
      stream_options: { include_usage: true }, // ask for token usage at the end
    },
    { signal }, // lets us cancel the request if the browser disconnects
  ), { requestId, signal });

  let content = '';
  let finishReason = null;
  let usage = null;
  const toolCalls = []; // built up piece by piece from the stream

  for await (const chunk of stream) {
    const choice = chunk.choices?.[0];
    const text = choice?.delta?.content;
    if (text) {
      content += text;
      onToken(text);
    }

    // Tool calls also arrive in pieces. Each piece has an `index` saying which
    // tool call it belongs to; the arguments JSON may be split across pieces.
    for (const piece of choice?.delta?.tool_calls ?? []) {
      const call = (toolCalls[piece.index] ??= {
        id: '',
        type: 'function',
        function: { name: '', arguments: '' },
      });
      if (piece.id) call.id = piece.id;
      if (piece.function?.name) call.function.name = piece.function.name;
      if (piece.function?.arguments) call.function.arguments += piece.function.arguments;
    }

    if (choice?.finish_reason) finishReason = choice.finish_reason;
    // Groq sends usage more than once at the end (same numbers each time),
    // so we KEEP THE LAST one instead of adding them up.
    if (chunk.usage) usage = toUsage(chunk.usage);
  }

  // On abort the SDK just ends the loop quietly; make it an explicit error
  // so callers don't treat a half-finished stream as a successful reply.
  if (signal?.aborted) throw new Error('Request aborted');

  return { content, finishReason, usage, toolCalls: toolCalls.filter(Boolean) };
}

/**
 * Stream a reply to the conversation, running tools when the model asks.
 *
 * THE TOOL LOOP:
 *   call model ──► model answers with text?  ──► done
 *              └─► model asks for a tool?    ──► WE run it, add the result
 *                                                to the messages, call again
 *
 * @param {Array<{role:'user'|'assistant', content:string}>} history - chat so far
 * @param {object} opts
 * @param {string} opts.requestId - used to correlate log lines
 * @param {(text:string) => void} opts.onToken - called for every text piece
 * @param {(call:object) => void} opts.onToolCall - called after each tool run
 * @param {AbortSignal} [opts.signal] - aborts the request
 */
export async function streamChat(history, { requestId, onToken, onToolCall, signal }) {
  const messages = [{ role: 'system', content: buildSystemPrompt(config) }, ...history];
  const started = Date.now();
  let usage = { promptTokens: 0, completionTokens: 0, reasoningTokens: 0, totalTokens: 0 };
  let toolCallCount = 0;

  for (let call = 1; call <= MAX_MODEL_CALLS; call++) {
    const result = await streamOnce(messages, { onToken, signal, requestId });
    // Each model call is billed separately, so usage ADDS UP across calls.
    usage = addUsage(usage, result.usage);

    if (result.finishReason !== 'tool_calls' || result.toolCalls.length === 0) {
      log('chat.complete', {
        requestId,
        model: config.model,
        latencyMs: Date.now() - started,
        finishReason: result.finishReason, // "stop" = done, "length" = hit max_tokens
        modelCalls: call,
        toolCalls: toolCallCount,
        usage,
      });
      return { finishReason: result.finishReason, usage };
    }

    // 1. Remember that the assistant asked for these tools...
    messages.push({ role: 'assistant', content: result.content || null, tool_calls: result.toolCalls });

    // 2. ...run each one, and add its result as a "tool" message.
    //    tool_call_id links each result to the request it answers.
    for (const toolCall of result.toolCalls) {
      const toolStarted = Date.now();
      const { name, arguments: argsJson } = toolCall.function;
      const { ok, args, output } = runTool(name, argsJson);
      toolCallCount++;

      log('tool.call', { requestId, name, args: args ?? argsJson, output, ok, ms: Date.now() - toolStarted });
      onToolCall({ name, args: args ?? argsJson, output, ok });
      messages.push({ role: 'tool', tool_call_id: toolCall.id, content: output });
    }
    // 3. Loop: call the model again, now with the tool results in context.
  }

  throw new Error(`Stopped after ${MAX_MODEL_CALLS} model calls (too many tool calls).`);
}

// An error whose message is safe to show the user as-is.
function outputError(message, details) {
  const err = new Error(`${message}${details ? ` (${details})` : ''}`);
  err.friendly = { code: 'invalid_output', message };
  return err;
}

/**
 * STRUCTURED OUTPUT: summarize the conversation as JSON matching SUMMARY_SCHEMA.
 *
 * Differences from chat:
 *   - NOT streamed: the result is data for our code, not text for a human,
 *     and is only usable once complete. (Groq also doesn't support streaming
 *     or tools together with structured outputs.)
 *   - Low temperature: extraction/summarization should be consistent, not creative.
 *   - The conversation is sent as ONE transcript inside <transcript> tags, so the
 *     model summarizes it instead of continuing it.
 */
export async function summarizeConversation(history, { requestId }) {
  const transcript = history.map((m) => `${m.role.toUpperCase()}: ${m.content}`).join('\n\n');
  const started = Date.now();

  const response = await withRetry(() => client.chat.completions.create({
    model: config.model,
    messages: [
      { role: 'system', content: SUMMARY_PROMPT },
      { role: 'user', content: `<transcript>\n${transcript}\n</transcript>` },
    ],
    response_format: {
      type: 'json_schema',
      json_schema: { name: 'conversation_summary', strict: true, schema: SUMMARY_SCHEMA },
    },
    temperature: 0.2,
    max_tokens: 800,
    reasoning_effort: config.reasoningEffort,
  }), { requestId });

  const choice = response.choices[0];
  const usage = toUsage(response.usage);

  // A cut-off answer means truncated (invalid) JSON.
  if (choice.finish_reason === 'length') {
    throw outputError('The summary was cut off before it finished. Please try again.', 'finish_reason=length');
  }

  // The JSON arrives as a STRING in message.content: parse it, then validate it.
  let summary;
  try {
    summary = JSON.parse(choice.message.content);
  } catch {
    throw outputError('The model returned invalid JSON. Please try again.', 'JSON.parse failed');
  }
  const problems = validateSummary(summary);
  if (problems.length) {
    throw outputError('The model returned an unexpected format. Please try again.', problems.join('; '));
  }

  log('summary.complete', {
    requestId,
    model: config.model,
    latencyMs: Date.now() - started,
    keyPoints: summary.keyPoints.length,
    usage,
  });
  return { summary, usage };
}
