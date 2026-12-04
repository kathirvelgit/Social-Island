'use strict';

const MAX_MESSAGE_LENGTH = 500;

// Starter list only. Add the words you want masked (also Tamil / Hindi / Tanglish ones).
// Matching words are replaced with stars, the message is still delivered.
const MASKED_WORDS = [
  'fuck',
  'fucking',
  'shit',
  'bitch',
  'asshole',
  'bastard',
  'dick',
  'pussy',
  'slut',
  'whore',
  'porn',
  'nude',
  'nudes',
  'sex',
];

const WORD_RE = new RegExp(`\\b(${MASKED_WORDS.join('|')})\\b`, 'gi');

const LINK_RE =
  /(https?:\/\/|www\.)\S+|\b[a-z0-9-]{2,}\.(com|net|org|in|io|me|co|app|xyz|link|ly|gl|to|tk|cc|vip)\b|\bdot\s*(com|in|net)\b|\b(t\.me|wa\.me|bit\.ly)\b/i;

// Built from code points so no invisible characters sit inside this file.
const INVISIBLE_RE = new RegExp('[\\u200B-\\u200F\\u2028-\\u202F\\u2060\\uFEFF]', 'g');
const CONTROL_RE = new RegExp('[\\u0000-\\u001F\\u007F]', 'g');

function maskWords(text) {
  return text.replace(WORD_RE, (w) => w[0] + '*'.repeat(w.length - 1));
}

/** Returns { ok: true, text } or { ok: false, error }. */
function cleanMessage(input) {
  if (typeof input !== 'string') return { ok: false, error: 'Message is empty.' };
  const text = input.replace(INVISIBLE_RE, '').replace(CONTROL_RE, ' ').replace(/\s+/g, ' ').trim();
  if (!text) return { ok: false, error: 'Message is empty.' };
  if (text.length > MAX_MESSAGE_LENGTH) {
    return { ok: false, error: `Message is too long (max ${MAX_MESSAGE_LENGTH} characters).` };
  }
  if (LINK_RE.test(text)) return { ok: false, error: 'Links are not allowed in chat.' };
  return { ok: true, text: maskWords(text) };
}

/** Sliding-window limiter: allows `max` hits per `windowMs` for each key. */
class RateLimiter {
  constructor(max, windowMs) {
    this.max = max;
    this.windowMs = windowMs;
    this.hits = new Map();
  }

  /** Returns true when the action is allowed (and counts it). */
  hit(key, now = Date.now()) {
    const cutoff = now - this.windowMs;
    const list = (this.hits.get(key) || []).filter((t) => t > cutoff);
    if (list.length >= this.max) {
      this.hits.set(key, list);
      return false;
    }
    list.push(now);
    this.hits.set(key, list);
    return true;
  }

  /** Checks without counting. */
  blocked(key, now = Date.now()) {
    const cutoff = now - this.windowMs;
    const list = (this.hits.get(key) || []).filter((t) => t > cutoff);
    return list.length >= this.max;
  }

  reset(key) {
    this.hits.delete(key);
  }

  prune(now = Date.now()) {
    const cutoff = now - this.windowMs;
    for (const [key, list] of this.hits) {
      const fresh = list.filter((t) => t > cutoff);
      if (fresh.length) this.hits.set(key, fresh);
      else this.hits.delete(key);
    }
  }
}

/** Stops someone sending the same line again and again. */
class RepeatGuard {
  constructor({ maxRepeats = 3, windowMs = 30000 } = {}) {
    this.maxRepeats = maxRepeats;
    this.windowMs = windowMs;
    this.recent = new Map(); // key -> [{text, at}]
  }

  /** true = fine, false = this is spam. */
  check(key, text, now = Date.now()) {
    const norm = text.toLowerCase();
    const list = (this.recent.get(key) || []).filter((m) => now - m.at < this.windowMs);
    const same = list.filter((m) => m.text === norm).length;
    list.push({ text: norm, at: now });
    this.recent.set(key, list.slice(-10));
    return same < this.maxRepeats - 1;
  }

  forget(key) {
    this.recent.delete(key);
  }
}

module.exports = { cleanMessage, maskWords, RateLimiter, RepeatGuard, MAX_MESSAGE_LENGTH };
