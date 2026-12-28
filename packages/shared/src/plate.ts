/**
 * Pakistani number plate parsing and matching.
 *
 * Pakistan has no single plate standard: 1–4 letters + 1–4 digits, one or two rows,
 * optional registration year (2 or 4 digits), province/city words, Urdu digits, fancy fonts.
 * Examples: `LEA-1234`, `MNA 06 1234`, `AFR-123 2015`, `ICT AB 123`, `B 1234 PESHAWAR`.
 *
 * The normalized form used for matching is `LETTERS-DIGITS` (year excluded, because OCR
 * often misses the small year digits at one gate but not the other).
 */

export type PlateRegion = 'punjab' | 'sindh' | 'islamabad' | 'kpk' | 'balochistan' | 'gb' | 'ajk';

export interface ParsedPlate {
  /** Canonical matching key, e.g. `MNA-1234`. */
  normalized: string;
  letters: string;
  digits: string;
  /** Registration year as printed (`06` or `2015`), when detected. */
  year: string | null;
  region: PlateRegion | null;
  /** Number of letter↔digit OCR substitutions applied. 0 = read exactly. */
  corrections: number;
}

const URDU_DIGITS: Record<string, string> = {
  '۰': '0',
  '۱': '1',
  '۲': '2',
  '۳': '3',
  '۴': '4',
  '۵': '5',
  '۶': '6',
  '۷': '7',
  '۸': '8',
  '۹': '9',
  '٠': '0',
  '١': '1',
  '٢': '2',
  '٣': '3',
  '٤': '4',
  '٥': '5',
  '٦': '6',
  '٧': '7',
  '٨': '8',
  '٩': '9',
};

/** Whole-word tokens that are printed on plates but are not part of the registration. */
const REGION_WORDS: Record<string, PlateRegion | null> = {
  PUNJAB: 'punjab',
  SINDH: 'sindh',
  SIND: 'sindh',
  ISLAMABAD: 'islamabad',
  ICT: 'islamabad',
  KPK: 'kpk',
  KHYBER: 'kpk',
  PAKHTUNKHWA: 'kpk',
  PESHAWAR: 'kpk',
  BALOCHISTAN: 'balochistan',
  BALUCHISTAN: 'balochistan',
  QUETTA: 'balochistan',
  GILGIT: 'gb',
  BALTISTAN: 'gb',
  AJK: 'ajk',
  AZAD: 'ajk',
  KASHMIR: 'ajk',
  LAHORE: 'punjab',
  MULTAN: 'punjab',
  RAWALPINDI: 'punjab',
  FAISALABAD: 'punjab',
  KARACHI: 'sindh',
  HYDERABAD: 'sindh',
  PAKISTAN: null,
  GOVT: null,
  GOVERNMENT: null,
  OF: null,
};

/** Digit misread in a letter position → most likely letter. */
const DIGIT_AS_LETTER: Record<string, string> = {
  '0': 'O',
  '1': 'I',
  '2': 'Z',
  '4': 'A',
  '5': 'S',
  '6': 'G',
  '7': 'T',
  '8': 'B',
};

/** Letter misread in a digit position → most likely digit. */
const LETTER_AS_DIGIT: Record<string, string> = {
  O: '0',
  Q: '0',
  D: '0',
  U: '0',
  I: '1',
  L: '1',
  J: '1',
  Z: '2',
  A: '4',
  S: '5',
  G: '6',
  T: '7',
  B: '8',
};

/** Pairs OCR confuses; substituting one for the other is cheap when matching plates. */
const CONFUSABLE = new Set(
  [
    '0O',
    '0Q',
    '0D',
    'OQ',
    'OD',
    '1I',
    '1L',
    'IL',
    '2Z',
    '5S',
    '6G',
    '8B',
    '4A',
    '7T',
    'MN',
    'VY',
    'UV',
    'CG',
    'EF',
    'KX',
  ].flatMap((p) => [p, p[1]! + p[0]!]),
);

/** Preference when letter count is ambiguous: 3 letters is the most common, then 2, 4, 1. */
const LETTER_COUNT_PENALTY: Record<number, number> = { 3: 0, 2: 1, 4: 2, 1: 3 };

function isLetter(ch: string): boolean {
  return ch >= 'A' && ch <= 'Z';
}

function isDigit(ch: string): boolean {
  return ch >= '0' && ch <= '9';
}

function isYear4(s: string): boolean {
  return /^(19[5-9]\d|20[0-4]\d)$/.test(s);
}

function isYear2(s: string): boolean {
  return /^\d{2}$/.test(s);
}

interface Tokenized {
  tokens: string[];
  region: PlateRegion | null;
}

function words(raw: string): string[] {
  let text = '';
  for (const ch of raw.normalize('NFKC')) text += URDU_DIGITS[ch] ?? ch;
  return text
    .toUpperCase()
    .split(/[^A-Z0-9]+/)
    .filter(Boolean);
}

/**
 * Removes region words. Words longer than 4 letters can never be plate letters and are always
 * removed; short ones (`OF`, `KPK`, `AJK`, `ICT`…) are removed only when `stripShort` is set,
 * because they are also valid plate series.
 */
function stripRegionWords(all: string[], stripShort: boolean): Tokenized {
  let region: PlateRegion | null = null;
  const tokens: string[] = [];
  for (const word of all) {
    if (word in REGION_WORDS && (stripShort || word.length > 4)) {
      region ??= REGION_WORDS[word] ?? null;
      continue;
    }
    tokens.push(word);
  }
  return { tokens, region };
}

/** Converts `chars` to letters, counting substitutions; null if impossible. */
function asLetters(chars: string): { value: string; corrections: number } | null {
  let value = '';
  let corrections = 0;
  for (const ch of chars) {
    if (isLetter(ch)) value += ch;
    else if (DIGIT_AS_LETTER[ch]) {
      value += DIGIT_AS_LETTER[ch];
      corrections++;
    } else return null;
  }
  return { value, corrections };
}

function asDigits(chars: string): { value: string; corrections: number } | null {
  let value = '';
  let corrections = 0;
  for (const ch of chars) {
    if (isDigit(ch)) value += ch;
    else if (LETTER_AS_DIGIT[ch]) {
      value += LETTER_AS_DIGIT[ch];
      corrections++;
    } else return null;
  }
  return { value, corrections };
}

/**
 * Splits the digit part into (year, number). `fragments` are the digit part split at the
 * original token boundaries, which disambiguate the year when separators were read.
 */
function splitYear(
  digits: string,
  fragments: string[],
): { year: string | null; number: string } | null {
  if (fragments.length === 2) {
    const [a, b] = fragments as [string, string];
    if ((isYear2(a) || isYear4(a)) && b.length >= 1 && b.length <= 4) return { year: a, number: b };
    if (isYear4(b) && a.length >= 1 && a.length <= 4) return { year: b, number: a };
  }
  if (digits.length >= 1 && digits.length <= 4) return { year: null, number: digits };
  // With separators, a year must be a whole fragment; guessing by length only when there were none.
  if (fragments.length > 1) return null;
  if (digits.length === 5 || digits.length === 6) {
    return { year: digits.slice(0, 2), number: digits.slice(2) };
  }
  if (digits.length === 7 && isYear4(digits.slice(3))) {
    return { year: digits.slice(3), number: digits.slice(0, 3) };
  }
  if (digits.length === 8) {
    if (isYear4(digits.slice(0, 4))) return { year: digits.slice(0, 4), number: digits.slice(4) };
    if (isYear4(digits.slice(4))) return { year: digits.slice(4), number: digits.slice(0, 4) };
  }
  return null;
}

/** Splits `tokens` after the first `letterCount` characters, keeping token boundaries. */
function fragmentsAfter(tokens: string[], letterCount: number): string[] {
  const out: string[] = [];
  let skip = letterCount;
  for (const token of tokens) {
    if (skip >= token.length) {
      skip -= token.length;
      continue;
    }
    out.push(token.slice(skip));
    skip = 0;
  }
  return out;
}

/**
 * Parses raw OCR/user text into a plate. Returns null when no plausible Pakistani plate
 * can be formed. Never throws.
 */
export function parsePlate(raw: string): ParsedPlate | null {
  const all = words(raw);
  return parseTokens(stripRegionWords(all, true)) ?? parseTokens(stripRegionWords(all, false));
}

function parseTokens({ tokens, region }: Tokenized): ParsedPlate | null {
  const compact = tokens.join('');
  if (compact.length < 2 || compact.length > 14) return null;

  let best: { plate: ParsedPlate; score: number } | null = null;
  for (let letterCount = 1; letterCount <= 4 && letterCount < compact.length; letterCount++) {
    const letters = asLetters(compact.slice(0, letterCount));
    // At least one genuine letter: an all-digit reading is a partial read, not a plate.
    if (!letters || letters.corrections === letterCount) continue;
    const rawFragments = fragmentsAfter(tokens, letterCount);
    const digitFragments: string[] = [];
    let corrections = letters.corrections;
    let valid = true;
    for (const fragment of rawFragments) {
      const d = asDigits(fragment);
      if (!d) {
        valid = false;
        break;
      }
      corrections += d.corrections;
      digitFragments.push(d.value);
    }
    if (!valid) continue;
    const split = splitYear(digitFragments.join(''), digitFragments);
    if (!split) continue;

    // A separator the OCR saw between letters and digits is strong evidence: letters that
    // spill across it ("LEA-I234" → "LEAI") cost more than a character correction.
    // Then corrections dominate; letter-count preference breaks ties; a year guessed without
    // separators is slightly penalised.
    const crossesSeparator = letterCount > (tokens[0]?.length ?? 0) ? 15 : 0;
    const guessedYear = split.year !== null && digitFragments.length < 2 ? 1 : 0;
    const score =
      crossesSeparator + corrections * 10 + (LETTER_COUNT_PENALTY[letterCount] ?? 5) + guessedYear;
    if (!best || score < best.score) {
      best = {
        score,
        plate: {
          normalized: `${letters.value}-${split.number}`,
          letters: letters.value,
          digits: split.number,
          year: split.year,
          region,
          corrections,
        },
      };
    }
  }
  return best?.plate ?? null;
}

/** Convenience: normalized plate or null. */
export function normalizePlate(raw: string): string | null {
  return parsePlate(raw)?.normalized ?? null;
}

/** Human display form: `MNA-06-1234` when the year is known, else `MNA-1234`. */
export function formatPlate(plate: ParsedPlate): string {
  return plate.year ? `${plate.letters}-${plate.year}-${plate.digits}` : plate.normalized;
}

/**
 * Edit distance where substituting OCR-confusable characters costs 0.5 instead of 1.
 * Used to match an exit reading to open sessions.
 */
export function plateDistance(a: string, b: string): number {
  const x = a.replaceAll('-', '');
  const y = b.replaceAll('-', '');
  let prev = Array.from({ length: y.length + 1 }, (_, j) => j);
  for (let i = 1; i <= x.length; i++) {
    const curr = [i];
    for (let j = 1; j <= y.length; j++) {
      const cx = x[i - 1]!;
      const cy = y[j - 1]!;
      const sub = cx === cy ? 0 : CONFUSABLE.has(cx + cy) ? 0.5 : 1;
      curr[j] = Math.min(prev[j]! + 1, curr[j - 1]! + 1, prev[j - 1]! + sub);
    }
    prev = curr;
  }
  return prev[y.length]!;
}

export interface PlateMatch {
  plate: string;
  distance: number;
}

/**
 * Best match for `candidate` among `known` plates within `maxDistance`.
 * Returns null when nothing is close enough or when two plates tie (ambiguous → ask a human).
 */
export function matchPlate(
  candidate: string,
  known: Iterable<string>,
  maxDistance = 1,
): PlateMatch | null {
  let best: PlateMatch | null = null;
  let tie = false;
  for (const plate of known) {
    const distance = plateDistance(candidate, plate);
    if (distance > maxDistance) continue;
    if (!best || distance < best.distance) {
      best = { plate, distance };
      tie = false;
    } else if (distance === best.distance && plate !== best.plate) {
      tie = true;
    }
  }
  return tie ? null : best;
}
