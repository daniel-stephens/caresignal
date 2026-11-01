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
//     full text itself is never stored. The scan needs at least one signal
//     that is not low (one passing mention does not open it), and the
//     life-changes need only uses its strong phrases there (see
//     `fullTextPattern`).
//   - Order of comments (issue #28 review item 5): when a customer comment
//     names one of these needs before the ticket has a signal, there is
//     nothing to attach it to yet. The comment trigger then keeps only the
//     need and its one quoted sentence (at most MAX_WHY characters, never the
//     comment) in `pendingPsr` (see pendingFromTexts). The first run that
//     sees a signal checks those quotes again and moves them to `psr`. The
//     ticket's own description is NOT kept that way. It is only scanned when
//     the issue trigger runs, so a young child named in the description of a
//     ticket whose first signal arrives in a later comment is not suggested.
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

import { splitSentences } from './rules.js';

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
// A parent or grandparent a child may live with instead of the customer.
const CARER = '(dad|daddy|mum|mummy|mom|father|mother|nan|nana|gran|grandma|grandad|grandparents?|parents?)';
// A young child who does not live with the customer. The need is for the
// household, so these cancel a young-children match (issue #28):
// "my 2 year old doesn't live with me", "our baby lives with her mum", "my 3
// year old stays with his dad", "my ex has our 2 year old", "my 4 year old
// grandson visits at weekends", "my daughter's baby lives with them" and "my
// neighbour's baby". They are checked on the CLAUSE around the match only
// (see `clauseUnless`), so "My 2 year old lives with me but my eldest
// doesn't live with me" still counts. Split families are exactly where both
// appear in one sentence.
const CHILD_ELSEWHERE = [
  "(doesn't|does not|don't|do not|no longer) live (with (me|us)|here)",
  `(lives?|living|stays?|staying) (with (his|her|their) ${CARER}|with them|elsewhere|abroad)`,
  '(my|our|the) ex(-?(husband|wife|partner|girlfriend|boyfriend))? (has|have|keeps|looks after|got)',
  'grand(sons?|daughters?|child(ren)?|kids?|babies|baby)\\b[^,;]*\\b(visits?|visiting|comes?|come|stays? over)',
  '(visits?|visiting) (me|us)',
  "(neighbou?r|friend|colleague|sister|brother|cousin|auntie|aunt|uncle)'s (baby|newborn|toddler|little one|([1-5]|one|two|three|four|five)[- ]?(year|yr)s?[- ]olds?)",
].join('|');
// The sentence AFTER a young-children match that says the child lives
// elsewhere ("My 3 year old daughter. She lives with her dad."). Only the
// full-text scan has a next sentence. It is a cheap check, not a parser.
const CHILD_ELSEWHERE_NEXT = new RegExp(
  `^(s?he|they|the (child|baby|kids?|children))( is| are)? ((also|now|mostly) )?((lives?|living|stays?|staying) (with (his|her|their) ${CARER}|with them|elsewhere|abroad)|(doesn't|does not|don't|do not) live (with (me|us)|here))\\b`,
  'i'
);
// Figures of speech with "baby" in one clause: "crying like a baby", "slept
// like a baby", "baby steps". "Expecting a baby" does NOT suggest young
// children, on purpose: the need is for children aged 5 or under in the
// home, and an unborn child is not one yet (the agent can still ask).
const BABY_IDIOM_CLAUSE =
  'baby (steps|of the)|baby boomers?|(cry|big|sugar) baby|(cry|crying|cried|cries|sleep|sleeping|slept|sleeps) like a baby|(expecting|having) (a |our |my |another )?(baby|babies|twins)|baby (is |was )?due|pregnant';
// "My baby" said about a business or a project ("It's my baby, this
// business", "this shop is my baby"). Checked on the whole sentence, because
// the thing it is about often sits in another clause.
const BABY_THING = '(business|company|project|shop|firm|website|garden|car|book|band|charity)';
const BABY_IDIOM_SENTENCE = `(it'?s|it is|this is|that'?s|that is|it was) (my|our) baby(?!'| (who|girl|boy|son|daughter|is|was|has|needs))|${BABY_THING}( is| was|,)? (my|our) baby|(my|our) baby,? (this|the|my|our) ${BABY_THING}`;

// Pensionable age. These cancel a match in the same clause: a negation ("I'm
// not retired yet"), a pension that is a workplace scheme and not a State
// Pension ("I paid into my work pension", "my pension scheme"), and someone
// outside the household ("my elderly neighbour", "my friend is retired").
const PENSION_CLAUSE = [
  "(not|never|\\w+n't)( yet)?( a| an| of)?( old age)? (retired|pensioners?|elderly|pension(able)? age)",
  '(work|workplace|company|occupational|private|personal) pensions?',
  'pension (schemes?|funds?|pots?|providers?|contributions?)',
  '(paid|pay|paying|pays) into (my|a|the|our|his|her|their) (\\w+ )?pension',
  'retired (the|my|our) (meter|account|card)',
  'neighbou?rs?|friends?|colleagues?|co-?workers?|clients?|tenants?|landlord',
].join('|');
// A relative who is retired and lives somewhere else ("My mum is retired and
// lives in Spain"). Checked on the whole sentence, because "lives in" is
// often in the next clause.
const RELATIVE = '(mum|mother|dad|father|parents|nan|gran|grandma|grandad|grandparents|aunt|auntie|uncle|sister|brother)';
const PENSION_SENTENCE = `(${RELATIVE}\\b[^.!?]*\\b(retired|pensioners?|elderly|pension)|elderly ${RELATIVE})\\b[^.!?]*\\blives (abroad|elsewhere|overseas|in (?!(my|our|the same|with)\\b))`;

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
//   clauseUnless optional words that cancel the match only in the CLAUSE
//               around it (the text between commas, semicolons, colons,
//               dashes and words such as "and" or "but"), so a guard about
//               one child does not cancel another child (issue #28 review);
//   nextUnless  optional: a regular expression for the NEXT sentence that
//               cancels a full-text match ("She lives with her dad.");
//   fullTextPattern optional: used instead of `pattern` in the full-text
//               scan, when only the strong words are safe away from the
//               evidence quotes (life changes);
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
    // See PENSION_CLAUSE and PENSION_SENTENCE. "My pension payment came in
    // late" still counts: it is most often the State Pension, and the agent
    // checks every suggestion with the customer.
    unless: word(PENSION_SENTENCE),
    clauseUnless: word(PENSION_CLAUSE),
  },
  // Children aged 5 or under. The wording follows Northern Gas Networks
  // ("Families with young children five or under"); Energy Assets Networks
  // says "under the age of 5". An age phrase counts only next to a person:
  // "my 2 year old" or "a 2-year-old son", but not "my 2-year-old fix". "Baby
  // steps" and "the baby of the family" are figures of speech (see
  // BABY_IDIOM_CLAUSE and BABY_IDIOM_SENTENCE, which also explain why
  // "expecting a baby" is not suggested), and CHILD_ELSEWHERE covers a child
  // who lives somewhere else.
  {
    id: 'young-children',
    need: 'Families with young children (5 or under)',
    categories: null,
    fullText: true,
    pattern: word(
      `babies|baby|newborn|toddlers?|infants?|young (child|children|kids|family)|under[- ]?(5|five)s?|(my|our|his|her|their|a|an) ${CHILD_AGE}(?![- ](${NOT_A_CHILD})\\b)|${CHILD_AGE}[- ](${CHILD_WORD})`
    ),
    unless: word(BABY_IDIOM_SENTENCE),
    clauseUnless: word(`${BABY_IDIOM_CLAUSE}|${CHILD_ELSEWHERE}`),
    nextUnless: CHILD_ELSEWHERE_NEXT,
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
  // once. In the full text (away from the evidence quotes) only the strong
  // phrases count (`fullTextPattern`): a bare "passed" or "redundancy" would
  // quote sentences such as "The due date passed." or "Your redundancy
  // process failed." (issue #28 review item 1).
  {
    id: 'life-changes',
    need: LIFE_CHANGES,
    categories: ['bereavement'],
    skipLow: true,
    fullText: true,
    fullTextPattern: word('died|passed away|bereaved'),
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
    fullTextPattern: word('made redundant|lost my job'),
    pattern: word('lost (my|our|his|her) (job|jobs|work)|made redundant|redundancy|laid off'),
  },
];

// ---------------------------------------------------------------------------
// Water preset (issue #37)
// ---------------------------------------------------------------------------
//
// Water companies in England and Wales keep a Priority Services Register
// too. There is no licence condition for it as in energy; Ofwat sets PSR
// standards instead (from 1 April 2025), alongside its "Service For All"
// vulnerability guidance. UKRN found that 80 to 90% of the energy needs
// codes also apply in water, and water companies share PSR data with energy
// networks, but the water list is not the same. Sources (checked
// 1 Nov 2026):
//   - Ofwat, the final "Priority Services Register standards" for water
//     companies in England and Wales (in force from 1 April 2025). They
//     confirmed the needs and services first set out in section 3, "Needs
//     and services", of the November 2024 consultation ("Priority services
//     registers – a consultation on standards for water companies in England
//     and Wales", link below for the wording): customers likely to benefit
//     are those "of pensionable age",
//     who "are disabled", "have an illness which affects their day-to-day
//     life", "are pregnant or live with children aged 5 and under", "have a
//     mental health condition", "have a hearing or sight condition", "are
//     unable to or have difficulties in communicating in English or Welsh",
//     "have a cognitive impairment, developmental conditions or dementia",
//     "require additional showering or bathing due to a health condition" or
//     "have physical impairments". Services include "delivery of alternative
//     water supplies during an interruption".
//     https://www.ofwat.gov.uk/wp-content/uploads/2024/11/Priority-services-registers-%E2%80%93-a-consultation-on-standards-for-water-companies-in-England-and-Wales.pdf
//   - UKRN, "Making better use of data to identify customers in vulnerable
//     situations: a follow-up report" (Nov 2018), on the 80-90% overlap:
//     https://ukrn.org.uk/app/uploads/2018/11/UKRN-Making-better-use-of-data-to-identify-customers-in-vulnerable-situations-follow-up-report.pdf
//   - Cambridge Water, Priority Services Register leaflet and form (a water
//     company's own list): "Blind or visually impaired", "Deaf or hard of
//     hearing", "Speech impairment", "Need a constant supply of water",
//     "Needs home dialysis":
//     https://www.cambridge-water.co.uk/media/hxqfdy4q/vulnerability-leaflet_final_cam_web_4.pdf
//
// What we did with the energy list:
//   - Kept (same patterns, water wording): illness, physical impairment,
//     sight, hearing, speech, English (Ofwat adds Welsh), dementia or
//     cognitive impairment, developmental condition, mental health,
//     pensionable age and young children.
//   - Changed: dialysis. In water the need is the water itself (home
//     dialysis needs a constant supply), not a powered pump, so the water
//     entry matches dialysis only, not feeding pumps or syringe drivers.
//   - Left out: the needs about powered equipment or gas safety (nebuliser,
//     heart and lung machines, oxygen concentrator and oxygen use,
//     careline, medicine refrigeration, stair lift), and the two temporary
//     needs (post hospital recovery, life changes), because no water source
//     above lists them as PSR needs. An agent can still ask about anything.
//   - Not added: "additional showering or bathing" and "poor sense of taste
//     or smell" (Ofwat lists both). There are no tested patterns for them,
//     and a guessed pattern would make suggestions we cannot stand behind.
// The ids stay the same as in energy, so a suggestion stored under one
// preset is shown with the other preset's wording (see cleanPsr).
const WATER_WORDING = {
  'chronic-illness': 'Illness that affects day-to-day life',
  'physical-impairment': 'Physical impairment',
  blind: 'Blind or visually impaired',
  'partially-sighted': 'Blind or visually impaired',
  hearing: 'Deaf or hard of hearing',
  speech: 'Speech impairment',
  english: 'Difficulty communicating in English or Welsh',
  dementia: 'Dementia or cognitive impairment',
  developmental: 'Developmental condition',
  'mental-health': 'Mental health condition',
  'pensionable-age': 'Pensionable age',
  'young-children': 'Children aged 5 or under in the home',
};

export const WATER_PSR_NEEDS = [
  // First, as in energy: a medical need tied to the supply itself.
  {
    id: 'dialysis',
    need: 'Home dialysis (needs a constant water supply)',
    categories: null,
    pattern: word('(home |peritoneal |haemo|hemo)?dialysis'),
  },
  ...PSR_NEEDS.filter((n) => Object.hasOwn(WATER_WORDING, n.id)).map((n) => ({ ...n, need: WATER_WORDING[n.id] })),
];

/**
 * The PSR needs list for a preset: the energy list, the water list, or null
 * for a preset with no register (telecoms, financial services).
 */
export const psrNeedsFor = (preset) => {
  if (preset === 'water') return WATER_PSR_NEEDS;
  if (preset === 'telecoms' || preset === 'finance') return null;
  return PSR_NEEDS;
};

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

// Is this UTF-16 code unit the first or the second half of a surrogate pair
// (most emoji are stored as two units)? Cutting between the halves would
// leave a broken character, so the cuts below move past such a split.
const isHighSurrogate = (code) => code >= 0xd800 && code <= 0xdbff;
const isLowSurrogate = (code) => code >= 0xdc00 && code <= 0xdfff;

// A quote cut to at most MAX_WHY characters (the last one being "…"). Never
// cuts an emoji in half (issue #28 review item 10).
export const capWhy = (text) => {
  if (text.length <= MAX_WHY) return text;
  let end = MAX_WHY - 1;
  if (isHighSurrogate(text.charCodeAt(end - 1))) end -= 1;
  return `${text.slice(0, end).trimEnd()}…`;
};

// Where a sentence splits into clauses: commas, semicolons, colons, dashes
// with spaces around them, and words that join two clauses. Used for the
// `clauseUnless` guards only, never for the quote.
const CLAUSE_BREAK = /[,;:]|\s[-–—]\s|\s(?:and|but|while|whereas|though|although|except)\s/gi;

// The clauses of a sentence, each as { text, start } (start = its index in
// the sentence).
const clausesOf = (text) => {
  const clauses = [];
  let start = 0;
  for (const m of text.matchAll(CLAUSE_BREAK)) {
    clauses.push({ text: text.slice(start, m.index), start });
    start = m.index + m[0].length;
  }
  clauses.push({ text: text.slice(start), start });
  return clauses;
};

// Does this quote suggest this need? Returns the pattern's match (so the
// caller knows where in the quote it is) as { 0: words, index }, or null.
// `fullText` picks the entry's `fullTextPattern` when it has one. `unless`
// is checked on the whole quote; `clauseUnless` only on the clause that
// holds the match, and the first clause whose match is not cancelled wins.
const matchOf = (need, quote, { fullText = false } = {}) => {
  const text = normalise(quote);
  const pattern = (fullText && need.fullTextPattern) || need.pattern;
  if (!pattern.test(text)) return null;
  if (need.unless && need.unless.test(text)) return null;
  if (!need.clauseUnless) return pattern.exec(text);
  for (const clause of clausesOf(text)) {
    const match = pattern.exec(clause.text);
    if (match && !need.clauseUnless.test(clause.text)) {
      return Object.assign([match[0]], { index: clause.start + match.index });
    }
  }
  return null;
};

// The sentences of a text, each with its whitespace (line breaks, runs of
// spaces) collapsed to one space. The split is the phrase rules' own
// (splitSentences in ./rules.js: ".", "!" or "?" followed by a space, or a
// line break), plus a "…" followed by a space. So a hard-wrapped email ("My
// 3 year\nold daughter") splits at the line break, as it does for detection.
// Used for the full-text scan (issue #28), so a suggestion quotes one
// sentence, never the whole ticket.
export const sentencesOf = (text) =>
  splitSentences(typeof text === 'string' ? text : '')
    .flatMap((sentence) => sentence.split(/(?<=…)\s+/))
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
  let start = Math.max(0, match.index - ROOM_BEFORE);
  // Never start on the second half of an emoji.
  if (isLowSurrogate(sentence.charCodeAt(start))) start += 1;
  return capWhy(`…${sentence.slice(start).trimStart()}`);
};

/**
 * May the full ticket text be scanned at all? Only when there is at least
 * one signal that is not low: one passing mention (issue #23) is not enough
 * to look through the whole ticket (issue #28 review item 8).
 */
export const canScanText = (signals) =>
  Array.isArray(signals) && signals.some((s) => s && typeof s.category === 'string' && s.confidence !== 'low');

// May this full-text entry be looked for, given the ticket's signals? The
// ticket needs a signal that is not low (see canScanText), and an entry tied
// to categories needs a signal in one of them (see `fullText`).
const fullTextAllowed = (need, signals) =>
  need.fullText === true &&
  canScanText(signals) &&
  (!need.categories ||
    signals.some((s) => need.categories.includes(s.category) && !(need.skipLow && s.confidence === 'low')));

// Each text split into sentences, each sentence carrying the text's flags
// (summary, comment) and the sentence after it in the same text (`next`,
// for `nextUnless`).
const sentencesOfTexts = (texts) =>
  (Array.isArray(texts) ? texts : [])
    .filter((t) => t && typeof t === 'object' && typeof t.text === 'string')
    .flatMap((t) => {
      const parts = sentencesOf(t.text);
      return parts.map((sentence, i) => ({ ...t, text: sentence, next: parts[i + 1] || '' }));
    });

// The first sentence that suggests this entry in the full text, as
// { ...sentence, id, text: quote }, or null.
const fullTextMatch = (need, sentences) => {
  for (const sentence of sentences) {
    const match = matchOf(need, sentence.text, { fullText: true });
    if (!match) continue;
    if (need.nextUnless && need.nextUnless.test(normalise(sentence.next))) continue;
    const found = { ...sentence, id: need.id, text: quoteSentence(sentence.text, match) };
    delete found.next;
    return found;
  }
  return null;
};

// Stored pending suggestions as texts to scan again (see pendingFromTexts).
const pendingAsTexts = (pending, needs = PSR_NEEDS) =>
  (cleanPsr(pending, needs) || []).map((p) => ({
    text: p.why,
    ...(p.summary ? { summary: true } : {}),
    ...(p.comment ? { comment: true } : {}),
  }));

// The need descriptions of a needs list in its order, each once (two
// entries can share one need, see LIFE_CHANGES). Worked out once per list.
const ORDER_CACHE = new Map();
const needOrder = (needs) => {
  if (!ORDER_CACHE.has(needs)) ORDER_CACHE.set(needs, [...new Set(needs.map((n) => n.need))]);
  return ORDER_CACHE.get(needs);
};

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
 * @param {Array} [options.pending]  The stored `pendingPsr` (see
 *   pendingFromTexts). Their quotes are scanned like `texts` (after them),
 *   so they only become suggestions under the same rules.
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
export const suggestPsr = (signals, { texts = [], earlier = [], pending = [], needs = PSR_NEEDS } = {}) => {
  const list = (Array.isArray(signals) ? signals : []).filter(
    (s) => s && typeof s === 'object' && typeof s.category === 'string'
  );
  // No signal: no suggestion at all, whatever the text says.
  if (list.length === 0) return [];
  // Each text split into sentences once (none when the scan is closed).
  const sentences = canScanText(list)
    ? sentencesOfTexts([...(Array.isArray(texts) ? texts : []), ...pendingAsTexts(pending, needs)])
    : [];
  const before = cleanPsr(earlier, needs) || [];

  const suggestions = [];
  for (const description of needOrder(needs)) {
    if (suggestions.length >= MAX_PSR) break;
    const entries = needs.filter((n) => n.need === description);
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
      found = fullTextMatch(need, sentences);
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

/**
 * Full-text needs named before the ticket has a signal that opens the scan
 * (issue #28 review item 5). The comment trigger stores the result as
 * `pendingPsr`, so a later signal can still use what an earlier quiet
 * comment said ("My 2 year old lives with me." first, "I'm on oxygen."
 * second). What is kept is the same as in `psr`: the need, its id and one
 * quoted sentence (at most MAX_WHY characters). Never the comment itself.
 *
 * The category and signal rules are NOT applied here (there are no signals
 * yet). They are applied when the quotes are scanned again (suggestPsr's
 * `pending` option), so a pending quote only becomes a suggestion under the
 * same rules as any other text.
 *
 * @param {Array} texts    As for suggestPsr.
 * @param {Array} [earlier] The stored `pendingPsr`; kept first.
 * @returns {Array} [{ id, need, why, summary?, comment? }] in PSR_NEEDS
 *   order, one per need, at most MAX_PSR.
 */
export const pendingFromTexts = (texts, earlier = [], needs = PSR_NEEDS) => {
  const before = cleanPsr(earlier, needs) || [];
  const sentences = sentencesOfTexts(texts);
  const out = [];
  for (const description of needOrder(needs)) {
    if (out.length >= MAX_PSR) break;
    const old = before.find((p) => p.need === description);
    if (old) {
      out.push(old);
      continue;
    }
    for (const need of needs.filter((n) => n.need === description && n.fullText === true)) {
      const found = fullTextMatch(need, sentences);
      if (found) {
        out.push({
          id: found.id,
          need: description,
          why: found.text,
          ...(found.summary ? { summary: true } : {}),
          ...(found.comment ? { comment: true } : {}),
        });
        break;
      }
    }
  }
  return out;
};

// The need descriptions a needs list can suggest. A stored suggestion with
// any other `need` is dropped (see cleanPsr). Worked out once per list.
const KNOWN_CACHE = new Map();
const knownNeeds = (needs) => {
  if (!KNOWN_CACHE.has(needs)) KNOWN_CACHE.set(needs, new Set(needs.map((n) => n.need)));
  return KNOWN_CACHE.get(needs);
};

// Every needs list there is, for reading a suggestion stored under another
// preset (issue #37).
const ALL_NEEDS = [...PSR_NEEDS, ...WATER_PSR_NEEDS];

/**
 * The description to show for a stored `need` under `needs`: the need itself
 * when the list has it; otherwise, when it is a description from another
 * preset's list (an admin switched preset), the description the list gives
 * the same id; otherwise null (dropped).
 */
const mapNeed = (need, needs) => {
  if (knownNeeds(needs).has(need)) return { need, mapped: false };
  const other = ALL_NEEDS.find((n) => n.need === need);
  const here = other && needs.find((n) => n.id === other.id);
  return here ? { need: here.need, id: here.id, mapped: true } : null;
};

/**
 * Keep only well-formed suggestions from a stored property. Older properties
 * (before issue #25) have no `psr` at all; this returns null for them, so the
 * caller can work the suggestions out from the stored signals instead.
 *
 * Issue properties can be edited through the REST API by anyone with edit
 * rights on the ticket, so a stored entry is kept only when its `need` is one
 * of the descriptions in `needs` (PSR_NEEDS by default; a made-up need such
 * as "Call 0900 123 now" is dropped), and `why` is cut to MAX_WHY characters.
 *
 * Issue #37: a description from another preset's list is shown with this
 * list's wording for the same need (for example "Blind" under the water
 * preset becomes "Blind or visually impaired"), once per need; a need this
 * list does not have is dropped. Either way the text shown is always one of
 * our own descriptions.
 */
export const cleanPsr = (psr, needs = PSR_NEEDS) => {
  if (!Array.isArray(psr)) return null;
  const out = [];
  for (const p of psr) {
    if (out.length >= MAX_PSR) break;
    if (!(p && typeof p === 'object' && typeof p.need === 'string' && typeof p.why === 'string')) continue;
    const shown = mapNeed(p.need, needs);
    if (!shown) continue;
    if (shown.mapped && out.some((o) => o.need === shown.need)) continue;
    const id = shown.mapped ? shown.id : typeof p.id === 'string' && p.id ? p.id : null;
    out.push({
      ...(id ? { id } : {}),
      need: shown.need,
      ...(typeof p.code === 'string' && p.code ? { code: p.code } : {}),
      why: capWhy(p.why),
      ...(p.summary === true ? { summary: true } : {}),
      ...(p.comment === true ? { comment: true } : {}),
    });
  }
  return out;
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
