// Is a customer comment only a short thank-you or acknowledgement (issue #39)?
//
// An agent can mark a Priority Care ticket as a support need ("Mark as
// support need" in the panel), which takes it out of the queue. A later
// customer comment puts it back, unless the comment is calm: a short
// thank-you or acknowledgement and nothing else, such as "Thank you very
// much." or "Lovely, thanks. Kind regards, Jane".
//
// This check is deliberately tiny and strict. Every piece of the comment must
// be one of a few fixed phrases (thanks, an acknowledgement, a greeting, a
// sign-off, or the reporter's own name), and at least one piece must thank
// us: "Great." or "OK." alone is not enough. Anything else, including a question,
// a number, an emoji, an adjustment request or any other sentence, is not
// calm, so the ticket goes back to Priority Care. A wrong "not calm" only
// costs an agent a second look, which is the safe direction.
//
// It never affects escalation, the signals or the priority of a ticket that
// is not marked.

// A calm comment is short. Anything longer has room for something else.
export const MAX_CALM_CHARS = 200;
// At most this many pieces ("Hi. Thanks so much. Kind regards, Jane" is 4).
const MAX_PIECES = 5;

// Invisible characters (zero-width spaces, joiners, the byte-order mark and
// the like) that could hide a word between letters.
const INVISIBLE = /[­͏؜ᅟᅠ឴឵᠋-᠎​-‏‪-‮⁠-⁯ㅤ︀-️﻿ﾠ]/gu;
// Apostrophe look-alikes from phones and word processors.
const APOSTROPHES = /['‘’‚‛′ʼ`´]/g;

// The fixed phrases, written for text that is lower case, with no
// apostrophes ("thats") and single spaces.
const THANKS = '(?:thanks|thank you|thankyou|many thanks|cheers|ta|thx|ty)';
const MORE = '(?: (?:so|very) much| a lot| again)*';
// What we are thanked for. Never "everything", nor any other phrase that can
// read as a farewell ("thank you for everything", "for all you've done",
// "over the years", "goodbye", "take care of yourselves"): saying goodbye is
// a recognised warning sign, so such a comment is not calm and re-opens a
// marked ticket (PR #52 review round 6, S3).
const THANKS_FOR =
  '(?: for (?:your help|the help|all your help|all the help|helping|that|this|the update|letting me know|getting back to me|sorting (?:that|this|it)(?: out)?))?';
const ACK =
  '(?:ok|okay|ok then|okay then|great|lovely|perfect|brilliant|wonderful|fantastic|excellent|noted|received|got it|understood|all good|sounds good|that sounds good|(?:that is|thats) (?:fine|great|lovely|perfect|brilliant|wonderful|all)|much appreciated|appreciated|will do|no problem)';
const GREETING = '(?:hi|hello|hiya|hey|good (?:morning|afternoon|evening))';
const SIGN_OFF = '(?:(?:kind|best|warm|kindest) (?:regards|wishes)|regards|best|yours sincerely|yours faithfully|sincerely|x+)';

// Pieces that thank us: a calm comment needs at least one. "Thanks for your
// help", "Lovely thank you very much".
const THANKS_PIECE = new RegExp(`^(?:${ACK} )?${THANKS}${MORE}${THANKS_FOR}$`);
// Pieces that may sit next to it: "Lovely", "Hi", "Kind regards".
const OTHER_PIECE = new RegExp(`^(?:${ACK}|${GREETING}|${SIGN_OFF})$`);
// A title before a name ("Mrs J Smith").
const TITLE = /^(?:mr|mrs|ms|miss|mx|dr)$/;

/**
 * The reporter's name as lower-case words of two letters or more, from a
 * Jira user ({ displayName }) or a string. [] when there is none. Only used
 * so a comment signed with the customer's own name ("Thanks, Jane") is calm.
 */
export const reporterNames = (reporter) => {
  const name = typeof reporter === 'string' ? reporter : reporter && typeof reporter.displayName === 'string' ? reporter.displayName : '';
  return name
    .normalize('NFKC')
    .toLowerCase()
    .split(/[^\p{L}]+/u)
    .filter((word) => word.length >= 2);
};

// A piece made only of the reporter's name words (a title and initials
// allowed), such as "jane", "jane smith" or "mrs j smith".
const isOwnName = (piece, names) => {
  if (names.length === 0) return false;
  const words = piece.split(' ');
  const named = words.filter((word) => !TITLE.test(word) && !/^[a-z]$/.test(word));
  return words.length <= 4 && named.length > 0 && named.every((word) => names.includes(word));
};

/**
 * True when `text` is only a short thank-you or acknowledgement (see the top
 * of this file). `names` is the reporter's name words (see reporterNames).
 * Not calm: anything that is not a string, longer than MAX_CALM_CHARS, holds
 * a question mark, or has a piece that is not one of the fixed phrases.
 */
export const isCalmComment = (text, { names = [] } = {}) => {
  if (typeof text !== 'string' || text.length > MAX_CALM_CHARS || text.includes('?')) return false;
  const pieces = text
    .normalize('NFKC')
    .replace(INVISIBLE, '')
    .replace(APOSTROPHES, '')
    .toLowerCase()
    // Sentence and clause breaks, and a dash between words.
    .split(/[.,!;:\n\r]+|\s[-–—]+\s/)
    .map((piece) => piece.replace(/\s+/g, ' ').trim())
    .filter(Boolean);
  if (pieces.length === 0 || pieces.length > MAX_PIECES) return false;
  let thanked = false;
  for (const piece of pieces) {
    if (THANKS_PIECE.test(piece)) thanked = true;
    else if (!OTHER_PIECE.test(piece) && !isOwnName(piece, names)) return false;
  }
  return thanked;
};
