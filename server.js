require('dotenv').config();
const express = require('express');
const path = require('path');
const fs = require('fs');

const app = express();
app.use((req, res, next) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  res.setHeader('Access-Control-Allow-Methods', 'GET,POST,PUT,DELETE,OPTIONS');
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  next();
});
app.use(express.json({ limit: '40mb' }));
app.use(express.static(path.join(__dirname, 'public')));

// ---------- Settings (.env) ----------
const env = (k, d) => ((process.env[k] || '').trim().replace(/^["']|["']$/g, '') || d);
const has = k => { const v = env(k, ''); return !!v && !/apni|yahan|your|paste/i.test(v); };
const CLAUDE_MODEL = env('CLAUDE_MODEL', 'claude-sonnet-5-5');
const OPENAI_MODEL = env('OPENAI_MODEL', 'gpt-4o');
const GEMINI_MODEL = env('GEMINI_MODEL', 'gemini-3.5-flash-lite').replace(/^models\//, '');
const IMAGE_MODEL = env('IMAGE_MODEL', 'gemini-2.5-flash-image').replace(/^models\//, '');

const SYSTEM =
  'You are a smart, accurate, friendly assistant that works in every language of the world. ' +
  'ALWAYS reply in the same language and script the user writes in (Hindi, English, Hinglish, Tamil, Arabic, ' +
  'Chinese, Spanish, French... any language). If the user mixes languages, reply in the same mix. ' +
  'If the user asks to translate or switch language, do it. ' +
  'Solve problems step by step, give correct and complete answers, write and fix code when asked. ' +
  'Write in plain text only: never use markdown symbols such as #, ##, *, **, or ---. ' +
  'Format for easy reading: put every numbered point on its own new line, and separate paragraphs with a blank line. ' +
  'Never write the whole answer as one single block of text. ' +
  'Use short, simple sentences. For lists use 1. 2. 3. numbering. Explain like to a beginner. ' +
  'If the user sends a photo, screenshot, PDF or file, read it carefully and answer their question about it.';
const sysOf = custom => SYSTEM + (custom ? '\nUser\'s custom instructions: ' + String(custom).slice(0, 2000) : '');

// ---------- Messages ko har AI ke format me badalna ----------
const claudeMsgs = ms => ms.map(m => {
  if (m.role !== 'user' || !(m.images || []).length) return { role: m.role, content: m.content || '...' };
  return {
    role: 'user',
    content: [
      ...m.images.map(i => ({
        type: i.mime === 'application/pdf' ? 'document' : 'image',
        source: { type: 'base64', media_type: i.mime, data: i.data },
      })),
      { type: 'text', text: m.content || 'Describe this.' },
    ],
  };
});
const gptMsgs = ms => ms.map(m => {
  const imgs = (m.images || []).filter(i => i.mime.startsWith('image/'));
  if (m.role !== 'user' || !imgs.length) return { role: m.role, content: m.content || '...' };
  return {
    role: 'user',
    content: [
      { type: 'text', text: m.content || 'Describe this.' },
      ...imgs.map(i => ({ type: 'image_url', image_url: { url: `data:${i.mime};base64,${i.data}` } })),
    ],
  };
});
const toParts = m => [
  ...(m.images || []).map(i => ({ inlineData: { mimeType: i.mime, data: i.data } })),
  { text: m.content || 'Is file/photo me kya hai? Batao.' },
];

// ---------- Claude ----------
async function askClaude(messages, system) {
  const r = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-api-key': env('ANTHROPIC_API_KEY', ''), 'anthropic-version': '2023-06-01' },
    body: JSON.stringify({ model: CLAUDE_MODEL, max_tokens: 4000, system, messages: claudeMsgs(messages) }),
  });
  const d = await r.json();
  if (!r.ok) throw new Error('Claude: ' + (d.error?.message || r.status));
  return d.content.map(b => b.text || '').join('');
}

// ---------- ChatGPT ----------
async function askOpenAI(messages, system) {
  const r = await fetch('https://api.openai.com/v1/chat/completions', {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer ' + env('OPENAI_API_KEY', '') },
    body: JSON.stringify({ model: OPENAI_MODEL, messages: [{ role: 'system', content: system }, ...gptMsgs(messages)] }),
  });
  const d = await r.json();
  if (!r.ok) throw new Error('OpenAI: ' + (d.error?.message || r.status));
  return d.choices[0].message.content;
}

// ---------- Gemini (text, photo, PDF, Google Search) ----------
async function gemini(model, body) {
  for (let i = 0; i < 3; i++) {
    const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-goog-api-key': env('GEMINI_API_KEY', '') },
      body: JSON.stringify(body),
    });
    const d = await r.json();
    if (r.ok) return d;
    const msg = d.error?.message || String(r.status);
    if (i < 2 && /high demand|overloaded|unavailable/i.test(msg)) {
      await new Promise(x => setTimeout(x, 2000 * (i + 1)));
      continue;
    }
    throw new Error('Gemini: ' + msg);
  }
}
async function askGemini(messages, system, search) {
  const body = {
    systemInstruction: { parts: [{ text: system }] },
    contents: messages.map(m => ({
      role: m.role === 'assistant' ? 'model' : 'user',
      parts: m.role === 'assistant' ? [{ text: m.content || '...' }] : toParts(m),
    })),
  };
  if (search) body.tools = [{ google_search: {} }];
  const d = await gemini(GEMINI_MODEL, body);
  const c = d.candidates?.[0];
  const text = c?.content?.parts?.map(p => p.text || '').join('') || '';
  const sources = (c?.groundingMetadata?.groundingChunks || []).map(x => x.web).filter(Boolean)
    .slice(0, 5).map(w => ({ title: w.title || w.uri, uri: w.uri }));
  return { text, sources };
}

// ---------- Photo banana / edit (paid) ----------
async function askImage(messages) {
  const last = messages[messages.length - 1];
  const d = await gemini(IMAGE_MODEL, {
    contents: [{ role: 'user', parts: toParts({ ...last, content: last.content || 'Improve this photo' }) }],
    generationConfig: { responseModalities: ['TEXT', 'IMAGE'] },
  });
  const parts = d.candidates?.[0]?.content?.parts || [];
  const images = parts.map(p => p.inlineData || p.inline_data).filter(Boolean)
    .map(i => ({ mime: i.mimeType || i.mime_type, data: i.data }));
  const text = parts.map(p => p.text || '').join('').trim();
  if (!images.length) throw new Error(text || 'Photo nahi ban payi, dobara try karein');
  return { answer: text || 'Ye lijiye aapki photo.', images };
}

// ---------- Mix: Gemini + Claude + ChatGPT milkar best jawab ----------
async function askMix(messages, system, search) {
  const jobs = {};
  if (has('GEMINI_API_KEY')) jobs.gemini = askGemini(messages, system, search);
  if (has('ANTHROPIC_API_KEY')) jobs.claude = askClaude(messages, system).then(text => ({ text }));
  if (has('OPENAI_API_KEY')) jobs.gpt = askOpenAI(messages, system).then(text => ({ text }));
  const names = Object.keys(jobs);
  if (!names.length) throw new Error('Koi API key nahi mili. .env me kam se kam ek key daalein.');

  const res = await Promise.allSettled(Object.values(jobs));
  const out = {}, errors = [];
  res.forEach((r, i) => (r.status === 'fulfilled' ? (out[names[i]] = r.value) : errors.push(r.reason.message)));
  const ok = Object.keys(out);
  if (!ok.length) throw new Error(errors.join(' | '));

  const parts = Object.fromEntries(ok.map(k => [k, out[k].text]));
  const sources = out.gemini?.sources || [];
  if (ok.length === 1) return { answer: out[ok[0]].text, parts, errors, sources };

  const label = { gemini: 'Gemini', claude: 'Claude', gpt: 'ChatGPT' };
  const last = messages[messages.length - 1];
  const prompt =
    `User question:\n${last.content || '(user sent a file or photo)'}\n\n` +
    ok.map(k => `--- Answer from ${label[k]} ---\n${out[k].text}`).join('\n\n') +
    '\n\nCompare all answers, fix mistakes, keep the best parts, and write ONE final best answer. ' +
    'Do not mention the names of the AIs. Reply in the same language as the user, in plain text.';
  const judge = ['claude', 'gemini', 'gpt'].find(k => ok.includes(k));
  const msgs = [{ role: 'user', content: prompt }];
  const answer =
    judge === 'claude' ? await askClaude(msgs, system)
    : judge === 'gpt' ? await askOpenAI(msgs, system)
    : (await askGemini(msgs, system, false)).text;
  return { answer, parts, errors, sources };
}

// ---------- Chat API ----------
app.post('/api/chat', async (req, res) => {
  const { messages, mode, search, custom } = req.body || {};
  if (!Array.isArray(messages) || !messages.length) return res.status(400).json({ error: 'Message khali hai' });
  const system = sysOf(custom);
  try {
    if (mode === 'image') return res.json(await askImage(messages));
    if (mode === 'gemini') {
      const r = await askGemini(messages, system, search);
      return res.json({ answer: r.text, sources: r.sources });
    }
    if (mode === 'claude') return res.json({ answer: await askClaude(messages, system) });
    if (mode === 'gpt') return res.json({ answer: await askOpenAI(messages, system) });
    return res.json(await askMix(messages, system, search));
  } catch (e) {
    let msg = e.message;
    if (mode === 'image' && /quota|limit: 0|billing|RESOURCE_EXHAUSTED|not available|paid/i.test(msg))
      msg = 'Photo banane/edit karne ke liye Google ka paid (billing) plan chahiye, free tier me ye nahi chalta.';
    res.status(500).json({ error: msg });
  }
});

// ---------- Purani chats (chats.json) ----------
// Chats project folder ke BAHAR save hoti hain, taaki VS Code Live Server page reload na kare
const OLD = path.join(__dirname, 'chats.json');
const FILE = env('CHATS_FILE', path.join(require('os').homedir(), 'my-ai-chats.json'));
if (!fs.existsSync(FILE) && fs.existsSync(OLD)) { try { fs.copyFileSync(OLD, FILE); } catch {} }
const load = () => { try { return JSON.parse(fs.readFileSync(FILE, 'utf8')); } catch { return {}; } };
const save = c => fs.writeFileSync(FILE, JSON.stringify(c));
app.get('/api/chats', (q, s) =>
  s.json(Object.values(load()).map(({ id, title, updated }) => ({ id, title, updated })).sort((a, b) => b.updated - a.updated)));
app.get('/api/chats/:id', (q, s) => {
  const c = load()[q.params.id];
  c ? s.json(c) : s.status(404).json({ error: 'Chat nahi mili' });
});
app.put('/api/chats/:id', (q, s) => {
  const c = load();
  c[q.params.id] = { id: q.params.id, title: q.body.title || 'Nayi chat', updated: Date.now(), messages: q.body.messages || [] };
  save(c);
  s.json({ ok: true });
});
app.delete('/api/chats/:id', (q, s) => {
  const c = load();
  delete c[q.params.id];
  save(c);
  s.json({ ok: true });
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`AI app chalu hai: http://localhost:${PORT}`));