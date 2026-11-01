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

// One pattern that matches any of the given phrases, as whole words. The
// closing `\b` stops a phrase matching the start of a longer word ("want to
// die" must not match "want to diet").
const anyOf = (phrases) => new RegExp(`\\b(${phrases.join('|')})\\b`, 'i');

// "Myself", also typed as two words ("my self").
const MYSELF = 'my ?self';

// "Want to", in the ways people type it: "wanted to", "wanting to", "wanna".
const WANT_TO = '(want(ed|ing|s)? to|wanna|wana)';

// The end of a clause: a full stop, comma or other mark, or the end of the
// sentence.
const AT_CLAUSE_END = '(?=\\s*([.,;:!?)]|$))';

// The end of a clause, or a word that starts a new one ("I just want to end
// it I have been a customer for years", "end it and I mean it"). Long emails
// often run on without full stops.
const NEXT_CLAUSE = "(?=\\s*([.,;:!?)]|$)|\\s+(i|i'?m|im|i'?ve|ive|and|but|so|because|cos|honestly|please|any ?more)\\b)";

// After "go on", "carry on", "keep going" or "be here": the end of a clause,
// or words that point to life rather than a task ("like this", "anymore",
// "another day", "since he died", "with this pain"). "Can't go on the
// website", "go on a payment plan", "carry on paying" or "no point carrying
// on with this complaint" do not match. "Go on and on" is a figure of speech.
// "With this" or "with it" count only at the end of a clause or before a word
// such as "debt" or "pain", so "carry on with this complaint" stays out.
const CLAUSE_END =
  '(?!\\s+and on\\b)(?=\\s*([.,;:!?)]|$|\\b(like|any|anymore|any ?longer|longer|living|existing|without|much|for much|i|and|but|so|another|now|today|tonight|tomorrow|after|since|because|cos|coz|if|knowing|feeling|alone|on my own|by myself|honestly|anyway|either|forever)\\b|with (life|my life|the pain|this pain|my pain|the debt|this debt|my debt|all (of )?(this|it)|everything|(this|it)(?=\\s*([.,;:!?)]|$)|\\s+(i|and|but|so|any ?more)\\b)|(this|the|my|all this) (debt|debts|pain|grief|loss|life|stress|loneliness|depression))\\b))';

// "End it all with this supplier" or "end it all (now) and switch" is about a
// contract, not a life.
const NOT_A_CONTRACT_END =
  '(?!( now| today| right now)?\\s+(with (this|that|the|you|your|them)|for (the|my|our|this|that|your)|and (switch|move|go|cancel|leave|take|close|change|get))\\b)';

// Words after "my life" that make it a money product ("end my life
// insurance", "taking my life savings").
const NOT_A_PRODUCT = '(?! (insurance|savings|cover|policy|policies|assurance|plan|membership)\\b)';

// "Hurting myself lifting the meter cover" or "cut myself shaving" is an
// accident.
const ACCIDENT_WORDS = '(on|at|in|lifting|carrying|moving|trying|getting|when|while|falling|tripping|reaching|shaving|cooking|opening|climbing|playing)';
const NOT_AN_ACCIDENT = `(?!\\s+${ACCIDENT_WORDS}\\b)`;

// Risk to life: suicidal thoughts and self-harm. Every rule here gives a high
// medical signal with `crisis: true`. They are written from common UK
// phrasings in public guidance (for example the Samaritans media guidelines
// and NHS pages), not from any ticket. Spelling slips that are common when
// typing fast on a phone ("wanna", "my self", "sucidal", "better of") are
// allowed for. Hyperbole such as "I'll kill myself lol" is still flagged: a
// trained person reading a joke costs far less than missing a real
// disclosure. Everyday phrases that share words with these ("end it all with
// this supplier", "this bill is killing me", "I'm killing myself working two
// jobs", "end my life insurance") are kept out by the patterns.
const CRISIS_RULES = [
  // Direct statements.
  anyOf([
    // Suicide, suicidal, and common misspellings ("sucidal", "suicidle",
    // "suiside"). An "i" is required next to the "c" or "s", so "sussed" and
    // "SSID" (Wi-Fi) do not match.
    'su(i[cs]+[ie]?|[cs]+i)d(e|es|al|ally|le|el)?',
    `kill(ed)? ${MYSELF}`,
    `killing ${MYSELF}(?!\\s+(trying|working|to (pay|keep|get|make|afford))\\b)`,
    `hang(ing|ed)? ${MYSELF}`,
    `(end|ending|ended) (my (own )?life${NOT_A_PRODUCT}|it all${NOT_A_CONTRACT_END}|everything${NOT_A_CONTRACT_END})`,
    // "I just want to end it", "I'm going to end it tonight", "end things".
    `(end|ending|ended) (it|things)${NOT_A_CONTRACT_END}(${NEXT_CLAUSE}|\\s+(tonight|now|today|soon|for good|forever|once and for all|this (week|weekend|time))\\b)`,
    `(take|taking|took|taken) my (own )?life${NOT_A_PRODUCT}`,
    `${WANT_TO} die`,
    "wish(ed)? i( was| were|'d be| had been) dead",
    "(rather|sooner) be dead",
    "(hope|wish|pray)( that)? i('d| would| could| will| might| can)? die",
    "wish i( had|'d) never been born",
    'dark thoughts',
    '(think|thinks|thinking|thought|thoughts) (about|of) (dying|death|not being (here|alive|around)|not existing|ending (it|my life))',
    // Overdose, and pills or tablets taken or saved up.
    '(take|taking|taken|took) an overdose',
    "i('?ve| have)? overdosed",
    '(try|tried|trying|attempt|attempted|attempting|going|planning|plan|want(ed|ing)?|wanna) to overdose',
    '(took|take|taken|taking|swallowed|swallow|swallowing) too many (\\w+ )?(pills|tablets|painkillers|paracetamol)',
    '(saving|saved|stockpiling|stockpiled|hoarding|collecting|storing) (up )?(all )?(my |of my )?(\\w+ )?(pills|tablets|painkillers)',
    '(pills|tablets|painkillers) (saved|stockpiled|hidden|stored) up',
    `throw(ing)? ${MYSELF} (off|under|in front of)`,
    'jump(ing)? (off|in front of) (a|the) (bridge|train|building|cliff)',
  ]),
  // Not wanting to live, and passive thoughts of death ("better off without
  // me", "no point any more", "hope I don't wake up", "life isn't worth
  // living"). "Don't want to live without heating", "be here all day", "go on
  // a payment plan" and "wake up to another bill" do not match. "Me no want
  // live" and "not wanting to live" cover simple non-native wording.
  anyOf([
    `(don'?t|do not|didn'?t|did not|no longer|never|not|no|nor) (want(ed|ing|s)?( to)?|wanna|wana) (be alive|exist|live(?! (in|at|on|near|off|next|there|here|somewhere|with(out)? (heating|heat|power|electricity|gas|water|hot water|internet|broadband|wi-?fi|a phone|damp|mould|mold))\\b)|wake up(?! to\\b)|(be here|go on|carry on|keep going)${CLAUSE_END})`,
    "wish i (didn'?t|did not) exist",
    "(hope|wish|pray)( that)? i (don'?t|won'?t|wouldn'?t|didn'?t|never) wake up",
    '(go to sleep|fall asleep|sleep) and (never|not) wake up',
    'sleep (forever|for ever)',
    'disappear (forever|for ever|for good)',
    `(no|don'?t see the|don'?t see any|can'?t see the|can'?t see any|what'?s the|what is the) point (((in|of|to) )?(my )?(living|being alive|(me )?being here|life|existing|anything( any ?more)?)|any ?more|((in|of) )?(going|carrying) on${CLAUSE_END})`,
    `(don'?t|do not|can'?t|cannot) see (the|any) point${NEXT_CLAUSE}`,
    'nothing (left )?to live for',
    `no (more )?(reason|will|desire|wish|want|point) to (live|be alive|(go|carry) on${CLAUSE_END})`,
    // "Life is not worth living". "Battery life isn't worth it" is a product.
    "(?<!(battery|shelf|product|contract|tariff|bulb|warranty) )(my )?life('s| is)? (not|isn'?t|no longer|ain'?t|never) worth (living|it)",
    "(not|isn'?t|no longer) worth living",
    '(tired|sick) of (living(?! (in|at|on|near|next|off)\\b)|being alive|life|existing)',
    'had enough of (life|living|being alive)',
    "better of+ (dead|without me|with me gone|if i (was|were|wasn'?t|weren'?t|was not|were not) (here|around|gone|dead))",
    `(can'?t|cannot|can not|couldn'?t|could not) (go|carry|keep) on${CLAUSE_END}`,
    `(can'?t|cannot|can not|couldn'?t) keep going${CLAUSE_END}`,
    '(want|wish|need) (it all|everything) to (stop|end|be over)',
  ]),
  // Self-harm. "Hurt myself" alone is usually an accident, so it counts only
  // with words that point to self-harm (up to four words later: "I hurt
  // myself last night on purpose"). "Cutting myself off" from people, or
  // "some slack", is not self-harm.
  anyOf([
    'self[- ]?(harm(s|ed|ing)?|injur(y|ies|ing|ed))',
    `(harm|harms|harming|harmed) ${MYSELF}`,
    `hurting ${MYSELF}${NOT_AN_ACCIDENT}`,
    `(${WANT_TO}|going to|gonna|urges? to|tempted to|thought about|thinking about|thoughts of|feel like|scared i'?ll|afraid i'?ll|might|i'?ll) (hurt|hurting|cut|cutting|burn|burning) ${MYSELF}${NOT_AN_ACCIDENT}`,
    `(hurt|hurts|cut|cuts|burn|burns|burnt|burned) ${MYSELF}( (?!${ACCIDENT_WORDS}\\b)\\w+){0,4} (again${NOT_AN_ACCIDENT}|on purpose|deliberately|to cope|last night|every (night|day|week)|when i'?m (upset|sad|low|down|stressed))`,
    `cutting ${MYSELF}(?! (off|out|short|some|a)\\b)${NOT_AN_ACCIDENT}`,
    `(burn|burns|burning|burnt|burned) ${MYSELF} with (a |my )?(cigarettes?|fags?|lighters?|matches|an iron|a hot)`,
    `(cutting|burning|slitting|slashing|slit|slashed) (my|her|his) (own )?(arms?|wrists?|legs?|thighs?|skin)${NOT_AN_ACCIDENT}`,
    'cut (my|her|his) wrists',
    '(started|start|been|keep|kept) cutting again',
  ]),
].map((pattern) => ({ category: 'medical', confidence: 'high', crisis: true, pattern }));

// "I won't be around much longer", "I won't be around." or "can't see a way
// out". These words are also used about moving house, holidays and engineer
// visits, so a few clear phrases nearby cancel the match ("as a customer",
// "on holiday", "moving house", "at this address"). Single words such as
// "contract", "tariff" or "house" never cancel it: a person in crisis often
// mentions their account in the same breath ("I won't be around much longer,
// so cancel my contract").
CRISIS_RULES.push({
  category: 'medical',
  confidence: 'high',
  crisis: true,
  pattern: anyOf([
    "(won'?t|will not|wouldn'?t|would not|might not|may not|not going to) be (around|here)( for)? (much|very|a lot) (longer|long)",
    "(won'?t|will not|wouldn'?t|would not|not going to) be (around|here) (any ?more|for long|to see (it|that|them|christmas|the new year|another|next|my))",
    // A bare "I won't be around" or "won't be here" at the end of a clause.
    `(won'?t|will not|not going to) be (around|here)( (much )?longer)?( any ?more)?( anyway)?${AT_CLAUSE_END}`,
    "won'?t (have to|need to) (deal with|put up with|worry about|hear from) me (much |for )?(longer|long|any ?more)",
    // "I won't be a burden to anyone". Needs "I": "that won't be a problem
    // for you" is ordinary customer-service wording.
    "i (won'?t|will not) be a (problem|burden) (to|for) (anyone|anybody|you|them|everyone|my family)",
    "(i'?ll|i will) be gone (soon|for good|forever|for ever)",
  ]),
  unless:
    /\b(as a customer|(on|for) (a |my |our )?holiday|on (a )?(trip|business)|(moving|move|moved) (house|home|out|abroad|away|in|to|from)|(i'?m|we'?re|i am|we are) (moving|relocating|emigrating)|(sold|selling) (the|my|our) (house|flat|home|property)|(at|to|from|in) (this|the|that|my new|our new|my current|our current) (address|property|flat|house)|at the property|change of (tenancy|tenant|address)|new (tenant|tenants|owner|owners|address)|(on|this|next) (monday|tuesday|wednesday|thursday|friday|saturday|sunday|weekend)|when (the|your) engineer (visits|calls|is due|arrives)|for (the|your) (engineer|appointment|visit|delivery|installation)|(at|for) work|out of (the country|town)|leave (it|a card|the parcel|a note)|(until|till) (next|the|after|monday|tuesday|wednesday|thursday|friday|saturday|sunday|\d))\b/i,
});

// "Can't see a way out" or "there's no way out". "No way out of this
// contract" or "of the exit fee" is about the deal itself, so it does not
// count, but a contract mentioned elsewhere ("I can't see a way out, the debt
// on this contract is crushing me") still does.
CRISIS_RULES.push({
  category: 'medical',
  confidence: 'high',
  crisis: true,
  pattern: anyOf([
    `((can'?t|cannot|can not|don'?t|do not|couldn'?t) see (a|any) way out|see no way out|(there'?s|there is|i have|i'?ve got) (just )?no way out)(?! of (this|the|my|your|our|that|a) (\\w+ )?(contract|deal|tariff|agreement|minimum term|lease|fee|charge|penalty|tie-?in|term|plan|bundle|account|app|menu|website|site|building|car park)s?\\b)`,
  ]),
});

// "I can't do this anymore", "I can't take it any more" or "my last message,
// goodbye" is often anger at a bill, but it is also how many people first say
// they are not coping at all.
// A wrong flag costs a trained person a few seconds; a missed one could cost
// a life. So it sets the crisis flag, at medium confidence so it still
// escalates but is shown as less certain than a direct statement.
CRISIS_RULES.push({
  category: 'medical',
  confidence: 'medium',
  crisis: true,
  pattern: anyOf([
    "(can'?t|cannot|can not) (do|take|handle|cope with) (this|it)( life)? (any ?more|any longer)",
    // A goodbye note: "this is my last message, goodbye".
    'my last (message|email|letter|note)( to (you|anyone|everyone))?[,.!]* *(goodbye|bye)',
  ]),
});

// Each rule: the category it signals, the confidence it gives on its own, the
// pattern to match, and an optional `unless` pattern that cancels the match.
// `unless` is checked only against the text close to the match (UNLESS_WINDOW
// characters either side), not the whole sentence, so one harmless phrase in a
// long, unpunctuated email sentence cannot cancel a real disclosure elsewhere
// in it. `crisis: true` marks a risk to life (see the top of the file).
// `past` marks wording for an EVENT that can be over and done with (a death,
// a heart attack, a job loss, a scam): when the ticket says it was long ago
// (or, outside bereavement, resolved), the match counts as low (see
// pastMention). `past: true` means every match of the rule is event wording.
// A regex means only some of it is: the sentence up to the end of the match
// must end with that regex ("passed away" is an event, "probate" or "in
// arrears" is a state that can still be going on). States (arrears, benefits,
// unemployment, hospice, palliative care, mental health, being in hospital),
// long-term conditions, equipment at home, disability, abuse and crisis rules
// never have `past`.
// `adjustable` marks a rule whose match may describe a need that only calls
// for an adjustment (issue #39): a disability, or a long-term condition or
// piece of equipment at home. Such a match can count as a "support" need,
// but only under the strict conditions in supportMarker below. Every other
// rule (crisis, abuse, scams, money, bereavement, acute illness, not coping)
// is always "priority".
const RULES = [
  // Bereavement. "Funeral plan" is an insurance product, not a loss.
  { past: /\b(passed away|funeral)$/i, category: 'bereavement', confidence: 'high', pattern: /\b(passed away|bereave(d|ment)|funeral(?! (plan|cover|insurance|policy))|death certificate|probate|executor of|deceased)\b/i },
  {
    past: true,
    category: 'bereavement',
    confidence: 'high',
    pattern: new RegExp(`\\b((my|our) (late )?${FAMILY}|${PARENT_NAME})( has| had)?( sadly| suddenly| recently)? (died|${PASSED})`, 'i'),
  },
  // "lost my son" or "lost both our parents", but not "lost my son's phone" or
  // "lost my child benefit letter".
  {
    past: true,
    category: 'bereavement',
    confidence: 'high',
    pattern: new RegExp(`\\b(lost|losing) (my |our )?(\\w+ ){0,2}${FAMILY}\\b(?!'s|\\s+${NOT_A_PERSON}\\b)`, 'i'),
  },
  { past: true, category: 'bereavement', confidence: 'high', pattern: new RegExp(`\\bmy late ${FAMILY}\\b`, 'i') },
  { category: 'bereavement', confidence: 'medium', pattern: new RegExp(`\\bsince (my |our )?${FAMILY} (went|died|left us|${PASSED})`, 'i') },
  // Without a named relative the subject could be anyone, so medium only.
  { past: true, category: 'bereavement', confidence: 'medium', pattern: new RegExp(`\\b(he|she) (sadly |suddenly |recently )?(died|${PASSED})`, 'i') },
  { category: 'bereavement', confidence: 'medium', pattern: /\b(no longer with us|isn'?t with us any ?more|executor\b)/i },
  {
    category: 'bereavement',
    confidence: 'low',
    pattern: /\b(died|death)\b/i,
    unless: /\b(phone|mobile|battery|laptop|tablet|car|tv|computer|router|modem|hub|boiler|engine|screen|display|meter|charger)( has| had| just)? (died|death)\b/i,
  },

  // Serious illness or medical dependency
  { adjustable: true, category: 'medical', confidence: 'high', pattern: /\b(dialysis|(on|home) oxygen|oxygen (machine|concentrator|supply)|ventilator|life support|feeding pump|suction (machine|pump)|medical equipment|stairlift|stair lift|hoist)\b/i },
  // "Terminal" alone is usually a card terminal. Charity names mention cancer
  // without anyone being ill.
  {
    past: /\b(chemo(therapy)?|radiotherapy|cancer)$/i,
    category: 'medical',
    confidence: 'high',
    pattern: /\b(chemo(therapy)?|radiotherapy|cancer|terminally ill|terminal (illness|diagnosis|condition)|palliative|hospice)\b/i,
    unless: /\b(cancer research|stand up to cancer|macmillan|race for life|cancer (charity|charities|appeal|fundrais\w*))\b/i,
  },
  // Risk to life: suicidal thoughts and self-harm (see CRISIS_RULES below).
  ...CRISIS_RULES,
  // "A stroke of luck" and "brush stroke" are not strokes.
  {
    past: /\b(hospitali[sz]ed|heart attack|stroke|major surgery|intensive care)$/i,
    category: 'medical',
    confidence: 'medium',
    pattern: /\b(in hospital|hospitali[sz]ed|heart attack|(?<!\b(brush|key|back|breast|pen|master|heat)\s?)stroke(?! of\b)|seriously ill|major surgery|intensive care|mental health|severe depression|(can'?t|not|struggling to) cop(e|ing)|crisis team)\b/i,
    unless: /\b(nearly|almost) (had|gave me) a heart attack\b/i,
  },
  // Conditions that make a power or phone outage dangerous (Priority Services
  // Register needs), serious long-term conditions, caring full time, and
  // depending on equipment at home.
  {
    adjustable: true,
    category: 'medical',
    confidence: 'medium',
    pattern: /\b(insulin|nebuli[sz]er|epilep(sy|tic)|seizures?|kidney failure|copd|parkinson'?s|motor neurone|mnd|multiple sclerosis|mastectomy|full[- ]time carer|(been|was|were|got|recently|just|newly) diagnosed with|(relies|rely|relying|depends|dependent|reliant) on (a|an|his|her|my|the|their|our) (\w+ ){0,2}(machine|pump|monitor|concentrator|equipment))\b/i,
  },
  { category: 'medical', confidence: 'low', pattern: /\b(ill|unwell|sick|surgery|operation|depress(ed|ion)|anxiety)\b/i },

  // Financial hardship. "Redundancy" alone is common network jargon.
  { past: /\b(lost my job|made redundant)$/i, category: 'financial', confidence: 'high', pattern: /\b(lost my job|made redundant|redundancy (pay|notice|letter|package)|food ?bank|bankrupt(cy)?|debt relief|individual voluntary arrangement|can'?t afford (to eat|food|rent|heating)|no money (left|for))\b/i },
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
  { past: /\bfell behind on$/i, category: 'financial', confidence: 'medium', pattern: /\b(behind on|fallen behind|in arrears|arrears|universal credit|on benefits|debt collectors?|bailiffs?|struggling financially|out of work|unemployed|payday loans?|emergency credit|self[- ]disconnect\w*)\b/i },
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
  { adjustable: true, category: 'disability', confidence: 'high', pattern: new RegExp(`\\b(i am|i'?m|my ${FAMILY} is) (also |completely |totally |profoundly |severely )?(disabled|blind|deaf|partially sighted|registered blind|a wheelchair user)\\b`, 'i') },
  // Accounts, cards and features get "disabled" too, and people disable
  // direct debits and settings themselves ("I've disabled the direct debit").
  {
    adjustable: true,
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
  { past: true, category: 'scams', confidence: 'high', pattern: /\b(scammed|fraudster|been defrauded|victim of (a )?(scam|fraud)|safe account|(buy|bought|pay|paid) (with |in )?(\w+ ){0,2}gift cards?)\b/i },
  { category: 'scams', confidence: 'high', pattern: /\b(dementia|alzheimer'?s|memory (problems|loss))\b/i },
  // Authorised push payment fraud (money moved to an account a caller gave),
  // or card and bank details handed to a stranger.
  {
    past: true,
    category: 'scams',
    confidence: 'high',
    pattern: /\b((moved|transferred|sent|paid) (over )?(£?[\d,.]+k?|money|everything|(all )?(of )?(my|her|his|our) (savings|money))\b.{0,40}\b(account|details|number) (he|she|they|the caller|the man|the woman) (gave|sent|told)|(gave|given|told|read out|handed over) (her|his|my|their) (card|bank|pin|account|security|login)\w*( number| details| code)? to (someone|somebody|a man|a woman|a stranger|a caller|the caller|them|him))/i,
  },
  // A link in a text or email, followed by details being typed in: likely phishing.
  {
    past: true,
    category: 'scams',
    confidence: 'medium',
    pattern: /\bclicked (on )?(the|a|an) (\w+ )?link\b.{0,60}\b(typed|entered|put|filled|gave)( in| out)? (all )?(my|her|his) (card|bank|pin|account|security|login|personal)/i,
  },
  // A website asking for a password is normal; a caller asking is not.
  {
    past: true,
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
// Rules marked `past` get one too, so every match can be checked for being
// long ago (see matchRule).
for (const rule of RULES) {
  if (rule.unless || rule.past) rule.allMatches = new RegExp(rule.pattern.source, `${rule.pattern.flags}g`);
}

// How many characters either side of a match an `unless` pattern can see.
const UNLESS_WINDOW = 40;

// Return the first match of a rule in a sentence that its `unless` pattern does
// not cancel, or null if there is none.
const findMatch = (rule, sentence) => {
  if (!rule.unless) return rule.pattern.exec(sentence);
  for (const match of findMatches(rule, sentence)) return match;
  return null;
};

// Every match of a rule in a sentence that its `unless` pattern (if any) does
// not cancel, in order. Needs `rule.allMatches`.
function* findMatches(rule, sentence) {
  for (const match of sentence.matchAll(rule.allMatches)) {
    if (rule.unless) {
      const nearby = sentence.slice(Math.max(0, match.index - UNLESS_WINDOW), match.index + match[0].length + UNLESS_WINDOW);
      if (rule.unless.test(nearby)) continue;
    }
    yield match;
  }
}

// ---------------------------------------------------------------------------
// Historical and resolved mentions (issue #23)
// ---------------------------------------------------------------------------
//
// A clearly stated event is not always one that needs a person now: "my dad
// passed away years ago, I've been the account holder since". For event
// wording in rules marked `past`, a match like that counts as LOW confidence
// instead of the rule's own level. It is still shown in the panel but does
// not escalate the ticket on its own.
//
// This downgrade is deliberately CONSERVATIVE. Wrongly lowering a real,
// current disclosure is far worse than letting a passing mention escalate,
// and the LLM layer does most of the calibration. So:
//   - Only event wording is ever lowered (see `past` on the rules), never a
//     state that may still be going on.
//   - Every match of the rule in the sentence is checked: "my dad passed away
//     years ago and my mum passed away on Friday" stays high because the
//     second match is current. Across the ticket the strongest match wins.
//   - LONG_AGO must be in the same clause as the match and really be long
//     ago: "years ago", "decades ago", "a long time ago", "when I was a
//     child", or "back in <year>" at least PAST_YEARS years before this year.
//     "Not long ago", "not that long ago", "less than ... years ago", "two
//     years ago", "a couple of years ago" and "last year" are NOT long ago.
//   - RESOLVED ("fully recovered", "the all clear", "paid it all off") must
//     be in the same clause as the match, and never applies to bereavement:
//     a death is not something that gets resolved.
//   - STILL_AFFECTED anywhere in the sentence cancels both: the situation is
//     ongoing, back, recent, not over, or causing trouble now ("still",
//     "again", "since <something>", "nowhere near", "far from", "not yet",
//     "another", "this time", "recently", "can't", "in his name").
//   - Crisis rules never have `past`, so a crisis is never downgraded.

// "Back in <year>" and "<n> years ago" count as long ago only this many years
// back or more.
const PAST_YEARS = 3;

const LONG_AGO =
  /\b((years|decades) ago|a long time ago|long ago|back in ((19|20)\d\d)|when i was (a child|a kid|little|young|younger|a teenager|at school|growing up)|as a (child|kid|teenager))\b/gi;

// Words just before a time phrase that make it recent, or only borderline:
// "not long ago", "not that long ago", "wasn't so long ago", "less than ten
// years ago", "only a few years ago".
const NOT_LONG_BEFORE = /(\bnot|n't|\bless than|\bunder|\bonly|\bjust|\bbarely|\bhardly|\bnearly|\balmost|\bwithin)( \w+){0,3} $/i;

// Numbers too small to be "long ago" before "years ago" ("two years ago" is
// not: a bereavement two years ago can still be raw).
const TOO_FEW_YEARS = /\b(a|one|two|a couple of|couple of|a year or|one or) $/i;

/**
 * True when `clause` has a time phrase that is really long ago (see the notes
 * above). `year` is the current year, passed in so tests can fix it.
 */
const longAgo = (clause, year) => {
  for (const m of clause.matchAll(LONG_AGO)) {
    const before = clause.slice(0, m.index);
    if (NOT_LONG_BEFORE.test(before)) continue;
    if (/^(years|decades) ago$/i.test(m[0])) {
      if (TOO_FEW_YEARS.test(before)) continue;
      const digits = /\b(\d+) $/.exec(before);
      if (digits && Number(digits[1]) < PAST_YEARS) continue;
    }
    if (m[3] && Number(m[3]) > year - PAST_YEARS) continue;
    return true;
  }
  return false;
};

// Resolved, in the same clause as the match. Everyday filler such as "all
// fine" or "back to normal", and ongoing wording such as "making a good
// recovery", are left out on purpose.
const RESOLVED =
  /\b((fully|completely) (healed|recovered)|all better|all clear|made a (full|complete) recovery|back to full health|paid (it |them |that |everything )?(all )?off)\b/i;

// Anything in the sentence that says the situation is still going on, back,
// recent, not over yet, or causing trouble now. Any of these cancels the
// downgrade for the whole sentence.
const STILL_AFFECTED = new RegExp(
  [
    '\\b(still|ever since|since then|never|not yet|yet to|again|another|this time|came back|come back|coming back|returned|relaps\\w*',
    "not (fully|completely|all|back|over)|nowhere near|far from|hope to|hoping to|(once|until|till|when) i'?m|i'?ll be|will be|expect\\w* to",
    "can'?t|cannot|struggl\\w*|worr\\w*",
    'recently|yesterday|today|last (week|month|night)|this (week|month|morning|year)|on (mon|tues|wednes|thurs|fri|satur|sun)day',
    '(in|under) (his|her|their) name|(his|her|their) (account|bills?|estate|affairs)|sort(ing)? out)\\b',
    // "since <something>" says it has gone on from then until now ("I've been
    // unemployed since I lost my job years ago"). A bare "since" at the end
    // ("I've been the account holder since.") does not.
    '\\bsince\\s+[a-z0-9£]',
    "n't (fully|completely|all|made|been|got|get|over)\\b",
  ].join('|'),
  'i'
);

// Words that start a new clause inside a sentence.
const CLAUSE_BREAK = /[,;:()]|\s(but|and|so|because|though|although|however|while|whereas)\s/gi;

// The clause of `sentence` that holds the match.
const clauseAround = (sentence, match) => {
  const matchEnd = match.index + match[0].length;
  let start = 0;
  let end = sentence.length;
  for (const brk of sentence.matchAll(CLAUSE_BREAK)) {
    if (brk.index + brk[0].length <= match.index) start = brk.index + brk[0].length;
    else if (brk.index >= matchEnd) {
      end = brk.index;
      break;
    }
  }
  return sentence.slice(start, end);
};

/**
 * True when this one match of a `past` rule is event wording about something
 * long ago or resolved, so it should count as low (see the notes above).
 */
const pastMention = (rule, sentence, match, year) => {
  if (!rule.past || rule.crisis) return false;
  if (rule.past instanceof RegExp && !rule.past.test(sentence.slice(0, match.index + match[0].length))) return false;
  if (STILL_AFFECTED.test(sentence)) return false;
  const clause = clauseAround(sentence, match);
  if (longAgo(clause, year)) return true;
  return rule.category !== 'bereavement' && RESOLVED.test(clause);
};

/**
 * The match to use for `rule` in `sentence` and the confidence it gives, or
 * null when the rule does not match. For `past` rules every match is checked
 * and the first current one wins; only when every match is long ago or
 * resolved does the rule count as low.
 */
const matchRule = (rule, sentence, year) => {
  if (!rule.past || rule.crisis) {
    const match = findMatch(rule, sentence);
    return match ? { match, confidence: rule.confidence } : null;
  }
  let first = null;
  for (const match of findMatches(rule, sentence)) {
    if (!pastMention(rule, sentence, match, year)) return { match, confidence: rule.confidence };
    first ||= match;
  }
  return first ? { match: first, confidence: 'low' } : null;
};

// Split text into sentences so evidence stays short and readable. Also used
// by the PSR full-text scan (../detection/psr.js, issue #28 review item 9),
// so both modules agree on where a sentence ends.
export const splitSentences = (text) =>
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

// ---------------------------------------------------------------------------
// Support needs (issue #39)
// ---------------------------------------------------------------------------
//
// Not every current need is urgent. Someone who asks for letters in another
// format, or to be contacted by email, has a real need that an agent should
// record and act on, but it should not jump the Priority Care queue. So each
// signal has an urgency:
//   - "priority" (the default, and what every signal without an `urgency`
//     field means): risk of harm or serious detriment now;
//   - "support" (`urgency: 'support'`): a current need that calls for an
//     adjustment, a record or a register offer, with no urgent action.
//
// The phrase rules NEVER make a signal "support" on their own (PR #52 review,
// item B1). A denylist of harm phrases cannot list every way of saying that
// a ticket is urgent, so a rules-only decision (the AI check turned off, or
// the LLM failed or timed out) is always exactly what it was before #39:
// detectSignals returns no `urgency` field at all.
//
// A category becomes "support" only when ALL of these hold (see
// combineSignals in ./combine.js and detect in ./index.js):
//   1. the LLM ran successfully and its reply said "support" for that
//      category (see parseLlmResponse in ./llm.js);
//   2. nothing anywhere in the ticket points to harm now or is a plea for
//      help (harmNow below). This is a veto: any match keeps every signal at
//      "priority", whatever the LLM said;
//   3. the rules make no priority claim for the category: they either did
//      not find it at medium or high, or every such match came from an
//      `adjustable` rule and the ticket asks for an adjustment (the support
//      hint, see supportHints). The hint can only allow the LLM's "support";
//      it never makes one;
//   4. it is not a crisis and not abuse (see isSupportSignal).

export const SUPPORT_URGENCY = 'support';

// The three kinds of adjustment the rules recognise. Written from the kinds
// of reasonable adjustment UK energy guidance describes (accessible formats,
// contact preferences, the Priority Services Register), not from tickets.
const ADJUSTMENT = new RegExp(
  [
    // Accessible formats.
    '\\b(large|larger|bigger|big) (print|font|text|type)\\b',
    '\\b(braille|easy[- ]read|screen ?reader|audio (version|format|copy|copies|cd|file)s?)\\b',
    '\\b(text ?relay|relay uk|typetalk|bsl|sign language)\\b',
    // Ways of being contacted.
    "\\b(by|via|through) (e-?mail|text|sms|letter|post|writing)\\b",
    '\\bin writing\\b',
    "\\b(e-?mail|text|write to|message) (me|us|him|her|them)( only)? (instead|rather)\\b",
    "\\b(e-?mail|text|writing|letters?) only\\b",
    "\\b(rather than|instead of) (a )?(phon(e|ing)|call(s|ing)?|ring(ing)?|phone calls?)\\b",
    "\\b(don'?t|do not|please don'?t|never|stop|no) (phon(e|ing)|call(ing)?|ring(ing)?)\\b",
    "\\bcontact (me|us|him|her|them) (by|via|through|only)\\b",
    // The Priority Services Register.
    '\\b(priority services? register|priority register|\\bpsr\\b)',
  ].join('|'),
  'i'
);

// Things in a home that stop working.
const SUPPLY_THING =
  '(power|electric\\w*|gas|heat|heating|hot water|supply|boiler|meter|meter box|lights?|fridge|freezer|cooker|oven|hob|radiators?|display|screen|battery|batteries)';
// What happens to them.
const SUPPLY_FAULT =
  "(off|out|gone|went|down|died|dies|dying|dead|stopped|broken|broke|failed|failing|cut|capped|blank|going|tripp\\w*|trips|flicker\\w*|interrupted|packed (up|in)|running (down|low|out)|run(ning)? (dry|out|low)|ran (dry|out)|not working|isn'?t working|won'?t (work|light|start|come on|turn on)|doesn'?t work|(has |have |had )?not (come|coming|came) on|hasn'?t come on|isn'?t coming on|keeps? (going|tripping|cutting|dying))";

// Anything that points to harm or serious detriment now, or a plea for help.
// Any one of these, anywhere in the ticket, keeps every signal at
// "priority" (the support veto, see harmNow). It follows the issue's
// definition of priority and is deliberately broad: a false match only
// keeps a ticket at priority, which is what it was before #39. Widened with
// every phrase family in the PR #52 review (item B1).
const HARM_NOW = new RegExp(
  [
    // Supply at risk, off, interrupted or about to be stopped.
    '\\b(disconnect\\w*|cut (me |us |him |her |them |it |the \\w+ )?off|cut-?off|power cuts?|outages?|blackouts?|planned (maintenance|work|works|outage|interruption)|supply (interrupt\\w*|failure)|interrupt\\w*|self[- ]disconnect\\w*)\\b',
    '\\b(switch|switched|switching|turn|turned|turning|shut|shutting) (\\w+ ){0,2}off\\b',
    '\\bstop(ping)? (my|the|our|your|his|her|their) (supply|gas|electric\\w*|power|heating)\\b',
    '\\bthreat\\w*\\b',
    '\\b(no|without|lost|losing|off) (power|electric\\w*|gas|heat|heating|hot water|supply|lights?)\\b',
    // The same the other way round ("the gas has been off since Monday",
    // "the lights flickered and died"), within a few words.
    `\\b${SUPPLY_THING}\\b(\\W+\\w+){0,5}?\\W+${SUPPLY_FAULT}(?=\\W|$)`,
    '\\b(run|running|ran) (out|dry|low)\\b',
    "\\b(run out of|no|emergency|out of) credit\\b|\\btop(ping|ped)? ?up\\b|\\btopped up\\b",
    '\\bin the dark\\b',
    "\\bnothing (to (cook|eat|heat)|('?s|is) (on|working))\\b",
    // Forced prepayment, warrants, capping, entry.
    "\\b(warrants?|capp(ed|ing)|forced? (entry|fit\\w*)|forcibly|entering (my|the|our|his|her) (property|home|house|flat))\\b",
    '\\b(fit|fitting|fitted|install\\w*|swap\\w*|switch\\w*|chang\\w*|convert\\w*|mov\\w*|put) (\\w+ ){0,3}(to |onto |on )?(a )?pre-?pay\\w*',
    // Safety hazards.
    "\\b(smell\\w*|leak\\w*|spark\\w*|burn\\w*|smoke|smoking|fire|flood\\w*|pour\\w*|drip\\w*|scorch\\w*|exposed wires?|electric shock|shock\\w*|carbon monoxide|co alarm|alarm\\w*)\\b",
    // Cold home.
    "\\b(cold|freezing|frozen|frost\\w*|chilly|icy|ice ?box|shiver\\w*|huddl\\w*|blankets?|coats? (on )?indoors|in (our |my |their |his |her )?coats|minus \\d+|below (zero|freezing)|warm)\\b",
    // Food, health and essentials.
    "\\b(fever|hungry|hunger|skipp\\w* meals?|no food|nothing to eat|(hasn'?t|haven'?t|has not|have not|not) (eaten|been eating)|spoil\\w*|not well enough|too (ill|unwell|poorly)|stuck)\\b",
    // Money trouble.
    "\\b(arrears|debts?|behind (on|with)|bailiffs?|enforcement|collectors?|debt collect\\w*|final (demand|notice|warning|reminder)s?|court|magistrates?|summons|ccj|hearing date|(can'?t|cannot|unable to|struggling to) (afford|pay)|owe|owes|owing|owed|payment plan|repayment plan|instal?ments?|money (is|'s) tight|tight on money|skint|a penny|no money|overdrawn|overdraft|loan sharks?|payday loans?|food ?banks?)\\b",
    // Scams.
    "\\b(scam\\w*|fraud\\w*|con(ned)? me|doorstep|came to the (door|house)|claim(ing|ed)? to be|pretend\\w*|saying (he|she|they) (was|were|is|are) from|took £|fee to keep)\\b",
    // Distress, fear, not coping, a plea for help, urgency.
    "\\b(distress\\w*|upset\\w*|panic\\w*|scared|frightened|terrified|afraid|desperate|urgent\\w*|emergency|struggl\\w*|worried|worry\\w*|anxious|anxiety|stress\\w*|cry\\w*|tears|tether|wits'? end|despair\\w*|hopeless|cop(e|ing)|crisis|overwhelm\\w*|can'?t face|help me|please help|hurry|asap|as soon as possible|right away|immediately|(don'?t|do not) know what to do|(haven'?t|have not|can'?t|cannot|not) (slept|sleep|sleeping)|(haven'?t|have not) (left|been out of) the (house|flat|home))\\b",
    // A communication barrier that is already stopping or harming the
    // customer: they cannot read, hear or use what we send, did not know,
    // or have missed something.
    "\\b(can'?t|cannot|can not|couldn'?t|unable to|not able to|no longer( able to)?) (read|hear|see|understand|use|access|get|reach|manage|make out|keep|put|turn|have|heat|top|cook|charge|stay)\\b",
    "\\b(missed|missing|never got to|didn'?t get to|couldn'?t get to|lost) (\\w+ ){0,3}(appointments?|appts?|visits?|calls?|payments?|letters?|bills?|engineers?|bookings?|slots?|clinic|hospital|surgery)\\b",
    "\\b(had no idea|no idea|didn'?t know|did not know|wasn'?t told|was not told|not told|never told|didn'?t hear|didn'?t see|didn'?t realise|didn'?t realize|unread|wasn'?t there|nobody (was in|emailed|told|wrote|rang|called))\\b",
    '\\b(keeps?|kept|keep on) (calling|phoning|ringing|texting)\\b',
    '\\bimpossible\\b',
  ].join('|'),
  'i'
);

// Zero-width characters, removed before the harm check so they cannot split
// a word.
const ZERO_WIDTH = /[​-‍⁠﻿­]/g;

/**
 * True when anything in the text points to harm now or is a plea for help
 * (see HARM_NOW). Used as a veto on "support", for a ticket and for a later
 * comment on a support ticket (see ./commentMerge.js). The text is
 * normalised first (NFKC, zero-width characters removed, apostrophe
 * look-alikes straightened, spacing collapsed).
 */
export const harmNow = (text) =>
  typeof text === 'string' &&
  HARM_NOW.test(text.normalize('NFKC').replace(ZERO_WIDTH, '').replace(APOSTROPHES, "'").replace(/\s+/g, ' '));

// The categories the rules may hint as "support" (see `adjustable`).
const SUPPORT_CATEGORIES = ['disability', 'medical'];

/**
 * True for a signal that counts as a support need: marked `urgency:
 * 'support'`, not a crisis, and not abuse. Anything else is priority.
 */
export const isSupportSignal = (signal) =>
  Boolean(signal) && signal.urgency === SUPPORT_URGENCY && signal.crisis !== true && signal.category !== 'abuse';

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
export const detectSignals = (text, options) => scanRules(text, options).signals;

/**
 * The rules' signals plus their support hint (issue #39):
 *   { signals, supportHints }
 * `signals` is exactly what detectSignals returns (never an `urgency`
 * field). `supportHints` lists the categories the rules would allow to be a
 * support need: disability or medical, every medium or high match from an
 * `adjustable` rule, no crisis anywhere, and the ticket asks for an
 * adjustment (ADJUSTMENT). It is only a hint: it can never make a support
 * need on its own, it only lets an LLM "support" through when the rules also
 * found the category (see combineSignals in ./combine.js).
 */
export const scanRules = (text, { now = new Date() } = {}) => {
  const found = {};
  // The first crisis sentence seen per category, so it can be kept in evidence.
  const crisisSnippets = {};
  // Categories with a medium or high match from a rule that is not
  // `adjustable`: these stay "priority" (issue #39).
  const priorityOnly = new Set();

  if (typeof text !== 'string') return { signals: [], supportHints: [] };

  const normalised = text.replace(APOSTROPHES, "'");
  // The current year, for "back in <year>" (see longAgo). Tests can pass `now`.
  const year = now.getFullYear();

  for (const sentence of splitSentences(normalised)) {
    for (const rule of RULES) {
      // A long-ago or resolved event counts as low (see matchRule).
      const result = matchRule(rule, sentence, year);
      if (!result) continue;
      const { match, confidence } = result;

      const entry = (found[rule.category] ||= {
        category: rule.category,
        label: CATEGORIES[rule.category],
        confidence,
        crisis: false,
        evidence: [],
      });
      const snippet = trimEvidence(sentence, match);

      // A medium or high match from a rule that is not `adjustable` means
      // the rules claim priority for this category (see scanRules).
      if (rank(confidence) >= rank('medium') && !rule.adjustable) priorityOnly.add(rule.category);

      // Crisis is OR'd in: once on, a later match never switches it off.
      if (rule.crisis) {
        entry.crisis = true;
        crisisSnippets[rule.category] ||= snippet;
      }

      // Evidence follows the confidence. A stronger rule replaces the weaker
      // snippets, an equally strong one adds to them (up to two distinct
      // snippets), and a weaker one is ignored.
      if (rank(confidence) > rank(entry.confidence)) {
        entry.confidence = confidence;
        entry.evidence = [snippet];
      } else if (rank(confidence) === rank(entry.confidence)) {
        if (entry.evidence.length < MAX_SNIPPETS && !entry.evidence.includes(snippet)) entry.evidence.push(snippet);
      }
    }
  }

  // Make sure the crisis sentence is never crowded out of the evidence.
  for (const [category, snippet] of Object.entries(crisisSnippets)) {
    const entry = found[category];
    if (!entry.evidence.includes(snippet)) entry.evidence = [snippet, ...entry.evidence].slice(0, MAX_SNIPPETS);
  }

  // The support hint (see scanRules above). Nothing is added to the signals.
  const anyCrisis = Object.values(found).some((entry) => entry.crisis);
  const supportHints =
    !anyCrisis && ADJUSTMENT.test(normalised)
      ? Object.values(found)
          .filter(
            (entry) =>
              SUPPORT_CATEGORIES.includes(entry.category) &&
              rank(entry.confidence) >= rank('medium') &&
              !priorityOnly.has(entry.category)
          )
          .map((entry) => entry.category)
      : [];

  const categoryOrder = Object.keys(CATEGORIES);
  const signals = Object.values(found).sort(
    (a, b) => rank(b.confidence) - rank(a.confidence) || categoryOrder.indexOf(a.category) - categoryOrder.indexOf(b.category)
  );
  return { signals, supportHints };
};

// ---------------------------------------------------------------------------
// Outcome (issue #39)
// ---------------------------------------------------------------------------
//
// Each ticket gets exactly one outcome:
//   crisis    any signal carries the crisis flag (a possible risk to life).
//             It always escalates, exactly as before.
//   priority  any medium or high signal that is not a support need. Raises
//             the priority, adds the internal note, and the ticket is
//             "escalated" (the Priority Care queue), exactly as before.
//   support   medium or high signals, all of them support needs. An internal
//             note with a "Support needs" heading and the stored property,
//             but the priority is NOT raised and the ticket is not escalated.
//   none      no signal, or low signals only (shown in the panel).
export const OUTCOMES = ['none', 'support', 'priority', 'crisis'];

/** The outcome for a list of signals (see above). */
export const outcomeOf = (signals) => {
  const list = Array.isArray(signals) ? signals.filter((s) => s && typeof s === 'object') : [];
  if (hasCrisis(list)) return 'crisis';
  const counted = list.filter((s) => rank(s.confidence) >= rank('medium'));
  if (counted.some((s) => !isSupportSignal(s))) return 'priority';
  return counted.length ? 'support' : 'none';
};

/** True for the outcomes that escalate: crisis and priority. */
export const isEscalatedOutcome = (outcome) => outcome === 'crisis' || outcome === 'priority';

// Compatibility shim: a ticket is escalated when its outcome is crisis or
// priority. Before issue #39 this was "any medium or high signal"; for a
// ticket with no support need (every ticket before #39) the answer is the
// same.
export const shouldEscalate = (signals) => isEscalatedOutcome(outcomeOf(signals));

// True when any signal carries the crisis flag (a possible risk to life).
// Guidance should put crisis support first for these tickets.
export const hasCrisis = (signals) => Array.isArray(signals) && signals.some((s) => s && s.crisis === true);
