'use strict';
// ABDOURAHMAN AI v2.0 - configuration
// Secrets are NEVER stored here. Set them as environment variables
// (KataBump panel -> Startup/Variables) or in a local ".env" file.

const fs = require('fs');
const path = require('path');

// Tiny .env loader (no dependency). Real environment variables win.
try {
  const file = path.join(__dirname, '.env');
  if (fs.existsSync(file)) {
    for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
      const m = line.match(/^\s*([A-Za-z0-9_]+)\s*=\s*(.*?)\s*$/);
      if (m && !(m[1] in process.env)) process.env[m[1]] = m[2].replace(/^['"]|['"]$/g, '');
    }
  }
} catch (_) { /* ignore */ }

const env = (key, fallback = '') => (process.env[key] !== undefined ? process.env[key] : fallback);

module.exports = {
  BOT_NAME: 'Abdourahman',
  AI_NAME: 'Abdourahman',
  CREATOR_NAME: 'Emanuel Mission Center',
  CREATOR_INFO: 'Abdourahman Sanni G10 Commerce',
  OWNER_NUMBER: '2207745020',
  PAIR_NUMBER: '2207745020',

  // SECRETS - from environment only
  GROQ_API_KEY: env('GROQ_API_KEY'),
  IMAGE_EDITING_API_KEY: env('IMAGE_EDITING_API_KEY'),

  BOT_IMAGE: 'https://res.cloudinary.com/dqqyvozdw/image/upload/v1794829406/lxzzqilpwcoxhypl940a.jpg',

  GROQ_URL: 'https://fei-ai.vercel.app/api/groq',
  GROQ_MODEL: 'openai/gpt-oss-20b',
  REASONING_EFFORT: 'low',

  PREFIX: '.',
  MODE: 'PUBLIC',
  VERSION: '1.0.0',
  TIMEZONE: 'Africa/Lagos',
  AUTO_REPLY: true,
  MAX_HISTORY: 6,
  COOLDOWN_SECONDS: 5,

  // Photo enhancement: Nero AI Business API (https://ai.nero.com/ai-api/docs/)
  // Asynchronous task API: create a task, then poll it until it is done.
  IMAGE_API_URL: 'https://api.nero.com/biz/api/task',
  IMAGE_API_HEADER: 'x-neroai-api-key',
  IMAGE_TASK_TYPE: 'ImageSharpener', // documented Nero task: clarity & detail, same image size
  IMAGE_TASK_MODEL: 'balanced',      // 'balanced' = natural, medium-strength, for everyday photos
  IMAGE_POLL_MS: 2000,

  AI_TIMEOUT_MS: 30000,
  IMAGE_TIMEOUT_MS: 90000,
  MAX_IMAGE_MB: 10,
  SESSION_DIR: env('SESSION_DIR', 'session'),
};
