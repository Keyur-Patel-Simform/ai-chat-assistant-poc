import { useEffect, useRef, useState } from 'react'
import './App.css'

// The whole chat UI lives in this one component.
// Conversation history is kept in React state (memory only, no database):
// refreshing the page = new conversation.

// Read a Server-Sent Events stream from a fetch() response.
// The body arrives in arbitrary byte chunks, so we buffer until we have a
// complete event (events are separated by a blank line: "\n\n").
async function readStream(res, onEvent) {
  const reader = res.body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''

  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    buffer += decoder.decode(value, { stream: true })

    const events = buffer.split('\n\n')
    buffer = events.pop() // last piece may be incomplete — keep it for later

    for (const raw of events) {
      let event = 'message'
      let data = ''
      for (const line of raw.split('\n')) {
        if (line.startsWith('event: ')) event = line.slice(7)
        if (line.startsWith('data: ')) data += line.slice(6)
      }
      if (data) onEvent(event, JSON.parse(data))
    }
  }
}

// "383 tokens (352 in / 31 out, incl. 5 reasoning) · $0.00"
function formatUsage(u) {
  const reasoning = u.reasoningTokens > 0 ? `, incl. ${u.reasoningTokens} reasoning` : ''
  const cost = u.estimatedCostUsd === null ? 'cost n/a' : `$${u.estimatedCostUsd.toFixed(2)}`
  return `${u.totalTokens} tokens (${u.promptTokens} in / ${u.completionTokens} out${reasoning}) · ${cost}`
}

export default function App() {
  // [{ role: 'user' | 'assistant', content: string }]
  const [messages, setMessages] = useState([])
  const [input, setInput] = useState('')
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState(null)
  // Non-secret settings from the backend (model name, free-tier flag, limits).
  const [config, setConfig] = useState(null)
  // Structured-output summary: { data: {title, summary, keyPoints, sentiment, followUpQuestion}, usage }
  const [summary, setSummary] = useState(null)
  const [summarizing, setSummarizing] = useState(false)
  // Tokens spent outside chat replies (summaries), so the session total stays honest.
  const [extraTokens, setExtraTokens] = useState(0)
  const bottomRef = useRef(null)
  const inputRef = useRef(null)

  // Load config once when the page opens.
  useEffect(() => {
    fetch('/api/config')
      .then((res) => (res.ok ? res.json() : null))
      .then(setConfig)
      .catch(() => setConfig(null)) // header just won't show the model name
  }, [])

  // Clear = forget the conversation. Since history only lives in this state,
  // the next request starts fresh: the model has no memory of earlier messages.
  function clearConversation() {
    setMessages([])
    setError(null)
    setInput('')
    setSummary(null)
    setExtraTokens(0)
    inputRef.current?.focus()
  }

  // STRUCTURED OUTPUT: ask the backend for a JSON summary of the conversation.
  // A normal request/response (no streaming): the result is DATA we render as a
  // card, so it's only useful once complete.
  async function summarize() {
    setSummarizing(true)
    setError(null)
    try {
      const res = await fetch('/api/summary', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ messages: messages.map(({ role, content }) => ({ role, content })) }),
      })
      const data = await res.json().catch(() => null)
      if (!res.ok) throw new Error(data?.error ?? 'Server unreachable. Is the backend running on port 3001?')
      setSummary({ data: data.summary, usage: data.usage })
      setExtraTokens((t) => t + data.usage.totalTokens)
    } catch (err) {
      setError(err.message === 'Failed to fetch' ? 'Server unreachable. Is the backend running?' : err.message)
    } finally {
      setSummarizing(false)
    }
  }

  // Clicking the suggested follow-up puts it in the input box (user still decides to send).
  function askFollowUp(question) {
    setInput(question)
    inputRef.current?.focus()
  }

  // Auto-scroll to the newest message.
  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: 'smooth' })
  }, [messages, loading])

  async function sendMessage(e) {
    e.preventDefault()
    const text = input.trim()
    if (!text || loading || summarizing) return

    // Add the user's message to the history, then send the WHOLE history.
    // The model has no memory between requests — history is how it "remembers".
    const history = [...messages, { role: 'user', content: text }]
    // Add an EMPTY assistant message that streamed tokens will fill in.
    setMessages([...history, { role: 'assistant', content: '' }])
    setInput('')
    setError(null)
    setLoading(true)

    try {
      const res = await fetch('/api/chat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        // Send only role + content (no UI-only fields).
        body: JSON.stringify({
          messages: history.map(({ role, content }) => ({ role, content })),
        }),
      })
      // Validation errors come back as normal JSON (before streaming starts).
      // A non-JSON error means the Vite proxy couldn't reach Express at all.
      if (!res.ok) {
        const data = await res.json().catch(() => null)
        throw new Error(data?.error ?? 'Server unreachable. Is the backend running on port 3001?')
      }

      await readStream(res, (event, data) => {
        if (event === 'token') updateLastMessage((m) => ({ ...m, content: m.content + data.text }))
        if (event === 'tool') updateLastMessage((m) => ({ ...m, toolCalls: [...(m.toolCalls ?? []), data] }))
        if (event === 'usage') updateLastMessage((m) => ({ ...m, usage: data }))
        if (event === 'done') updateLastMessage((m) => ({ ...m, finishReason: data.finishReason }))
        if (event === 'error') throw new Error(data.message)
      })
    } catch (err) {
      setError(err.message === 'Failed to fetch' ? 'Server unreachable. Is the backend running?' : err.message)
      // Drop the assistant bubble if nothing was streamed into it.
      setMessages((prev) => {
        const last = prev.at(-1)
        return last?.role === 'assistant' && last.content === '' && !last.toolCalls ? prev.slice(0, -1) : prev
      })
    } finally {
      setLoading(false)
    }
  }

  // Immutably update the last message (the assistant reply being streamed).
  function updateLastMessage(update) {
    setMessages((prev) => [...prev.slice(0, -1), update(prev.at(-1))])
  }

  // Enter = send, Shift+Enter = new line.
  function handleKeyDown(e) {
    if (e.key === 'Enter' && !e.shiftKey) sendMessage(e)
  }

  // Session totals are DERIVED from the messages (no extra state to keep in sync),
  // so clearing the messages also resets them.
  const sessionTokens = messages.reduce((sum, m) => sum + (m.usage?.totalTokens ?? 0), 0) + extraTokens
  const freeTier = config?.freeTier ?? true
  const busy = loading || summarizing
  const hasConversation = messages.some((m) => m.content.trim())

  return (
    <div className="app">
      <header className="header">
        <div>
          <h1>AI Chat Assistant</h1>
          {config && (
            <div className="model">
              Model: {config.model} · few-shot {config.fewShot ? 'on' : 'off'}
            </div>
          )}
        </div>
        <div className="header-right">
          <div
            className="session-usage"
            title={
              freeTier
                ? 'Groq free tier: $0 while you stay within the free limits (approx. 30 requests/min, 8K tokens/min, 200K tokens/day). Usage beyond them is blocked (HTTP 429), not billed.'
                : 'Cost tracking for paid tiers is not implemented in this POC.'
            }
          >
            Session: {sessionTokens.toLocaleString()} tokens · Est. cost {freeTier ? '$0.00' : 'n/a'}{' '}
            {freeTier && <span className="free-tag">free tier ⓘ</span>}
          </div>
          <button className="header-btn" onClick={summarize} disabled={busy || !hasConversation}>
            {summarizing ? 'Summarizing…' : 'Summarize'}
          </button>
          <button
            className="header-btn"
            onClick={clearConversation}
            disabled={busy || (messages.length === 0 && !error)}
          >
            Clear
          </button>
        </div>
      </header>

      {/* Structured output rendered as UI: each JSON field goes to its own place */}
      {summary && (
        <section className="summary-card">
          <div className="summary-head">
            <strong>{summary.data.title}</strong>
            <span className={`sentiment ${summary.data.sentiment}`}>{summary.data.sentiment}</span>
            <button className="close-btn" onClick={() => setSummary(null)} aria-label="Close summary">
              ×
            </button>
          </div>
          <p>{summary.data.summary}</p>
          <ul>
            {summary.data.keyPoints.map((point, i) => (
              <li key={i}>{point}</li>
            ))}
          </ul>
          {summary.data.followUpQuestion && (
            <button className="follow-up" onClick={() => askFollowUp(summary.data.followUpQuestion)}>
              💡 Ask next: {summary.data.followUpQuestion}
            </button>
          )}
          <div className="usage">{formatUsage(summary.usage)}</div>
          <details>
            <summary>Raw JSON from the model</summary>
            <pre>{JSON.stringify(summary.data, null, 2)}</pre>
          </details>
        </section>
      )}

      <main className="messages">
        {messages.length === 0 && (
          <p className="empty">Say hi to Nova 👋 — try “What can you do?”</p>
        )}
        {messages.map((m, i) => (
          <div key={i} className={`bubble ${m.role}`}>
            {/* Tools the model asked us to run for this reply */}
            {m.toolCalls?.map((t, j) => (
              <div key={j} className={`tool-badge ${t.ok ? '' : 'failed'}`}>
                🧮 {t.name}({t.args?.expression ?? JSON.stringify(t.args)}) → {t.output}
              </div>
            ))}
            {/* Reasoning models "think" before the first token arrives. */}
            {loading && i === messages.length - 1 && m.content === '' ? (
              <span className="typing">Thinking…</span>
            ) : (
              m.content
            )}
            {m.finishReason === 'length' && (
              <span className="cutoff"> … (cut off: reached max tokens)</span>
            )}
            {/* Token usage reported by the API for this reply */}
            {m.usage && <div className="usage">{formatUsage(m.usage)}</div>}
          </div>
        ))}
        {error && <div className="bubble error">⚠️ {error}</div>}
        <div ref={bottomRef} />
      </main>

      <form className="composer" onSubmit={sendMessage}>
        <textarea
          ref={inputRef}
          value={input}
          onChange={(e) => setInput(e.target.value)}
          onKeyDown={handleKeyDown}
          placeholder="Type a message… (Enter to send, Shift+Enter for new line)"
          rows={2}
          maxLength={config?.maxInputChars ?? 2000}
          autoFocus
        />
        <button type="submit" disabled={busy || !input.trim()}>
          Send
        </button>
      </form>
      <p className="notice">Demo on a free AI tier — don’t share sensitive or confidential data.</p>
    </div>
  )
}
