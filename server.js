import express from 'express';
import crypto from 'node:crypto';
import path from 'node:path';
import { config, previewOriginFor, demoPageFor } from './lib/config.js';
import { buildSite } from './lib/builder.js';
import { getSite, getIndex, listSites, deleteSite, storageKind } from './lib/store.js';
import { handleMcp, publicTools } from './lib/mcp.js';
import { wordpressPlugin, knowledgeMarkdown, knowledgeJson, pluginSlug } from './lib/package.js';
import { chatTurn } from './lib/agent.js';
import { llmsTxt } from './lib/knowledge.js';
import { sendToAgenticOrg, agenticOrgReady } from './lib/agenticorg.js';
import { createPreviewApp } from './lib/proxy.js';
import { hasKey, hasGemini } from './lib/gemini.js';
import { hasClaude } from './lib/claude.js';
import { rateLimiter, cleanText } from './lib/guardrails.js';
import { spend } from './lib/budget.js';
import { track, usageStats, authConfig, userFrom, recentHandoffs, registeredUsers } from './lib/usage.js';
import { payConfig, paymentsReady, balance, claim, startDemo, paymentStats, setPaymentStatus, isUnlimited, useChat } from './lib/payments.js';
import { signPass, verifyPass } from './lib/guardrails.js';
import { sendLoginEmail } from './lib/authmail.js';
import crypto2 from 'node:crypto';

// One failed request (a slow website in the preview, a dropped connection) must never stop the server
process.on('unhandledRejection', e => console.error('[unhandled]', e?.name || '', e?.message || e));
process.on('uncaughtException', e => console.error('[uncaught]', e?.name || '', e?.message || e));

const app = express();
app.disable('x-powered-by');

// Live demo host on Vercel: /__sb/* is Site Bridge itself (API for the demo page), everything
// else is the client's site through the proxy
if (config.demoHost) {
  const demo = createPreviewApp({ byCookie: true });
  app.use((req, res, next) => {
    const host = String(req.headers['x-forwarded-host'] || req.headers.host || '').toLowerCase().split(':')[0];
    if (host !== config.demoHost) return next();
    if (req.url.startsWith('/__sb/api/')) { req.url = req.url.slice(5); return next(); }
    return demo(req, res, next);
  });
}
if (config.trustProxy) app.set('trust proxy', config.trustProxy);
app.use(express.json({ limit: '4mb' }));

const cors = (req, res, next) => {
  res.setHeader('access-control-allow-origin', '*');
  res.setHeader('access-control-allow-headers', 'content-type, mcp-session-id, mcp-protocol-version, authorization, x-sb-visitor, x-sb-pass, x-sb-key');
  res.setHeader('access-control-allow-methods', 'GET, POST, DELETE, OPTIONS');
  res.setHeader('access-control-expose-headers', 'mcp-session-id');
  if (req.method === 'OPTIONS') return res.status(204).end();
  next();
};

app.use(express.static(path.join(config.root, 'public'), {
  setHeaders: res => res.setHeader('access-control-allow-origin', '*'),
}));

// ---------- build jobs (crawl + understand) with live progress over SSE ----------

const jobs = new Map();

// One shared password (DEMO_PASSWORD) unlocks scanning and live demos. Unset: everything is open.
const DEMO_PASSWORD = process.env.DEMO_PASSWORD || '';
// Team password (TEAM_PASSWORD): everything DEMO_PASSWORD opens, plus unlimited live-demo questions
const TEAM_PASSWORD = process.env.TEAM_PASSWORD || '';
const sameSecret = (got, want) => crypto.timingSafeEqual(crypto.createHash('sha256').update(String(got || '')).digest(), crypto.createHash('sha256').update(want).digest());
const keyOfReq = req => req.headers['x-sb-key'] || req.body?.password || '';
const isTeam = req => Boolean(TEAM_PASSWORD) && sameSecret(keyOfReq(req), TEAM_PASSWORD);
const keyLimit = rateLimiter({ perMinute: 10, perHour: 60, keyOf: req => `key:${req.ip}`, message: 'Too many tries. Please wait a minute.' });
function passwordOk(req) {
  if (!DEMO_PASSWORD) return true;
  return sameSecret(keyOfReq(req), DEMO_PASSWORD) || isTeam(req);
}
// The right password is never rate limited (unlimited demos); only wrong guesses are
function needPassword(req, res, next) {
  if (passwordOk(req)) return next();
  keyLimit(req, res, () => res.status(401).json({ error: 'Wrong password.', password: true }));
}
app.post('/api/access/check', needPassword, (req, res) => res.json({ ok: true, team: isTeam(req) }));

// Scan with progress streamed back in the same response (works on serverless hosts too)
app.post('/api/build/stream', needPassword, async (req, res) => {
  const url = String(req.body?.url || '').trim();
  if (!url) return res.status(400).json({ error: 'Paste a website URL first' });
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache, no-transform', connection: 'keep-alive', 'x-accel-buffering': 'no' });
  const send = ev => { try { res.write(`data: ${JSON.stringify({ t: Date.now(), ...ev })}\n\n`); } catch { /* client left */ } };
  const ping = setInterval(() => { try { res.write(': ping\n\n'); } catch { /* client left */ } }, 10000);
  try {
    const site = await buildSite(url, { maxPages: config.maxPages, onProgress: send });
    send({ stage: 'done', message: 'Your agentic website is ready', siteId: site.id });
    track(req, 'scan', { siteId: site.id, meta: { url: site.startUrl, pages: site.stats.pages } });
  } catch (e) {
    send({ stage: 'error', message: e.message });
    track(req, 'scan_failed', { meta: { url: url.slice(0, 200) } });
  } finally {
    clearInterval(ping);
    res.end();
  }
});

app.post('/api/build', needPassword, (req, res) => {
  const url = String(req.body?.url || '').trim();
  if (!url) return res.status(400).json({ error: 'Paste a website URL first' });
  const maxPages = Math.min(Math.max(Number(req.body?.maxPages) || config.maxPages, 3), 100);
  const id = crypto.randomUUID();
  const job = { id, events: [], listeners: new Set(), done: false };
  jobs.set(id, job);
  const emit = ev => {
    const e = { t: Date.now(), ...ev };
    job.events.push(e);
    for (const l of job.listeners) l(e);
  };
  buildSite(url, { maxPages, onProgress: emit })
    .then(site => emit({ stage: 'done', message: 'Your agentic website is ready', siteId: site.id }))
    .catch(e => emit({ stage: 'error', message: e.message }))
    .finally(() => { job.done = true; setTimeout(() => jobs.delete(id), 10 * 60_000); });
  res.json({ jobId: id });
});

app.get('/api/jobs/:id/events', (req, res) => {
  const job = jobs.get(req.params.id);
  if (!job) return res.status(404).end();
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
  const send = e => res.write(`data: ${JSON.stringify(e)}\n\n`);
  job.events.forEach(send);
  if (job.done) return res.end();
  const l = e => { send(e); if (e.stage === 'done' || e.stage === 'error') res.end(); };
  job.listeners.add(l);
  req.on('close', () => job.listeners.delete(l));
});

// ---------- sites ----------

function siteLinks(site) {
  return {
    preview: demoPageFor(site.id),
    proxy: previewOriginFor(site.id),
    mcp: `${config.publicUrl}/mcp/${site.id}`,
    llms: `${config.publicUrl}/sites/${site.id}/llms.txt`,
    manifest: `${config.publicUrl}/sites/${site.id}/agent.json`,
    widget: `<script src="${config.publicUrl}/widget.js" data-site="${site.id}" defer></script>`,
    wordpress: `${config.publicUrl}/sites/${site.id}/wordpress.zip`,
    knowledgeMd: `${config.publicUrl}/sites/${site.id}/knowledge.md`,
    knowledgeJson: `${config.publicUrl}/sites/${site.id}/knowledge.json`,
  };
}

// auth holds only the public URL and publishable key; secret keys never leave the server
app.get('/api/status', (req, res) => res.json({ ai: hasKey(), aiProviders: { gemini: hasGemini(), claude: hasClaude() }, contact: process.env.CONTACT_EMAIL || null, contactUrl: config.contactUrl || null, spend: spend(), password: Boolean(DEMO_PASSWORD), storage: storageKind, chatSecret: Boolean(config.chatSecret), agenticorg: agenticOrgReady,
  payments: paymentsReady ? { upiId: payConfig.upiId, payee: payConfig.payee, amount: payConfig.amount, credits: payConfig.credits, free: payConfig.free } : null }));
app.get('/api/sites', needPassword, async (req, res) => res.json(await listSites()));

// Email sign-in: sends a one-time link through Resend (5 requests per 10 minutes per IP)
const authLimit = rateLimiter({ perMinute: 3, perHour: 12, keyOf: req => `auth:${req.ip}`, message: 'Too many sign-in requests. Please wait a few minutes.' });
app.post('/api/auth/email', authLimit, async (req, res) => {
  const origin = config.onVercel ? config.publicUrl : `${req.protocol}://${req.get('host')}`;
  const r = await sendLoginEmail(req.body?.email, origin).catch(e => ({ ok: false, status: 500, error: 'Could not send the email right now.', e }));
  if (r.e) console.error('[auth]', r.e.message);
  res.status(r.ok ? 200 : r.status).json(r.ok ? { ok: true } : { error: r.error });
});

// Live demo credits and UPI payments (signed-in users only)
const payLimit = rateLimiter({ perMinute: 10, perHour: 60, keyOf: req => `pay:${req.ip}`, message: 'Too many attempts. Please wait a minute.' });
async function needUser(req, res) {
  const user = await userFrom(req);
  if (!user) res.status(401).json({ error: 'Please sign in first.' });
  return user;
}
app.post('/api/me/credits', payLimit, async (req, res) => {
  const user = await needUser(req, res); if (!user) return;
  res.json({ balance: isUnlimited(user) ? { paid: 0, used: 0, free: 0, left: 9999, unlimited: true } : await balance(user.id) });
});
app.post('/api/pay/claim', payLimit, async (req, res) => {
  const user = await needUser(req, res); if (!user) return;
  try { const r = await claim(user, req.body?.utr); res.status(r.ok ? 200 : r.status).json(r.ok ? r : { error: r.error }); }
  catch (e) { console.error('[pay]', e.message); res.status(500).json({ error: 'Could not record the payment right now.' }); }
});
app.post('/api/demo/start/:id', needPassword, async (req, res) => {
  const site = await getSite(req.params.id);
  if (!site) return res.status(404).json({ error: 'This site has not been scanned.' });
  // A 30-day pass for this site: the demo address only opens with it
  track(req, 'demo_open', { siteId: site.id });
  res.json({ ok: true, team: isTeam(req), pass: signPass({ u: isTeam(req) ? 'team' : 'shared', s: site.id, m: '', e: Date.now() + 30 * 24 * 3600_000 }) });
});
// Team unlock from inside a live demo panel (works on any origin, including local previews)
app.options('/api/demo/team/:id', cors);
app.post('/api/demo/team/:id', cors, async (req, res) => {
  if (!isTeam(req)) return keyLimit(req, res, () => res.status(401).json({ error: 'That team password is not right.' }));
  const site = await getSite(req.params.id);
  if (!site) return res.status(404).json({ error: 'This site has not been scanned.' });
  res.json({ ok: true, team: true, pass: signPass({ u: 'team', s: site.id, m: '', e: Date.now() + 30 * 24 * 3600_000 }) });
});

// Anonymous usage: the browser reports visits; the admin page reads the totals
app.options('/api/track', cors);
app.post('/api/track', cors, (req, res) => {
  const kind = String(req.body?.kind || '');
  if (kind === 'visit' || kind === 'results_view') track(req, kind, { siteId: typeof req.body?.siteId === 'string' ? req.body.siteId.slice(0, 80) : null });
  res.status(204).end();
});
app.get('/api/admin/usage', async (req, res) => {
  const want = process.env.ADMIN_KEY || '';
  const got = String(req.headers['x-admin-key'] || '');
  const ok = want.length >= 12 && got.length === want.length && crypto2.timingSafeEqual(Buffer.from(got), Buffer.from(want));
  if (!ok) return res.status(401).json({ error: want ? 'Wrong admin key.' : 'Set ADMIN_KEY on the server first.' });
  try { res.json({ ...(await usageStats()), payments: await paymentStats().catch(() => null), handoffs: await recentHandoffs(), users: await registeredUsers() }); } catch (e) { console.error('[usage]', e.message); res.status(500).json({ error: 'Could not read usage data.' }); }
});
// Admin: remove a registered user (signs them out everywhere and deletes the account)
app.post('/api/admin/users/:id/remove', async (req, res) => {
  const want = process.env.ADMIN_KEY || '';
  const got = String(req.headers['x-admin-key'] || '');
  if (!(want.length >= 12 && got.length === want.length && crypto2.timingSafeEqual(Buffer.from(got), Buffer.from(want)))) return res.status(401).json({ error: 'Wrong admin key.' });
  const id = String(req.params.id || '');
  if (!/^[0-9a-f-]{36}$/i.test(id)) return res.status(400).json({ error: 'Bad user id.' });
  const url = (process.env.SUPABASE_URL || '').replace(/\/$/, ''), key = process.env.SUPABASE_SECRET_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY || '';
  if (!url || !key) return res.status(503).json({ error: 'Accounts are not connected.' });
  const h = { apikey: key }; if (key.split('.').length === 3) h.authorization = `Bearer ${key}`;
  const r = await fetch(`${url}/auth/v1/admin/users/${id}`, { method: 'DELETE', headers: h }).catch(() => null);
  if (!r || !r.ok) return res.status(502).json({ error: 'Could not remove the user.' });
  res.json({ ok: true });
});

app.post('/api/admin/payments/:id', async (req, res) => {
  const want = process.env.ADMIN_KEY || '';
  const got = String(req.headers['x-admin-key'] || '');
  if (!(want.length >= 12 && got.length === want.length && crypto2.timingSafeEqual(Buffer.from(got), Buffer.from(want)))) return res.status(401).json({ error: 'Wrong admin key.' });
  res.json({ ok: await setPaymentStatus(req.params.id, String(req.body?.status || '')) });
});
app.get('/usage', (req, res) => res.sendFile(path.join(config.root, 'public', 'usage.html'), err => { if (err && !res.headersSent) res.redirect(302, '/usage.html'); }));

app.get('/api/sites/:id', needPassword, async (req, res) => {
  const site = await getSite(req.params.id);
  if (!site) return res.status(404).json({ error: 'Not found' });
  const { pages, chunks, shared, cost, ...rest } = site;
  res.json({
    ...rest,
    pageList: pages.map(p => ({ url: p.url, title: p.title, forms: p.forms.length, words: p.text.split(/\s+/).length })),
    tools: publicTools(site),
    links: siteLinks(site),
  });
});

app.delete('/api/sites/:id', needPassword, async (req, res) => { await deleteSite(req.params.id); res.json({ ok: true }); });

// Push this site's knowledge into the Pine Labs AgenticOrg knowledge base
const aoLimit = rateLimiter({ perMinute: 4, perHour: 40, keyOf: req => `ao:${req.ip}`, message: 'Please wait a moment before sending again.' });
app.post('/api/sites/:id/agenticorg', aoLimit, async (req, res) => {
  const site = await getSite(req.params.id);
  if (!site) return res.status(404).json({ error: 'Not found' });
  try {
    const r = await sendToAgenticOrg(site);
    res.status(r.ok ? 200 : r.status || 502).json(r.ok ? r : { error: r.error });
  } catch (e) {
    console.error('[agenticorg]', e.message);
    res.status(502).json({ error: 'Could not reach AgenticOrg right now.' });
  }
});

// Public config for the chat panel and the embeddable widget
app.get('/api/sites/:id/public', cors, async (req, res) => {
  const site = await getSite(req.params.id);
  if (!site) return res.status(404).json({ error: 'Not found' });
  const m = site.manifest;
  res.json({
    id: site.id, name: m.name, origin: site.origin, startUrl: site.startUrl, favicon: site.favicon,
    themeColor: site.themeColor, greeting: m.greeting, suggestions: m.suggested_questions,
    previewOrigin: config.previewEnabled ? previewOriginFor(site.id) : null, ai: hasKey(), appUrl: config.publicUrl,
    demo: { limit: config.demoQuestionLimit, questions: demoQuestions(site), contactUrl: contactUrlFor(site) },
  });
});

// ---------- live demo rules ----------
// In a live demo the visitor picks from the recommended questions, DEMO_QUESTION_LIMIT times,
// then is pointed to the team for setup. The agent embedded on a customer's own site is unlimited.
const norm = s => String(s || '').trim().replace(/\s+/g, ' ').toLowerCase();
function demoQuestions(site) {
  const m = site.manifest;
  const own = (m.suggested_questions || []).map(q => String(q || '').trim()).filter(Boolean);
  const fallback = [`What does ${m.name} offer?`, `How can I contact ${m.name}?`, `Where do I start on this website?`];
  return [...new Set([...own, ...fallback])].slice(0, Math.max(4, own.length));
}
function contactUrlFor(site) {
  if (config.contactUrl) return config.contactUrl;
  if (config.contactEmail) {
    const subject = `Set up Site Bridge for ${site.manifest.name}`;
    const body = `Hi team,\n\nI tried the Site Bridge live demo for ${site.origin} and would like to set it up on our website.\n\n`;
    return `mailto:${config.contactEmail}?subject=${encodeURIComponent(subject)}&body=${encodeURIComponent(body)}`;
  }
  return `${config.publicUrl}/#contact`;
}
/** A chat request made from the live demo page (not from the widget on a customer's own site). */
function isDemoRequest(req, siteId) {
  const origin = String(req.headers.origin || '').toLowerCase().replace(/\/$/, '');
  if (!origin) return false;
  if (config.demoHost) return origin === `https://${config.demoHost}`;
  return origin === previewOriginFor(siteId).toLowerCase().replace(/\/$/, '');
}
/** Visitor questions so far in a conversation: user turns with typed text, not tool results. */
function questionsAsked(contents) {
  return (Array.isArray(contents) ? contents : []).filter(t => t?.role === 'user' && t.parts?.some(p => typeof p?.text === 'string') && !t.parts.some(p => p?.functionResponse)).length;
}

// Chat guardrails: per-visitor and per-site rate limits here; input validation, signed
// history, prompt-injection and leak defences in lib/guardrails.js via chatTurn.
const chatLimitByIp = rateLimiter({ perMinute: config.chatRatePerMin, perHour: config.chatRatePerHour, keyOf: req => req.ip });
const chatLimitBySite = rateLimiter({
  perMinute: config.chatSiteRatePerMin, perHour: config.chatSiteRatePerHour,
  keyOf: req => `site:${req.body?.siteId || ''}`,
  message: 'The assistant is very busy right now. Please try again in a few minutes.',
});
// Live demos opened with the shared password are unlimited: skip the chat rate limits for them
const demoUnlimited = limit => (req, res, next) => {
  const pass = verifyPass(req.headers['x-sb-pass']);
  if (pass && (pass.u === 'shared' || pass.u === 'team') && pass.s === req.body?.siteId) return next();
  return limit(req, res, next);
};

app.options('/api/chat', cors);
app.post('/api/chat', cors, demoUnlimited(chatLimitByIp), demoUnlimited(chatLimitBySite), async (req, res) => {
  const { siteId, contents, token, currentUrl, title, lang } = req.body || {};
  if (typeof siteId !== 'string') return res.status(400).json({ error: 'Unknown site' });
  const [site, index] = await Promise.all([getSite(siteId), getIndex(siteId)]);
  if (!site) return res.status(404).json({ error: 'Unknown site' });
  try {
    // Count a chat message when the visitor typed something (not for the agent's own page steps)
    const lastTurn = Array.isArray(contents) ? contents[contents.length - 1] : null;
    const typed = lastTurn?.role === 'user' && lastTurn.parts?.some(p => typeof p?.text === 'string');
    // Live demos on the demo address need a demo pass (issued for the password)
    if (config.demoHost && String(req.headers.origin || '').toLowerCase() === `https://${config.demoHost}`) {
      const pass = verifyPass(req.headers['x-sb-pass']);
      if (!pass || pass.s !== siteId) return res.status(401).json({ error: 'Please open this live demo from Site Bridge with the demo password.' });
    }
    // Live demo: recommended questions only, DEMO_QUESTION_LIMIT of them
    const teamPass = verifyPass(req.headers['x-sb-pass']);
    const unlimited = teamPass && teamPass.u === 'team' && teamPass.s === siteId;
    if (typed && !unlimited && config.demoQuestionLimit > 0 && isDemoRequest(req, siteId)) {
      const asked = lastTurn.parts.find(p => typeof p?.text === 'string').text;
      if (!demoQuestions(site).some(q => norm(q) === norm(asked))) {
        return res.status(403).json({ error: 'In the demo, please pick one of the suggested questions.', demo: true });
      }
      if (questionsAsked(contents) > config.demoQuestionLimit) {
        return res.status(402).json({ error: 'That was the last demo question. Contact our team to set this agent up on your website.', demo: true, demoOver: true, contactUrl: contactUrlFor(site) });
      }
    }
    if (lastTurn?.role === 'user' && lastTurn.parts?.some(p => typeof p?.text === 'string')) track(req, 'chat', { siteId });
    res.json(await chatTurn(site, index, { contents, token, currentUrl: cleanText(currentUrl, 2000), title: cleanText(title, 300), lang: cleanText(lang, 40) }));
  } catch (e) {
    if (e.code === 'EXPIRED') return res.status(409).json({ error: e.message, reset: true });
    if (e.code === 'BAD_REQUEST') return res.status(400).json({ error: e.message });
    // Daily spend cap reached: visitors get a polite note, never the budget or cost
    if (e.code === 'BUDGET') return res.status(503).json({ error: 'The assistant is taking a short break. Please try again a little later.' });
    console.error('[chat]', e.message);
    res.status(500).json({ error: 'The assistant is unavailable right now.' });
  }
});

// ---------- agent-readable outputs ----------

// Downloads: the WordPress plugin (installs the agent) and the knowledge base
app.get('/sites/:id/wordpress.zip', async (req, res) => {
  const site = await getSite(req.params.id);
  if (!site) return res.status(404).type('text').send('Not found');
  track(req, 'download', { siteId: site.id, meta: { kind: 'wordpress' } });
  res.setHeader('content-disposition', `attachment; filename="${pluginSlug(site)}.zip"`);
  res.type('application/zip').send(wordpressPlugin(site, config.publicUrl));
});
app.get('/sites/:id/knowledge.md', async (req, res) => {
  const site = await getSite(req.params.id);
  if (!site) return res.status(404).type('text').send('Not found');
  res.setHeader('content-disposition', `attachment; filename="${site.id}-knowledge.md"`);
  res.type('text/markdown; charset=utf-8').send(knowledgeMarkdown(site));
});
app.get('/sites/:id/knowledge.json', async (req, res) => {
  const site = await getSite(req.params.id);
  if (!site) return res.status(404).json({ error: 'Not found' });
  res.setHeader('content-disposition', `attachment; filename="${site.id}-knowledge.json"`);
  res.type('application/json; charset=utf-8').send(JSON.stringify(knowledgeJson(site), null, 2));
});

app.get('/sites/:id/llms.txt', async (req, res) => {
  const site = await getSite(req.params.id);
  if (!site) return res.status(404).type('text').send('Not found');
  res.type('text/plain; charset=utf-8').send(llmsTxt(site));
});

app.get('/sites/:id/agent.json', cors, async (req, res) => {
  const site = await getSite(req.params.id);
  if (!site) return res.status(404).json({ error: 'Not found' });
  res.json({ schema: 'sitebridge/1', site: site.origin, ...site.manifest, mcp: siteLinks(site).mcp, tools: publicTools(site) });
});

// MCP over Streamable HTTP (stateless JSON responses)
app.options('/mcp/:id', cors);
app.get('/mcp/:id', cors, (req, res) => res.status(405).set('allow', 'POST').json({ error: 'Use POST with JSON-RPC 2.0 (MCP Streamable HTTP).' }));
app.delete('/mcp/:id', cors, (req, res) => res.status(405).end());
app.post('/mcp/:id', cors, async (req, res) => {
  const [site, index] = await Promise.all([getSite(req.params.id), getIndex(req.params.id)]);
  if (!site) return res.status(404).json({ jsonrpc: '2.0', id: null, error: { code: -32001, message: 'Unknown site' } });
  const out = handleMcp(site, index, req.body);
  if (!out) return res.status(202).end();
  res.json(out);
});

// ---------- pages ----------

// Home page. On Vercel, public/ is served by the CDN and may not be inside the function, so fall
// back to that copy when the file isn't here.
app.get('/', (req, res) => res.sendFile(path.join(config.root, 'public', 'index.html'), err => { if (err && !res.headersSent) res.redirect(302, '/index.html'); }));
app.get('/preview/:id', (req, res) => res.sendFile(path.join(config.root, 'public', 'preview.html')));
app.get('/sites/:id', (req, res) => res.sendFile(path.join(config.root, 'public', 'index.html')));

const portError = port => e => {
  console.error(e.code === 'EADDRINUSE' ? `\n  Port ${port} is already in use. Set PORT / PREVIEW_PORT in .env to free ports.\n` : e);
  process.exit(1);
};
export default app;

// On Vercel the platform runs the app; locally we listen on our own ports
if (!config.onVercel) app.listen(config.port, () => {
  console.log(`\n  Site Bridge       ${config.publicUrl}`);
  console.log(`  Live previews  ${previewOriginFor('<site-id>')}`);
  const sp = spend();
  console.log(`  Daily budget   ₹${sp.inr} of ₹${sp.budget} used today`);
  console.log(`  Gemini         ${hasKey() ? `ready (${config.geminiModel})` : 'NOT CONFIGURED: add GEMINI_API_KEY to .env'}\n`);
}).on('error', portError(config.port));
if (!config.onVercel) createPreviewApp().listen(config.previewPort).on('error', portError(config.previewPort));
