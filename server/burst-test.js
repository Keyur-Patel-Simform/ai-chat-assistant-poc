// burst-test.js — Demo for rate limiting + exponential backoff.
//
// Fires N chat requests at the SAME time to exceed the free tier's
// ~30 requests/minute limit. Watch the server console / logs/ai.log for
// "ai.retry" lines, then see how many requests still succeeded.
//
// Run (backend must be running):  npm run burst          (default 35 requests)
//                                 npm run burst -- 40
// Uses roughly 12–15K tokens of the free daily quota. Wait ~1 minute before
// using the chat again so the per-minute limit resets.

const N = Number(process.argv[2] ?? 35);
const PORT = process.env.PORT ?? 3001;
const started = Date.now();

async function sendOne(i) {
  const res = await fetch(`http://localhost:${PORT}/api/chat`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ messages: [{ role: 'user', content: `Reply with just the number ${i}.` }] }),
  });
  const raw = await res.text();
  const error = raw.match(/event: error\ndata: (.*)/)?.[1];
  return { ms: Date.now() - started, error: error ? JSON.parse(error) : null };
}

console.log(`Sending ${N} requests at once to http://localhost:${PORT}/api/chat ...`);
const results = await Promise.all(Array.from({ length: N }, (_, i) => sendOne(i + 1)));

const ok = results.filter((r) => !r.error);
const failed = results.filter((r) => r.error);
console.log(`\n✅ Succeeded: ${ok.length}/${N}  (slowest took ${Math.max(0, ...ok.map((r) => r.ms))} ms, thanks to retries)`);
if (failed.length) {
  console.log(`❌ Failed after all retries: ${failed.length}`);
  console.log(`   Example message shown to the user: "${failed[0].error.message}"`);
}
console.log('\nSee the retries:  grep ai.retry logs/ai.log | tail');
