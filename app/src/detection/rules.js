// Phrase rules that spot vulnerability signals in ticket text.
//
// Rules are deliberately simple and explainable: every signal records the
// sentence that triggered it, so an agent (or a regulator) can see exactly why
// a ticket was flagged. The rules never decide anything about a customer; they
// only highlight text for a trained person to review.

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

const FAMILY = '(husband|wife|partner|mum|mom|mam|mother|dad|father|son|daughter|brother|sister|grandmother|grandfather|nan|gran|grandad|grandpa|grandma|child|baby|fiance|fiancee|stepdad|stepmum|aunt|auntie|uncle)';

// Each rule: the category it signals, the confidence it gives on its own, the
// pattern to match, and an optional `unless` pattern that cancels the match
// when it appears in the same sentence (to avoid obvious false alarms).
const RULES = [
  // Bereavement. "Funeral plan" is an insurance product, not a loss.
  { category: 'bereavement', confidence: 'high', pattern: /\b(passed away|bereave(d|ment)|funeral(?! (plan|cover|insurance|policy))|death certificate|probate|executor of|deceased)\b/i },
  { category: 'bereavement', confidence: 'high', pattern: new RegExp(`\\b(my|our) (late )?${FAMILY}( has| had)?( sadly| suddenly| recently)? (died|passed)\\b`, 'i') },
  // "lost my son" but not "lost my son's phone".
  { category: 'bereavement', confidence: 'high', pattern: new RegExp(`\\b(lost|losing) (my |our )?${FAMILY}\\b(?!'s)`, 'i') },
  { category: 'bereavement', confidence: 'high', pattern: new RegExp(`\\bmy late ${FAMILY}\\b`, 'i') },
  { category: 'bereavement', confidence: 'medium', pattern: new RegExp(`\\bsince (my )?${FAMILY} (went|passed|left us)\\b`, 'i') },
  // Without a named relative the subject could be anyone, so medium only.
  { category: 'bereavement', confidence: 'medium', pattern: /\b(he|she) (sadly |suddenly |recently )?(died|passed (away|in|last|recently|earlier))\b/i },
  { category: 'bereavement', confidence: 'medium', pattern: /\b(no longer with us|isn'?t with us any ?more|executor\b)/i },
  {
    category: 'bereavement',
    confidence: 'low',
    pattern: /\b(died|death)\b/i,
    unless: /\b(phone|mobile|battery|laptop|tablet|car|tv|computer|router|modem|hub|boiler|engine|screen|display|meter|charger)( has| had| just)? (died|death)\b/i,
  },

  // Serious illness or medical dependency
  { category: 'medical', confidence: 'high', pattern: /\b(dialysis|(on|home) oxygen|oxygen (machine|concentrator|supply)|ventilator|life support|feeding pump|medical equipment|stairlift|stair lift|hoist)\b/i },
  // "Terminal" alone is usually a card terminal.
  { category: 'medical', confidence: 'high', pattern: /\b(chemo(therapy)?|radiotherapy|cancer|terminally ill|terminal (illness|diagnosis|condition)|palliative|hospice)\b/i },
  { category: 'medical', confidence: 'high', pattern: /\b(suicid(e|al)|kill myself|end my life|self[- ]harm|don'?t want to (live|be here)|(no|don'?t see the) point (in )?(living|going on|any ?more)|better off without me)\b/i },
  {
    category: 'medical',
    confidence: 'medium',
    pattern: /\b(in hospital|hospitali[sz]ed|heart attack|stroke|seriously ill|major surgery|intensive care|mental health|severe depression|(can'?t|not|struggling to) cop(e|ing)|crisis team)\b/i,
    unless: /\b(nearly|almost) (had|gave me) a heart attack\b/i,
  },
  // Conditions that make a power or phone outage dangerous (Priority Services Register needs).
  { category: 'medical', confidence: 'medium', pattern: /\b(insulin|nebuli[sz]er|epilep(sy|tic)|seizures?|kidney failure|copd)\b/i },
  { category: 'medical', confidence: 'low', pattern: /\b(ill|unwell|sick|surgery|operation|depress(ed|ion)|anxiety)\b/i },

  // Financial hardship. "Redundancy" alone is common network jargon.
  { category: 'financial', confidence: 'high', pattern: /\b(lost my job|made redundant|redundancy (pay|notice|letter|package)|food ?bank|bankrupt(cy)?|debt relief|iva|can'?t afford (to eat|food|rent|heating)|no money (left|for))\b/i },
  // "Can't pay by card" is a website problem, not hardship.
  {
    category: 'financial',
    confidence: 'medium',
    pattern: /\b(can'?t|cannot|unable to|struggling to) (afford|pay)\b/i,
    unless: /\b(can'?t|cannot|unable to) pay (by|via|with|using|through|online|on (the|your))\b/i,
  },
  { category: 'financial', confidence: 'medium', pattern: /\b(behind on|fallen behind|in arrears|arrears|universal credit|on benefits|debt collectors?|bailiffs?|struggling financially|out of work|unemployed|payday loans?|emergency credit|self[- ]disconnect\w*)\b/i },
  // Trading off essentials, or borrowing to cover a bill.
  { category: 'financial', confidence: 'medium', pattern: /\b(choos(e|ing)|pick(ing)?) between (\w+ ){0,6}(eat|eating|food|feed\w*|heat\w*|meals?)\b|\b(heat or eat|skip(ping)? meals|borrow(ed|ing)? (money )?(from|off) \w+( \w+)? to (pay|cover))\b/i },
  { category: 'financial', confidence: 'low', pattern: /\b(debt|tight (on|for) money|money is tight|payment plan)\b/i },

  // Disability
  { category: 'disability', confidence: 'high', pattern: new RegExp(`\\b(i am|i'?m|my ${FAMILY} is) (also |completely |totally |profoundly |severely )?(disabled|blind|deaf|partially sighted|registered blind|a wheelchair user)\\b`, 'i') },
  // Accounts, cards and features get "disabled" too.
  {
    category: 'disability',
    confidence: 'medium',
    pattern: /\b(disabilit(y|ies)|disabled|wheelchair|hard of hearing|hearing impair\w*|visually impaired|sight loss|learning disabilit\w*|autis(m|tic)|dyslexi\w*|braille|large print|sign language|bsl|my carer|registered carer)\b/i,
    unless: /\b(account|card|app|login|banking|access|feature|setting|option|button|payments?|service|sim|line|notifications?)( has| have| had)?( been| was| were| is| are| got)( temporarily| permanently)? disabled\b/i,
  },

  // Abuse or coercion
  { category: 'abuse', confidence: 'high', pattern: /\b(domestic (abuse|violence)|financial abuse|coercive|controlling (partner|husband|wife|ex)|refuge|restraining order|non[- ]molestation)\b/i },
  { category: 'abuse', confidence: 'high', pattern: /\b(afraid|scared|frightened|terrified) of (him|her|my (husband|wife|partner|ex)|what (he|she)('ll| will| might| would) do)\b/i },
  // "Your agent was abusive" is a complaint about staff.
  {
    category: 'abuse',
    confidence: 'medium',
    pattern: /\b(abusive|(he|she) (threatens|threatened|hits|hit) me|won'?t let me (have|see|access) (any |the )?(money|account|bank))\b/i,
    unless: /\b(your|the) (engineer|agent|staff|adviser|advisor|call handler|rep|representative|driver|employee)\b/i,
  },
  { category: 'abuse', confidence: 'medium', pattern: /\b(controls|takes) (all )?(my|the) money\b/i },
  // Coercive control: post, phone or bank access being policed by someone else.
  { category: 'abuse', confidence: 'medium', pattern: /\b(not allowed (to have )?my own|(he|she) (opens|reads|checks) (all )?my (post|letters|phone|messages|statements|bank))\b/i },

  // Confusion or scams. Bare "scam" or "fraud" usually means a customer
  // reporting something they spotted, so only a sign they were caught counts.
  { category: 'scams', confidence: 'high', pattern: /\b(scammed|fraudster|been defrauded|victim of (a )?(scam|fraud)|safe account|(buy|bought|pay|paid) (with |in )?(\w+ ){0,2}gift cards?)\b/i },
  { category: 'scams', confidence: 'high', pattern: /\b(dementia|alzheimer'?s|memory (problems|loss))\b/i },
  {
    category: 'scams',
    confidence: 'medium',
    pattern: /\b(asked (me )?for my (pin|password|card details|security code))\b/i,
    unless: /\b(app|website|site|page|login|form|screen|system)\b/i,
  },
  { category: 'scams', confidence: 'medium', pattern: /\b(someone (has been )?(called|calling|rang|ringing|phoned|phoning|texted) (me |her |him )?(saying|claiming|pretending)|clicked (on )?(the|a) link|very confused|keeps? forgetting)\b/i },
  { category: 'scams', confidence: 'low', pattern: /\b(scam|fraud|suspicious (call|text|email)|i don'?t understand|i'?m confused)\b/i },
];

// Split text into sentences so evidence stays short and readable.
const splitSentences = (text) =>
  text
    .split(/(?<=[.!?])\s+|\n+/)
    .map((s) => s.trim())
    .filter(Boolean);

// Keep evidence short: we store only the phrase around the match, never the
// whole ticket (health and abuse details are special-category personal data).
const MAX_EVIDENCE = 140;
const trimEvidence = (sentence, match) => {
  if (sentence.length <= MAX_EVIDENCE) return sentence;
  // Leave room for the two ellipsis characters so the total stays within the limit.
  const room = MAX_EVIDENCE - 2;
  const start = Math.max(0, Math.min(match.index - 50, sentence.length - room));
  const end = Math.min(sentence.length, start + room);
  return `${start > 0 ? '…' : ''}${sentence.slice(start, end).trim()}${end < sentence.length ? '…' : ''}`;
};

const rank = (confidence) => CONFIDENCE_LEVELS.indexOf(confidence);

/**
 * Detect vulnerability signals in a piece of text.
 *
 * Returns one entry per category found, sorted most confident first:
 *   [{ category, label, confidence, evidence: ['short phrase', ...] }]
 */
export const detectSignals = (text) => {
  const found = {};

  if (typeof text !== 'string') return [];

  // Emails often use curly apostrophes; the rules are written with straight ones.
  const normalised = text.replace(/[\u2018\u2019\u02BC]/g, "'");

  for (const sentence of splitSentences(normalised)) {
    for (const rule of RULES) {
      const match = rule.pattern.exec(sentence);
      if (!match) continue;
      if (rule.unless && rule.unless.test(sentence)) continue;

      const entry = (found[rule.category] ||= {
        category: rule.category,
        label: CATEGORIES[rule.category],
        confidence: rule.confidence,
        evidence: [],
      });
      if (rank(rule.confidence) > rank(entry.confidence)) entry.confidence = rule.confidence;

      // Keep at most two distinct snippets per category.
      const snippet = trimEvidence(sentence, match);
      if (entry.evidence.length < 2 && !entry.evidence.includes(snippet)) entry.evidence.push(snippet);
    }
  }

  const categoryOrder = Object.keys(CATEGORIES);
  return Object.values(found).sort(
    (a, b) => rank(b.confidence) - rank(a.confidence) || categoryOrder.indexOf(a.category) - categoryOrder.indexOf(b.category)
  );
};

// A ticket is escalated when any signal is medium or high confidence.
export const shouldEscalate = (signals) => signals.some((s) => rank(s.confidence) >= rank('medium'));
