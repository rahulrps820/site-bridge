import { config } from './config.js';
import { reserve, record, costUsd, GEMINI_PRICE, CLAUDE_PRICE } from './budget.js';
import { generateClaude, hasClaude } from './claude.js';

const BASE = 'https://generativelanguage.googleapis.com/v1beta/models';
const FALLBACKS = ['gemini-flash-lite-latest', 'gemini-2.5-flash-lite', 'gemini-flash-latest', 'gemini-2.5-flash'];
const resolved = new Map(); // requested model -> model that actually worked
const sleep = ms => new Promise(r => setTimeout(r, ms));
// Chat safety filters. Blocked replies are replaced by a polite message in agent.js.
const SAFETY_SETTINGS = ['HARM_CATEGORY_HARASSMENT', 'HARM_CATEGORY_HATE_SPEECH', 'HARM_CATEGORY_SEXUALLY_EXPLICIT', 'HARM_CATEGORY_DANGEROUS_CONTENT']
  .map(category => ({ category, threshold: 'BLOCK_MEDIUM_AND_ABOVE' }));
const BLOCKED_FINISH = new Set(['SAFETY', 'PROHIBITED_CONTENT', 'BLOCKLIST', 'SPII']);

export const hasGemini = () => Boolean(config.geminiKey);
export const hasKey = () => hasGemini() || hasClaude();

// After a billing or key failure (401/402/403), skip Gemini for a while instead of
// paying the round trip on every call; other failures fall back for that call only
const PARK_MS = 10 * 60_000;
let geminiParkedUntil = 0;

/**
 * One model call. Gemini first; if it fails (or has no key) and ANTHROPIC_API_KEY is set,
 * the same request goes to Claude. The result has the same shape either way.
 */
export async function generate(opts) {
  const useGemini = hasGemini() && Date.now() >= geminiParkedUntil;
  if (!useGemini && hasClaude()) return withUsd(await generateClaude(opts), CLAUDE_PRICE);
  try {
    return withUsd(await generateGemini(opts), GEMINI_PRICE);
  } catch (e) {
    if (e.code === 'BUDGET' || !hasClaude()) throw e;
    if ([401, 402, 403].includes(e.status)) {
      geminiParkedUntil = Date.now() + PARK_MS;
      console.warn(`[ai] Gemini unusable (${e.message}); using Claude for the next ${PARK_MS / 60_000} minutes`);
    } else {
      console.warn(`[ai] Gemini failed (${e.message}); falling back to Claude`);
    }
    try {
      return withUsd(await generateClaude(opts), CLAUDE_PRICE);
    } catch (e2) {
      if (e2.code === 'BUDGET') throw e2;
      // Keep Gemini's message first: callers match on it (see the history recovery in agent.js)
      throw Object.assign(new Error(`${e.message} | fallback: ${e2.message}`), { status: e.status });
    }
  }
}

const withUsd = (r, price) => ({ ...r, usd: costUsd(r.usage.input, r.usage.output, price) });

/**
 * One generateContent call over REST. Returns the raw parts (kept intact so thought
 * signatures survive multi-turn function calling), the plain text and token usage.
 */
async function generateGemini({ model = config.geminiModel, system, contents, tools, json = false, temperature = 0.3, maxOutputTokens, safety = false }) {
  if (!config.geminiKey) throw new Error('GEMINI_API_KEY is not set. Add it to the .env file and restart the server.');
  const body = { contents, generationConfig: { temperature } };
  if (system) body.systemInstruction = { parts: [{ text: system }] };
  if (tools?.length) body.tools = [{ functionDeclarations: tools }];
  if (json) body.generationConfig.responseMimeType = 'application/json';
  if (maxOutputTokens) body.generationConfig.maxOutputTokens = maxOutputTokens;
  if (safety) body.safetySettings = SAFETY_SETTINGS;

  const payload = JSON.stringify(body);
  reserve(payload.length, GEMINI_PRICE); // daily ₹ cap: refuse before spending anything
  const candidates = resolved.has(model) ? [resolved.get(model)] : [model, ...FALLBACKS.filter(m => m !== model)];
  let lastErr;
  for (const m of candidates) {
    for (let attempt = 0; attempt < 3; attempt++) {
      const res = await fetch(`${BASE}/${m}:generateContent`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-goog-api-key': config.geminiKey },
        body: payload,
        signal: AbortSignal.timeout(90000),
      });
      if (res.status === 404) { lastErr = new Error(`Gemini model "${m}" is not available`); break; }
      if ((res.status === 429 || res.status >= 500) && attempt < 2) { await sleep(1200 * (attempt + 1)); continue; }
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw Object.assign(new Error(`Gemini error ${res.status}: ${data.error?.message || res.statusText}`), { status: res.status });
      resolved.set(model, m);
      const cand = data.candidates?.[0];
      const parts = cand?.content?.parts || [];
      const u = data.usageMetadata || {};
      record(u.promptTokenCount || 0, (u.candidatesTokenCount || 0) + (u.thoughtsTokenCount || 0), GEMINI_PRICE);
      return {
        parts,
        text: parts.filter(p => p.text && !p.thought).map(p => p.text).join(''),
        usage: { input: u.promptTokenCount || 0, output: (u.candidatesTokenCount || 0) + (u.thoughtsTokenCount || 0) },
        model: m,
        finishReason: cand?.finishReason,
        blocked: data.promptFeedback?.blockReason || (BLOCKED_FINISH.has(cand?.finishReason) ? cand.finishReason : undefined),
      };
    }
  }
  throw lastErr || new Error('Gemini request failed');
}

/** Cost of one or more calls, from the usd each generate() result carries. */
export function costOf(usd) {
  return { usd, inr: usd * config.usdInr };
}

export function parseJson(text) {
  const t = text.trim().replace(/^```(?:json)?\s*/i, '').replace(/```$/, '');
  try { return JSON.parse(t); } catch { /* fall through */ }
  const m = t.match(/\{[\s\S]*\}/);
  if (m) { try { return JSON.parse(m[0]); } catch { /* fall through */ } }
  return null;
}
