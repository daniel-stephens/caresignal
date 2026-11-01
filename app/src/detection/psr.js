// Priority Services Register (PSR) suggestions (issue #25).
//
// UK energy suppliers and network operators must keep a Priority Services
// Register and offer it to customers who may need extra help (for example
// advance warning of planned power cuts, or priority support in an
// emergency). Agents often miss it because they do not know which PSR needs
// apply. This module suggests the PSR needs that match what the customer
// wrote, so the agent can offer the right registration.
//
// What this module does NOT do:
//   - It never registers anyone. Registration needs the customer's consent,
//     and the agent asks for it.
//   - It never decides that a customer "is" anything. A suggestion only says
//     that a quote from the ticket may be worth discussing.
//   - It never calls an LLM. Matching is deterministic: keyword patterns run
//     over the evidence quotes that detection already found and stored. So a
//     PSR suggestion can only appear when there is a signal.
//   - Issue #28: a few needs are not tied to any vulnerability signal (a
//     3-year-old daughter is not evidence for any category, but the family
//     may still qualify). For those needs only (the entries marked
//     `fullText` below), and only when the ticket already has at least one
//     signal, the full ticket text (summary, description and the text of
//     checked customer comments) is scanned too, one sentence at a time. The
//     suggestion then quotes that sentence (at most MAX_WHY characters); the
//     full text itself is never stored.
//
// Needs list. The descriptions below follow the industry PSR needs list
// shared by suppliers and network operators, using the wording these pages
// publish (checked on 1 Nov 2026):
//   - Energy Assets Networks, "Priority service register":
//     https://www.energyassetsnetworks.co.uk/priority-service-register/
//   - Northern Gas Networks, "Priority Services Register":
//     https://www.northerngasnetworks.co.uk/priority-services-register/
//   - Utility Warehouse, "Priority Service Register application form":
//     https://assets.ctfassets.net/tfl1esjc1yqn/7CKOTB1MEjrJ12aBOhjpSa/cc655cd3a0ba93bc4d8a4e14c56d807e/PSRForm_Customer_0424_RGB_A4_V2.pdf
//   - Ofgem, "Join your supplier's Priority Services Register":
//     https://www.ofgem.gov.uk/your-energy-supply/how-manage-your-energy-supply/join-your-suppliers-priority-services-register
//
// Why there are no code numbers: the industry needs codes (two-digit numbers)
// are shown by only one of the pages above (Energy Assets Networks, "for
// office use only"). We could not find a second published source that agrees
// with those numbers, and Ofgem's older PSR review consultation
// (https://www.ofgem.gov.uk/sites/default/files/docs/condoc_psr_review.pdf)
// lists different numbers for gas and electricity. A wrong code is worse than
// no code, so suggestions carry the need's description only. The `code`
// field of a suggestion is optional and left out for now; add a code to a
// need below only once two official sources agree on it.
//
// Not every PSR need is here. Some cannot be spotted from a support ticket in
// a safe way (for example "Unable to answer door", "Additional presence
// preferred" or "Water dependent"), so the agent asks about those directly.

// "Not a word character before/after", used so short words such as "deaf" do
// not match inside longer words.
const word = (body, flags = 'i') => new RegExp(`\\b(${body})\\b`, flags);

// One need that the last two entries below share.
const LIFE_CHANGES = 'Temporary – Life changes (such as recent bereavement or redundancy)';

// Oxygen in the home is a gas-safety flag, so a wrong "Oxygen use" entry is
// worse than most. These words cancel an oxygen match: a negation ("I'm not
// on oxygen any more", "I no longer need oxygen", "came off oxygen") or
// oxygen that belongs to someone outside the household ("My neighbour is on
// oxygen"). Only a third party named before the oxygen counts, so "I'm on
// oxygen and my friend helps me" still matches.
const OXYGEN = '(oxygen|o2)';
const OXYGEN_UNLESS = word(
  `(not|no longer|never|\\w+n't)( be| been| using| use| need| needing| have| having| got)?( on| an?| my| any)?( home)? ${OXYGEN}|off (the |my |his |her )?${OXYGEN}|(neighbou?rs?|friends?|colleagues?|co-?workers?)\\b[^.!?]*\\b${OXYGEN}`
);

// A child's age ("2-year-old", "18 month old"). Only ages 5 or under count,
// so a "15-year-old" or "my 10 year old" does not.
const CHILD_AGE = '(([1-5]|one|two|three|four|five)[- ]?(year|yr)s?|[0-9]+[- ](week|month)s?)[- ]olds?';
// Words that make an age phrase about a thing, not a child ("my 2-year-old
// fix", "a 3 year old boiler").
const NOT_A_CHILD =
  'fix|fixed|deal|tariff|contract|plan|meter|boiler|car|account|debt|bills?|arrears|agreement|policy|loan|complaint|problem|issue|dispute|payment|direct debit|machine|appliance|house|home|property|flat|letter|quote|fridge|freezer|cooker|oven|heater|radiator|phone|laptop|tv';
const CHILD_WORD = 'sons?|daughters?|child|children|kids?|boys?|girls?|babies|baby|twins|grandsons?|granddaughters?|grandchild(ren)?|nieces?|nephews?|toddlers?';
// A young child who does not live with the customer: the need is for the
// household, so "my 2 year old doesn't live with me", "our baby lives with
// her mum" or "my neighbour's baby" cancel a young-children match in the
// same sentence (issue #28).
const CHILD_ELSEWHERE =
  "(doesn't|does not|don't|do not|no longer) live (with (me|us)|here)|lives? (with (his|her|their) (dad|mum|mom|father|mother|nan|gran|grandparents?)|elsewhere|abroad)|(neighbou?r|friend|colleague|sister|brother|cousin|auntie|aunt|uncle)'s (baby|newborn|toddler|little one|([1-5]|one|two|three|four|five)[- ]?(year|yr)s?[- ]olds?)";

// The PSR needs we can suggest, in the order the Energy Assets Networks form
// lists them (medical equipment, chronic illness, safety, poor mobility,
// communication, other health conditions, age, then temporary needs). Each
// need has:
//   id          a stable key (used in tests and as a React key); entries for
//               one need share it;
//   need        the description agents see, from the industry list;
//   categories  the signal categories whose quotes may suggest it, or null
//               for any category;
//   skipLow     optional: ignore signals with low confidence;
//   pattern     the words in a quote that suggest it;
//   unless      optional words in the same quote that cancel the match
//               (idioms such as "fell on deaf ears");
//   fullText    optional: this need is also looked for in the full ticket
//               text, not only in evidence quotes (issue #28, see the top of
//               this file). An entry with `categories` is only looked for
//               there when the ticket has a signal in one of them (and, with
//               skipLow, one that is not low): words such as "passed" or
//               "lost my" are only safe next to a bereavement signal.
export const PSR_NEEDS = [
  {
    id: 'nebuliser',
    need: 'Nebuliser and apnoea monitor',
    categories: null,
    pattern: word('nebuli[sz]ers?|apno?ea monitors?|sleep apno?ea (machine|monitor)|cpap( machine)?'),
  },
  // A heart pump (LVAD) runs on mains-charged batteries, so it is medical
  // equipment that depends on power, like a ventilator.
  {
    id: 'heart-lung',
    need: 'Heart, lung and ventilator',
    categories: null,
    pattern: word('ventilators?|life support|heart[- ]lung machine|home ventilation|heart pumps?|lvads?|left ventricular assist devices?'),
  },
  {
    id: 'dialysis',
    need: 'Dialysis, feeding pump and automated medication',
    categories: null,
    pattern: word('(home )?dialysis|feeding (pump|tube)s?|syringe drivers?|infusion pumps?|automated medication'),
  },
  {
    id: 'oxygen-concentrator',
    need: 'Oxygen concentrator',
    categories: null,
    pattern: word('oxygen (concentrator|machine)s?'),
    unless: OXYGEN_UNLESS,
  },
  {
    id: 'careline',
    need: 'Careline/telecare system',
    categories: null,
    pattern: word('careline|telecare|lifeline (alarm|pendant)|(personal|pendant|community) alarms?'),
  },
  // Insulin and some other medicines must be kept cold, so a power cut can
  // spoil them.
  {
    id: 'medicine-fridge',
    need: 'Medicine refrigeration',
    categories: null,
    pattern: word(
      'insulin|(medicines?|medication|meds|injections?) (that )?(needs?|has|have) to (be )?(kept|stored) (in (the|a) )?(fridge|cold)|(medicines?|medication|meds) in the fridge|fridge for (my |his |her |their |our )?(medicines?|medication|meds|insulin)|refrigerated (medicines?|medication)'
    ),
  },
  {
    id: 'stair-lift',
    need: 'Stair lift, hoist and electric bed',
    categories: null,
    pattern: word('stair ?lifts?|hoists?|electric (hospital |profiling )?beds?|profiling beds?|hospital beds?'),
  },
  // Only the medical category: "sick of waiting" or "this is a serious
  // illness for the business" never become a signal there.
  {
    id: 'chronic-illness',
    need: 'Chronic/serious illness',
    categories: ['medical'],
    pattern: word(
      'cancer|chemo(therapy)?|radiotherapy|terminal(ly ill| illness| diagnosis| condition)|palliative|hospice|kidney failure|copd|parkinson\'?s|motor neurone|mnd|multiple sclerosis|epilep(sy|tic)|seizures?|heart failure|seriously ill|serious(ly)? illness|chronic (illness|condition|pain)|long[- ]term (illness|condition)|diabet(es|ic)|stroke'
    ),
    // "A stroke of luck" is not a stroke, and charity names mention cancer
    // without anyone being ill (the same exceptions as the phrase rules).
    unless: word('stroke of|(brush|key|back|breast|pen|master|heat) ?stroke|cancer research|stand up to cancer|race for life'),
  },
  // A safety need (gas engineers must know about oxygen in the home), so it
  // is suggested for any mention of oxygen at home, with or without a
  // concentrator. "The oxygen of publicity" is a figure of speech, and see
  // OXYGEN_UNLESS for negations and other people's oxygen.
  {
    id: 'oxygen-use',
    need: 'Oxygen use',
    categories: null,
    pattern: word('oxygen'),
    unless: new RegExp(`${word('oxygen of (publicity|attention)').source}|${OXYGEN_UNLESS.source}`, 'i'),
  },
  // "On O2" is also how people name the O2 mobile network, so it counts only
  // in a medical quote, and not next to words about phones.
  {
    id: 'oxygen-use',
    need: 'Oxygen use',
    categories: ['medical'],
    pattern: word('on (home )?o2'),
    unless: new RegExp(
      `${word('o2 (network|contract|sim|signal|phone|mobile|app|bill|account|customer|shop|store|priority|broadband)|(phone|mobile|network|sim|provider)\\b[^.!?]*\\bo2').source}|${OXYGEN_UNLESS.source}`,
      'i'
    ),
  },
  // "Wheelchair-accessible" or "the website isn't accessible" is about a
  // place, so only words about a person's own mobility count. The list has no
  // "registered disabled" need; Physical impairment is the closest one, and
  // the agent checks it with the customer like every suggestion.
  {
    id: 'physical-impairment',
    need: 'Physical impairment',
    categories: ['medical', 'disability'],
    pattern: word(
      'wheelchair( user)?|mobility (problems?|issues?|scooter|aids?)|poor mobility|(can\'?t|cannot|unable to) walk|housebound|bed[- ]?bound|paralys(ed|is)|amputee|crutches|walking (frame|stick)|zimmer frame|physical(ly)? (disabilit(y|ies)|impairment|disabled)|registered disabled'
    ),
    unless: word('wheelchair[- ]accessible'),
  },
  // "Blind" alone is also a window blind, a blind spot or "turning a blind
  // eye", so the quote must use it about a person, and idioms such as "blind
  // drunk" or "robbed blind" cancel it.
  {
    id: 'blind',
    need: 'Blind',
    categories: null,
    pattern: word(
      'registered blind|(i am|i\'?m|is|are|was|went|gone|going|been|completely|totally|severely|now) (also |completely |totally |severely |now )?blind'
    ),
    unless: word('blind (drunk|panic|spot|date|eye|fury|rage|faith|corner|alley|side|luck)|robbed blind|turn(ed|ing|s)? a blind'),
  },
  {
    id: 'partially-sighted',
    need: 'Partially sighted',
    categories: null,
    pattern: word('partially sighted|sight impaired|visually impaired|visual impairment|sight loss|low vision|losing (my|his|her|their) (sight|eyesight)|macular degeneration|glaucoma'),
  },
  // "It fell on deaf ears" is a figure of speech about being ignored.
  {
    id: 'hearing',
    need: 'Hearing impairment (including Deaf)',
    categories: null,
    pattern: word('deaf|hard of hearing|hearing (impair\\w*|loss|aids?)|sign language|bsl'),
    unless: word('deaf ears?|turn(ed|ing|s)? a deaf'),
  },
  // "I can't speak English well" is the language need below, and "I can't
  // speak to anyone on the phone" is about not wanting to call, not a speech
  // impairment.
  {
    id: 'speech',
    need: 'Speech impairment',
    categories: null,
    pattern: word('speech (impairment|difficult(y|ies)|problems?)|(can\'?t|cannot|unable to) speak|non[- ]?verbal|stammer'),
    unless: word('(can\'?t|cannot|unable to) speak (to|with|on|over|english)|speak (much |good |very good |any |fluent |proper )?english'),
  },
  {
    id: 'english',
    need: 'Unable to communicate in English',
    categories: null,
    fullText: true,
    pattern: word(
      '(can\'?t|cannot|unable to|don\'?t|do not|doesn\'?t|does not) speak (much |good |very good |any |fluent |proper )?english|english (is not|isn\'?t) (my|his|her|their|our) first language|(poor|limited|little|basic|broken) english|(need|needs) an? (interpreter|translator)'
    ),
  },
  {
    id: 'dementia',
    need: 'Dementia(s)/Cognitive impairment',
    categories: null,
    pattern: word('dementia|alzheimer\'?s?|memory (loss|problems)|cognitive (impairment|decline)'),
  },
  {
    id: 'developmental',
    need: 'Developmental condition',
    categories: null,
    pattern: word('autis(m|tic)|adhd|down\'?s syndrome|dyspraxia|learning disabilit(y|ies)|learning difficult(y|ies)|cerebral palsy'),
  },
  // Mental health. Plain "depressed" or "anxious" is left out on purpose:
  // "I'm depressed about this bill" is how people talk about a bad week.
  {
    id: 'mental-health',
    need: 'Mental health',
    categories: ['medical', 'disability'],
    pattern: word(
      'mental health|mental illness|(severe |clinical |chronic )?depression|bipolar|schizophreni\\w*|psychosis|ptsd|post[- ]traumatic|personality disorder|eating disorder|ocd|panic attacks|anxiety disorder|(suffer\\w* (from|with)|diagnosed with|treated for|living with|have|has|got) (severe |bad |chronic )?anxiety'
    ),
  },
  // Only words about the customer's age or pension. "Pension Credit" is a
  // benefit for people over State Pension age, so it counts too.
  {
    id: 'pensionable-age',
    need: 'Pensionable age',
    categories: null,
    fullText: true,
    pattern: word(
      'pensioners?|(state |old age )?pension|pension credit|retired|elderly|(i\'?m|i am|aged?|he\'?s|she\'?s) (6[6-9]|[7-9][0-9]|1[01][0-9])( years old)?'
    ),
    unless: word('pension (scheme|fund|pot|provider|contribution)s?|retired (the|my|our) (meter|account|card)'),
  },
  // Children aged 5 or under. The wording follows Northern Gas Networks
  // ("Families with young children five or under"); Energy Assets Networks
  // says "under the age of 5". An age phrase counts only next to a person:
  // "my 2 year old" or "a 2-year-old son", but not "my 2-year-old fix". "Baby
  // steps" and "the baby of the family" are figures of speech.
  {
    id: 'young-children',
    need: 'Families with young children (5 or under)',
    categories: null,
    fullText: true,
    pattern: word(
      `babies|baby|newborn|toddlers?|infants?|young (child|children|kids|family)|under[- ]?(5|five)s?|(my|our|his|her|their|a|an) ${CHILD_AGE}(?![- ](${NOT_A_CHILD})\\b)|${CHILD_AGE}[- ](${CHILD_WORD})`
    ),
    unless: word(`baby (steps|of the)|baby boomers?|(cry|big|sugar) baby|${CHILD_ELSEWHERE}`),
  },
  {
    id: 'post-hospital',
    need: 'Temporary – Post hospital recovery',
    categories: ['medical'],
    pattern: word(
      '(just |recently )?(out of|left|discharged from|home from|back from|came out of|come out of) (the )?hospital|recovering from (an? |my |his |her |the )?(operation|surgery|treatment|stroke|heart attack|chemo\\w*)|(after|since) (my |his |her |the )?(operation|surgery)'
    ),
  },
  // A recent bereavement or job loss. The need is for a *recent*
  // bereavement, so this entry skips bereavement signals with low confidence
  // (the phrase rules give low to a pet's death and to some passing
  // mentions) and is cancelled by a death "years ago". Only bereavement
  // quotes count for a death and only financial quotes count for a job loss.
  // "I'm dying to know" or "my phone died" are not a death, and "my late
  // payment" is not a loss. Both entries share one need, so a ticket shows it
  // once.
  {
    id: 'life-changes',
    need: LIFE_CHANGES,
    categories: ['bereavement'],
    skipLow: true,
    fullText: true,
    pattern: word(
      'died|passed away|passed on|passed|bereave(d|ment)|funeral|death certificate|probate|executor|deceased|(my|our) late (husband|wife|partner|mum|mother|dad|father|son|daughter|brother|sister|parents?|nan|gran|grandad|grandma)|lost (my|our)|losing (my|our)|no longer with us|widow(ed|er)?'
    ),
    unless: word(
      '(phone|mobile|battery|laptop|tablet|car|tv|computer|router|boiler|meter|charger)( has| had| just)? died|dying to|passed (my|his|her|the|a) (test|exam|driving)|lost (my|our) (card|phone|keys?|wallet|password|letter|bill)|years ago|decades? ago|a long time ago|years back'
    ),
  },
  {
    id: 'life-changes',
    need: LIFE_CHANGES,
    categories: ['financial'],
    fullText: true,
    pattern: word('lost (my|our|his|her) (job|jobs|work)|made redundant|redundancy|laid off'),
  },
];

// The most suggestions a ticket can carry. A long ticket should not turn into
// a list the agent cannot read.
export const MAX_PSR = 6;

// A quote with apostrophe look-alikes made straight, so "I’m" matches "i'm".
const APOSTROPHES = /[‘’‚‛′ʼ`´]/g;
const normalise = (text) => text.replace(APOSTROPHES, "'");

// Every quote of one signal, description quotes first, each with a flag
// saying whether it came from the ticket summary or from a later customer
// comment (issue #27; `commentEvidence` is [{ commentId, text }]).
const quotesOf = (signal) => [
  ...(Array.isArray(signal.evidence) ? signal.evidence : []).map((text) => ({ text, summary: false })),
  ...(Array.isArray(signal.subjectEvidence) ? signal.subjectEvidence : []).map((text) => ({ text, summary: true })),
  ...(Array.isArray(signal.commentEvidence) ? signal.commentEvidence : [])
    .filter((e) => e && typeof e === 'object')
    .map((e) => ({ text: e.text, summary: false, comment: true })),
];

// Stored quotes are capped at this length, like the evidence quotes the
// phrase rules and the AI check store.
export const MAX_WHY = 140;
const capWhy = (text) => (text.length <= MAX_WHY ? text : `${text.slice(0, MAX_WHY - 1).trimEnd()}…`);

// Does this quote suggest this need? Returns the pattern's match (so the
// caller knows where in the quote it is), or null.
const matchOf = (need, quote) => {
  const text = normalise(quote);
  const match = need.pattern.exec(text);
  if (!match) return null;
  return need.unless && need.unless.test(text) ? null : match;
};

// The sentences of a text, each with its whitespace (line breaks, runs of
// spaces) collapsed to one space. A sentence ends at ".", "!", "?" or "…"
// followed by a space, or at a line break. Used for the full-text scan
// (issue #28), so a suggestion quotes one sentence, never the whole ticket.
export const sentencesOf = (text) =>
  (typeof text === 'string' ? text : '')
    .split(/\n+|(?<=[.!?…])\s+/)
    .map((sentence) => sentence.replace(/\s+/g, ' ').trim())
    .filter(Boolean);

// The quote for a sentence that matched in the full text, at most MAX_WHY
// characters. A long sentence is cut at the end; when the matching words
// are beyond the cut, the quote starts a little before them instead (with a
// leading "…"), so the agent always sees why the need was suggested.
const ROOM_BEFORE = 40;
export const quoteSentence = (sentence, match) => {
  if (sentence.length <= MAX_WHY) return sentence;
  if (!match || match.index + match[0].length <= MAX_WHY - 1) return capWhy(sentence);
  const start = Math.max(0, match.index - ROOM_BEFORE);
  return capWhy(`…${sentence.slice(start).trimStart()}`);
};

// May this full-text entry be looked for, given the ticket's signals? An
// entry tied to categories needs a signal in one of them (see `fullText`).
const fullTextAllowed = (need, signals) =>
  need.fullText === true &&
  (!need.categories ||
    signals.some((s) => need.categories.includes(s.category) && !(need.skipLow && s.confidence === 'low')));

// The need descriptions in PSR_NEEDS order, each once (two entries can share
// one need, see LIFE_CHANGES).
const NEED_ORDER = [...new Set(PSR_NEEDS.map((n) => n.need))];

/**
 * Suggest PSR needs from detected signals and, for the needs marked
 * `fullText`, from the full ticket text (issue #28).
 *
 * @param {Array} signals  Signals as stored on the issue (rules, LLM or both).
 * @param {object} [options]
 * @param {Array} [options.texts]  Full text to scan, as
 *   [{ text, summary?, comment? }]: the description, the summary
 *   (`summary: true`) and checked customer comments (`comment: true`). Only
 *   scanned when there is at least one signal, and only for `fullText`
 *   needs. Only the matching sentence is kept.
 * @param {Array} [options.earlier]  Suggestions stored before, kept when
 *   nothing new suggests that need. A caller passes them when it cannot see
 *   all of the text again: the comment trigger only has the new comment, and
 *   the issue trigger never has the comments. Ignored without signals.
 * @returns {Array} [{ id, need, why, summary?, comment? }] in the order of
 *   PSR_NEEDS, at most MAX_PSR, one per need. `why` is the quote that
 *   suggested it: a signal's evidence quote first, then a sentence from the
 *   text (at most MAX_WHY characters), then an earlier suggestion.
 *   `summary: true` marks a quote from the ticket summary, shown as
 *   Summary: "...". `comment: true` marks a quote from a later customer
 *   comment. No `code` is set (see the top of this file).
 *
 * Signals without evidence (such as a blocked AI check on its own) add
 * nothing from evidence, and unknown input gives an empty list.
 */
export const suggestPsr = (signals, { texts = [], earlier = [] } = {}) => {
  const list = (Array.isArray(signals) ? signals : []).filter(
    (s) => s && typeof s === 'object' && typeof s.category === 'string'
  );
  // No signal: no suggestion at all, whatever the text says.
  if (list.length === 0) return [];
  // Each text split into sentences once.
  const sentences = (Array.isArray(texts) ? texts : [])
    .filter((t) => t && typeof t === 'object' && typeof t.text === 'string')
    .flatMap((t) => sentencesOf(t.text).map((sentence) => ({ ...t, text: sentence })));
  const before = cleanPsr(earlier) || [];

  const suggestions = [];
  for (const description of NEED_ORDER) {
    if (suggestions.length >= MAX_PSR) break;
    const entries = PSR_NEEDS.filter((n) => n.need === description);
    let found = null;

    // 1. A signal's evidence quote (stored quotes are already short).
    for (const need of entries) {
      for (const signal of list) {
        if (need.categories && !need.categories.includes(signal.category)) continue;
        if (need.skipLow && signal.confidence === 'low') continue;
        const quote = quotesOf(signal).find((q) => typeof q.text === 'string' && q.text && matchOf(need, q.text));
        if (quote) {
          found = { ...quote, id: need.id };
          break;
        }
      }
      if (found) break;
    }

    // 2. A sentence of the full text, for the needs marked `fullText`.
    for (const need of entries) {
      if (found || !fullTextAllowed(need, list)) continue;
      for (const sentence of sentences) {
        const match = matchOf(need, sentence.text);
        if (match) {
          found = { ...sentence, id: need.id, text: quoteSentence(sentence.text, match) };
          break;
        }
      }
    }

    // 3. An earlier suggestion for the same need.
    if (!found) {
      const old = before.find((p) => p.need === description);
      if (old) found = { ...old, id: old.id || entries[0].id, text: old.why };
    }

    if (found) {
      suggestions.push({
        id: found.id,
        need: description,
        why: found.text,
        ...(found.summary ? { summary: true } : {}),
        ...(found.comment ? { comment: true } : {}),
      });
    }
  }
  return suggestions;
};

// The need descriptions this module can suggest. A stored suggestion with any
// other `need` is dropped (see cleanPsr).
const KNOWN_NEEDS = new Set(PSR_NEEDS.map((n) => n.need));

/**
 * Keep only well-formed suggestions from a stored property. Older properties
 * (before issue #25) have no `psr` at all; this returns null for them, so the
 * caller can work the suggestions out from the stored signals instead.
 *
 * Issue properties can be edited through the REST API by anyone with edit
 * rights on the ticket, so a stored entry is kept only when its `need` is one
 * of the descriptions in PSR_NEEDS (a made-up need such as "Call 0900 123 now"
 * is dropped), and `why` is cut to MAX_WHY characters.
 */
export const cleanPsr = (psr) => {
  if (!Array.isArray(psr)) return null;
  return psr
    .filter((p) => p && typeof p === 'object' && typeof p.need === 'string' && KNOWN_NEEDS.has(p.need) && typeof p.why === 'string')
    .slice(0, MAX_PSR)
    .map((p) => ({
      ...(typeof p.id === 'string' && p.id ? { id: p.id } : {}),
      need: p.need,
      ...(typeof p.code === 'string' && p.code ? { code: p.code } : {}),
      why: capWhy(p.why),
      ...(p.summary === true ? { summary: true } : {}),
      ...(p.comment === true ? { comment: true } : {}),
    }));
};

// Shown in the panel under the PSR suggestions, and repeated in the summary.
export const PSR_CONSENT_TEXT =
  'Registering someone on the Priority Services Register needs their consent. Ask the customer first, and only add the needs they agree to.';

// Shown above the list of suggestions in the panel.
export const PSR_INTRO_TEXT =
  'Based on what the customer wrote, these Priority Services Register needs may be worth talking about with them:';

// One line of text for the CRM summary: line breaks and runs of spaces become
// one space, so a quote can never start a new (fake) line in the summary.
const oneLine = (text) => String(text).replace(/\s+/g, ' ').trim();
// A quote for inside the summary's double quotes: its own double quotes
// (straight or curly) become single quotes, so "He said "hi"" reads as
// "He said 'hi'".
const innerQuote = (text) => oneLine(text).replace(/["\u201C\u201D\u201E\u201F]/g, "'");

/**
 * Plain text the agent can paste into their CRM. Supportive and not
 * diagnostic: it says what the customer wrote and what to check with them.
 * Returns '' when there are no suggestions. Each suggestion is one line,
 * whatever the stored text holds (see oneLine and innerQuote).
 */
export const psrSummaryText = (psr) => {
  const list = Array.isArray(psr) ? psr : [];
  if (list.length === 0) return '';
  return [
    'Possible Priority Services Register needs (suggested by CareSignal from the ticket, to check with the customer):',
    ...list.map(
      (p) =>
        `- ${oneLine(p.need)}${p.code ? ` (${oneLine(p.code)})` : ''}: customer wrote ${p.summary ? 'in the summary ' : p.comment ? 'in a later comment ' : ''}"${innerQuote(p.why)}"`
    ),
    'Consent: confirm with the customer before registering. Only register the needs they agree to.',
  ].join('\n');
};
