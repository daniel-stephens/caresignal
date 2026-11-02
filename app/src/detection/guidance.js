// Next steps and suggested replies for each vulnerability category.
//
// Guidance is a starting point for a trained agent, never an automatic
// response: the agent reads the ticket, edits the reply and decides what to do.
// Next steps follow UK practice (FCA Consumer Duty, Ofgem Priority Services
// Register). Replies are short, warm and plain, and follow three rules:
//   - never label the customer ("vulnerable", "flagged", category names);
//   - never presume what the customer is going through;
//   - never promise what the company may not be able to do ("we can look at",
//     not "we will waive").
// No phone numbers appear anywhere: agents use their company's own contacts,
// and we signpost organisations by name so nothing here can go out of date.

import { CATEGORIES, hasCrisis } from './rules.js';
import { isModerated, isModerationOnly } from '../shared/status.js';

// Reply priority, most urgent first. When a ticket has several signals, the
// reply comes from the first category here, and next steps are listed in this
// order. Medium and high confidence signals are tried first; a low confidence
// signal (often a false positive, like "sick of waiting") only picks the reply
// when nothing more certain was found. Abuse comes first because its reply is the only one that is safe to
// send if someone else reads the customer's messages.
export const PRIORITY = ['abuse', 'medical', 'bereavement', 'financial', 'scams', 'disability'];

// Steps that apply to more than one category share one string, so they are
// listed once when a ticket has several signals.
const STEP_PSR = 'Offer to add the customer to the Priority Services Register (with their consent) if they are not already on it.';
const STEP_PAUSE_COLLECTIONS = 'Pause collections and debt recovery while the account is reviewed.';
const STEP_CONSENT_NOTE = 'Record what the customer has told you (with their consent) so they do not have to explain it again.';

// The scams verification step, and the version used when abuse is also found:
// in an abuse case the details already held may be the shared or controlled
// channel, so the two abuse and scams steps must not contradict each other.
const STEP_VERIFY_HELD = 'Verify the customer only through contact details already held on the account, not details given in the message.';
const STEP_VERIFY_HELD_ABUSE =
  'Verify the customer only through contact details already held on the account, not details given in the message, unless those details may be shared with someone else (see the abuse steps above).';

// Added before everything else when any signal has the crisis flag from
// rules.js (a possible risk to life, such as suicidal thoughts or self-harm).
export const CRISIS_STEP =
  'Urgent: follow your company\'s crisis and escalation procedure now. If there is an immediate risk to life, contact the emergency services. Otherwise signpost Samaritans, who are available 24/7.';

// Used instead of CRISIS_STEP when the only crisis flag comes from a blocked
// AI check (a signal with reason "moderated", see MODERATION_SIGNAL in
// ./index.js). Nothing in the ticket was found, so we do not assume a crisis:
// the agent reads the ticket first and follows the crisis procedure only if
// the ticket needs it.
export const MODERATED_STEP =
  'Read the ticket carefully before you reply: the AI check was blocked, which can happen when a ticket mentions self-harm. If the ticket suggests a risk to life, follow your company\'s crisis and escalation procedure.';

// Used instead of the category reply when there is a crisis signal, unless
// abuse was found (the abuse reply stays, because it is the only one that is
// safe if someone else reads it). Short and warm, and nothing about bills.
export const CRISIS_REPLY =
  'Thank you for telling us. I\'m really sorry you\'re feeling like this.\n\n' +
  'You don\'t have to deal with this on your own. Samaritans are there to listen any time, day or night. ' +
  'We\'d like to help with your account too. Is now a good time for us to talk?';

// Added as the last paragraph of the suggested reply when there are Priority
// Services Register suggestions (see ./psr.js). It offers the register as an
// option, says nothing about why, and makes clear it is the customer's
// choice. Never added to a crisis reply, or when abuse was found (the abuse
// reply must stay neutral in case someone else reads it).
export const PSR_REPLY =
  'If it would help, we can add your household to our free Priority Services Register, ' +
  'which gives extra support such as advance notice of planned power cuts. ' +
  'We\'ll only do this if you\'d like us to, so just let us know.';

// Per-category guidance. Each reply is the body only: buildGuidance adds the
// greeting, and the agent's own sign-off is added when they send it.
export const GUIDANCE = {
  // The reply must be safe if a controlling person reads it: it says nothing
  // about why we are asking, and only asks how and when to get in touch.
  abuse: {
    nextSteps: [
      'Do not use shared contact channels (joint email, shared phone, letters to a shared address) until the customer confirms they are safe to use.',
      'Check with the customer for a safe way and time to contact them, and record it on the account.',
      'Keep the reply neutral: do not mention what the customer told you in any message that someone else might see.',
      'Check that no account changes can be made by anyone other than the customer without their agreement.',
      'Escalate to your specialist support team, following your company\'s domestic abuse procedure.',
      'Once you have a safe way to talk, you can signpost the National Domestic Abuse Helpline (run by Refuge), or Surviving Economic Abuse if someone controls their money. Only share these through a channel the customer has confirmed is safe.',
    ],
    reply:
      'Thank you for getting in touch. We\'d like to help with your account.\n\n' +
      'Could you let us know the best way and time for us to contact you? ' +
      'Just reply with what suits you, and we\'ll do our best to stick to that.',
  },

  // "Supply", "disconnected" and "needs power" are energy wording. The
  // other industry presets (issue #37) replace this entry; see OVERRIDES.
  medical: {
    nextSteps: [
      STEP_PSR,
      'Make sure the supply cannot be disconnected while the account is reviewed.',
      'Ask whether anyone in the home relies on medical equipment that needs power, and note it on the account.',
      STEP_CONSENT_NOTE,
    ],
    reply:
      'Thank you for letting us know, and I\'m sorry things are difficult at the moment.\n\n' +
      'We want to make sure your supply isn\'t interrupted while we look into this. ' +
      'Is there anything at home, such as medical equipment, that we should know about? ' +
      'We can also look at extra support that may help.',
  },

  // No requests for documents (death certificate, probate) in the first reply.
  bereavement: {
    nextSteps: [
      'Pass the case to your specialist bereavement team if you have one.',
      STEP_PAUSE_COLLECTIONS,
      'Hold off sending new bills while the account is sorted out.',
      'Do not ask for documents (such as a death certificate) in your first reply.',
      STEP_CONSENT_NOTE,
    ],
    reply:
      'I\'m so sorry for your loss, and thank you for letting us know.\n\n' +
      'There\'s no need to rush with anything on the account. We can look at pausing bills while things are sorted, ' +
      'and we\'ll guide you through what happens next at a pace that suits you.',
  },

  financial: {
    nextSteps: [
      STEP_PAUSE_COLLECTIONS,
      'Discuss an affordable payment plan based on what the customer can realistically pay.',
      'Signpost free, independent debt advice: StepChange, National Debtline or Citizens Advice.',
      'Check whether the customer may be eligible for any support schemes, discounts or grants you offer.',
    ],
    reply:
      'Thank you for getting in touch, and for being open with us.\n\n' +
      'We can look at pausing any collection activity while we talk, and at a payment plan that works for you. ' +
      'If it would help, StepChange, National Debtline and Citizens Advice all offer free, confidential advice.',
  },

  // This category also covers confusion and memory problems, so the reply must
  // not assume a scam or suggest the customer can't manage on their own.
  scams: {
    nextSteps: [
      'Stop any pending account changes or payments until they are confirmed with the customer.',
      STEP_VERIFY_HELD,
      'Signpost Report Fraud (the service that replaced Action Fraud) for reporting fraud and scams in England, Wales and Northern Ireland. In Scotland, fraud is reported to Police Scotland.',
      'Ask whether the customer would like to add a trusted person to help manage the account.',
    ],
    reply:
      'Thank you for getting in touch. We\'re happy to go through anything on your account with you, step by step.\n\n' +
      'If anything doesn\'t look right, we can look at holding changes or payments until we\'ve checked them with you. ' +
      'As a general tip, it\'s always best to keep passwords, PINs and security codes to yourself. ' +
      'Some people also like to have someone they trust help with their account, and that\'s an option if you ever want it.',
  },

  disability: {
    nextSteps: [
      'Ask about the customer\'s communication needs and preferred formats (for example large print, braille or email).',
      STEP_PSR,
      'Make reasonable adjustments and record them on the account so every colleague can see them.',
    ],
    reply:
      'Thank you for getting in touch.\n\n' +
      'We want to make it as easy as possible for you to deal with us. ' +
      'Is there a way you\'d prefer us to contact you, or a format that works best for you, such as large print or email?',
  },
};

// ---------------------------------------------------------------------------
// Industry presets (issue #37)
// ---------------------------------------------------------------------------
//
// GUIDANCE above is the energy preset, unchanged. The other presets change
// only the wording that is about energy (the supply, power cuts, the
// Priority Services Register), and keep everything else: the abuse, scams
// and crisis wording is the same in every sector. Each preset below lists
// only what differs from energy. The rules at the top of this file apply to
// every word here: no labels, no presuming, no promises, no phone numbers.
//
// Sources (checked 1 Nov 2026; full links in ../shared/settings.js):
//   - Water: Ofwat's final "Priority Services Register standards" for
//     water companies in England and Wales (in force from 1 April 2025)
//     list "delivery of alternative water supplies during an interruption"
//     as a PSR service, and water companies note a need for a constant
//     supply, for example for home dialysis (Cambridge Water's PSR form; see
//     ../detection/psr.js). Household water cannot be cut off for unpaid
//     bills in England and Wales (Water Industry Act 1999), so the water
//     steps do not mention disconnection. WaterSure caps the bills of
//     metered households where someone gets a means-tested benefit and the
//     household uses a lot of water, either because of a medical condition
//     or because it is a large family; Wales runs its own scheme, WaterSure
//     Wales.
//   - Telecoms: Ofcom General Condition C5.3 asks providers to record the
//     needs of customers who may be vulnerable, and C5.11 requires a
//     priority fault repair service for disabled customers with a genuine
//     need for an urgent repair. Ofcom's guide
//     "Treating vulnerable customers fairly" (2020, updated 2022 for
//     customers in debt) recommends avoiding or limiting service
//     restrictions as a way to collect payment. There is no register.
//   - Financial services: FCA FG21/1 paragraphs 3.17 to 3.19 (record and
//     use what customers tell you about their needs) and 3.20 (data
//     protection: the TEXAS model asks for explicit consent OR appropriate
//     checks, and firms "need not rely on consent to process data"), and the
//     Consumer Duty. There is no register.

// The register step for each preset: the PSR offer where there is a
// register, a "record the needs" step where there is not.
const STEP_RECORD_FCA =
  'Record the customer\'s needs in line with FCA FG21/1, with their consent or after the appropriate checks, so they do not have to explain them again.';
const REGISTER_STEP = {
  energy: STEP_PSR,
  water: STEP_PSR,
  telecoms: STEP_CONSENT_NOTE,
  finance: STEP_RECORD_FCA,
};

// The last paragraph of the reply when there are PSR suggestions, or null
// when the preset has no register.
const PSR_REPLY_BY_PRESET = {
  energy: PSR_REPLY,
  water:
    'If it would help, we can add your household to our free Priority Services Register, ' +
    'which gives extra support such as deliveries of bottled water if your supply is interrupted. ' +
    'We\'ll only do this if you\'d like us to, so just let us know.',
  telecoms: null,
  finance: null,
};

// The per-category wording that differs from energy. A category not listed
// here uses the energy wording as it is.
const OVERRIDES = {
  water: {
    medical: {
      nextSteps: [
        STEP_PSR,
        'Ask whether anyone in the home needs a constant water supply for a medical reason (for example home dialysis), and note it on the account so they get priority help if the supply is interrupted.',
        STEP_CONSENT_NOTE,
      ],
      reply:
        'Thank you for letting us know, and I\'m sorry things are difficult at the moment.\n\n' +
        'Is there anyone at home who needs water for a medical reason, such as home dialysis? ' +
        'If so, please let us know, so we can plan for it if your supply is ever interrupted. ' +
        'We can also look at extra support that may help.',
    },
    financial: {
      nextSteps: [
        STEP_PAUSE_COLLECTIONS,
        'Discuss an affordable payment plan based on what the customer can realistically pay.',
        'Signpost free, independent debt advice: StepChange, National Debtline or Citizens Advice.',
        'Check whether the customer may be eligible for a social tariff, WaterSure or any other support you offer.',
      ],
    },
  },
  telecoms: {
    medical: {
      nextSteps: [
        'Avoid restricting or cutting off the service while the account is reviewed.',
        'Ask whether anyone in the home relies on their phone line or broadband, for example for a personal alarm or telecare, and note it on the account.',
        'If the customer is disabled and relies on the line, check whether they need priority fault repair.',
        STEP_CONSENT_NOTE,
      ],
      reply:
        'Thank you for letting us know, and I\'m sorry things are difficult at the moment.\n\n' +
        'Does anyone at home rely on your phone line or broadband, for example for a personal alarm? ' +
        'If so, please let us know, so we can take it into account. ' +
        'We can also look at extra support that may help.',
    },
    financial: {
      nextSteps: [
        STEP_PAUSE_COLLECTIONS,
        'Avoid restricting or cutting off the service while you agree a way forward with the customer.',
        'Discuss an affordable payment plan based on what the customer can realistically pay.',
        'Signpost free, independent debt advice: StepChange, National Debtline or Citizens Advice.',
        'Check whether the customer may be eligible for a social tariff or any other support you offer.',
      ],
    },
  },
  finance: {
    medical: {
      nextSteps: [
        'Ask whether their health affects how they would like to manage the account or be contacted, and make reasonable adjustments.',
        'Consider whether any collections, fees or account action should be paused while the account is reviewed.',
        STEP_RECORD_FCA,
      ],
      reply:
        'Thank you for letting us know, and I\'m sorry things are difficult at the moment.\n\n' +
        'We\'d like to make dealing with your account as easy as possible for you. ' +
        'Is there anything that would help, such as a different way of contacting you or more time? ' +
        'We can also look at extra support that may help.',
    },
  },
};

// A category's guidance under a preset: the override, with the energy
// wording for anything the override leaves out, and the energy register step
// swapped for the preset's own.
const categoryGuidance = (preset, category) => {
  const base = GUIDANCE[category];
  const override = (OVERRIDES[preset] && OVERRIDES[preset][category]) || {};
  const registerStep = REGISTER_STEP[preset] || STEP_PSR;
  return {
    nextSteps: (override.nextSteps || base.nextSteps).map((step) => (step === STEP_PSR ? registerStep : step)),
    reply: override.reply || base.reply,
  };
};

// Guidance for every preset, worked out once. GUIDANCE_BY_PRESET.energy has
// the same steps and replies as GUIDANCE.
export const GUIDANCE_BY_PRESET = Object.fromEntries(
  Object.keys(REGISTER_STEP).map((preset) => [
    preset,
    Object.fromEntries(Object.keys(GUIDANCE).map((category) => [category, categoryGuidance(preset, category)])),
  ])
);

// Known preset, or energy.
const presetOf = (preset) => (Object.hasOwn(REGISTER_STEP, preset) ? preset : 'energy');

/** The register step and PSR reply paragraph a preset uses (for tests). */
export const presetWording = (preset) => {
  const key = presetOf(preset);
  return { registerStep: REGISTER_STEP[key], psrReply: PSR_REPLY_BY_PRESET[key] };
};

// "Hi Sam," or "Hi there," when we do not have a usable name.
const greeting = (customerName) => {
  const name = typeof customerName === 'string' ? customerName.trim() : '';
  return `Hi ${name || 'there'},`;
};

// Plain category keys and signals without a confidence count as confident.
const isConfident = (s) => s.confidence !== 'low';

/**
 * Build guidance for a set of detected signals (the output of detectSignals).
 *
 * Returns { category, crisis, moderatedOnly, crisisStep, nextSteps, reply }:
 *   - category: the category the reply was chosen from (null if none);
 *   - crisis: true when any signal has the crisis flag;
 *   - moderatedOnly: true when the crisis flag comes only from a blocked AI
 *     check (signals with reason "moderated"), not from the ticket text;
 *   - crisisStep: CRISIS_STEP, or MODERATED_STEP when moderatedOnly, or null
 *     when there is no crisis;
 *   - nextSteps: steps from every category found (low confidence included),
 *     in priority order, no duplicates, with the crisis step first when it
 *     applies;
 *   - reply: the suggested reply, or '' when there are no known signals. It
 *     comes from the highest priority medium or high confidence signal, or
 *     from a low one only if there is nothing else. With a crisis signal it is
 *     CRISIS_REPLY, unless the chosen category is abuse.
 *
 * Blocked AI check: the moderation signal on its own (reason "moderated" and
 * no evidence) is not a finding, so its category adds no next steps and no
 * reply, and CRISIS_REPLY is never used for it. The agent gets MODERATED_STEP
 * and writes the reply after reading the ticket. When the moderation flag was
 * merged into a signal the rules really found (it has evidence), that
 * category's steps and reply stay, but the crisis step is still
 * MODERATED_STEP and there is still no CRISIS_REPLY.
 *
 * Priority Services Register: pass `psr` (the suggestions from ./psr.js).
 * When there is at least one, STEP_PSR is added to the next steps (if it is
 * not there already), and PSR_REPLY is added as the last paragraph of the
 * reply. PSR_REPLY is never added when any signal has the crisis flag
 * (including a blocked AI check), when abuse was found, or when the caller
 * passes `crisis: true`. The panel passes the stored top-level crisis flag
 * that way, because it shows the crisis banner when either flag is set, so
 * the PSR offer must never sit under that banner. `crisis` changes nothing
 * else in the guidance.
 */
export const buildGuidance = (signals, { customerName, psr, crisis: crisisFlag = false, preset } = {}) => {
  // Issue #37: the industry preset's wording (energy when not given).
  const key = presetOf(preset);
  const wording = GUIDANCE_BY_PRESET[key];
  const registerStep = REGISTER_STEP[key];
  const psrReply = PSR_REPLY_BY_PRESET[key];
  // Accept signal objects or plain category keys; ignore unknown categories
  // and anything that is not a list.
  const all = (Array.isArray(signals) ? signals : [])
    .map((s) => (typeof s === 'string' ? { category: s } : s))
    .filter((s) => s && typeof s === 'object' && Object.hasOwn(CATEGORIES, s.category));
  // A real crisis is one that does not come from a blocked AI check.
  const realCrisis = all.some((s) => s.crisis === true && !isModerated(s));
  const crisis = hasCrisis(all);
  const moderatedOnly = crisis && !realCrisis;
  // The moderation signal on its own says nothing about a category.
  const list = all.filter((s) => !isModerationOnly(s));
  const found = PRIORITY.filter((category) => list.some((s) => s.category === category));
  const confident = PRIORITY.filter((category) => list.some((s) => s.category === category && isConfident(s)));

  const crisisStep = realCrisis ? CRISIS_STEP : moderatedOnly ? MODERATED_STEP : null;
  const nextSteps = crisisStep ? [crisisStep] : [];
  for (const category of found) {
    for (let step of wording[category].nextSteps) {
      if (step === STEP_VERIFY_HELD && found.includes('abuse')) step = STEP_VERIFY_HELD_ABUSE;
      if (!nextSteps.includes(step)) nextSteps.push(step);
    }
  }

  const hasPsr = Array.isArray(psr) && psr.length > 0 && found.length > 0;
  // A preset with no register (psrReply null) never gets PSR suggestions;
  // this is a second guard.
  if (hasPsr && psrReply && !nextSteps.includes(registerStep)) nextSteps.push(registerStep);

  const category = confident[0] || found[0] || null;
  const body = realCrisis && category !== 'abuse' ? CRISIS_REPLY : category && wording[category].reply;
  const offerPsr = hasPsr && Boolean(psrReply) && !crisis && crisisFlag !== true && !found.includes('abuse');
  const reply = category ? `${greeting(customerName)}\n\n${body}${offerPsr ? `\n\n${psrReply}` : ''}` : '';
  return { category, crisis, moderatedOnly, crisisStep, nextSteps, reply };
};

/**
 * The next steps from buildGuidance, grouped by category for display in the
 * agent panel (issue #71). It never changes what a step says: every string in
 * `nextSteps` appears exactly once across the groups, and nothing else does.
 * The flat `nextSteps` stays the source of truth for the internal note, Rovo
 * and everything else.
 *
 * Returns [{ key, category, steps }] in this order:
 *   - key 'first' (category null): the crisis step or the blocked AI check
 *     step, when there is one;
 *   - one group per category, in the order of `signals` (most confident
 *     first), except that abuse always comes first: the scams step for an
 *     abuse case says "see the abuse steps above". A step that two categories
 *     share (for example "Pause collections") is listed once, under the first
 *     of them;
 *   - key 'other' (category null): any step left over, such as the register
 *     step added for Priority Services Register suggestions.
 * Groups with no steps are left out.
 */
export const groupNextSteps = (signals, nextSteps, { preset } = {}) => {
  const wording = GUIDANCE_BY_PRESET[presetOf(preset)];
  const steps = (Array.isArray(nextSteps) ? nextSteps : []).filter((s) => typeof s === 'string' && s);
  // The same signal clean-up as buildGuidance: known categories only, and the
  // blocked AI check on its own adds no category steps.
  const list = (Array.isArray(signals) ? signals : [])
    .map((s) => (typeof s === 'string' ? { category: s } : s))
    .filter((s) => s && typeof s === 'object' && Object.hasOwn(CATEGORIES, s.category))
    .filter((s) => !isModerationOnly(s));
  const order = [];
  for (const s of list) if (!order.includes(s.category)) order.push(s.category);
  const hasAbuse = order.includes('abuse');
  if (hasAbuse) order.sort((a, b) => (a === 'abuse' ? -1 : b === 'abuse' ? 1 : 0));

  // Take the candidates that are in `steps` and not yet in a group.
  const used = new Set();
  const take = (candidates) => {
    const picked = [];
    for (const step of candidates) {
      if (steps.includes(step) && !used.has(step)) {
        used.add(step);
        picked.push(step);
      }
    }
    return picked;
  };

  const groups = [];
  const first = take([CRISIS_STEP, MODERATED_STEP]);
  if (first.length) groups.push({ key: 'first', category: null, steps: first });
  for (const category of order) {
    const own = wording[category].nextSteps.map((step) => (step === STEP_VERIFY_HELD && hasAbuse ? STEP_VERIFY_HELD_ABUSE : step));
    const picked = take(own);
    if (picked.length) groups.push({ key: category, category, steps: picked });
  }
  // Whatever is left, in its original order: the register step, or a step
  // from a category that is not in `signals`.
  const rest = take(steps);
  if (rest.length) groups.push({ key: 'other', category: null, steps: rest });
  return groups;
};
