// The support allowlist (issue #39, PR #52 review round 2).
//
// A ticket can only be a "support need" (recorded, a "Support needs" note,
// but no priority raise) when EVERY sentence of it is something this file
// recognises as one of:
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
// ticket ineligible, and it keeps the normal outcome (priority). Unknown
// text means not support.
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
//     no feelings.
//
// This is only one of the conditions for support (see combineSignals in
// ./combine.js): the LLM must also have said "support", the category must be
// disability (or medical with register wording), and harmNow (./rules.js)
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
just only instead rather than if whether there theres here which what whats when who whom where how
way ways one ones well like prefer prefers preferred preference preferences preferable prefered
want wants wanted wish need needs needed get gets got receive received keep make sure able
future forward going go else always already anything everything something own after look looks
mean means fine best possible whenever usually normally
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
app online account accounts update updates updated notify notification notifications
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
use uses used using wear wears wearing rely relies depend depends lives live living carer
mum mom mother dad father husband hubby wife partner son daughter child children brother sister
gran nan grandma grandad granddad grandmother grandfather parent parents aunt uncle
`;

// Greetings, thanks and sign-offs.
const PLEASANTRY_WORDS = `
hi hello hey dear sir madam sirs team morning afternoon evening good
thanks thank thankyou thx ty ta cheers regards kind kindest wishes many sincerely faithfully
please pls plz plse kindly hope hoping appreciate appreciated grateful advance much x xx xxx
great lovely ok okay yes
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
const PHONE = '((tele)?phon(e|es|ing)( calls?)?|call(s|ing)?|ring(ing)?|voice calls?)';

// Phrases, matched before single words. Each is safe as a whole, and most
// hold a word that is NOT safe on its own ("call", "engineer", a number).
// Matched on the cleaned sentence (lower case, no apostrophes, single
// spaces), longest first within each list.
const PHRASES = [
  // Not by phone, and why. "call", "phone" and "ring" only appear here.
  ['adjustment', `(please |pls |plz )?(dont|do not|never|no|not|without) ${PHONE}${OBJECT}`],
  ['adjustment', `(rather than|instead of|in place of|not|over|than|to) (a |the |any )?${PHONE}${OBJECT}`],
  ['adjustment', '(not|no) (by|over|on) (the )?(tele)?phone'],
  ['disclosure', `(cant|cannot|can not|unable to|find it hard to|find it difficult to|dont|do not|struggle to) (always )?(hear|use|answer|manage|follow) (on )?(the )?${PHONE}`],
  ['disclosure', `(find|finds|found) (it )?(phone |telephone )?calls (hard|difficult|stressful|tricky)( to follow)?`],
  ['disclosure', '(phone |telephone )?calls are (hard|difficult|stressful|tricky)( for (me|him|her|us|them))?( to follow)?'],
  ['adjustment', '(text relay|relay uk|typetalk|video relay|relay) calls?|relay uk'],
  ['adjustment', `(please |pls |plz )?stop (phoning|calling|ringing)${OBJECT}`],
  ['adjustment', '(speak|talk) (to|with) (me|us|him|her|them)'],
  // Why print does not work: the reason for a format request.
  ['disclosure', '(cant|cannot|can not|unable to|find it hard to|find it difficult to) (read|see) (the )?(small|normal|standard|regular|tiny|usual) (print|text|font|writing|letters|bills|ones|type)'],
  ['disclosure', '(poor|low|bad|failing) (eye)?(sight|vision)'],
  ['disclosure', '(my |his |her |their )?(eyesight|sight|vision|hearing) (isnt|is not) (what it (was|used to be)|good|great)'],
  ['disclosure', '(my |his |her |their )?(eyesight|sight|vision|hearing) (is|has got|has gotten|is getting|has been getting|got) (a lot |much |a bit |very |quite |really )?(worse|poor|bad|failing)( (this|last) year| recently| lately)?'],
  // How a visit is arranged.
  ['adjustment', '(when|before|if) (the |your |an |any )?engineers? (visits?|comes?|calls round|arrives?|is coming|are coming|is on (his|her|their|the) way)'],
  ['adjustment', '(the |your |an |any )?engineers? (could |can |would |will |should |to )?(text|email|message|contact|write to)'],
  ['adjustment', 'on (his|her|their|the) way'],
  ['adjustment', '(allow|give|need|needs|have) (me |us |him |her )?(a bit of |a little bit of |a little |some |plenty of )?(extra |more )?time'],
  ['adjustment', '(get|go|come|getting) to the (front )?door|answer(ing)? the door'],
  ['adjustment', '(wheelchair|step free|level) access(ible)?'],
  ['adjustment', '(come|comes|arrive|arrives|be sent|be produced|be done) (in|as|by|through|via)'],
  ['adjustment', '(the )?meters? (is|are) (in|on|behind|under|up in|at) (a |the )?(high |tall |top )?(cupboard|shelf|wall|loft|cellar|basement|garage|hallway)'],
  // Structure: account numbers, ages, an email address (masked earlier).
  ['structure', '(account|acc|acct|customer|reference|ref|meter serial|serial|mpan|mprn|policy|membership)( number| no| num| ref| id)?( is)? #?[a-z]{0,4}[0-9][a-z0-9]*'],
  ['disclosure', `(im|i am|she is|shes|he is|hes|they are|theyre|(my )?${FAMILY} is|(my )?${FAMILY}s|aged|age|turned|turning) [0-9]{2,3}( years old| years of age| yrs old| yo)?`],
  ['disclosure', '[0-9]{2,3} (years old|years of age|yrs old)'],
  ['structure', 'emailaddress'],
  // Pleasantries with words that are not safe alone ("help").
  ['pleasantry', 'hope (you can|you could|someone can) help|any help (would be|is|will be) (appreciated|great|welcome)|thanks for (your|the|any) help'],
  ['pleasantry', 'hope (you are|youre|all is|this finds you) well|good (morning|afternoon|evening)'],
  // Words that are only safe in these phrases.
  ['adjustment', '(large|larger|bigger|big) (print|font|text|type|letters|format)'],
  ['adjustment', 'priority services?( register)?|priority register'],
  ['adjustment', '(put|add|sign|signed|signing) (me|us|him|her|them) (on|onto|up|up to|up for|to)|(sign|signed|signing) up( for| to)?'],
  ['adjustment', 'change (of|to) (my |our |his |her )?(contact|address|details|preferences?|communication|correspondence)( details| preferences?| address)?'],
  ['adjustment', '(having |for )?someone (to )?visit|home visits?'],
  ['disclosure', 'hard of hearing|home (dialysis|oxygen|care)|tube fed'],
  ['disclosure', '(stairlift|stair lift|hoist|ramp|grab rails?) (fitted|installed)'],
  // Linking phrases count as structure, so a piece made of one ("and if
  // not") is recognised; a piece of plain function words is not.
  ['structure', 'from now on|in (the )?future|going forward|if possible|if you can|if not|as well as|at night|(once|twice|three times|four times) a (day|week)|from birth|since birth|long term'],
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
const GREETING = /^(?:hi|hello|hey|dear|morning|good (?:morning|afternoon|evening))\b/i;

// Sentence and clause breaks: . ! ? ; : new lines, commas, brackets, quote
// marks, slashes, bullets, and a dash with spaces round it. The pieces are
// what the allowlist reports on.
const BREAKS = /[.!?;:\n\r,()[\]{}"“”/\\|*•]+|\s[-–—]+\s|[–—]|^\s*-+|-+\s*$/;
const EMAIL = /[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/gi;

/**
 * Split text into the pieces the allowlist checks: { raw, clean } where
 * `raw` is the piece as written (after folding) and `clean` is lower case,
 * with no apostrophes, hyphens read as spaces and single spaces.
 */
export const splitPieces = (text) =>
  foldText(text)
    .replace(EMAIL, ' emailaddress ')
    .split(new RegExp(BREAKS.source, 'g'))
    .map((raw) => raw.trim())
    .filter((raw) => /[\p{L}\p{N}]/u.test(raw))
    .map((raw) => ({
      raw,
      clean: raw
        .toLowerCase()
        .replace(/'/g, '')
        .replace(/\be-?mail/g, 'email')
        .replace(/[&+]/g, ' and ')
        .replace(/-/g, ' ')
        .replace(/\s+/g, ' ')
        .trim(),
    }));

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

/**
 * Check a text against the allowlist.
 *
 * Returns { allowed, pieces, rejected, registration }:
 *   allowed       true only when the text has at least one piece and every
 *                 piece is recognised;
 *   pieces        [{ text, kind }] for each piece (kind null when rejected);
 *   rejected      the pieces that were not recognised, as written;
 *   registration  true when the text asks about the Priority Services
 *                 Register (or joining a register).
 * Text that is not a string, or has no words, is not allowed.
 */
export const checkAllowlist = (text) => {
  const split = splitPieces(text);
  const pieces = split.map(({ raw, clean }, index) => {
    let kind = classifySentence(clean);
    if (!kind) {
      const previous = split[index - 1];
      const last = index === split.length - 1;
      // "Hi Sam", "Dear Mrs Jones": a greeting followed by a name.
      const greeting = GREETING.test(raw) && isNameShaped(raw.replace(GREETING, '').trim() || 'X');
      // A name after a sign-off ("Kind regards, Jane Smith"), or a name with
      // a title ("Mrs J Smith") on the last line. A bare capitalised word on
      // the last line is not enough ("Gas.").
      const titled = /^(?:mr|mrs|ms|miss|dr|mx)\.?\s/i.test(raw);
      const name = isNameShaped(raw) && ((previous && SIGN_OFF.test(previous.clean)) || (last && titled));
      if (greeting || name) kind = 'pleasantry';
    }
    return { text: raw, kind };
  });
  const rejected = pieces.filter((p) => p.kind === null).map((p) => p.text);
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
 * category limits decide the rest (see combineSignals in ./combine.js).
 */
export const supportEligible = (text) => checkAllowlist(text).allowed && !harmNow(text);
