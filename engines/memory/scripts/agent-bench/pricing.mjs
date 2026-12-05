#!/usr/bin/env node
// Monetary cost estimates for agent benchmark runs.
//
// Rates are USD per 1,000,000 tokens. Each entry records where its numbers came
// from and how well they are confirmed. Cost figures are ESTIMATES: they use list
// prices only (no batch, priority, regional, or long-context tiers), and cache
// writes are billed at the uncached input rate (see README "Pricing assumptions").
//
// Usage:
//   node scripts/agent-bench/pricing.mjs --self-test
//   node scripts/agent-bench/pricing.mjs --model gpt-6.2-sol --total 100000 --uncached 40000 --output 10000

import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

export const PRICING_AS_OF = '2026-12-06';

// rates: { input, cachedInput, output } in USD per 1M tokens.
// confidence:
//   'official'   - rate read from the provider's own announcement/pricing page
//   'secondary'  - rate reported by aggregators; not confirmed on the official page
export const PRICING_TABLE = {
  'gpt-6.2-sol': {
    rates: { input: 2.0, cachedInput: 0.1, output: 10.0 },
    confidence: 'secondary',
    pricingSource: 'OpenAI GPT-6.2 Sol list price as reported by third-party aggregators (pricepertoken.com, anotherwrapper.com, Dec 2026 snapshots); OpenAI pricing page not retrieved',
  },
  'gpt-6-luna': {
    rates: { input: 0.1, cachedInput: 0.01, output: 0.5 },
    confidence: 'secondary',
    pricingSource: 'OpenAI GPT-6 Luna model page cached-input rate ($0.01) and aggregator input/output rates ($0.10/$0.50); not confirmed on a retrieved official page',
  },
  'claude-haiku-4-5': {
    rates: { input: 1.0, cachedInput: 0.1, output: 5.0 },
    confidence: 'official-input-output',
    pricingSource: 'Anthropic Claude Haiku 4.5 announcement ($1 in / $5 out); cache-read $0.10 from secondary sources',
  },
  'claude-sonnet-4-6': {
    rates: { input: 3.0, cachedInput: 0.3, output: 15.0 },
    confidence: 'official-input-output',
    pricingSource: 'Anthropic Claude Sonnet 4.6 list price ($3 in / $15 out); cache-read $0.30 from secondary sources; one Anthropic PDF lists a conflicting $2.50/$12.50 tier, unresolved',
  },
};

// Aliases resolve to a canonical table key. Unknown models return costUsd: null.
const ALIASES = {
  'claude-haiku-4-5-20251001': 'claude-haiku-4-5',
  'claude-sonnet-4-6-20260217': 'claude-sonnet-4-6',
};

export function resolvePricing(model, table = PRICING_TABLE) {
  const key = ALIASES[model] ?? model;
  return table[key] ? { key, ...table[key] } : null;
}

function nonNegative(name, value) {
  if (!Number.isFinite(value) || value < 0) throw new TypeError(`${name} must be a non-negative finite number, got ${value}`);
  return value;
}

// totalTokens = all input tokens (cached + uncached) + output tokens (OpenAI/Codex convention).
// uncachedInputTokens = input tokens billed at the full input rate.
// cached input = totalTokens - outputTokens - uncachedInputTokens.
export function estimateCostUsd({ model, totalTokens, uncachedInputTokens, outputTokens }, table = PRICING_TABLE) {
  const total = nonNegative('totalTokens', totalTokens ?? 0);
  const output = nonNegative('outputTokens', outputTokens ?? 0);
  const uncached = nonNegative('uncachedInputTokens', uncachedInputTokens ?? 0);
  const entry = resolvePricing(model, table);
  if (!entry) {
    return {
      costUsd: null, inputCostUsd: null, cachedInputCostUsd: null, outputCostUsd: null,
      pricingSource: `no pricing entry for model "${model}"`, estimated: true,
    };
  }
  const input = Math.max(0, total - output);
  const cached = Math.max(0, input - uncached);
  const inputCostUsd = (uncached * entry.rates.input) / 1e6;
  const cachedInputCostUsd = (cached * entry.rates.cachedInput) / 1e6;
  const outputCostUsd = (output * entry.rates.output) / 1e6;
  return {
    costUsd: inputCostUsd + cachedInputCostUsd + outputCostUsd,
    inputCostUsd,
    cachedInputCostUsd,
    outputCostUsd,
    pricingSource: `${entry.pricingSource} [as of ${PRICING_AS_OF}; confidence=${entry.confidence}]`,
    estimated: true,
  };
}

// Optional override file: JSON object { "<model>": { "rates": {input,cachedInput,output}, "pricingSource": "..." } }
export function loadPricingOverride(path) {
  const raw = JSON.parse(readFileSync(path, 'utf8'));
  const merged = { ...PRICING_TABLE };
  for (const [model, entry] of Object.entries(raw)) {
    for (const k of ['input', 'cachedInput', 'output']) nonNegative(`${model}.rates.${k}`, entry?.rates?.[k]);
    merged[model] = { rates: entry.rates, confidence: 'user-override', pricingSource: entry.pricingSource ?? `user override from ${path}` };
  }
  return merged;
}

function selfTest() {
  const close = (a, b, msg) => { if (Math.abs(a - b) > 1e-12) throw new Error(`${msg}: expected ${b}, got ${a}`); };
  // gpt-6.2-sol: 100k total, 10k output => 90k input; 40k uncached => 50k cached.
  const g = estimateCostUsd({ model: 'gpt-6.2-sol', totalTokens: 100000, uncachedInputTokens: 40000, outputTokens: 10000 });
  close(g.inputCostUsd, 0.08, 'gpt input');
  close(g.cachedInputCostUsd, 0.005, 'gpt cached');
  close(g.outputCostUsd, 0.1, 'gpt output');
  close(g.costUsd, 0.185, 'gpt total');
  // claude-haiku-4-5 with no caching: all input billed at $1/M.
  const h = estimateCostUsd({ model: 'claude-haiku-4-5', totalTokens: 1000000, uncachedInputTokens: 1000000, outputTokens: 0 });
  close(h.costUsd, 1.0, 'haiku uncached');
  // Uncached larger than input is clamped: cached becomes 0, not negative.
  const c = estimateCostUsd({ model: 'claude-sonnet-4-6', totalTokens: 1000, uncachedInputTokens: 5000, outputTokens: 0 });
  close(c.cachedInputCostUsd, 0, 'clamp cached');
  // Unknown model yields null cost, never a fabricated number.
  const u = estimateCostUsd({ model: 'no-such-model', totalTokens: 10, uncachedInputTokens: 10, outputTokens: 0 });
  if (u.costUsd !== null || u.estimated !== true) throw new Error('unknown model must return costUsd null');
  // Invalid input throws.
  let threw = false; try { estimateCostUsd({ model: 'gpt-6.2-sol', totalTokens: -1 }); } catch { threw = true; }
  if (!threw) throw new Error('negative tokens must throw');
  console.log('pricing self-test PASS (5 groups)');
}

const isMain = process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  const { values } = parseArgs({
    options: {
      'self-test': { type: 'boolean' },
      model: { type: 'string' },
      total: { type: 'string' },
      uncached: { type: 'string' },
      output: { type: 'string' },
    },
  });
  if (values['self-test']) {
    selfTest();
  } else if (values.model) {
    console.log(JSON.stringify(estimateCostUsd({
      model: values.model,
      totalTokens: Number(values.total ?? 0),
      uncachedInputTokens: Number(values.uncached ?? 0),
      outputTokens: Number(values.output ?? 0),
    }), null, 2));
  } else {
    console.log(Object.entries(PRICING_TABLE).map(([m, e]) => `${m}: in=$${e.rates.input} cached=$${e.rates.cachedInput} out=$${e.rates.output} per 1M (${e.confidence})`).join('\n'));
  }
}
