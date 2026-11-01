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

const FAMILY = '(husband|wife|partner|mum|mom|mother|dad|father|son|daughter|brother|sister|grandmother|grandfather|nan|gran|grandad|grandpa|grandma|child|baby|fiance|fiancee)';

// Each rule: the category it signals, the confidence it gives on its own, the
// pattern to match, and an optional `unless` pattern that cancels the match
// when it appears in the same sentence (to avoid obvious false alarms).
const RULES = [
  // Bereavement
  { category: 'bereavement', confidence: 'high', pattern: /\b(passed away|bereave(d|ment)|funeral|death certificate|probate|executor of|deceased)\b/i },
  { category: 'bereavement', confidence: 'high', pattern: new RegExp(`\\b(my|our) (late )?${FAMILY}( has| had)? (died|passed)\\b`, 'i') },
  { category: 'bereavement', confidence: 'high', pattern: new RegExp(`\\b(lost|losing) (my|our) ${FAMILY}\\b`, 'i') },
  { category: 'bereavement', confidence: 'high', pattern: new RegExp(`\\bmy late ${FAMILY}\\b`, 'i') },
  { category: 'bereavement', confidence: 'medium', pattern: new RegExp(`\\bsince (my )?${FAMILY} (went|passed|left us)\\b`, 'i') },
  {
    category: 'bereavement',
    confidence: 'low',
    pattern: /\b(died|death)\b/i,
    unless: /\b(phone|battery|laptop|car|tv|computer|router|boiler|engine|screen|charger)( has| had| just)? (died|death)\b/i,
  },

  // Serious illness or medical dependency
  { category: 'medical', confidence: 'high', pattern: /\b(dialysis|oxygen (machine|concentrator|supply)|ventilator|life support|feeding pump|medical equipment|stairlift|stair lift|hoist)\b/i },
  { category: 'medical', confidence: 'high', pattern: /\b(chemo(therapy)?|radiotherapy|cancer|terminal(ly ill)?|palliative|hospice)\b/i },
  { category: 'medical', confidence: 'high', pattern: /\b(suicid(e|al)|kill myself|end my life|self[- ]harm|don'?t want to (live|be here))\b/i },
  { category: 'medical', confidence: 'medium', pattern: /\b(in hospital|hospitali[sz]ed|heart attack|stroke|seriously ill|major surgery|intensive care|mental health|severe depression|can'?t cope)\b/i },
  { category: 'medical', confidence: 'low', pattern: /\b(ill|unwell|sick|surgery|operation|depress(ed|ion)|anxiety)\b/i },

  // Financial hardship
  { category: 'financial', confidence: 'high', pattern: /\b(lost my job|made redundant|redundancy|food ?bank|bankrupt(cy)?|debt relief|iva|can'?t afford (to eat|food|rent|heating)|no money (left|for))\b/i },
  { category: 'financial', confidence: 'medium', pattern: /\b(can'?t|cannot|unable to|struggling to) (afford|pay)\b/i },
  { category: 'financial', confidence: 'medium', pattern: /\b(behind on|fallen behind|in arrears|arrears|universal credit|on benefits|debt collectors?|bailiffs?|struggling financially|out of work|unemployed)\b/i },
  { category: 'financial', confidence: 'low', pattern: /\b(debt|tight (on|for) money|money is tight|payment plan)\b/i },

  // Disability
  { category: 'disability', confidence: 'high', pattern: /\b(i am|i'?m|my \w+ is) (disabled|blind|deaf|partially sighted|registered blind|a wheelchair user)\b/i },
  { category: 'disability', confidence: 'medium', pattern: /\b(disabilit(y|ies)|disabled|wheelchair|hard of hearing|hearing impair\w*|visually impaired|sight loss|learning disabilit\w*|autis(m|tic)|dyslexi\w*|braille|large print|sign language|bsl|my carer|registered carer)\b/i },

  // Abuse or coercion
  { category: 'abuse', confidence: 'high', pattern: /\b(domestic (abuse|violence)|financial abuse|coercive|controlling (partner|husband|wife|ex)|refuge|restraining order|non[- ]molestation)\b/i },
  { category: 'abuse', confidence: 'high', pattern: /\b(afraid|scared|frightened|terrified) of (him|her|my (husband|wife|partner|ex))\b/i },
  { category: 'abuse', confidence: 'medium', pattern: /\b(abusive|(he|she) (threatens|threatened|hits|hit) me|won'?t let me (have|see|access) (any |the )?(money|account|bank))\b/i },
  { category: 'abuse', confidence: 'medium', pattern: /\b(controls|takes) (all )?(my|the) money\b/i },

  // Confusion or scams
  { category: 'scams', confidence: 'high', pattern: /\b(scam(med)?|fraudster|been defrauded|gift cards?|asked (me )?for my (pin|password|card details|security code))\b/i },
  { category: 'scams', confidence: 'high', pattern: /\b(dementia|alzheimer'?s|memory (problems|loss))\b/i },
  { category: 'scams', confidence: 'medium', pattern: /\b(someone (called|rang|phoned|texted) (me )?(saying|claiming|pretending)|fraud|suspicious (call|text|email)|i don'?t understand|very confused|i'?m confused|keep forgetting)\b/i },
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
  const start = Math.max(0, match.index - 50);
  const end = Math.min(sentence.length, start + MAX_EVIDENCE);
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

  for (const sentence of splitSentences(text || '')) {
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
