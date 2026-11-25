// Phase 0 — Smoke test.
// Makes 2 small REAL requests to the provider to verify our assumptions
// BEFORE we build the app on top of them:
//   1. Plain streaming works, and where token usage appears in the stream.
//   2. Tool calling works WHILE streaming (tool_call deltas arrive in pieces).
//
// Run:  npm run smoke     (uses about 2 requests / ~1k tokens of free quota)

import OpenAI from 'openai';

const client = new OpenAI({
  apiKey: process.env.GROQ_API_KEY,
  baseURL: process.env.AI_BASE_URL,
  maxRetries: 0, // we want to SEE errors here, not hide them
});
const model = process.env.AI_MODEL;

const calculatorTool = {
  type: 'function',
  function: {
    name: 'calculator',
    description: 'Evaluate a math expression.',
    parameters: {
      type: 'object',
      properties: { expression: { type: 'string' } },
      required: ['expression'],
    },
  },
};

async function test(title, params) {
  console.log(`\n===== ${title} =====`);
  const stream = await client.chat.completions.create({
    model,
    stream: true,
    stream_options: { include_usage: true },
    reasoning_effort: process.env.AI_REASONING_EFFORT || 'low',
    max_tokens: 300,
    ...params,
  });

  let text = '';
  let chunkCount = 0;
  for await (const chunk of stream) {
    chunkCount++;
    const choice = chunk.choices?.[0];
    if (choice?.delta?.content) text += choice.delta.content;
    if (choice?.delta?.tool_calls) {
      console.log('tool_call delta:', JSON.stringify(choice.delta.tool_calls));
    }
    if (choice?.finish_reason) console.log('finish_reason:', choice.finish_reason);
    if (chunk.usage) console.log('chunk.usage:', JSON.stringify(chunk.usage));
    if (chunk.x_groq?.usage) console.log('chunk.x_groq.usage:', JSON.stringify(chunk.x_groq.usage));
  }
  console.log(`chunks received: ${chunkCount}`);
  if (text) console.log('text:', text);
}

try {
  console.log(`Model: ${model}  |  Base URL: ${process.env.AI_BASE_URL}`);
  await test('1. Plain streaming', {
    messages: [{ role: 'user', content: 'Say hello in exactly 5 words.' }],
  });
  await test('2. Streaming + tool calling', {
    messages: [{ role: 'user', content: 'What is 123 * 456? Use the calculator tool.' }],
    tools: [calculatorTool],
    tool_choice: 'auto',
  });
  console.log('\n✅ Smoke test finished.');
} catch (err) {
  console.error('\n❌ Request failed:', err.status ?? '', err.message);
  process.exit(1);
}
