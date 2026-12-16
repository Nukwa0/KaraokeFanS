const KUROMOJI_SCRIPT = 'https://cdn.jsdelivr.net/npm/kuromoji@0.1.2/build/kuromoji.js';
const WANAKANA_SCRIPT = 'https://cdn.jsdelivr.net/npm/wanakana@4.0.2/umd/wanakana.min.js';
const DICTIONARY_PATH = 'https://cdn.jsdelivr.net/npm/kuromoji@0.1.2/dict/';
const DICTIONARY_FILES = [
  'base.dat.gz', 'check.dat.gz', 'tid.dat.gz', 'tid_pos.dat.gz', 'tid_map.dat.gz',
  'cc.dat.gz', 'unk.dat.gz', 'unk_pos.dat.gz', 'unk_map.dat.gz', 'unk_char.dat.gz',
  'unk_compat.dat.gz', 'unk_invoke.dat.gz'
];

let tokenizerPromise = null;
let tokenizerState = 'idle';

function reportDictionaryProgress(onProgress, requests) {
  const states = DICTIONARY_FILES.map((filename) => requests.get(filename));
  const loadedBytes = states.reduce((sum, state) => sum + (state ? state.loaded : 0), 0);
  const totalKnown = states.every((state) => state && Number.isFinite(state.total));
  const totalBytes = totalKnown
    ? states.reduce((sum, state) => sum + state.total, 0)
    : null;
  onProgress('dictionary-bytes', { loadedBytes, totalBytes, totalKnown });
}

function buildTokenizerWithProgress(onProgress, resolve, reject) {
  const requests = new Map();
  const originalOpen = XMLHttpRequest.prototype.open;
  const originalSend = XMLHttpRequest.prototype.send;

  XMLHttpRequest.prototype.open = function (method, url, ...args) {
    const filename = String(url).split(/[/?#]/).pop();
    this.__kanaDictionaryFilename = DICTIONARY_FILES.includes(filename) ? filename : null;
    return originalOpen.call(this, method, url, ...args);
  };

  XMLHttpRequest.prototype.send = function (...args) {
    const filename = this.__kanaDictionaryFilename;
    if (filename) {
      const state = { loaded: 0, total: null };
      requests.set(filename, state);
      this.addEventListener('progress', (event) => {
        state.loaded = event.loaded;
        if (event.lengthComputable) state.total = event.total;
        reportDictionaryProgress(onProgress, requests);
      });
      this.addEventListener('loadend', () => {
        if (this.response && Number.isFinite(this.response.byteLength)) {
          state.loaded = Math.max(state.loaded, this.response.byteLength);
          if (!Number.isFinite(state.total)) state.total = this.response.byteLength;
        }
        reportDictionaryProgress(onProgress, requests);
      });
    }
    return originalSend.apply(this, args);
  };

  try {
    kuromoji.builder({ dicPath: DICTIONARY_PATH }).build((error, tokenizer) => {
      if (error) {
        reject(error);
      } else {
        onProgress('ready');
        resolve(tokenizer);
      }
    });
  } catch (error) {
    reject(error);
  } finally {
    XMLHttpRequest.prototype.open = originalOpen;
    XMLHttpRequest.prototype.send = originalSend;
  }
}

function ensureTokenizer(onProgress) {
  if (tokenizerPromise) {
    onProgress(tokenizerState);
    return tokenizerPromise;
  }

  tokenizerState = 'loading-libraries';
  onProgress(tokenizerState);
  tokenizerPromise = new Promise((resolve, reject) => {
    try {
      importScripts(KUROMOJI_SCRIPT, WANAKANA_SCRIPT);
      tokenizerState = 'loading-dictionary';
      onProgress(tokenizerState);
      buildTokenizerWithProgress((phase, details) => {
        if (phase === 'ready') tokenizerState = 'ready';
        onProgress(phase, details);
      }, resolve, reject);
    } catch (error) {
      reject(error);
    }
  }).catch((error) => {
    tokenizerPromise = null;
    tokenizerState = 'idle';
    throw error;
  });

  return tokenizerPromise;
}

function convertJapaneseSegmentToPairs(segment, tokenizer, format) {
  const clean = segment.trim();
  if (!clean) return '';

  const tokens = tokenizer.tokenize(clean);
  const pairs = [];
  for (const token of tokens) {
    const surface = token.surface_form;
    if (!surface || !surface.trim()) continue;
    if (/^[、。！？「」『』（）…・,.!?\s]+$/.test(surface)) {
      pairs.push(`${surface}|`);
      continue;
    }

    const kana = token.reading || token.pronunciation || surface;
    const pronunciation = token.pos === '助詞' && token.pronunciation
      ? token.pronunciation
      : kana;
    const reading = format === 'romaji'
      ? (wanakana.isJapanese(pronunciation) ? wanakana.toRomaji(pronunciation) : surface)
      : (wanakana.isJapanese(kana) ? wanakana.toHiragana(kana) : surface);
    pairs.push(`${surface}|${reading.trim().replace(/\s+/g, '_')}`);
  }
  return pairs.join(' ');
}

function convertSegment(segment, tokenizer, format) {
  const clean = segment.trim();
  if (!clean || !clean.includes('|')) {
    return convertJapaneseSegmentToPairs(clean, tokenizer, format);
  }

  const separators = (clean.match(/\|/g) || []).length;
  if (separators === 1) {
    const [surface] = clean.split('|');
    return convertJapaneseSegmentToPairs(surface, tokenizer, format);
  }

  return clean.split(/(\s+)/).map((part) => {
    if (!part || /^\s+$/.test(part)) return part;
    const separator = part.indexOf('|');
    const surface = separator === -1 ? part : part.slice(0, separator);
    return convertJapaneseSegmentToPairs(surface, tokenizer, format);
  }).join('');
}

function convertLyricsTextToPairs(fullText, tokenizer, format) {
  return fullText.split(/\r?\n/).map((rawLine) => {
    const line = rawLine.replace(/^[\uFEFF\u200B]+/, '').trim();
    if (!line) return '';
    if (/^\[(ti|ar|al|by|offset|length):.*\]$/i.test(line)) return line;

    const lrcMatch = line.match(/^((?:\[\s*\d+\s*:\s*\d+(?:[.:]\d+)?\s*\])+)(.*)$/);
    if (lrcMatch) {
      const prefix = lrcMatch[1].replace(/\s+/g, '');
      const body = lrcMatch[2].trim();
      if (!body) return prefix;
      if (/<\s*\d+\s*:\s*\d+(?:[.:]\d+)?\s*>/.test(body)) {
        const convertedBody = body.replace(/(<\s*\d+\s*:\s*\d+(?:[.:]\d+)?\s*>)([^<]*)/g, (_, tag, segment) => {
          const cleanTag = tag.replace(/\s+/g, '');
          const trimmedSegment = segment.trim();
          if (!trimmedSegment) return cleanTag;
          return cleanTag + convertSegment(trimmedSegment, tokenizer, format) + ' ';
        });
        return prefix + convertedBody.trim();
      }
      return prefix + convertSegment(body, tokenizer, format);
    }
    return convertSegment(line, tokenizer, format);
  }).join('\n');
}

self.addEventListener('message', async (event) => {
  const { id, text, format } = event.data || {};
  try {
    if (typeof text !== 'string') throw new Error('Kein Text zur Konvertierung übergeben.');
    if (format !== 'kana' && format !== 'romaji') throw new Error('Unbekanntes Lesungsformat.');
    const tokenizer = await ensureTokenizer((progress, details) => self.postMessage({ id, progress, ...details }));
    self.postMessage({ id, progress: 'converting' });
    const result = convertLyricsTextToPairs(text, tokenizer, format);
    self.postMessage({ id, result });
  } catch (error) {
    self.postMessage({ id, error: error.message || 'Die Lesung konnte nicht erstellt werden.' });
  }
});
