// tools.js — Tools the model is allowed to call (function calling).
//
// Two parts per tool:
//   1. A JSON SCHEMA sent to the model: it describes WHAT the tool does and
//      WHICH arguments it takes. The model reads this to decide when to use it.
//   2. The real FUNCTION, run by OUR server. The model never executes code —
//      it only asks us to run a tool, and we decide whether/how to do it.

import { create, all } from 'mathjs';

// --- Safe math evaluator ---------------------------------------------------
// NEVER use JavaScript's eval() on model output: it could run any code.
// mathjs parses math expressions in a sandbox. We also disable the functions
// mathjs documents as risky for untrusted input (official hardening pattern).
const math = create(all);
const safeEvaluate = math.evaluate;
const disabled = (name) => () => {
  throw new Error(`Function ${name} is disabled`);
};
math.import(
  Object.fromEntries(
    ['import', 'createUnit', 'reviver', 'evaluate', 'parse', 'simplify', 'derivative', 'resolve'].map(
      (name) => [name, disabled(name)],
    ),
  ),
  { override: true },
);

const MAX_EXPRESSION_LENGTH = 200;

function calculator({ expression }) {
  if (typeof expression !== 'string' || !expression.trim()) {
    throw new Error('"expression" must be a non-empty string');
  }
  if (expression.length > MAX_EXPRESSION_LENGTH) {
    throw new Error(`Expression too long (max ${MAX_EXPRESSION_LENGTH} characters)`);
  }
  const result = safeEvaluate(expression);
  // precision 14 avoids 0.1+0.2 = 0.30000000000000004.
  // upperExp/lowerExp keep normal numbers out of exponent form (152881, not 1.52881e+5).
  return math.format(result, { precision: 14, lowerExp: -9, upperExp: 21 });
}

// --- Tool definitions sent to the model --------------------------------------
export const tools = [
  {
    type: 'function',
    function: {
      name: 'calculator',
      description:
        'Evaluate a math expression and return the exact result. ' +
        'Use for ANY arithmetic, percentages, powers, roots, or unit-free math.',
      parameters: {
        type: 'object',
        properties: {
          expression: {
            type: 'string',
            description: 'A math expression, e.g. "0.18 * 2450 + 75", "sqrt(144) * 3", "2^10".',
          },
        },
        required: ['expression'],
      },
    },
  },
];

const implementations = { calculator };

/**
 * Run a tool the model asked for.
 * ALWAYS returns a string (tool results are sent back to the model as text).
 * Errors are returned as text too, so the model can explain or retry.
 */
export function runTool(name, argsJson) {
  const fn = implementations[name];
  if (!fn) return { ok: false, output: `Error: unknown tool "${name}"` };

  let args;
  try {
    args = JSON.parse(argsJson || '{}'); // arguments arrive as a JSON STRING
  } catch {
    return { ok: false, output: 'Error: arguments are not valid JSON' };
  }

  try {
    return { ok: true, args, output: String(fn(args)) };
  } catch (err) {
    return { ok: false, args, output: `Error: ${err.message}` };
  }
}
