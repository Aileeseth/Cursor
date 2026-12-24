import { readFileSync } from 'node:fs';

// 零宽字符和双向控制符会让弹幕在大屏上错位或隐藏内容；ZWJ (U+200D) 要保留，否则组合 emoji 会被拆开。
const INVISIBLE = /[\u200B\u200C\u200E\u200F\u202A-\u202E\u2060\u2066-\u2069\uFEFF]/g;

export function sanitizeText(raw) {
  if (typeof raw !== 'string') return '';
  return raw
    .replace(/\p{Cc}/gu, ' ')
    .replace(INVISIBLE, '')
    .replace(/\s+/g, ' ')
    .trim();
}

export function textLength(text) {
  return [...text].length;
}

export function truncate(text, max) {
  const chars = [...text];
  return chars.length <= max ? text : chars.slice(0, max).join('');
}

function normalizeForMatch(text) {
  return text.normalize('NFKC').toLowerCase().replace(/\s+/g, '');
}

export function loadBlockedWords(file) {
  let content;
  try {
    content = readFileSync(file, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return [];
    throw err;
  }
  return content
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith('#'))
    .map(normalizeForMatch)
    .filter(Boolean);
}

export function containsBlockedWord(text, words) {
  if (words.length === 0) return false;
  const normalized = normalizeForMatch(text);
  return words.some((word) => normalized.includes(word));
}
