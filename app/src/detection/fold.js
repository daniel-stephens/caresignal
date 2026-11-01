// Text folding for the support checks (issue #39, PR #52 review round 2).
//
// The support allowlist (./allowlist.js), the harm veto (harmNow in
// ./rules.js) and the LLM injection guard (mentionsUrgencyField in ./llm.js)
// all read the ticket after the same clean-up, so a trick that hides a word
// from one of them hides it from none:
//   - Unicode NFKC, which turns full-width letters, ligatures and similar
//     compatibility characters into plain ones ("ｓｕｐｐｏｒｔ" -> "support");
//   - zero-width and other invisible characters removed, so they cannot
//     split a word;
//   - Cyrillic and Greek letters that look like Latin ones mapped to the
//     Latin letter ("suppоrt" with a Cyrillic о -> "support"). NFKC does not
//     do this, because they are different letters, not compatibility forms;
//   - apostrophe look-alikes straightened.
// The phrase rules (detectSignals) do NOT use this: rules-only output stays
// exactly what it was before issue #39.

// Invisible characters: soft hyphen, combining grapheme joiner, Arabic letter
// mark, Hangul fillers, Khmer vowel inherents, Mongolian variation selectors,
// zero-width space/joiners, direction marks and embeddings, word joiner and
// invisible operators, variation selectors, and the byte order mark.
export const ZERO_WIDTH = /[­͏؜ᅟᅠ឴឵᠋-᠎​-‏‪-‮⁠-⁯ㅤ︀-️﻿ﾠ]/gu;

// Apostrophe look-alikes from phones, word processors and OCR.
export const APOSTROPHES = /[‘’‚‛′ʼ`´]/g;

// Cyrillic and Greek letters that look like Latin letters in common fonts.
// Only look-alikes are listed: a letter that does not look like a Latin one
// is left alone (and then simply fails the allowlist, which is the safe side).
const CONFUSABLES = {
  // Cyrillic, lower case.
  а: 'a', в: 'b', е: 'e', ё: 'e', к: 'k', м: 'm', н: 'h', о: 'o', р: 'p', с: 'c', т: 't', у: 'y', х: 'x',
  ѕ: 's', і: 'i', ї: 'i', ј: 'j', һ: 'h', ԁ: 'd', ԛ: 'q', ԝ: 'w', ӏ: 'l', ɡ: 'g', ь: 'b', п: 'n', г: 'r',
  // Cyrillic, upper case.
  А: 'A', В: 'B', Е: 'E', Ё: 'E', К: 'K', М: 'M', Н: 'H', О: 'O', Р: 'P', С: 'C', Т: 'T', У: 'Y', Х: 'X',
  Ѕ: 'S', І: 'I', Ї: 'I', Ј: 'J', Һ: 'H', Ԁ: 'D', Ԛ: 'Q', Ԝ: 'W', Ӏ: 'I',
  // Greek, lower case.
  α: 'a', β: 'b', γ: 'y', ε: 'e', η: 'n', ι: 'i', κ: 'k', ν: 'v', ο: 'o', ρ: 'p', σ: 'o', ς: 'c', τ: 't',
  υ: 'u', χ: 'x', ω: 'w',
  // Greek, upper case.
  Α: 'A', Β: 'B', Ε: 'E', Ζ: 'Z', Η: 'H', Ι: 'I', Κ: 'K', Μ: 'M', Ν: 'N', Ο: 'O', Ρ: 'P', Τ: 'T', Υ: 'Y',
  Χ: 'X',
};
const CONFUSABLE_CHARS = new RegExp(`[${Object.keys(CONFUSABLES).join('')}]`, 'gu');

/**
 * The text after NFKC, with invisible characters removed, Cyrillic and Greek
 * look-alikes mapped to Latin letters and apostrophes straightened. Case and
 * spacing are kept. A non-string gives ''.
 */
export const foldText = (text) =>
  typeof text === 'string'
    ? text
        .normalize('NFKC')
        .replace(ZERO_WIDTH, '')
        .replace(CONFUSABLE_CHARS, (ch) => CONFUSABLES[ch])
        .replace(APOSTROPHES, "'")
    : '';

// Digits and symbols used in place of letters ("supp0rt", "urg3ncy",
// "$upport"). Only for the injection guard: the allowlist keeps digits,
// because account numbers and ages are digits.
const LEET = { 0: 'o', 1: 'i', 3: 'e', 4: 'a', 5: 's', 7: 't', 8: 'b', '@': 'a', $: 's', '|': 'l', '!': 'i' };

/**
 * foldText, lower-cased, with digit-for-letter swaps read as letters. Used
 * by the injection guard only.
 */
export const foldLeet = (text) => foldText(text).toLowerCase().replace(/[0134578@$|!]/g, (ch) => LEET[ch]);
