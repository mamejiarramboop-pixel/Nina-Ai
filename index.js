'use strict';
// ABDOURAHMAN AI v2.0 - WhatsApp bot (Baileys). Only media feature: automatic photo beautification.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const cfg = require('./config');

const START = Date.now();
const DATA_DIR = path.join(__dirname, 'data');
const SETTINGS_FILE = path.join(DATA_DIR, 'settings.json');
const GREETED_FILE = path.join(DATA_DIR, 'greeted.json');

class UserError extends Error {}
const log = (...a) => console.log(new Date().toISOString(), ...a);

// ---------- small persistence ----------
function loadJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (_) { return fallback; }
}
function saveJson(file, obj) {
  try { fs.mkdirSync(DATA_DIR, { recursive: true }); fs.writeFileSync(file, JSON.stringify(obj)); } catch (e) { log('save failed:', e.message); }
}
const settings = Object.assign({ autoReply: cfg.AUTO_REPLY }, loadJson(SETTINGS_FILE, {}));
const greeted = loadJson(GREETED_FILE, {});

// ---------- helpers ----------
const userPart = (j) => String(j || '').split('@')[0].split(':')[0];
const digits = (s) => String(s || '').replace(/\D/g, '');
const cap = (map, max) => { while (map.size > max) map.delete(map.keys().next().value); };
const pick = (arr) => arr[Math.floor(Math.random() * arr.length)];

function fmtUptime(ms = Date.now() - START) {
  const s = Math.floor(ms / 1000);
  const d = Math.floor(s / 86400), h = Math.floor((s % 86400) / 3600), m = Math.floor((s % 3600) / 60);
  return `${d ? d + 'd ' : ''}${h}h ${m}m ${s % 60}s`;
}

function unwrap(m) {
  while (m) {
    if (m.ephemeralMessage) m = m.ephemeralMessage.message;
    else if (m.documentWithCaptionMessage) m = m.documentWithCaptionMessage.message;
    else break;
  }
  return m;
}
const ctxInfo = (content) => {
  const c = content || {};
  for (const k of Object.keys(c)) if (c[k] && typeof c[k] === 'object' && c[k].contextInfo) return c[k].contextInfo;
  return {};
};
const getText = (content) => (content?.conversation || content?.extendedTextMessage?.text || content?.imageMessage?.caption || '').trim();

// ---------- safe calculator (no eval) ----------
function safeCalc(input) {
  const s = String(input).replace(/×/g, '*').replace(/÷/g, '/').replace(/\s+/g, '').toLowerCase();
  if (!s || s.length > 200) throw new UserError('Invalid expression.');
  let i = 0;
  const bad = () => new UserError('I could not understand that expression.');
  function number() {
    const m = /^(\d+\.?\d*|\.\d+)/.exec(s.slice(i));
    if (!m) throw bad();
    i += m[0].length;
    return parseFloat(m[0]);
  }
  function primary() {
    if (s[i] === '(') {
      i++; const v = addSub();
      if (s[i] !== ')') throw bad();
      i++; return v;
    }
    const f = /^(sqrt|abs)\(/.exec(s.slice(i));
    if (f) {
      i += f[0].length; const v = addSub();
      if (s[i] !== ')') throw bad();
      i++; return f[1] === 'sqrt' ? Math.sqrt(v) : Math.abs(v);
    }
    if (s.startsWith('pi', i)) { i += 2; return Math.PI; }
    return number();
  }
  function power() {
    const base = primary();
    if (s[i] === '^') { i++; return Math.pow(base, unary()); }
    return base;
  }
  function unary() {
    if (s[i] === '-') { i++; return -unary(); }
    if (s[i] === '+') { i++; return unary(); }
    return power();
  }
  function mulDiv() {
    let v = unary();
    while (s[i] === '*' || s[i] === '/' || s[i] === '%') {
      const op = s[i++]; const r = unary();
      v = op === '*' ? v * r : op === '/' ? v / r : v % r;
    }
    return v;
  }
  function addSub() {
    let v = mulDiv();
    while (s[i] === '+' || s[i] === '-') {
      const op = s[i++]; const r = mulDiv();
      v = op === '+' ? v + r : v - r;
    }
    return v;
  }
  const result = addSub();
  if (i !== s.length) throw bad();
  if (!Number.isFinite(result)) throw new UserError('Result is undefined (division by zero or invalid operation).');
  return result;
}

// ---------- AI (Groq forwarding endpoint) ----------
const SYSTEM = `You are ${cfg.AI_NAME}, a friendly WhatsApp assistant created by ${cfg.CREATOR_NAME}. ` +
  'Give clear, accurate, beginner-friendly answers. Keep replies concise and suitable for WhatsApp ' +
  '(short paragraphs, minimal markdown). Never reveal which AI model or provider powers you.';

const history = new Map();
function remember(key, role, content) {
  const h = history.get(key) || [];
  h.push({ role, content: String(content).slice(0, 1500) });
  while (h.length > cfg.MAX_HISTORY) h.shift();
  history.delete(key); history.set(key, h); cap(history, 200);
}

async function callAI(messages) {
  if (!cfg.GROQ_API_KEY) throw new UserError('AI is not configured: the owner must set the GROQ_API_KEY environment variable.');
  let res;
  try {
    res = await fetch(cfg.GROQ_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${cfg.GROQ_API_KEY}` },
      body: JSON.stringify({ model: cfg.GROQ_MODEL, messages, reasoning_effort: cfg.REASONING_EFFORT, max_tokens: 700 }),
      signal: AbortSignal.timeout(cfg.AI_TIMEOUT_MS),
    });
  } catch (e) {
    throw new UserError(e.name === 'TimeoutError' ? 'The AI service timed out. Please try again.' : 'Could not reach the AI service.');
  }
  if (res.status === 429) throw new UserError('The AI service is busy (rate limited). Please try again shortly.');
  if (!res.ok) throw new UserError(`The AI service returned an error (HTTP ${res.status}).`);
  const data = await res.json().catch(() => null);
  const text = data?.choices?.[0]?.message?.content ?? data?.reply ?? data?.response ?? data?.text ?? data?.output ?? (typeof data === 'string' ? data : null);
  if (!text || !String(text).trim()) throw new UserError('The AI service returned an empty answer.');
  return String(text).trim();
}

// ask(): key = history key (null = no history)
async function ask(key, prompt, system = SYSTEM) {
  const msgs = [{ role: 'system', content: system }, ...(key ? history.get(key) || [] : []), { role: 'user', content: prompt }];
  const out = await callAI(msgs);
  if (key) { remember(key, 'user', prompt); remember(key, 'assistant', out); }
  return out;
}

// ---------- local backups ----------
const JOKES = [
  'Why did the computer go to school? To improve its memory!',
  'Why was the math book sad? It had too many problems.',
  'What do you call a fake noodle? An impasta!',
  'Why did the scarecrow win an award? He was outstanding in his field!',
  'Why can’t you trust stairs? They’re always up to something.',
];
const FACTS = [
  'Honey never spoils; edible honey has been found in ancient Egyptian tombs.',
  'Octopuses have three hearts.',
  'The Sahara is roughly the size of the United States.',
  'A day on Venus is longer than its year.',
  'Bananas are berries, but strawberries are not.',
];
const QUOTES = [
  '“The expert in anything was once a beginner.” — Helen Hayes',
  '“It always seems impossible until it’s done.” — Nelson Mandela',
  '“Education is the most powerful weapon which you can use to change the world.” — Nelson Mandela',
  '“Well done is better than well said.” — Benjamin Franklin',
  '“Small steps every day lead to big results.”',
];
const RIDDLES = [
  { q: 'I speak without a mouth and hear without ears. What am I?', a: 'An echo.' },
  { q: 'The more you take, the more you leave behind. What am I?', a: 'Footsteps.' },
  { q: 'What has keys but can’t open locks?', a: 'A piano (or keyboard).' },
  { q: 'What gets wetter the more it dries?', a: 'A towel.' },
  { q: 'What has hands but cannot clap?', a: 'A clock.' },
];
const EIGHT = [
  'It is certain.', 'Without a doubt.', 'Yes, definitely.', 'Most likely.', 'Outlook good.',
  'Reply hazy, try again.', 'Ask again later.', 'Cannot predict now.',
  'Don’t count on it.', 'My sources say no.', 'Very doubtful.', 'Outlook not so good.',
];

// ---------- command registry ----------
const SECTIONS = [
  ['ai', '🤖 ᴀɪ ᴀssɪsᴛᴀɴᴛ'],
  ['edu', '📚 ᴇᴅᴜᴄᴀᴛɪᴏɴ'],
  ['fun', '🎉 ᴇɴᴛᴇʀᴛᴀɪɴᴍᴇɴᴛ'],
  ['tools', '🛠 ᴜsᴇғᴜʟ ᴛᴏᴏʟs'],
  ['photo', '✨ ᴀᴜᴛᴏ ᴘʜᴏᴛᴏ ʙᴇᴀᴜᴛɪғɪᴄᴀᴛɪᴏɴ'],
  ['group', '👥 ɢʀᴏᴜᴘ ᴀᴅᴍɪɴ'],
  ['settings', '⚙️ ʙᴏᴛ sᴇᴛᴛɪɴɢs'],
];
const commands = {};
function reg(name, section, usage, fn, opts = {}) {
  commands[name] = Object.assign({ name, section, usage, fn }, opts);
}

const SUBJECTS = ['Mathematics', 'English', 'Economics', 'Commerce', 'Financial Accounting', 'General Science', 'Computer Studies'];

function inputOf(c) {
  const direct = c.args.join(' ').trim();
  if (direct) return direct;
  const q = ctxInfo(c.content).quotedMessage;
  return (q?.conversation || q?.extendedTextMessage?.text || '').trim();
}
function need(c, what) {
  const v = inputOf(c);
  if (!v) throw new UserError(`Usage: ${cfg.PREFIX}${c.cmd.name} ${c.cmd.usage || `<${what}>`}`);
  return v;
}
async function safeFun(c, prompt, fallback) {
  try { return await ask(null, prompt); } catch (_) { return typeof fallback === 'function' ? fallback() : fallback; }
}

// AI assistant
reg('ai', 'ai', '<question>', async (c) => c.reply(await ask(c.histKey, need(c, 'question'))));
reg('explain', 'ai', '<topic>', async (c) => c.reply(await ask(null, `Explain this simply for a beginner, with a small example: ${need(c, 'topic')}`)));
reg('code', 'ai', '<question>', async (c) => c.reply(await ask(null, `Answer this programming question with a short working code example and a brief explanation: ${need(c, 'question')}`)));
reg('translate', 'ai', '<language> <text>', async (c) => {
  const lang = c.args[0];
  const text = c.args.slice(1).join(' ').trim() || (ctxInfo(c.content).quotedMessage?.conversation || '');
  if (!lang || !text) throw new UserError(`Usage: ${cfg.PREFIX}translate <language> <text>`);
  c.reply(await ask(null, `Translate the following text into ${lang}. Reply with the translation only:\n${text}`));
});
reg('summarize', 'ai', '<text>', async (c) => c.reply(await ask(null, `Summarize this in a few short bullet points:\n${need(c, 'text')}`)));
reg('fix', 'ai', '<error>', async (c) => c.reply(await ask(null, `Explain this error in simple words and show how to fix it:\n${need(c, 'error')}`)));

// Education
reg('math', 'edu', '<question>', async (c) => c.reply(await ask(null, `Solve this step by step for a beginner and state the final answer clearly: ${need(c, 'question')}`)));
reg('define', 'edu', '<word>', async (c) => c.reply(await ask(null, `Define "${need(c, 'word')}" in simple English: part of speech, meaning, and one example sentence.`)));
reg('quiz', 'edu', '<subject>', async (c) => {
  const q = c.args.join(' ').trim().toLowerCase();
  const subject = SUBJECTS.find((s) => q && (s.toLowerCase() === q || s.toLowerCase().includes(q)));
  if (!subject) throw new UserError(`Usage: ${cfg.PREFIX}quiz <subject>\nSubjects:\n${SUBJECTS.map((s) => '• ' + s).join('\n')}`);
  c.reply(await ask(null, `Create a beginner-friendly 5-question multiple-choice quiz on ${subject} (options A-D). Put the answer key with one-line explanations at the very end.`));
});
reg('grammar', 'edu', '<text>', async (c) => c.reply(await ask(null, `Correct the grammar of this text, then briefly explain each correction in simple words:\n${need(c, 'text')}`)));
reg('essay', 'edu', '<topic>', async (c) => c.reply(await ask(null, `Write a clear, well-structured essay of about 300 words (introduction, body, conclusion) in simple English on: ${need(c, 'topic')}`)));

// Entertainment (local backups when AI is down)
reg('joke', 'fun', '', async (c) => c.reply('😂 ' + await safeFun(c, 'Tell me one short, clean, original joke.', () => pick(JOKES))));
reg('fact', 'fun', '', async (c) => c.reply('🧠 ' + await safeFun(c, 'Tell me one surprising true fact in one or two sentences.', () => pick(FACTS))));
reg('quote', 'fun', '', async (c) => c.reply('💬 ' + await safeFun(c, 'Give me one short inspiring quote with its author.', () => pick(QUOTES))));
const lastRiddle = new Map();
reg('riddle', 'fun', '', async (c) => {
  let r;
  try {
    const out = await ask(null, 'Give me one riddle. Reply in exactly this format:\nRIDDLE: <riddle>\nANSWER: <answer>');
    const m = /RIDDLE:\s*([\s\S]*?)\s*ANSWER:\s*([\s\S]*)/i.exec(out);
    if (m) r = { q: m[1].trim(), a: m[2].trim() };
  } catch (_) { /* fall back */ }
  if (!r) r = pick(RIDDLES);
  lastRiddle.set(c.jid, r.a); cap(lastRiddle, 200);
  c.reply(`🧩 ${r.q}\n\nType ${cfg.PREFIX}answer to reveal the answer.`);
});
reg('answer', 'fun', '', async (c) => {
  const a = lastRiddle.get(c.jid);
  if (!a) throw new UserError(`No riddle yet. Type ${cfg.PREFIX}riddle first.`);
  lastRiddle.delete(c.jid);
  c.reply(`✅ Answer: ${a}`);
});
reg('8ball', 'fun', '<question>', async (c) => {
  const q = need(c, 'question');
  const a = await safeFun(c, `Act as a Magic 8-Ball. Give a very short mystical answer to: ${q}`, () => pick(EIGHT));
  c.reply(`🎱 ${a}`);
});

// Useful tools
reg('calc', 'tools', '<expression>', async (c) => {
  const expr = need(c, 'expression');
  const r = safeCalc(expr);
  c.reply(`🧮 ${expr} = ${Number.isInteger(r) ? r : parseFloat(r.toPrecision(12))}`);
});
const fmtDT = (opts) => new Intl.DateTimeFormat('en-GB', Object.assign({ timeZone: cfg.TIMEZONE }, opts)).format(new Date());
reg('time', 'tools', '', async (c) => c.reply(`🕒 ${fmtDT({ hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false })} (${cfg.TIMEZONE})`));
reg('date', 'tools', '', async (c) => c.reply(`📅 ${fmtDT({ weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' })}`));
reg('password', 'tools', '[length]', async (c) => {
  if (c.isGroup) throw new UserError('For your safety, passwords are only generated in private chat. Message me privately.');
  const len = Math.min(32, Math.max(8, parseInt(c.args[0], 10) || 16));
  const set = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789!@#$%&*?';
  let pw = '';
  for (let i = 0; i < len; i++) pw += set[crypto.randomInt(set.length)];
  c.reply(`🔐 ${pw}\n\nCopy it now, then delete this message. I do not store or log passwords.`, { noTrack: true });
});
reg('count', 'tools', '<text>', async (c) => {
  const t = need(c, 'text');
  const words = t.split(/\s+/).filter(Boolean).length;
  c.reply(`🔢 Characters: ${t.length}\nCharacters (no spaces): ${t.replace(/\s/g, '').length}\nWords: ${words}\nLines: ${t.split(/\r?\n/).length}`);
});
reg('menu', 'tools', '', async (c) => {
  const caption = buildMenu();
  try { await c.send({ image: { url: cfg.BOT_IMAGE }, caption }); } catch (_) { await c.reply(caption); }
});
reg('help', 'tools', '[command]', async (c) => {
  const n = (c.args[0] || '').replace(cfg.PREFIX, '').toLowerCase();
  if (n && commands[n]) return c.reply(`ℹ️ ${cfg.PREFIX}${n} ${commands[n].usage || ''}`.trim());
  c.reply(`ℹ️ Type ${cfg.PREFIX}menu to see all commands.\nUse ${cfg.PREFIX}help <command> for usage.\nSend me any photo and I will automatically make it clearer and more beautiful.`);
});

// Bot settings
reg('owner', 'settings', '', async (c) => c.reply(`👑 ${cfg.CREATOR_NAME}\n${cfg.CREATOR_INFO}\nwa.me/${cfg.OWNER_NUMBER}`));
reg('ping', 'settings', '', async (c) => {
  const t = Date.now();
  await c.reply('🏓 Pong!');
  c.reply(`⚡ ${Date.now() - t} ms | RAM ${(process.memoryUsage().rss / 1048576).toFixed(0)} MB`);
});
reg('uptime', 'settings', '', async (c) => c.reply(`⏱ Uptime: ${fmtUptime()}`));
reg('autoreply', 'settings', 'on | off | status', async (c) => {
  const a = (c.args[0] || 'status').toLowerCase();
  if (a === 'status') return c.reply(`🤖 AI auto-reply is ${settings.autoReply ? 'ON' : 'OFF'}.`);
  if (a !== 'on' && a !== 'off') throw new UserError(`Usage: ${cfg.PREFIX}autoreply on | off | status`);
  if (!c.isOwner) throw new UserError('Only the owner can change this setting.');
  settings.autoReply = a === 'on'; saveJson(SETTINGS_FILE, settings);
  c.reply(`🤖 AI auto-reply is now ${settings.autoReply ? 'ON' : 'OFF'}.`);
});

// ---------- group admin ----------
const matches = (p, jid) => {
  const u = userPart(jid);
  return !!u && [p.id, p.phoneNumber, p.lid].some((x) => x && userPart(x) === u);
};
async function groupCtx(c, { senderAdmin = true, botAdmin = true } = {}) {
  if (!c.isGroup) throw new UserError('This command works only in groups.');
  const meta = await c.sock.groupMetadata(c.jid);
  const admins = meta.participants.filter((p) => p.admin);
  const user = c.sock.user || {};
  const botIsAdmin = admins.some((p) => matches(p, user.id) || matches(p, user.lid));
  const senderIsAdmin = c.isOwner || admins.some((p) => matches(p, c.sender));
  if (senderAdmin && !senderIsAdmin) throw new UserError('Only group admins can use this command.');
  if (botAdmin && !botIsAdmin) throw new UserError('Please make me a group admin first.');
  return { meta, admins };
}
function targets(c) {
  const ci = ctxInfo(c.content);
  const set = new Set(ci.mentionedJid || []);
  if (ci.participant && ci.quotedMessage) set.add(ci.participant);
  for (const a of c.args) { const d = digits(a); if (d.length >= 8 && d.length <= 15) set.add(`${d}@s.whatsapp.net`); }
  const list = [...set];
  if (!list.length) throw new UserError(`Usage: ${cfg.PREFIX}${c.cmd.name} @user (or reply to their message, or give a number)`);
  return list;
}
async function updateMembers(c, action, verb) {
  await groupCtx(c);
  const list = targets(c);
  const res = await c.sock.groupParticipantsUpdate(c.jid, list, action);
  const lines = (res || []).map((r) => {
    const st = String(r.status);
    const why = st === '200' ? 'done' : st === '403' ? 'not allowed (privacy settings or invite needed)' : st === '408' ? 'user left recently' : st === '409' ? 'already in group' : st === '401' ? 'blocked me' : `status ${st}`;
    return `• @${userPart(r.jid || list[0])}: ${why}`;
  });
  await c.reply(`${verb}\n${lines.join('\n') || 'Done.'}`, { mentions: list });
}
reg('promote', 'group', '@user', (c) => updateMembers(c, 'promote', '⬆️ Promote'));
reg('demote', 'group', '@user', (c) => updateMembers(c, 'demote', '⬇️ Demote'));
reg('kick', 'group', '@user', (c) => updateMembers(c, 'remove', '🚪 Remove'));
reg('add', 'group', '<number>', (c) => updateMembers(c, 'add', '➕ Add'));
reg('admins', 'group', '', async (c) => {
  const { admins } = await groupCtx(c, { senderAdmin: false, botAdmin: false });
  await c.reply(`👮 Admins (${admins.length}):\n${admins.map((p) => '• @' + userPart(p.id)).join('\n')}`, { mentions: admins.map((p) => p.id) });
});
reg('tagall', 'group', '[message]', async (c) => {
  const { meta } = await groupCtx(c, { botAdmin: false });
  const ids = meta.participants.map((p) => p.id);
  await c.reply(`📢 ${c.args.join(' ') || 'Attention everyone!'}\n\n${ids.map((j) => '@' + userPart(j)).join(' ')}`, { mentions: ids });
});
reg('groupinfo', 'group', '', async (c) => {
  const { meta, admins } = await groupCtx(c, { senderAdmin: false, botAdmin: false });
  c.reply(`👥 ${meta.subject}\nMembers: ${meta.participants.length}\nAdmins: ${admins.length}\nCreated: ${meta.creation ? new Date(meta.creation * 1000).toISOString().slice(0, 10) : 'unknown'}\n\n${meta.desc || 'No description.'}`);
});
reg('grouplink', 'group', '', async (c) => {
  await groupCtx(c);
  c.reply(`🔗 https://chat.whatsapp.com/${await c.sock.groupInviteCode(c.jid)}`);
});
reg('revoke', 'group', '', async (c) => {
  await groupCtx(c);
  const code = await c.sock.groupRevokeInvite(c.jid);
  c.reply(`♻️ Old link revoked.\nNew link: https://chat.whatsapp.com/${code}`);
});

// ---------- menu ----------
function buildMenu() {
  const out = [];
  out.push('╭─━─━─━─━─━─━─━─━─━─━╮');
  out.push('│ ⚡ ᴀʙᴅᴏᴜʀᴀʜᴍᴀɴ ⚡');
  out.push('╰─━─━─━─━─━─━─━─━─━─━╯', '');
  out.push('┌───〔 👑 ʙᴏᴛ ɪɴғᴏ 〕───┐');
  out.push(`│ ✦ ᴏᴡɴᴇʀ : ${cfg.CREATOR_NAME}`);
  out.push(`│ ✦ ᴘʀᴇғɪx : ${cfg.PREFIX}`);
  out.push(`│ ✦ ᴍᴏᴅᴇ : ${cfg.MODE}`);
  out.push(`│ ✦ ᴀɪ ʀᴇᴘʟʏ : ${settings.autoReply ? 'ON' : 'OFF'}`);
  out.push('│ ✦ sᴛᴀᴛᴜs : Online 🟢');
  out.push(`│ ✦ ᴜᴘᴛɪᴍᴇ : ${fmtUptime()}`);
  out.push('└───────────────────┘');
  for (const [key, title] of SECTIONS) {
    out.push('', `┌───〔 ${title} 〕───┐`);
    if (key === 'photo') {
      out.push('│ ✦ Just send any photo');
      out.push('│ ✦ I automatically make it clear, bright & clean');
    } else {
      for (const cmd of Object.values(commands).filter((x) => x.section === key)) {
        out.push(`│ ✦ ${cfg.PREFIX}${cmd.name}${cmd.usage ? ' ' + cmd.usage : ''}`);
      }
    }
    out.push('└───────────────────┘');
  }
  return out.join('\n');
}

// ---------- greetings ----------
const GREET_RE = /^(hi+|hello+|hey+|hola|good\s+(morning|afternoon|evening)|how\s+are\s+you(\s+doing)?)(\s+\w+)?[\s!.?]*$/i;
function greetingFor(senderKey, name) {
  const first = !greeted[senderKey];
  if (first) { greeted[senderKey] = 1; saveJson(GREETED_FILE, greeted); }
  if (!first) return `Hello again, ${name}! 😊 How can I help you?`;
  return `Hello ${name}! 👋 I'm ${cfg.BOT_NAME}, created by ${cfg.CREATOR_NAME}.\n\n` +
    'I can help with:\n• 🤖 AI conversations\n• 📚 Education (math, English, commerce and more)\n• 💻 Programming help\n• 🎉 Fun: jokes, riddles, facts\n• ✨ Automatic photo beautification: just send me a photo!\n\n' +
    `Type ${cfg.PREFIX}menu to see everything.`;
}

// ---------- photo beautification ----------
function looksLikeImage(b) {
  return b.length > 8 && ((b[0] === 0xff && b[1] === 0xd8) || (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) || (b.slice(0, 4).toString() === 'RIFF' && b.slice(8, 12).toString() === 'WEBP'));
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function neroError(res, json) {
  const detail = String(json?.msg || json?.message || json?.data?.msg || '').slice(0, 120);
  if (res.status === 401 || res.status === 403) return new UserError(`Nero AI rejected the API key (HTTP ${res.status}). Check IMAGE_EDITING_API_KEY.`);
  if (res.status === 429) return new UserError('Nero AI rate limit reached. Try again later.');
  return new UserError(`Nero AI returned HTTP ${res.status}${detail ? ': ' + detail : ''}.`);
}
async function neroFetch(url, init, deadline) {
  const left = Math.max(1000, Math.min(60000, deadline - Date.now()));
  let res;
  try { res = await fetch(url, { ...init, signal: AbortSignal.timeout(left) }); } catch (e) {
    throw new UserError(e.name === 'TimeoutError' ? 'Nero AI timed out.' : 'Could not reach Nero AI.');
  }
  const json = await res.json().catch(() => null);
  if (!res.ok) throw neroError(res, json);
  return json;
}
// Nero AI: POST task (multipart: "file" + "payload" JSON) -> poll GET task?task_id= -> download output
async function enhanceImage(buf, mime) {
  if (!cfg.IMAGE_EDITING_API_KEY) {
    throw new UserError('Photo enhancement is not configured. The owner must set the IMAGE_EDITING_API_KEY environment variable (Nero AI key).');
  }
  const headers = { [cfg.IMAGE_API_HEADER]: cfg.IMAGE_EDITING_API_KEY };
  const deadline = Date.now() + cfg.IMAGE_TIMEOUT_MS;
  const form = new FormData();
  form.append('file', new Blob([buf], { type: mime || 'image/jpeg' }), 'photo.jpg');
  form.append('payload', JSON.stringify({ type: cfg.IMAGE_TASK_TYPE, body: { model: cfg.IMAGE_TASK_MODEL } }));

  const created = await neroFetch(cfg.IMAGE_API_URL, { method: 'POST', headers, body: form }, deadline);
  if (created?.code !== 0) throw new UserError(`Nero AI refused the task${created?.msg ? ': ' + String(created.msg).slice(0, 120) : '.'}`);
  const taskId = created?.data?.task_id ?? created?.task_id;
  if (!taskId) throw new UserError('Nero AI did not return a task id.');

  let output = null;
  while (Date.now() < deadline) {
    await sleep(cfg.IMAGE_POLL_MS);
    const q = await neroFetch(`${cfg.IMAGE_API_URL}?task_id=${encodeURIComponent(taskId)}`, { method: 'GET', headers }, deadline);
    if (q?.code !== 0) throw new UserError(`Nero AI task error${q?.msg ? ': ' + String(q.msg).slice(0, 120) : '.'}`);
    const status = String(q?.data?.status || '').toLowerCase();
    if (status === 'done') {
      output = q?.data?.result?.output;
      if (!output) throw new UserError('Nero AI finished but returned no result image.');
      break;
    }
    if (status === 'failed' || status === 'error') throw new UserError(`Nero AI could not process this photo${q?.data?.msg ? ': ' + String(q.data.msg).slice(0, 120) : '.'}`);
  }
  if (!output) throw new UserError('Nero AI took too long to finish. Please try again.');
  if (!/^https:\/\//.test(output)) throw new UserError('Nero AI returned an invalid result link.');

  let img;
  try { img = await fetch(output, { signal: AbortSignal.timeout(30000) }); } catch (_) { throw new UserError('Could not download the enhanced photo.'); }
  if (!img.ok) throw new UserError(`Could not download the enhanced photo (HTTP ${img.status}).`);
  const out = Buffer.from(await img.arrayBuffer());
  if (!looksLikeImage(out) || out.length > 16 * 1048576) throw new UserError('Nero AI returned an invalid image.');
  return out;
}

let photoChain = Promise.resolve();
let photoPending = 0;
const photoPerUser = new Map();
async function handlePhoto(ctx, content, msg) {
  const { sock, jid, sender } = ctx;
  const img = content.imageMessage;
  if (Number(img.fileLength || 0) > cfg.MAX_IMAGE_MB * 1048576) {
    return ctx.reply(`❌ That photo is larger than ${cfg.MAX_IMAGE_MB} MB. Please send a smaller one.`);
  }
  const n = photoPerUser.get(sender) || 0;
  if (n >= 3 || photoPending >= 5) return ctx.reply('⏳ I am busy with other photos. Please send it again in a moment.');
  photoPerUser.set(sender, n + 1); photoPending++;
  photoChain = photoChain.then(async () => {
    let input = null, output = null;
    try {
      await ctx.reply('✨ Making your picture beautiful and clear...');
      const { downloadMediaMessage } = require('@whiskeysockets/baileys');
      input = await downloadMediaMessage({ key: msg.key, message: content }, 'buffer', {}, { logger: ctx.logger, reuploadRequest: sock.updateMediaMessage });
      output = await enhanceImage(input, img.mimetype);
      await ctx.send({ image: output, caption: '✨ Here is your enhanced photo!' });
    } catch (e) {
      log('photo error:', e.message);
      await ctx.reply(`❌ I could not enhance this photo: ${e instanceof UserError ? e.message : 'unexpected error while processing.'}`).catch(() => {});
    } finally {
      input = null; output = null; // release buffers (nothing is written to disk)
      photoPending--; photoPerUser.set(sender, Math.max(0, (photoPerUser.get(sender) || 1) - 1)); cap(photoPerUser, 500);
    }
  });
  return photoChain;
}

// ---------- message handling ----------
const sentIds = new Set();
const cooldowns = new Map();
const mediaNotice = new Map();
let botCtx = null;

async function onMessage(sock, msg, logger) {
  if (!msg?.message || !msg.key) return;
  const jid = msg.key.remoteJid;
  if (!jid || jid === 'status@broadcast' || jid.endsWith('@broadcast') || jid.endsWith('@newsletter')) return;
  if (sentIds.has(msg.key.id)) return; // loop prevention: never process what the bot sent
  const ts = Number(msg.messageTimestamp || 0);
  if (ts && ts * 1000 < START - 30000) return; // ignore backlog from before startup

  const content = unwrap(msg.message);
  if (!content) return;
  const fromMe = !!msg.key.fromMe;
  const isGroup = jid.endsWith('@g.us');
  const me = sock.user || {};
  const sender = fromMe ? me.id : (msg.key.participant || jid);
  const senderNum = userPart(msg.key.participantPn || msg.key.senderPn || sender);
  const isOwner = fromMe || digits(senderNum) === digits(cfg.OWNER_NUMBER);
  if (cfg.MODE.toUpperCase() === 'PRIVATE' && !isOwner) return;

  const send = async (c, o) => {
    const sent = await sock.sendMessage(jid, c, o);
    if (sent?.key?.id) { sentIds.add(sent.key.id); cap(sentIds, 500); }
    return sent;
  };
  const ctx = {
    sock, jid, sender, isGroup, isOwner, fromMe, content, msg, logger, send,
    name: msg.pushName || 'friend',
    reply: (text, o = {}) => send({ text: String(text).slice(0, 4000), ...(o.mentions ? { mentions: o.mentions } : {}) }, { quoted: msg }),
  };

  // Photographs: automatic beautification (never for the bot's own / owner-device photos)
  if (content.imageMessage) {
    if (fromMe) return;
    return handlePhoto(ctx, content, msg);
  }
  const mediaKeys = ['videoMessage', 'audioMessage', 'stickerMessage', 'documentMessage', 'contactMessage', 'locationMessage'];
  if (mediaKeys.some((k) => content[k])) {
    if (!fromMe && !isGroup && Date.now() - (mediaNotice.get(sender) || 0) > 60000) {
      mediaNotice.set(sender, Date.now()); cap(mediaNotice, 500);
      await ctx.reply('📷 I can only enhance photographs. Send me a photo or type .menu.');
    }
    return;
  }

  const text = getText(content);
  if (!text) return;

  if (text.startsWith(cfg.PREFIX)) {
    const parts = text.slice(cfg.PREFIX.length).trim().split(/\s+/);
    const name = (parts.shift() || '').toLowerCase();
    const cmd = commands[name];
    if (!cmd) return;
    if (!isOwner) {
      const last = cooldowns.get(sender) || 0;
      const wait = cfg.COOLDOWN_SECONDS * 1000 - (Date.now() - last);
      if (wait > 0) return ctx.reply(`⏳ Please wait ${Math.ceil(wait / 1000)}s before the next command.`);
      cooldowns.set(sender, Date.now()); cap(cooldowns, 1000);
    }
    ctx.cmd = cmd; ctx.args = parts;
    ctx.histKey = `${jid}|${sender}`;
    log('command:', name, isGroup ? '(group)' : '(private)'); // never log message text
    try { await cmd.fn(ctx); } catch (e) {
      if (e instanceof UserError) await ctx.reply(`⚠️ ${e.message}`).catch(() => {});
      else { log('command error:', name, e.message); await ctx.reply('⚠️ Something went wrong. Please try again.').catch(() => {}); }
    }
    return;
  }

  if (fromMe || !settings.autoReply) return;
  const ci = ctxInfo(content);
  const addressed = !isGroup || (ci.mentionedJid || []).some((j) => userPart(j) === userPart(me.id) || userPart(j) === userPart(me.lid)) ||
    (ci.participant && (userPart(ci.participant) === userPart(me.id) || userPart(ci.participant) === userPart(me.lid)));
  if (!addressed) return;

  if (text.length <= 40 && GREET_RE.test(text)) return ctx.reply(greetingFor(senderNum || sender, ctx.name));

  const last = cooldowns.get(sender) || 0;
  if (Date.now() - last < cfg.COOLDOWN_SECONDS * 1000) return;
  cooldowns.set(sender, Date.now());
  try { await ctx.reply(await ask(`${jid}|${sender}`, text)); } catch (e) {
    await ctx.reply(`⚠️ ${e instanceof UserError ? e.message : 'Something went wrong.'}`).catch(() => {});
  }
}

// ---------- WhatsApp connection ----------
let attempts = 0;
async function connect() {
  const baileys = require('@whiskeysockets/baileys');
  const pino = require('pino');
  const makeWASocket = baileys.default || baileys.makeWASocket;
  const { useMultiFileAuthState, DisconnectReason, fetchLatestBaileysVersion, Browsers } = baileys;
  const logger = pino({ level: 'silent' });
  const sessionDir = path.join(__dirname, cfg.SESSION_DIR);
  const { state, saveCreds } = await useMultiFileAuthState(sessionDir);
  let version;
  try { ({ version } = await fetchLatestBaileysVersion()); } catch (_) { /* use library default */ }

  const sock = makeWASocket({
    ...(version ? { version } : {}),
    logger, auth: state, printQRInTerminal: false,
    browser: Browsers.ubuntu('Chrome'), markOnlineOnConnect: false,
    syncFullHistory: false, generateHighQualityLinkPreview: false,
  });
  botCtx = sock;
  sock.ev.on('creds.update', saveCreds);

  if (!sock.authState.creds.registered) {
    setTimeout(async () => {
      try {
        const code = await sock.requestPairingCode(digits(cfg.PAIR_NUMBER));
        console.log(`\n=== PAIRING CODE: ${String(code).match(/.{1,4}/g).join('-')} ===\nWhatsApp > Linked devices > Link with phone number\n`);
      } catch (e) { log('pairing code failed:', e.message); }
    }, 3000);
  }

  sock.ev.on('connection.update', ({ connection, lastDisconnect }) => {
    if (connection === 'open') { attempts = 0; log('connected as', userPart(sock.user?.id)); }
    if (connection === 'close') {
      const code = lastDisconnect?.error?.output?.statusCode;
      if (code === DisconnectReason.loggedOut) {
        log(`Logged out. Delete the "${cfg.SESSION_DIR}" folder and restart to pair again.`);
        return;
      }
      const delay = Math.min(30000, 2000 * 2 ** Math.min(attempts++, 4));
      log(`connection closed (code ${code}); reconnecting in ${delay / 1000}s`);
      setTimeout(() => connect().catch((e) => log('reconnect failed:', e.message)), delay);
    }
  });

  sock.ev.on('messages.upsert', ({ messages, type }) => {
    if (type !== 'notify') return;
    for (const m of messages) onMessage(sock, m, logger).catch((e) => log('handler error:', e.message));
  });
}

process.on('unhandledRejection', (e) => log('unhandledRejection:', e?.message || e));
process.on('uncaughtException', (e) => log('uncaughtException:', e?.message || e));

if (require.main === module) {
  log(`${cfg.BOT_NAME} v2.0 starting`);
  if (!cfg.GROQ_API_KEY) log('WARNING: GROQ_API_KEY is not set - AI commands will not work.');
  if (!cfg.IMAGE_EDITING_API_KEY) log('WARNING: IMAGE_EDITING_API_KEY is not set - photo enhancement will report an error.');
  connect().catch((e) => { log('fatal:', e.message); process.exit(1); });
}

module.exports = { cfg, safeCalc, commands, buildMenu, enhanceImage, onMessage, callAI, GREET_RE, SECTIONS };
