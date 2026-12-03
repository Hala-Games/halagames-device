import { describe, expect, it } from 'vitest';
import {
  CSV_HEADER,
  MIN_ROWS,
  decodeCsv,
  keywordHits,
  matchModels,
  matchesKeyword,
  normalizeKeywords,
  parseCsv,
} from '../lib/match.js';

function utf16le(text: string): ArrayBuffer {
  const out = new Uint8Array(2 + text.length * 2);
  out[0] = 0xff;
  out[1] = 0xfe;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    out[2 + i * 2] = code & 0xff;
    out[3 + i * 2] = code >> 8;
  }
  return out.buffer;
}

/** Header + enough filler rows to clear MIN_ROWS, plus the rows we assert on. */
function fixture(extra: string[]): string {
  const filler = Array.from({ length: MIN_ROWS }, (_, i) => `"","Filler ${i}","dev${i}","MODEL-${i}"`);
  return [CSV_HEADER.join(','), ...filler, ...extra].join('\r\n') + '\r\n';
}

describe('decodeCsv', () => {
  it('decodes UTF-16LE with BOM', () => {
    expect(decodeCsv(utf16le('Marketing Name,Model'))).toBe('Marketing Name,Model');
  });

  it('decodes UTF-8 with BOM', () => {
    const bytes = new Uint8Array([0xef, 0xbb, 0xbf, 0x61, 0x2c, 0x62]);
    expect(decodeCsv(bytes.buffer)).toBe('a,b');
  });
});

describe('parseCsv', () => {
  it('handles quoted commas, escaped quotes and newlines inside fields', () => {
    const rows = parseCsv('a,"b,c","d""e","f\ng"\r\nh,i,j,k\r\n');
    expect(rows).toEqual([
      ['a', 'b,c', 'd"e', 'f\ng'],
      ['h', 'i', 'j', 'k'],
    ]);
  });
});

describe('matchesKeyword', () => {
  // Real marketing names from the Google CSV, both arguments lowercased.
  it('needs a non-alphanumeric character after the keyword', () => {
    expect(matchesKeyword('galaxy a5', 'galaxy a5')).toBe(true);
    expect(matchesKeyword('galaxy a5 (2016)', 'galaxy a5')).toBe(true);
    expect(matchesKeyword('galaxy a5(2017)', 'galaxy a5')).toBe(true);
    expect(matchesKeyword('galaxy a50', 'galaxy a5')).toBe(false);
    expect(matchesKeyword('galaxy a56 5g', 'galaxy a5')).toBe(false);
    expect(matchesKeyword('galaxy folder2', 'galaxy fold')).toBe(false);
    expect(matchesKeyword('galaxy fold 5g', 'galaxy fold')).toBe(true);
    expect(matchesKeyword('pixelbook', 'pixel')).toBe(false);
    expect(matchesKeyword('pixel 10 pro', 'pixel')).toBe(true);
  });

  it('keeps + and ™ right after the keyword', () => {
    expect(matchesKeyword('galaxy s22+', 'galaxy s22')).toBe(true);
    expect(matchesKeyword('xperia™ c4', 'xperia')).toBe(true);
  });

  it('retries later occurrences before giving up', () => {
    // First hit is inside "s10e"; the second one ends the string.
    expect(matchesKeyword('galaxy s10e / galaxy s10', 'galaxy s10')).toBe(true);
  });

  it('trailing * falls back to plain substring', () => {
    expect(matchesKeyword('galaxy tab s10 ultra', 'galaxy tab s*')).toBe(true);
    expect(matchesKeyword('xiaomi 17t pro', 'xiaomi 17*')).toBe(true);
    expect(matchesKeyword('galaxy folder2', 'galaxy fold*')).toBe(true);
    expect(matchesKeyword('galaxy a50', 'galaxy a5*')).toBe(true);
    expect(matchesKeyword('anything', '*')).toBe(false); // a bare * matches nothing
  });
});

describe('matchModels', () => {
  const rows = parseCsv(
    fixture([
      '"samsung","Galaxy S22 Ultra","b0q","SM-S908E"',
      '"samsung","Galaxy S22","r0q","SM-S901E"',
      '"samsung","Galaxy S22","r0q","SM-S901E"', // duplicate model -> deduped
      '"samsung","Galaxy A13","a13","SM-A135F"',
      '"HTC","Wildfire E3 lite","e3l","Wildfire E3 lite"',
      '"Google","Pixel 10 Pro","blazer","Pixel 10 Pro"',
      '"samsung","Galaxy J7","j7","SM-J700F"', // no keyword -> excluded
    ]),
  );

  it('matches on a word boundary and dedupes models', () => {
    const r = matchModels(rows, { flagship: ['Galaxy S22', 'Pixel'], expensive: [], bad: ['Galaxy A13'] });
    expect(r.models.flagship).toEqual(['Pixel 10 Pro', 'SM-S901E', 'SM-S908E']);
    expect(r.models.bad).toEqual(['SM-A135F']);
    expect(r.models.expensive).toEqual([]);
    expect(r.counts.flagship).toBe(3);
    expect(r.rowCount).toBe(MIN_ROWS + 7); // every well-formed row counted, matched or not
  });

  it('is case-insensitive', () => {
    const r = matchModels(rows, { flagship: ['galaxy s22 ULTRA'], expensive: [], bad: [] });
    expect(r.models.flagship).toEqual(['SM-S908E']);
  });

  it('rejects an unexpected header instead of writing empty output', () => {
    expect(() => matchModels(parseCsv('x,y,z,w\r\na,b,c,d'), { flagship: [], expensive: [], bad: [] })).toThrow(
      /unexpected CSV header/,
    );
  });

  it('rejects a truncated source', () => {
    const small = parseCsv([CSV_HEADER.join(','), '"","Galaxy S22","r0q","SM-S901E"'].join('\r\n'));
    expect(() => matchModels(small, { flagship: ['Galaxy S22'], expensive: [], bad: [] })).toThrow(/too small/);
  });
});

describe('keywordHits', () => {
  it('reports zero for a keyword that matches nothing', () => {
    const rows = parseCsv(fixture(['"samsung","Galaxy S22","r0q","SM-S901E"']));
    expect(keywordHits(rows, ['Galaxy S22', 'Xiaomi 16 Ultra'])).toEqual({
      'Galaxy S22': 1,
      'Xiaomi 16 Ultra': 0,
    });
  });
});

describe('normalizeKeywords', () => {
  it('trims, drops empties/non-strings/over-long, dedupes case-insensitively, keeps all three lists', () => {
    const out = normalizeKeywords({
      flagship: ['  Pixel ', 'pixel', '', 42, 'x'.repeat(81), 'Galaxy S22'],
      bad: ['Galaxy A13'],
      junk: ['ignored'],
    });
    expect(out).toEqual({ flagship: ['Pixel', 'Galaxy S22'], expensive: [], bad: ['Galaxy A13'] });
  });
});
