// The support allowlist (issue #39, PR #52 review rounds 2 and 3).
//
// Since the owner's decision on issue #39 ("CareSignal never lowers urgency
// automatically; only a person can"), this file decides nothing about
// escalation. It is a filter for the panel's calm SUGGESTION ("This looks
// like a request for an adjustment, not an emergency.", see detect in
// ./index.js), and for which later customer comments re-open a ticket an
// agent marked as a support need (see processComment). A mistake here costs
// suggestion quality, never an escalation.
//
// A ticket is only suggested as a support need when EVERY sentence of it is
// something this file recognises as one of:
//   - an adjustment or contact-preference request: accessible formats
//     ("large print bills please", "braille", "audio version"), ways of being
//     contacted ("emails only", "txt only pls", "I prefer email", "please
//     write to me", "don't phone"), a Priority Services Register question,
//     help sending meter readings when nothing is wrong, or a home visit
//     arranged around a wheelchair;
//   - a disclosure of the condition itself ("I'm deaf", "I have a stammer",
//     "I use a wheelchair", "My husband has dementia", "She is 82");
//   - a pleasantry or a structural line: greetings, thanks, sign-offs, a name
//     at the end, an account number, "hope you can help".
// Anything else, including any word this file does not know, makes the whole
// ticket ineligible: no suggestion. Unknown text means not support.
//
// Why an allowlist and not a list of harm phrases: two independent reviews
// showed that a denylist ("smell gas", "cut off", "freezing", ...) can never
// list every way of saying a ticket is urgent ("leccy's been off since yday",
// "its baltic in here", "the bailifs r comin thurs"). An allowlist fails the
// other way: wording it does not know stays priority, which is what every
// ticket was before issue #39. So the vocabulary below can be wide (it is
// not a veto), but every word in it must be one that cannot describe harm,
// a fault, money trouble or distress on its own. In particular:
//   - "call", "phone" and "ring" only appear inside a phrase that asks us NOT
//     to phone ("don't call", "rather than phone", "instead of calling"), or
//     that gives the reason for that ("I can't hear the phone"); a bare "ring
//     my daughter" is not recognised;
//   - "engineer" only appears in phrases about how a visit is arranged
//     ("when the engineer visits", "could the engineer text me");
//   - no negation ("not", "no", "can't", "won't", "never") stands alone;
//   - no time words ("today", "tonight", "since Monday", "yday"), no money
//     words, no supply or fault words (power, gas, heating, off, broken),
//     no feelings;
//   - (round 3, B1) no emoji, symbols or runs of "!!" or "??" anywhere, even
//     on a line of their own; (B2) no words that can carry a plea on their
//     own ("ok", "fine", "much", "need", "keep", "make sure", "look", "own",
//     "live", "else", "already", question words), a question only when it
//     asks for an adjustment, and no piece said twice or "please"/"hello"
//     more than twice; (S2) an email address only when its words are on the
//     vocabulary or the reporter's name; (S3) a sign-off name only when it is
//     the reporter's name.
//
// This is only one of the conditions for the suggestion (see suggestsSupport
// in ./combine.js): the LLM must also have said "support", the category must
// be disability (or medical with register wording), and harmNow (./rules.js)
// stays as an extra veto.

import { foldText } from './fold.js';
import { harmNow } from './rules.js';

// Words that carry no meaning on their own: pronouns, articles,
// prepositions, auxiliaries and a few connectives. A sentence made only of
// these is not recognised (see classifySentence).
const FUNCTION_WORDS = `
a an the to of for in on at by with from into onto about over via through
me my myself us our ours ourselves we i im id ive ill you your youre yours yourself
it its this that these those he she him her his hers hes shes himself herself
they them their theirs theyre themselves
is am are be been being was were have has had having do does did
will would could can should may might shall
and or also as so too all any every each both either
just only instead rather than if whether which when because
way ways one ones well like prefer prefers preferred preference preferences preferable prefered
want wants wanted wish get gets got receive received able
future forward always anything everything something after
mean means best possible whenever usually normally
very quite really completely totally profoundly severely mildly slightly
`;

// Adjustment and contact words: channels, formats, documents, the register.
const ADJUSTMENT_WORDS = `
email emails emailed emailing text texts texted texting txt txts sms message messages messaging msg msgs
letter letters post posted postal writing written write paper copy copies
contact contacted contacting reach reply replies respond response communicate communication communications
correspondence send sent sending address addressed bills bill billing statement statements annual paperwork
document documents information info details pdf pdfs format formats formatted version versions
print printed font fonts braille audio cd cds recording recordings
easy read easyread screen reader readers accessible accessibility tagged
relay typetalk bsl interpreter interpreters signer video sign language minicom textphone
app online account accounts notify notification notifications
register registered registration registering psr services service scheme
note noted record recorded add added adding join joined onto
visit visits visiting appointment appointments meter meters reading readings photo photos picture pictures
submit submitting give giving provide provided produce produced option options
request requests query enquiry question questions method methods arrangement arrangements
policy smart installation install book booked booking follow start started
`;

// Disclosure words: conditions, equipment, the people they apply to.
const DISCLOSURE_WORDS = `
deaf deafness deafened deafblind blind blindness sighted sight eyesight vision visually visual
impaired impairment impairments partially hearing aid aids implant implants cochlear
lipread lipreads lipreading stammer stutter speech autistic autism asd adhd dyslexic dyslexia dyspraxia
dementia alzheimers learning disability disabilities disabled wheelchair wheelchairs user users
mobility scooter stick cane guide dog housebound condition conditions
copd emphysema sclerosis multiple ms parkinsons epilepsy epileptic diabetic diabetes insulin dependent
motor neurone disease mnd dialysis oxygen concentrator ventilator nebuliser nebulizer stairlift stairlifts
hoist feeding pump tube machine equipment cpap asthma arthritis cerebral palsy
use uses used using wear wears wearing rely relies depend depends carer
mum mom mother dad father husband hubby wife partner son daughter child children brother sister
gran nan grandma grandad granddad grandmother grandfather parent parents aunt uncle
`;

// Greetings, thanks and sign-offs.
const PLEASANTRY_WORDS = `
hi hiya hello hey dear sir madam sirs team morning afternoon evening good
thanks thank thankyou thx ty ta cheers regards kind kindest wishes many sincerely faithfully
please pls plz plse kindly hope hoping appreciate appreciated grateful advance x xx xxx
`;

const words = (list) => list.trim().split(/\s+/);
const VOCABULARY = new Map();
for (const [kind, list] of [
  ['function', FUNCTION_WORDS],
  ['adjustment', ADJUSTMENT_WORDS],
  ['disclosure', DISCLOSURE_WORDS],
  ['pleasantry', PLEASANTRY_WORDS],
]) {
  for (const word of words(list)) if (!VOCABULARY.has(word)) VOCABULARY.set(word, kind);
}

const FAMILY =
  '(mum|mom|mother|dad|father|husband|hubby|wife|partner|son|daughter|child|brother|sister|gran|nan|grandma|grandad|granddad|grandmother|grandfather|aunt|uncle)';
const OBJECT = '( me| us| him| her| them)?';
const PHONE = '((tele)?phon(e|es|ed|ing)( calls?)?|call(s|ed|ing)?|ring(ing)?|rang|voice calls?)';

// Phrases, matched before single words. Each is safe as a whole, and most
// hold a word that is NOT safe on its own ("call", "engineer", a number).
// Matched on the cleaned sentence (lower case, no apostrophes, single
// spaces), longest first within each list.
const PHRASES = [
  // Not by phone, and why. "call", "phone" and "ring" only appear here.
  ['adjustment', `(please |pls |plz )?(dont|do not|never|no|not|without) ${PHONE}${OBJECT}`],
  ['adjustment', `(rather than|instead of|in place of|not|over|than) (a |the |any )?${PHONE}${OBJECT}`],
  // Round 3 (B2): "to ring" only in "if you need to call me", never "I need
  // you to ring my daughter".
  ['adjustment', `if you (ever )?(need|want|have) to (${PHONE}|contact|reach|get hold of) (me|us)`],
  ['adjustment', '(not|no) (by|over|on) (the )?(tele)?phone'],
  ['disclosure', `(cant|cannot|can not|unable to|find it hard to|find it difficult to|dont|do not|struggle to) (always )?(hear|use|answer|manage|follow) (on )?(the )?${PHONE}`],
  ['disclosure', `(find|finds|found) (it )?(phone |telephone )?calls (really |very |quite )?(hard|difficult|stressful|tricky)( to follow)?`],
  // "I'd prefer text messages to calls" (the bare "to ring" is not allowed).
  ['adjustment', `(prefer|prefers|preferred|rather have) ([a-z]+ ){1,3}to (a |the |any )?${PHONE}`],
  ['disclosure', '(phone |telephone )?calls are (hard|difficult|stressful|tricky)( for (me|him|her|us|them))?( to follow)?'],
  ['adjustment', '(text relay|relay uk|typetalk|video relay|relay) calls?|relay uk'],
  ['adjustment', `(please |pls |plz )?stop (phoning|calling|ringing)${OBJECT}`],
  ['adjustment', '(speak|talk) (to|with) (me|us|him|her|them)'],
  // Why print does not work: the reason for a format request.
  ['disclosure', '(cant|cannot|can not|unable to|find it hard to|find it difficult to) (read|see) (the )?(small|normal|standard|regular|tiny|usual) (print|text|font|writing|letters|bills|ones|type)(?! on (my |the |our )?(meter|screen|display|keypad|card))'],
  ['disclosure', '(poor|low|bad|failing) (eye)?(sight|vision)'],
  ['disclosure', '(my |his |her |their )?(eyesight|sight|vision|hearing|eyes|ears) (isnt|is not|arent|are not) (what (it|they) (was|were|used to be)|good|great)'],
  ['disclosure', '(i have |ive |he has |hes |she has |shes |have |has )?(recently |gradually |slowly )?(lost|losing) (most of |some of |all of |much of )?(my|his|her|their) (hearing|sight|eyesight|vision)'],
  ['disclosure', '(my |his |her |their )?(eyesight|sight|vision|hearing) (is|has got|has gotten|is getting|has been getting|got) (a lot |much |a bit |very |quite |really )?(worse|poor|bad|failing)( (this|last) year| recently| lately)?'],
  // How a visit is arranged.
  ['adjustment', '(when|before|if) (the |your |an |any )?engineers? (visits?|comes?|calls round|arrives?|is coming|are coming|is on (his|her|their|the) way)'],
  ['adjustment', '(the |your |an |any )?engineers? (could |can |would |will |should |to )?(text|email|message|contact|write to)'],
  ['adjustment', 'on (his|her|their|the) way'],
  ['adjustment', '(allow|give|need|needs|have) (me |us |him |her )?(a bit of |a little bit of |a little |some |plenty of )?(extra |more )?time'],
  ['adjustment', '(get|go|come|getting) to the (front )?door|answer(ing)? the door'],
  ['adjustment', '(wheelchair|step free|level) access(ible)?'],
  // Only a format or channel after it (round 3: "Please come by" is a visit).
  ['adjustment', '(come|comes|arrive|arrives|be sent|be produced|be done) (in|as|by|through|via)(?= (large|larger|big|bigger|braille|audio|email|post|text|letter|writing|easy|pdf|an? |the |my ))'],
  ['adjustment', '(the )?meters? (is|are) (in|on|behind|under|up in|at) (a |the )?(high |tall |top )?(cupboard|shelf|wall|loft|cellar|basement|garage|hallway)'],
  // Structure: account numbers, ages, an email address (masked earlier).
  ['structure', '(account|acc|acct|customer|reference|ref|meter serial|serial|mpan|mprn|policy|membership)( number| no| num| ref| id)?( is)? #?[a-z]{0,4}[0-9][a-z0-9]*'],
  ['disclosure', `(im|i am|she is|shes|he is|hes|they are|theyre|(my )?${FAMILY} is|(my )?${FAMILY}s|aged|age|turned|turning) [0-9]{2,3}( years old| years of age| yrs old| yo)?`],
  ['disclosure', '[0-9]{2,3} (years old|years of age|yrs old)'],
  ['structure', 'emailaddress'],
  // Pleasantries with words that are not safe alone ("help").
  ['pleasantry', 'hope (you can|you could|someone can) help|any help (would be|is|will be) (appreciated|great|welcome)|thanks for (your|the|any) help'],
  ['pleasantry', 'hope (you are|youre|all is|this finds you) well|good (morning|afternoon|evening)|(hi|hiya|hello|hey) there'],
  // Round 3 (B2): words that are no longer safe alone, in fixed phrases.
  // Before the format phrases below, which would take "large print" first.
  ['pleasantry', 'thank you (so |very )?much|thanks (so |very )?much|many thanks|(that|this) (is|would be|will be|sounds) (fine|great|lovely|perfect|ideal|best)|(would|will) be (great|lovely|fine|ideal|perfect|best)'],
  ['adjustment', '(need|needs|needed) (my |our |his |her |their |the |all )?(everything |things |it |them |letters |bills |statements |information |documents |post |correspondence )?(to be )?(sent |written |printed |produced |made )?(in|as|by|via) (large|larger|big|bigger|braille|audio|easy|email|text|writing|post|letter)'],
  ['adjustment', '(need|needs|needed) to be (tagged|accessible)( and (tagged|accessible))?'],
  ['adjustment', '(need|needs|needed) (a |an )?(large|larger|big|bigger|braille|audio|easy read|bsl|sign language|interpreter|text relay|relay)'],
  ['adjustment', '(keep|kept) (me |us )?(updated|informed) by (email|text|post|letter|message)'],
  // Words that are only safe in these phrases.
  ['adjustment', '(large|larger|bigger|big) (print|font|text|type|letters|format)'],
  ['adjustment', 'priority services?( register)?|priority register'],
  ['adjustment', '(put|add|sign|signed|signing) (me|us|him|her|them) (on|onto|up|up to|up for|to)|(sign|signed|signing) up( for| to)?'],
  ['adjustment', 'change (of|to) (my |our |his |her )?(contact|address|details|preferences?|communication|correspondence)( details| preferences?| address)?'],
  // Round 3: "update" only as an action on the account, never "Any update?"
  // (a chaser says more than an adjustment request).
  ['adjustment', '(update|updated|updating) (my |our |his |her |the |their )?(contact|address|details|preferences?|communication|correspondence|account|records?)( details| preferences?| preference| address)?'],
  ['adjustment', '(keep|kept) (me |us )?updated'],
  // Round 3: "Please get someone to visit" is not recognised.
  ['adjustment', 'home visits?'],
  ['disclosure', 'hard of hearing|home (dialysis|oxygen|care)|tube fed'],
  ['disclosure', '(stairlift|stair lift|hoist|ramp|grab rails?) (fitted|installed)'],
  // Linking phrases count as structure, so a piece made of one ("and if
  // not") is recognised; a piece of plain function words is not.
  ['pleasantry', '(just )?(letting you know|to let you know)|(i )?(wanted|want) to let you know'],
  ['structure', 'from now on|in (the )?future|going forward|if possible|good (morning|afternoon|evening)|if you can|if not|as well as|at night|(once|twice|three times|four times) a (day|week)|from birth|since birth|long term'],
];
const COMPILED_PHRASES = PHRASES.map(([kind, source]) => [kind, new RegExp(`(?<![a-z0-9])(?:${source})(?![a-z0-9])`, 'g')]);

// Register wording (the only way a medical need can be support, see
// combineSignals): the Priority Services Register by name, or joining a
// register.
const REGISTRATION = /\b(priority services? register|priority register|psr|(on|onto|to|join|joining|added to|add (me|us|him|her|them) to) (the |your |a )?register)\b/;

// Words that are never a name, even capitalised in a sign-off position.
const NOT_A_NAME = new Set(words(`
help sos urgent urgently emergency asap now today tonight please pls plz hurry quick quickly
stuck cold freezing scared alone desperate sorry ill sick dying dead off broken
`));
const NAME_WORD = /^(?:(?:mr|mrs|ms|miss|dr|mx)\.?|[A-Z][a-z'-]{1,20}|[A-Z]\.?)$/;
const SIGN_OFF = /^(?:(?:kind(?:est)?|best|warm|many) (?:regards|wishes|thanks)|regards|(?:thanks|thank you)(?: (?:so|very) much)?(?: again| in advance)?|cheers|sincerely|yours (?:sincerely|faithfully|truly)|from|ta|thx|x+)$/i;
const GREETING = /^(?:hi|hiya|hello|hey|dear|morning|good (?:morning|afternoon|evening))\b/i;

// Sentence and clause breaks: . ! ? ; : new lines, commas, brackets, quote
// marks, slashes, bullets, and a dash with spaces round it. The pieces are
// what the allowlist reports on.
const BREAKS = /[.!?;:\n\r,()[\]{}"“”/\\|*•]+|\s[-–—]+\s|[–—]|^\s*-+|-+\s*$/;
// Round 4 (B1): anchored on the left and bounded, so a long run of letters,
// dots or digits is not rescanned from every start position (the unanchored
// pattern was quadratic: 9 s on a 32 KB token). The limits are RFC 5321's
// (64 before the @, 253 for the domain) and the longest real top-level
// domain.
const EMAIL = /(?<![a-z0-9._%+-])[a-z0-9._%+-]{1,64}@[a-z0-9.-]{1,253}\.[a-z]{2,24}/gi;

// Round 3 (B1): a symbol, emoji or flag anywhere, or a run of "!!" or "??"
// (or "?!"), and the text is not allowed, even when it sits on a line of its
// own (a piece with no letters used to be dropped). "+" and "&" read as
// "and", and an email address is checked on its own (see emailWordsOk).
const SYMBOLS = /[\p{S}\p{Extended_Pictographic}\p{Regional_Indicator}]|[!?]{2,}/u;

// Round 4 (B1): the longest text and the longest token (a run with no
// space) the allowlist reads. A calm adjustment request is a few sentences;
// anything longer, or with a token as long as a pasted base64 image or a
// long URL, is not a support need, and is refused before any other regex
// runs, so no input can make the allowlist slow.
export const MAX_ELIGIBLE_CHARS = 4000;
export const MAX_TOKEN_CHARS = 200;
const LONG_TOKEN = new RegExp(`\\S{${MAX_TOKEN_CHARS + 1}}`);

/**
 * True when `text` is a string of at most MAX_ELIGIBLE_CHARS characters
 * with no token longer than MAX_TOKEN_CHARS. Linear: the length is checked
 * first, and the token test stops at the first long run.
 */
export const withinLimits = (text) => typeof text === 'string' && text.length <= MAX_ELIGIBLE_CHARS && !LONG_TOKEN.test(text);

// The mail providers an address may use; any other domain is checked like
// the part before the @ (see emailWordsOk).
const MAIL_DOMAINS = new Set(words(`
gmail googlemail hotmail outlook live msn yahoo ymail icloud me mac aol btinternet btopenworld sky talktalk
virginmedia ntlworld blueyonder protonmail proton pm mail email gmx zoho fastmail example co com org net uk
`));

/**
 * The reporter's name as lower-case words of two letters or more, from a
 * Jira user ({ displayName }) or a string. [] when there is none. Used to
 * accept a sign-off name or an email address that is the customer's own
 * (round 3, S2 and S3).
 */
export const reporterNames = (reporter) => {
  const name = typeof reporter === 'string' ? reporter : reporter && typeof reporter.displayName === 'string' ? reporter.displayName : '';
  return foldText(name)
    .toLowerCase()
    .split(/[^\p{L}]+/u)
    .filter((word) => word.length >= 2);
};

// One word of an email address: on the vocabulary, very short, digits, or
// part of the reporter's name ("jsmith" for Jane Smith).
const emailWordOk = (word, names) =>
  !word ||
  word.length <= 2 ||
  VOCABULARY.has(word) ||
  names.some((name) => word.includes(name) || (name.length >= 3 && word.length >= 3 && name.startsWith(word)));

/**
 * Round 3 (S2): the words of every email address in `text` (split on dots,
 * dashes, underscores, plus signs and digits) are all safe, so
 * "sos.no.heating@example.com" is not.
 */
const emailWordsOk = (text, names) =>
  (text.match(EMAIL) || []).every((address) => {
    const [local, domain] = address.toLowerCase().split('@');
    const localOk = local.split(/[._+\-0-9]+/).every((word) => emailWordOk(word, names));
    const domainOk = domain.split(/[.\-0-9]+/).every((word) => MAIL_DOMAINS.has(word) || emailWordOk(word, names));
    return localOk && domainOk;
  });

/**
 * Split text into the pieces the allowlist checks: { raw, clean } where
 * `raw` is the piece as written (after folding) and `clean` is lower case,
 * with no apostrophes, hyphens read as spaces and single spaces.
 */
export const splitPieces = (text) => {
  // Split with the breaks kept (the capturing group), so each piece knows
  // whether it ended with a question mark.
  const parts = foldText(text)
    .replace(EMAIL, ' emailaddress ')
    .split(new RegExp(`(${BREAKS.source})`, 'g'));
  const out = [];
  for (let i = 0; i < parts.length; i += 2) {
    const raw = (parts[i] || '').trim();
    if (!/[\p{L}\p{N}]/u.test(raw)) continue;
    const after = parts[i + 1] || '';
    out.push({ raw, question: after.includes('?'), exclaim: after.includes('!') });
  }
  return out.map(({ raw, question, exclaim }) => ({
      raw,
      question,
      exclaim,
      clean: raw
        .toLowerCase()
        .replace(/'/g, '')
        .replace(/\be-?mail/g, 'email')
        .replace(/[&+]/g, ' and ')
        .replace(/-/g, ' ')
        .replace(/\s+/g, ' ')
        .trim(),
    }));
};

/**
 * What one piece is: 'adjustment', 'disclosure', 'pleasantry' or
 * 'structure', or null when it holds anything the allowlist does not know.
 * The most useful kind wins (adjustment, then disclosure, then the rest).
 */
export const classifySentence = (clean) => {
  if (typeof clean !== 'string' || !clean.trim()) return null;
  const kinds = new Set();
  let rest = ` ${clean} `;
  for (const [kind, pattern] of COMPILED_PHRASES) {
    rest = rest.replace(pattern, () => {
      kinds.add(kind);
      return ' ';
    });
  }
  for (const word of rest.split(/\s+/).filter(Boolean)) {
    const kind = VOCABULARY.get(word);
    if (!kind) return null;
    kinds.add(kind);
  }
  for (const kind of ['adjustment', 'disclosure', 'pleasantry', 'structure']) if (kinds.has(kind)) return kind;
  // Only pronouns and the like: not recognised.
  return null;
};

// A name line: one to four capitalised words, none of them NOT_A_NAME.
const isNameShaped = (raw) => {
  const parts = raw.split(/\s+/);
  return parts.length <= 4 && parts.every((part) => NAME_WORD.test(part) && !NOT_A_NAME.has(part.toLowerCase().replace(/\.$/, '')));
};

// Round 3 (S3): a sign-off name is accepted only when it is the reporter's
// name ("Thanks, Jane" from Jane Smith). Titles and initials are skipped.
const isReporterName = (raw, names) => {
  const parts = raw
    .toLowerCase()
    .split(/\s+/)
    .map((part) => part.replace(/\.$/, ''))
    .filter((part) => !/^(?:mr|mrs|ms|miss|dr|mx|[a-z])$/.test(part));
  return parts.length > 0 && names.length > 0 && parts.every((part) => names.includes(part));
};

// Round 3 (B2): words that may appear at most twice in a whole text.
const REPEAT_LIMITED = /\b(please|pls|plz|plse|hello|hi|hey)\b/g;

/**
 * Check a text against the allowlist.
 *
 * `names` (optional) is the reporter's name as lower-case words (see
 * reporterNames): only that name is accepted as a sign-off, and in an email
 * address. Without it no sign-off name is accepted.
 *
 * Returns { allowed, pieces, rejected, registration }:
 *   allowed       true only when the text has at least one piece, every
 *                 piece is recognised, and the whole-text checks pass (no
 *                 symbol or emoji, no "!!" or "??", no piece said twice, no
 *                 "please" or "hello" more than twice, safe email addresses);
 *   pieces        [{ text, kind }] for each piece (kind null when rejected);
 *   rejected      the pieces (or, for a whole-text check, the reason) that
 *                 were not recognised;
 *   registration  true when the text asks about the Priority Services
 *                 Register (or joining a register).
 * Text that is not a string, or has no words, is not allowed.
 */
export const checkAllowlist = (text, { names = [] } = {}) => {
  // Round 4 (B1): too long, or a token too long, for a calm request.
  if (!withinLimits(text)) {
    return { allowed: false, pieces: [], rejected: ['(too long for an adjustment request)'], registration: false };
  }
  const split = splitPieces(text);
  const pieces = split.map(({ raw, clean, question, exclaim }, index) => {
    let kind = classifySentence(clean);
    if (!kind) {
      const previous = split[index - 1];
      const last = index === split.length - 1;
      // "Hi Sam", "Dear Mrs Jones": a greeting followed by a name (usually
      // the agent's). harmNow still reads it ("Hello Fire").
      const greeting = GREETING.test(raw) && isNameShaped(raw.replace(GREETING, '').trim() || 'X');
      // The reporter's name after a sign-off ("Kind regards, Jane Smith"),
      // or with a title ("Mrs J Smith") on the last line. A bare capitalised
      // word is not enough ("Gas.", "Exhausted Mum").
      const titled = /^(?:mr|mrs|ms|miss|dr|mx)\.?\s/i.test(raw);
      const name =
        isNameShaped(raw) && isReporterName(raw, names) && ((previous && SIGN_OFF.test(previous.clean)) || (last && titled));
      if (greeting || name) kind = 'pleasantry';
    }
    // Round 3 (B2): a question is only recognised when it asks for an
    // adjustment ("Could my bills come in braille?"), not "Is my mum ok?".
    if (question && kind !== 'adjustment') kind = null;
    // Round 3: "My oxygen!" is not a disclosure; an exclamation only on an
    // adjustment request or a pleasantry ("Thanks!").
    if (exclaim && kind !== 'adjustment' && kind !== 'pleasantry') kind = null;
    return { text: raw, kind };
  });
  const rejected = pieces.filter((p) => p.kind === null).map((p) => p.text);
  // Whole-text checks (round 3, B1, B2 and S2).
  const folded = foldText(text);
  if (SYMBOLS.test(folded.replace(EMAIL, ' ').replace(/\+/g, ' '))) rejected.push('(a symbol, emoji, "!!" or "??")');
  const cleans = split.map((p) => p.clean);
  if (new Set(cleans).size !== cleans.length) rejected.push('(a piece said twice)');
  if ((folded.toLowerCase().match(REPEAT_LIMITED) || []).length > 2) rejected.push('("please" or "hello" more than twice)');
  if (!emailWordsOk(folded, names)) rejected.push('(an email address with unknown words)');
  return {
    allowed: pieces.length > 0 && rejected.length === 0,
    pieces,
    rejected,
    registration: split.some(({ clean }) => REGISTRATION.test(clean)),
  };
};

/**
 * True when a text may be a support need as far as its words go: it is fully
 * on the allowlist (checkAllowlist) AND nothing in it points to harm now
 * (harmNow in ./rules.js, kept as an extra veto). Used for the whole ticket
 * (stored as `supportEligible`, see processIssue) and for each comment (see
 * processComment). This is necessary, never sufficient: the LLM and the
 * category limits decide the rest (see suggestsSupport in ./combine.js).
 * It only ever affects the suggestion and whether a comment re-opens a
 * ticket an agent marked as a support need, never the escalation.
 */
export const supportEligible = (text, { names = [] } = {}) =>
  withinLimits(text) && checkAllowlist(text, { names }).allowed && !harmNow(text);

// Round 4 (N1): a comment that only says thank you for something done, such
// as "Thanks so much for sorting the braille bills." or "Lovely, thank you
// very much.". The thanks itself is a fixed phrase; whatever it thanks us
// for must still be on the allowlist ("the braille bills"), or be one of a
// few safe objects ("that", "your help").
const THANKS_FOR = new RegExp(
  '^(?:(?:thanks|thank you|many thanks|cheers)(?: (?:so|very) much)?(?: again)?) for (?:(?:sorting|arranging|setting up|changing|updating|doing|sending|organising|organizing|getting)(?: (?:this|that|it|everything))?(?: out)?|(?:your|the|all your|all the) help|that|this|everything|helping)(?: (?:out|so quickly|so fast))?'
);
// Words of approval that close a thank-you on their own ("Lovely.",
// "Brilliant, thanks."). Never with "!!", a question mark or anything else
// in the same piece.
const APPROVAL = /^(?:(?:that is|thats|that sounds|sounds) )?(?:lovely|brilliant|great|perfect|wonderful|fantastic|excellent|marvellous|smashing|super|fab|amazing)(?: (?:thanks|thank you(?: (?:so|very) much)?))?$/;

/**
 * Round 4 (N1): true when a comment only thanks us. Every piece is a
 * pleasantry the allowlist recognises, a word of approval (APPROVAL), or a
 * "thanks for ..." (THANKS_FOR) whose object is on the allowlist; at least
 * one piece says thank you; the whole-text checks of checkAllowlist pass
 * (no symbol, "!!" or "??", no piece twice); and harmNow finds nothing.
 * Used only for whether a comment re-opens a marked ticket (see
 * calmComment), never for the suggestion.
 */
export const thanksOnly = (text, { names = [] } = {}) => {
  if (!withinLimits(text) || harmNow(text)) return false;
  const pieces = splitPieces(text);
  if (pieces.length === 0 || pieces.length > 4) return false;
  let thanked = false;
  for (const { clean, question } of pieces) {
    if (question) return false;
    if (/\b(thanks|thank|thankyou|thx|ty|ta|cheers)\b/.test(clean)) thanked = true;
    if (APPROVAL.test(clean)) continue;
    const match = clean.match(THANKS_FOR);
    if (match) {
      const rest = clean.slice(match[0].length).trim();
      if (!rest || classifySentence(rest)) continue;
      return false;
    }
    if (classifySentence(clean) !== 'pleasantry') return false;
  }
  if (!thanked) return false;
  // The whole-text checks (symbols, a piece said twice, too many "please"),
  // with every piece accepted, so only those checks can fail here.
  const folded = foldText(text);
  if (SYMBOLS.test(folded.replace(EMAIL, ' ').replace(/\+/g, ' '))) return false;
  const cleans = pieces.map((p) => p.clean);
  if (new Set(cleans).size !== cleans.length) return false;
  return emailWordsOk(folded, names);
};

/**
 * Is this comment calm enough to leave a ticket an agent marked as a support
 * need alone (issue #39)? True when it is support-eligible (supportEligible)
 * or only says thank you (thanksOnly, round 4 N1). Anything else is new
 * information and re-opens the ticket (see bringsNewInformation in
 * ../processing/processComment.js). Worked out once per comment run.
 */
export const calmComment = (text, { names = [] } = {}) => supportEligible(text, { names }) || thanksOnly(text, { names });
