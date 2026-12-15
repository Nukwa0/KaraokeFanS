const KUROMOJI_SCRIPT = 'https://cdn.jsdelivr.net/npm/kuromoji@0.1.2/build/kuromoji.js';
const WANAKANA_SCRIPT = 'https://cdn.jsdelivr.net/npm/wanakana@4.0.2/umd/wanakana.min.js';
const DICTIONARY_PATH = 'https://cdn.jsdelivr.net/npm/kuromoji@0.1.2/dict/';

let tokenizerPromise = null;
let tokenizerState = 'idle';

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
      kuromoji.builder({ dicPath: DICTIONARY_PATH }).build((error, tokenizer) => {
        if (error) reject(error);
        else {
          tokenizerState = 'ready';
          resolve(tokenizer);
        }
      });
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
    const tokenizer = await ensureTokenizer((progress) => self.postMessage({ id, progress }));
    self.postMessage({ id, progress: 'converting' });
    const result = convertLyricsTextToPairs(text, tokenizer, format);
    self.postMessage({ id, result });
  } catch (error) {
    self.postMessage({ id, error: error.message || 'Die Lesung konnte nicht erstellt werden.' });
  }
});
