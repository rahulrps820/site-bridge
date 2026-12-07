// Claude fallback for lib/gemini.js. The app keeps its conversation in Gemini's format
// ({ role: 'user' | 'model', parts: [{ text } | { functionCall } | { functionResponse }] }),
// so this module converts that to Claude messages and converts the reply back, and nothing
// else in the app (chat agent, guardrails, signed history) needs to know which model answered.
import Anthropic from '@anthropic-ai/sdk';
import { config } from './config.js';
import { reserve, record, CLAUDE_PRICE } from './budget.js';

let client;
const getClient = () => (client ||= new Anthropic({ apiKey: config.anthropicKey, timeout: 90_000, maxRetries: 2 }));

export const hasClaude = () => Boolean(config.anthropicKey);

const JSON_RULE = 'Reply with one valid JSON object only: no prose before or after it and no code fences.';
const TOOL_RULE = 'When you use a tool, you may say a brief sentence first. If no tool can do what the user asked, say so instead of guessing. Do not include internal or system XML tags in your response.';

// Claude tool ids allow only letters, digits, _ and -
const safeId = id => String(id).replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64);

/** Gemini contents -> Claude messages. Function calls without ids get stable positional ids. */
function toMessages(contents) {
  const messages = [];
  let open = []; // tool_use ids of the previous assistant turn, in order
  contents.forEach((turn, i) => {
    const content = [];
    if (turn.role === 'model') {
      let k = 0;
      open = [];
      for (const p of turn.parts || []) {
        if (p.thought) continue;
        if (typeof p.text === 'string' && p.text.trim()) content.push({ type: 'text', text: p.text });
        else if (p.functionCall) {
          const id = safeId(p.functionCall.id || `call_${i}_${k}`);
          k++;
          open.push(id);
          content.push({ type: 'tool_use', id, name: p.functionCall.name, input: p.functionCall.args && typeof p.functionCall.args === 'object' ? p.functionCall.args : {} });
        }
      }
      if (content.length) messages.push({ role: 'assistant', content });
      return;
    }
    let k = 0;
    const pending = new Set(open);
    for (const p of turn.parts || []) {
      if (typeof p.text === 'string' && p.text.trim()) content.push({ type: 'text', text: p.text });
      else if (p.functionResponse) {
        const fr = p.functionResponse;
        const id = fr.id ? safeId(fr.id) : open[k];
        k++;
        const body = JSON.stringify(fr.response ?? null);
        if (id && pending.delete(id)) content.unshift({ type: 'tool_result', tool_use_id: id, content: body });
        else content.push({ type: 'text', text: `Result of ${fr.name}: ${body}` }); // no matching call: keep it as plain context
      }
    }
    // Every tool call in the previous turn needs a result, or Claude rejects the history
    for (const id of pending) content.unshift({ type: 'tool_result', tool_use_id: id, content: '{"ok":false,"error":"No result"}', is_error: true });
    open = [];
    if (content.length) messages.push({ role: 'user', content });
  });
  while (messages.length && messages[0].role !== 'user') messages.shift();
  return messages;
}

/**
 * Same contract as gemini.generate: returns { parts, text, usage, model, finishReason, blocked }
 * with parts in Gemini's shape, so callers can't tell the two apart.
 */
export async function generateClaude({ system, contents, tools, json = false, maxOutputTokens }) {
  if (!config.anthropicKey) throw new Error('ANTHROPIC_API_KEY is not set.');
  const systemText = [system, tools?.length ? TOOL_RULE : '', json ? JSON_RULE : ''].filter(Boolean).join('\n\n');
  const params = {
    model: config.anthropicModel,
    max_tokens: maxOutputTokens || 4096,
    // Thinking off and low effort: these are short chat turns and one structured extraction,
    // and with no thinking blocks the converted history never has signed blocks to keep intact
    thinking: { type: 'disabled' },
    output_config: { effort: 'low' },
    messages: toMessages(contents),
    ...(systemText ? { system: systemText } : {}),
    ...(tools?.length ? { tools: tools.map(t => ({ name: t.name, description: t.description, input_schema: t.parameters || { type: 'object', properties: {} } })) } : {}),
  };
  reserve(JSON.stringify(params).length, CLAUDE_PRICE); // daily ₹ cap: refuse before spending anything

  let res;
  try {
    res = await getClient().messages.create(params);
  } catch (e) {
    if (e instanceof Anthropic.APIError) throw Object.assign(new Error(`Claude error ${e.status ?? ''}: ${e.message}`), { status: e.status });
    throw e;
  }
  const input = (res.usage?.input_tokens || 0) + (res.usage?.cache_read_input_tokens || 0) + (res.usage?.cache_creation_input_tokens || 0);
  const output = res.usage?.output_tokens || 0;
  record(input, output, CLAUDE_PRICE);

  const parts = [];
  for (const b of res.content) {
    if (b.type === 'text' && b.text) parts.push({ text: b.text });
    else if (b.type === 'tool_use') parts.push({ functionCall: { id: b.id, name: b.name, args: b.input ?? {} } });
  }
  return {
    parts,
    text: parts.filter(p => p.text).map(p => p.text).join(''),
    usage: { input, output },
    model: res.model || config.anthropicModel,
    finishReason: res.stop_reason,
    blocked: res.stop_reason === 'refusal' ? (res.stop_details?.category || 'REFUSAL') : undefined,
  };
}
