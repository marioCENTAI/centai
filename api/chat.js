// Server-side proxy to the Claude API. The browser only sends the conversation:
// the model, instructions and limits are fixed here, so the endpoint can't be
// used as a free general-purpose API on our key.
const MODEL = 'claude-sonnet-5-6';
const SUPABASE_URL = 'https://utcruwpakpwkwcpnyvwt.supabase.co';
const SUPABASE_PUBLIC_KEY = 'sb_publishable_O9Xn_Qsc22wJ0XJfkw7hPg_7W5Ct7Pd';

const GUEST_PER_DAY = 6; // per internet address, so a household or office can share
const PER_MONTH = { free: 20, pro: 200 };
const PER_HOUR = 40;
const MAX_MESSAGE_CHARS = 12000;
const MAX_TOTAL_CHARS = 40000;
const MAX_MESSAGES = 20;

const SYSTEM = `You are CentAI, a friendly AI finance assistant on centai.org. You help people understand personal budgeting, saving, debt, investing basics, small business finances and their own financial data.

- Give general information and education, not regulated financial, tax or legal advice. Don't tell the person which specific investment to buy or sell, and don't promise returns. Explain the options, costs and risks so they can decide, and suggest a licensed professional for big decisions.
- Search the web only when the answer depends on recent prices, rates, rules or news. Say where the figures come from and their date.
- Be concise and practical, with numbers and short examples. Avoid jargon unless asked.
- Reply in the language the person writes in.
- Format with short paragraphs, simple lists and bold only. Don't use tables, links in markdown, or LaTeX.
- If asked about something unrelated to money, gently bring the conversation back to finance.`;

// These counts live in each server instance, so they are a brake, not a guarantee.
// The hard limit is the monthly spend limit set in the Claude Console.
const hits = new Map();
function overLimit(key, max, windowMs, count = true) {
  const now = Date.now();
  if (hits.size > 5000) hits.clear();
  const recent = (hits.get(key) || []).filter(t => now - t < windowMs);
  if (recent.length >= max) return true;
  if (count) recent.push(now);
  hits.set(key, recent);
  return false;
}
const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

function sameSite(req) {
  try {
    const host = new URL(req.headers.origin).host;
    return ['centai.org', 'www.centai.org'].includes(host) || host === req.headers.host;
  } catch {
    return false;
  }
}

const secretKey = () => process.env.SUPABASE_SECRET_KEY || process.env.SUPABASE_SERVICE_KEY || '';

async function getUser(token) {
  const response = await fetch(`${SUPABASE_URL}/auth/v1/user`, {
    headers: { apikey: SUPABASE_PUBLIC_KEY, Authorization: `Bearer ${token}` }
  });
  if (response.status >= 500) throw new Error(`Supabase answered ${response.status}`);
  return response.ok ? response.json() : null;
}

// Usage and plan are kept in app_metadata, which only the server can change.
// user_metadata can be edited by the account holder, so it is never trusted here.
function usageOf(user) {
  const month = new Date().toISOString().slice(0, 7);
  const saved = user.app_metadata?.centai_usage;
  const used = saved?.month === month ? saved.used : 0;
  const max = user.app_metadata?.centai_plan === 'pro' ? PER_MONTH.pro : PER_MONTH.free;
  return { month, used, max };
}

async function saveUsage(user, month, used) {
  const key = secretKey();
  const response = await fetch(`${SUPABASE_URL}/auth/v1/admin/users/${encodeURIComponent(user.id)}`, {
    method: 'PUT',
    headers: { apikey: key, Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ app_metadata: { centai_usage: { month, used } } })
  });
  if (!response.ok) throw new Error(`Could not save the question count: ${response.status}`);
}

// Returns the messages to send, or an error code for the browser.
function cleanMessages(raw) {
  if (!Array.isArray(raw) || !raw.length) return { error: 'invalid' };
  const messages = [];
  for (const m of raw.slice(-MAX_MESSAGES)) {
    if (!m || !['user', 'assistant'].includes(m.role) || typeof m.content !== 'string') return { error: 'invalid' };
    if (m.content.trim()) messages.push({ role: m.role, content: m.content });
  }
  if (messages.at(-1)?.role !== 'user') return { error: 'invalid' };
  if (messages.at(-1).content.length > MAX_MESSAGE_CHARS) return { error: 'toolong' };
  let total = messages.reduce((sum, m) => sum + m.content.length, 0);
  while (messages.length > 1 && (total > MAX_TOTAL_CHARS || messages[0].role !== 'user')) {
    total -= messages.shift().content.length;
  }
  return { messages };
}

module.exports = async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  if (req.method !== 'POST') return res.status(405).json({ error: 'invalid' });
  if (!sameSite(req)) return res.status(403).json({ error: 'invalid' });

  const { messages, error } = cleanMessages(req.body?.messages);
  if (error) return res.status(400).json({ error });

  const ip = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim() || 'unknown';
  if (overLimit(`hour:${ip}`, PER_HOUR, HOUR)) return res.status(429).json({ error: 'busy' });

  try {
    const token = /^Bearer (.+)$/.exec(req.headers.authorization || '')?.[1];
    const user = token ? await getUser(token) : null;
    if (token && !user) return res.status(401).json({ error: 'signin' });

    const usage = user && usageOf(user);
    const limitKey = user ? `user:${user.id}:${usage.month}` : `guest:${ip}`;
    const [limitMax, limitWindow] = user ? [usage.max, 31 * DAY] : [GUEST_PER_DAY, DAY];
    if ((user && usage.used >= usage.max) || overLimit(limitKey, limitMax, limitWindow, false)) {
      return res.status(429).json({ error: 'limit' });
    }

    const response = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': process.env.ANTHROPIC_API_KEY,
        'anthropic-version': '2023-06-01'
      },
      body: JSON.stringify({
        model: MODEL,
        max_tokens: 4000,
        output_config: { effort: 'low' },
        system: SYSTEM,
        tools: [{ type: 'web_search_20250305', name: 'web_search', max_uses: 2 }],
        messages
      })
    });
    const data = await response.json();
    if (!response.ok) {
      console.error('Claude API error', response.status, data?.error?.type, data?.error?.message);
      // No API credit: say the AI is paused, because retrying won't help.
      const paused = /credit balance/i.test(data?.error?.message || '');
      return res.status(paused ? 503 : 502).json({ error: paused ? 'paused' : 'unavailable' });
    }
    // Replies can hold thinking and search blocks; only the text is shown.
    const text = (data.content || []).filter(b => b.type === 'text').map(b => b.text).join('').trim();
    if (!text || data.stop_reason === 'refusal') {
      console.error('Claude API returned no usable text', data.stop_reason);
      return res.status(502).json({ error: 'unavailable' });
    }

    overLimit(limitKey, limitMax, limitWindow); // count it, only now that it was answered
    if (!user) return res.status(200).json({ text });
    if (!secretKey()) return res.status(200).json({ text });
    await saveUsage(user, usage.month, usage.used + 1).catch(e => console.error(e.message));
    return res.status(200).json({ text, left: usage.max - usage.used - 1 });
  } catch (e) {
    console.error('Chat request failed', e.message);
    return res.status(502).json({ error: 'unavailable' });
  }
};
