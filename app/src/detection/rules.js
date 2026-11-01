// Phrase rules that spot vulnerability signals in ticket text.
//
// Rules are deliberately simple and explainable: every signal records the
// sentence that triggered it, so an agent (or a regulator) can see exactly why
// a ticket was flagged. The rules never decide anything about a customer; they
// only highlight text for a trained person to review.
//
// Evidence always comes from the strongest rule(s) that matched a category, so
// a "high" signal is never justified only by a weaker sentence.
//
// Crisis flag: rules that spot a risk to life (suicidal thoughts or self-harm)
// carry `crisis: true`. When any of them matches, that category's signal gets
// `crisis: true` too, and the sentence that matched is always kept in that
// signal's evidence. The flag is only ever switched on, never off, so a weaker
// match in the same category (for example "I've been ill") cannot hide it.
// Every signal has a boolean `crisis`. Use `hasCrisis(signals)` to check a whole
// ticket; guidance should show crisis support first whenever it is true.

// The six categories CareSignal looks for, with the label agents see.
export const CATEGORIES = {
  abuse: 'Abuse or coercion',
  medical: 'Serious illness or medical dependency',
  bereavement: 'Bereavement',
  financial: 'Financial hardship',
  scams: 'Confusion or scams',
  disability: 'Disability',
};

// Confidence levels, lowest first. A ticket is escalated (priority raised,
// routed, internal note added) only for medium or high confidence. Low
// confidence signals still show in the panel so agents can confirm or dismiss.
export const CONFIDENCE_LEVELS = ['low', 'medium', 'high'];

// Close relatives, singular or plural ("my son", "both our parents").
const FAMILY =
  '((husband|wife|partner|mum|mom|mam|mother|dad|father|son|daughter|brother|sister|grandmother|grandfather|nan|nana|gran|grandad|grandpa|grandma|grandparent|parent|child|baby|boyfriend|girlfriend|fiance|fiancee|stepdad|stepmum|stepson|stepdaughter|aunt|auntie|uncle|twin|grandson|granddaughter)s?|wives|babies|children|kids?)';

// Relatives people often name without "my" ("Mum passed in August").
const PARENT_NAME = '(mum|mom|mam|dad|nan|nana|gran|grandad|grandma|grandpa)';

// "Passed" only as a death: "passed away", "passed on", or "passed" followed by
// a time word, a new clause or the end of the clause. "My son passed his
// driving test" does not match.
const PASSED =
  "passed( (away|on)\\b|(?=\\s*([.,;!?]|$|\\b(in|last|on|at|over|recently|earlier|suddenly|peacefully|yesterday|this|before|just|after|and|but|so|which|leaving|i|i've|i'm|we|we've)\\b)))";

// Words after "my partner" or "my child" that mean a thing, not a person
// ("lost our partner discount", "lost my child benefit letter").
const NOT_A_PERSON =
  '(benefit|discount|account|number|code|card|letter|agency|portal|id|login|phone|allowance|tax|credit|seat|lock|ticket|pass|support|maintenance|trust|isa|savings|monitor|reward|rate|deal|plan|scheme|bonus|offer|reference)s?';

// One pattern that matches any of the given phrases, as whole words.
const anyOf = (phrases) => new RegExp(`\\b(${phrases.join('|')})`, 'i');

// After "go on", "carry on" or "keep going": only the end of a clause or words
// like "like this", "anymore" or "without" count, so "can't go on the
// website", "on Tuesday" or "no point carrying on with this complaint" do not
// match. "Go on and on" is a figure of speech.
const CLAUSE_END = '(?!\\s+and on\\b)(?=\\s*([.,;!?]|$|\\b(like|any|anymore|living|without|much|for much|i|and|but|so)\\b))';

// "End it all with this supplier" or "end it all and switch" is about a
// contract, not a life.
const NOT_A_CONTRACT_END =
  '(?!\\s+(with (this|that|the|you|your|them)|for (the|my|our|this|that|your)|and (switch|move|go|cancel|leave|take|close|change|get))\\b)';

// "Hurting myself lifting the meter cover" or "cut myself shaving" is an
// accident.
const NOT_AN_ACCIDENT =
  '(?!\\s+(on|at|in|lifting|carrying|moving|trying|getting|when|while|falling|tripping|reaching|shaving|cooking|opening|climbing|playing)\\b)';

// Risk to life: suicidal thoughts and self-harm. Every rule here gives a high
// medical signal with `crisis: true`. They are written from common UK
// phrasings in public guidance (for example the Samaritans media guidelines
// and NHS pages), not from any ticket. Hyperbole such as "I'll kill myself
// lol" is still flagged: a trained person reading a joke costs far less than
// missing a real disclosure. Everyday phrases that share words with these
// ("end it all with this supplier", "this bill is killing me", "I'm killing
// myself working two jobs") are kept out by the patterns.
const CRISIS_RULES = [
  // Direct statements.
  anyOf([
    'suicid(e|al)',
    'kill myself',
    'killing myself(?!\\s+(trying|working|to (pay|keep|get|make|afford))\\b)',
    'hang(ing)? myself',
    `(end|ending|ended) (my (own )?life|it all${NOT_A_CONTRACT_END})`,
    '(take|taking|took|taken) my (own )?life',
    'want(ed|ing)? to die',
    "wish(ed)? i( was| were|'d be| had been) dead",
    "wish i( had|'d) never been born",
    'dark thoughts',
    '(take|taking|taken|took) an overdose',
    "i('?ve| have)? overdosed",
    '(saving|stockpiling|hoarding) (up )?(my )?(pills|tablets)',
    'throw(ing)? myself (off|under|in front of)',
    'jump(ing)? (off|in front of) (a|the) (bridge|train|building|cliff)',
  ]),
  // Not wanting to live, and passive thoughts of death ("better off without
  // me", "no point any more", "hope I don't wake up"). "Don't want to live
  // without heating", "be here all day", "go on a payment plan" and "wake up
  // to another bill" do not match.
  anyOf([
    `(don'?t|do not|didn'?t|did not|no longer|never) want(ed)? to (be alive|exist|live(?! (in|at|on|near|off|next|there|here|somewhere|with(out)? (heating|heat|power|electricity|gas|water|hot water|internet|broadband|wi-?fi|a phone))\\b)|wake up(?! to\\b)|(be here|go on|carry on|keep going)${CLAUSE_END})`,
    "wish i (didn'?t|did not) exist",
    "(hope|wish|pray)( that)? i (don'?t|won'?t|wouldn'?t|didn'?t|never) wake up",
    '(go to sleep|fall asleep|sleep) and (never|not) wake up',
    `(no|don'?t see the|don'?t see any|can'?t see the|can'?t see any|what'?s the|what is the) point (((in|of) )?(living|being alive|(me )?being here|life)|any ?more|((in|of) )?(going|carrying) on${CLAUSE_END})`,
    'nothing (left )?to live for',
    `no reason to (live|(go|carry) on${CLAUSE_END})`,
    "better off (dead|without me|with me gone|if i (was|were|wasn'?t|weren'?t|was not|were not) (here|around|gone|dead))",
    `(can'?t|cannot|can not|couldn'?t) (go|carry|keep) on${CLAUSE_END}`,
    `(can'?t|cannot|can not) keep going${CLAUSE_END}`,
  ]),
  // Self-harm. "Hurt myself" alone is usually an accident, so it counts only
  // with words that point to self-harm. "Cutting myself off" from people, or
  // "some slack", is not self-harm.
  anyOf([
    'self[- ]?(harm(s|ed|ing)?|injur(y|ing|ed))',
    '(harm|harms|harming|harmed) myself',
    `hurting myself${NOT_AN_ACCIDENT}`,
    `(want(ed|ing)? to|going to|urges? to|tempted to|thought about|thinking about|thoughts of|scared i'?ll|afraid i'?ll|might|i'?ll) (hurt|hurting|cut|cutting|burn|burning) myself${NOT_AN_ACCIDENT}`,
    `(hurt|cut|burnt|burned) myself (again${NOT_AN_ACCIDENT}|on purpose|deliberately)`,
    `cutting myself(?! (off|out|short|some|a)\\b)${NOT_AN_ACCIDENT}`,
    '(started|start|been) cutting again',
  ]),
].map((pattern) => ({ category: 'medical', confidence: 'high', crisis: true, pattern }));

// "I won't be around much longer" or "can't see a way out". Moving house, a
// holiday and contracts use the same words, so those cancel it nearby.
CRISIS_RULES.push({
  category: 'medical',
  confidence: 'high',
  crisis: true,
  pattern: anyOf([
    "(won'?t|will not|wouldn'?t|would not|might not|may not|not going to) be (around|here)( for)? (much|very|a lot) (longer|long)",
    "(won'?t|will not|wouldn'?t|would not|not going to) be (around|here) (any ?more|for long|to see (it|that|them|christmas|the new year|another|next|my))",
    "(can'?t|cannot|can not|don'?t|do not|couldn'?t) see (a|any) way out",
    'see no way out',
    "(there'?s|there is|i have|i'?ve got) (just )?no way out",
  ]),
  unless: /\b(mov(e|ed|ing)|house|flat|address|tenan(t|cy)|landlord|sold|selling|holiday|away|abroad|engineer|appointment|visit|contract|deal|tariff|agreement|minimum term|lease)\b/i,
});

// Each rule: the category it signals, the confidence it gives on its own, the
// pattern to match, and an optional `unless` pattern that cancels the match.
// `unless` is checked only against the text close to the match (UNLESS_WINDOW
// characters either side), not the whole sentence, so one harmless phrase in a
// long, unpunctuated email sentence cannot cancel a real disclosure elsewhere
// in it. `crisis: true` marks a risk to life (see the top of the file).
const RULES = [
  // Bereavement. "Funeral plan" is an insurance product, not a loss.
  { category: 'bereavement', confidence: 'high', pattern: /\b(passed away|bereave(d|ment)|funeral(?! (plan|cover|insurance|policy))|death certificate|probate|executor of|deceased)\b/i },
  {
    category: 'bereavement',
    confidence: 'high',
    pattern: new RegExp(`\\b((my|our) (late )?${FAMILY}|${PARENT_NAME})( has| had)?( sadly| suddenly| recently)? (died|${PASSED})`, 'i'),
  },
  // "lost my son" or "lost both our parents", but not "lost my son's phone" or
  // "lost my child benefit letter".
  {
    category: 'bereavement',
    confidence: 'high',
    pattern: new RegExp(`\\b(lost|losing) (my |our )?(\\w+ ){0,2}${FAMILY}\\b(?!'s|\\s+${NOT_A_PERSON}\\b)`, 'i'),
  },
  { category: 'bereavement', confidence: 'high', pattern: new RegExp(`\\bmy late ${FAMILY}\\b`, 'i') },
  { category: 'bereavement', confidence: 'medium', pattern: new RegExp(`\\bsince (my |our )?${FAMILY} (went|died|left us|${PASSED})`, 'i') },
  // Without a named relative the subject could be anyone, so medium only.
  { category: 'bereavement', confidence: 'medium', pattern: new RegExp(`\\b(he|she) (sadly |suddenly |recently )?(died|${PASSED})`, 'i') },
  { category: 'bereavement', confidence: 'medium', pattern: /\b(no longer with us|isn'?t with us any ?more|executor\b)/i },
  {
    category: 'bereavement',
    confidence: 'low',
    pattern: /\b(died|death)\b/i,
    unless: /\b(phone|mobile|battery|laptop|tablet|car|tv|computer|router|modem|hub|boiler|engine|screen|display|meter|charger)( has| had| just)? (died|death)\b/i,
  },

  // Serious illness or medical dependency
  { category: 'medical', confidence: 'high', pattern: /\b(dialysis|(on|home) oxygen|oxygen (machine|concentrator|supply)|ventilator|life support|feeding pump|suction (machine|pump)|medical equipment|stairlift|stair lift|hoist)\b/i },
  // "Terminal" alone is usually a card terminal. Charity names mention cancer
  // without anyone being ill.
  {
    category: 'medical',
    confidence: 'high',
    pattern: /\b(chemo(therapy)?|radiotherapy|cancer|terminally ill|terminal (illness|diagnosis|condition)|palliative|hospice)\b/i,
    unless: /\b(cancer research|stand up to cancer|macmillan|race for life|cancer (charity|charities|appeal|fundrais\w*))\b/i,
  },
  // Risk to life: suicidal thoughts and self-harm (see CRISIS_RULES below).
  ...CRISIS_RULES,
  // "A stroke of luck" and "brush stroke" are not strokes.
  {
    category: 'medical',
    confidence: 'medium',
    pattern: /\b(in hospital|hospitali[sz]ed|heart attack|(?<!\b(brush|key|back|breast|pen|master|heat)\s?)stroke(?! of\b)|seriously ill|major surgery|intensive care|mental health|severe depression|(can'?t|not|struggling to) cop(e|ing)|crisis team)\b/i,
    unless: /\b(nearly|almost) (had|gave me) a heart attack\b/i,
  },
  // Conditions that make a power or phone outage dangerous (Priority Services
  // Register needs), serious long-term conditions, caring full time, and
  // depending on equipment at home.
  {
    category: 'medical',
    confidence: 'medium',
    pattern: /\b(insulin|nebuli[sz]er|epilep(sy|tic)|seizures?|kidney failure|copd|parkinson'?s|motor neurone|mnd|multiple sclerosis|mastectomy|full[- ]time carer|(been|was|were|got|recently|just|newly) diagnosed with|(relies|rely|relying|depends|dependent|reliant) on (a|an|his|her|my|the|their|our) (\w+ ){0,2}(machine|pump|monitor|concentrator|equipment))\b/i,
  },
  { category: 'medical', confidence: 'low', pattern: /\b(ill|unwell|sick|surgery|operation|depress(ed|ion)|anxiety)\b/i },

  // Financial hardship. "Redundancy" alone is common network jargon.
  { category: 'financial', confidence: 'high', pattern: /\b(lost my job|made redundant|redundancy (pay|notice|letter|package)|food ?bank|bankrupt(cy)?|debt relief|individual voluntary arrangement|can'?t afford (to eat|food|rent|heating)|no money (left|for))\b/i },
  // An IVA (insolvency deal) only when written as one: "21% IVA" on a supplier
  // invoice is Spanish or Italian VAT. Case-sensitive on purpose (no /i).
  { category: 'financial', confidence: 'high', pattern: /\b([Aa]n|[Mm]y|[Oo]ur|[Oo]n an|[Ii]n an) IVA\b/ },
  // "Can't pay by card" is a website problem, and "can't pay until the purchase
  // order is approved" is a business process, not hardship.
  {
    category: 'financial',
    confidence: 'medium',
    pattern: /\b(can'?t|cannot|unable to|struggling to) (afford|pay)\b/i,
    unless: /\b(can'?t|cannot|unable to) pay (by|via|with|using|through|online|on (the|your))\b|\b(until|till) ((the|our|my) )?(finance|accounts|purchase|po|budget|manager|director|board|boss|invoice)\b|\bpurchase order|\bPO\b/i,
  },
  { category: 'financial', confidence: 'medium', pattern: /\b(behind on|fallen behind|in arrears|arrears|universal credit|on benefits|debt collectors?|bailiffs?|struggling financially|out of work|unemployed|payday loans?|emergency credit|self[- ]disconnect\w*)\b/i },
  // Everyday ways of saying the money has run out.
  {
    category: 'financial',
    confidence: 'medium',
    pattern: /\b((hard|tough|difficult|rough) time (\w+ ){0,2}(with money|financially)|(money|financial) (worries|problems|troubles|difficult\w*|hardship)|skint|make ends meet|(don'?t|do not|doesn'?t|does not) have (the|any|enough) money(?! for (the |a |an |that |this )?(upgrade|premium|extra|new|add-?ons?|bundle|package))|drowning in (debt|bills)|ration(ing)? (the |our |my )?(heating|food|electric\w*|gas|meals)|£?\d+ short (every|each|a) (week|month)|(hours|wages|pay) (were|was|have been|has been|got) cut)\b/i,
  },
  // Trading off essentials, or borrowing to cover a bill.
  { category: 'financial', confidence: 'medium', pattern: /\b(choos(e|ing)|pick(ing)?) between (\w+ ){0,6}(eat|eating|food|feed\w*|heat\w*|meals?)\b|\b(heat or eat|skip(ping)? meals|borrow(ed|ing)? (money )?(from|off) \w+( \w+)? to (pay|cover))\b/i },
  { category: 'financial', confidence: 'low', pattern: /\b(debt|tight (on|for) money|money is tight|payment plan)\b/i },

  // Disability
  { category: 'disability', confidence: 'high', pattern: new RegExp(`\\b(i am|i'?m|my ${FAMILY} is) (also |completely |totally |profoundly |severely )?(disabled|blind|deaf|partially sighted|registered blind|a wheelchair user)\\b`, 'i') },
  // Accounts, cards and features get "disabled" too, and people disable
  // direct debits and settings themselves ("I've disabled the direct debit").
  {
    category: 'disability',
    confidence: 'medium',
    pattern: /\b(disabilit(y|ies)|disabled|wheelchair|hard of hearing|hearing impair\w*|visually impaired|sight loss|learning disabilit\w*|autis(m|tic)|dyslexi\w*|braille|large print|sign language|bsl|my carer|registered carer)\b/i,
    unless: /\b(account|card|app|login|banking|access|feature|setting|option|button|payments?|service|sim|line|notifications?|direct debit|2fa|two[- ]factor|auto-?renew\w*|cookies|javascript|alerts?)( has| have| had)?( been| was| were| is| are| got)?( temporarily| permanently)? disabled\b|\b(i|we)('ve| have| had)? disabled\b|\bdisabled (the|my|our|it|this|that|your|auto)\b/i,
  },

  // Abuse or coercion
  { category: 'abuse', confidence: 'high', pattern: /\b(domestic (abuse|violence)|financial abuse|coercive|controlling (partner|husband|wife|boyfriend|girlfriend|ex)|refuge|restraining order|non[- ]molestation)\b/i },
  { category: 'abuse', confidence: 'high', pattern: /\b(afraid|scared|frightened|terrified) of (him|her|my (husband|wife|partner|boyfriend|girlfriend|ex)|what (he|she)('ll| will| might| would) do)\b/i },
  // Violence, threats or control by a person close to the customer. "Your
  // agent was abusive" is a complaint about staff, so it is cancelled when a
  // member of staff is the one described as abusive.
  {
    category: 'abuse',
    confidence: 'medium',
    pattern: /\b(abusive|(he|she|my (husband|wife|partner|boyfriend|girlfriend|ex)) (threatens|threatened|hits|hit|hurts|hurt|beats|beat|pushes|pushed) me|(partner|husband|wife|boyfriend|girlfriend|ex|he|she) (is|was|'s|has been|gets|got|can be) (very |really |so |quite )?(controlling|violent|abusive)|won'?t let me (have|see|access) (any |the )?(money|account|bank))\b/i,
    // Staff word, then "abusive" with no other person ("my", "he", "husband"...)
    // named in between: "your agent was rude and frankly abusive".
    unless: /\b(your|the|an?|one of your) (engineer|agent|staff|staff member|adviser|advisor|call handler|rep|representative|driver|employee|manager|operator|technician)s?\b((?!\b(my|he|she|husband|wife|partner|boyfriend|girlfriend|ex)\b).){0,40}\babusive\b/i,
  },
  // Money taken or controlled by someone else.
  { category: 'abuse', confidence: 'medium', pattern: /\b((controls|takes|keeps) (all )?(of )?(my|the) (money|wages|benefits|bank card|card)|makes? me (hand over|give (him|her|them)|sign)|no access to (my|the|our) (own )?(money|wages|finances|income|benefits))\b/i },
  // Coercive control: post, phone or bank access being policed by someone else.
  {
    category: 'abuse',
    confidence: 'medium',
    pattern: /\b(not allowed (to have )?my own|(he|she|my (husband|wife|partner|boyfriend|girlfriend|ex)) (opens|reads|checks|monitors|goes through|tracks) (all |every )?(of )?my (post|letters|phone|messages|statements|bank|emails?|texts|location|spending))\b/i,
  },
  // Debt run up in the customer's name, threats to keep quiet, or a need to
  // keep a new address hidden.
  {
    category: 'abuse',
    confidence: 'medium',
    pattern: /\b((he|she|my (husband|wife|partner|boyfriend|girlfriend|ex)) (has )?(took|taken|takes|opened|put|ran up|run up) (out )?(\w+ ){0,2}(loans?|debts?|credit( cards?)?|contracts?|finance|accounts?) in my name|(says|said|told me|threatened)( that)? i('?ll| will| would) (regret|pay for|be sorry)|(keep|kept|keeping) my (new )?address (off|private|hidden|secret))/i,
  },

  // Confusion or scams. Bare "scam", "fraud" or "I'm confused" usually means a
  // customer reporting something they spotted, so those stay low. Money or
  // details handed to a caller, or a confused relative, count higher.
  { category: 'scams', confidence: 'high', pattern: /\b(scammed|fraudster|been defrauded|victim of (a )?(scam|fraud)|safe account|(buy|bought|pay|paid) (with |in )?(\w+ ){0,2}gift cards?)\b/i },
  { category: 'scams', confidence: 'high', pattern: /\b(dementia|alzheimer'?s|memory (problems|loss))\b/i },
  // Authorised push payment fraud (money moved to an account a caller gave),
  // or card and bank details handed to a stranger.
  {
    category: 'scams',
    confidence: 'high',
    pattern: /\b((moved|transferred|sent|paid) (over )?(£?[\d,.]+k?|money|everything|(all )?(of )?(my|her|his|our) (savings|money))\b.{0,40}\b(account|details|number) (he|she|they|the caller|the man|the woman) (gave|sent|told)|(gave|given|told|read out|handed over) (her|his|my|their) (card|bank|pin|account|security|login)\w*( number| details| code)? to (someone|somebody|a man|a woman|a stranger|a caller|the caller|them|him))/i,
  },
  // A link in a text or email, followed by details being typed in: likely phishing.
  {
    category: 'scams',
    confidence: 'medium',
    pattern: /\bclicked (on )?(the|a|an) (\w+ )?link\b.{0,60}\b(typed|entered|put|filled|gave)( in| out)? (all )?(my|her|his) (card|bank|pin|account|security|login|personal)/i,
  },
  // A website asking for a password is normal; a caller asking is not.
  {
    category: 'scams',
    confidence: 'medium',
    pattern: /\b(asked (me )?for my (pin|password|card details|security code))\b/i,
    unless: /\b(app|website|site|page|login|form|screen|system|portal)( (just|now|then|also|keeps|kept|has|had))? (asked|asks|asking)\b|\basked (me )?for my \w+( \w+)? (on|in|at|via|through) (the|your|its|a) (app|website|site|page|login|form|screen|system|portal)\b/i,
  },
  // Someone posing as a company on the phone, or a relative who is confused
  // or forgetful. The customer being confused by a tariff does not count.
  {
    category: 'scams',
    confidence: 'medium',
    pattern: new RegExp(
      `\\b(someone|somebody|a man|a woman|a lady) (has been |kept )?(called|calling|rang|ringing|phoned|phoning|texted) (me |her |him )?(saying|claiming|pretending)|\\b(she|he|${PARENT_NAME}|my (\\w+ )?${FAMILY}) (is|was|gets|got|has been|keeps|seems|becomes|became|is getting) (very |really |increasingly |so |easily |a bit |more )?(confused|forgetful|forgetting)\\b`,
      'i'
    ),
  },
  { category: 'scams', confidence: 'low', pattern: /\b(scam|fraud|suspicious (call|text|email)|i don'?t understand|i'?m (very |really |so )?confused|clicked (on )?(the|a) link|keeps? forgetting)\b/i },
];

// For rules with an `unless`, keep a global copy of the pattern so every match
// in a sentence can be tried in turn: the first match may be cancelled while a
// later one is genuine ("Cancer Research UK keeps writing... my husband has cancer").
for (const rule of RULES) {
  if (rule.unless) rule.allMatches = new RegExp(rule.pattern.source, `${rule.pattern.flags}g`);
}

// How many characters either side of a match an `unless` pattern can see.
const UNLESS_WINDOW = 40;

// Return the first match of a rule in a sentence that its `unless` pattern does
// not cancel, or null if there is none.
const findMatch = (rule, sentence) => {
  if (!rule.unless) return rule.pattern.exec(sentence);
  for (const match of sentence.matchAll(rule.allMatches)) {
    const nearby = sentence.slice(Math.max(0, match.index - UNLESS_WINDOW), match.index + match[0].length + UNLESS_WINDOW);
    if (!rule.unless.test(nearby)) return match;
  }
  return null;
};

// Split text into sentences so evidence stays short and readable.
const splitSentences = (text) =>
  text
    .split(/(?<=[.!?])\s+|\n+/)
    .map((s) => s.trim())
    .filter(Boolean);

// Keep evidence short: we store only the phrase around the match, never the
// whole ticket (health and abuse details are special-category personal data).
const MAX_EVIDENCE = 140;
const MAX_SNIPPETS = 2;
const trimEvidence = (sentence, match) => {
  if (sentence.length <= MAX_EVIDENCE) return sentence;
  // Leave room for the two ellipsis characters so the total stays within the limit.
  const room = MAX_EVIDENCE - 2;
  const start = Math.max(0, Math.min(match.index - 50, sentence.length - room));
  const end = Math.min(sentence.length, start + room);
  return `${start > 0 ? '…' : ''}${sentence.slice(start, end).trim()}${end < sentence.length ? '…' : ''}`;
};

const rank = (confidence) => CONFIDENCE_LEVELS.indexOf(confidence);

// Apostrophe look-alikes from phones, word processors and OCR, mapped to a
// straight apostrophe because the rules are written with straight ones:
// ‘ ’ ‚ ‛ ′ ʼ ` ´
const APOSTROPHES = /[‘’‚‛′ʼ`´]/g;

/**
 * Detect vulnerability signals in a piece of text.
 *
 * Returns one entry per category found, sorted most confident first:
 *   [{ category, label, confidence, crisis, evidence: ['short phrase', ...] }]
 * `evidence` holds up to two sentences from the strongest rule(s) that matched
 * the category. `crisis` is true when a risk-to-life rule matched, and then the
 * crisis sentence is always one of the evidence snippets.
 */
export const detectSignals = (text) => {
  const found = {};
  // The first crisis sentence seen per category, so it can be kept in evidence.
  const crisisSnippets = {};

  if (typeof text !== 'string') return [];

  const normalised = text.replace(APOSTROPHES, "'");

  for (const sentence of splitSentences(normalised)) {
    for (const rule of RULES) {
      const match = findMatch(rule, sentence);
      if (!match) continue;

      const entry = (found[rule.category] ||= {
        category: rule.category,
        label: CATEGORIES[rule.category],
        confidence: rule.confidence,
        crisis: false,
        evidence: [],
      });
      const snippet = trimEvidence(sentence, match);

      // Crisis is OR'd in: once on, a later match never switches it off.
      if (rule.crisis) {
        entry.crisis = true;
        crisisSnippets[rule.category] ||= snippet;
      }

      // Evidence follows the confidence. A stronger rule replaces the weaker
      // snippets, an equally strong one adds to them (up to two distinct
      // snippets), and a weaker one is ignored.
      if (rank(rule.confidence) > rank(entry.confidence)) {
        entry.confidence = rule.confidence;
        entry.evidence = [snippet];
      } else if (rank(rule.confidence) === rank(entry.confidence)) {
        if (entry.evidence.length < MAX_SNIPPETS && !entry.evidence.includes(snippet)) entry.evidence.push(snippet);
      }
    }
  }

  // Make sure the crisis sentence is never crowded out of the evidence.
  for (const [category, snippet] of Object.entries(crisisSnippets)) {
    const entry = found[category];
    if (!entry.evidence.includes(snippet)) entry.evidence = [snippet, ...entry.evidence].slice(0, MAX_SNIPPETS);
  }

  const categoryOrder = Object.keys(CATEGORIES);
  return Object.values(found).sort(
    (a, b) => rank(b.confidence) - rank(a.confidence) || categoryOrder.indexOf(a.category) - categoryOrder.indexOf(b.category)
  );
};

// A ticket is escalated when any signal is medium or high confidence.
export const shouldEscalate = (signals) => signals.some((s) => rank(s.confidence) >= rank('medium'));

// True when any signal carries the crisis flag (a possible risk to life).
// Guidance should put crisis support first for these tickets.
export const hasCrisis = (signals) => Array.isArray(signals) && signals.some((s) => s && s.crisis === true);
