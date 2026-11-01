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

import { CATEGORIES } from './rules.js';

// Reply priority, most urgent first. When a ticket has several signals, the
// reply comes from the first category here, and next steps are listed in this
// order. Abuse comes first because its reply is the only one that is safe to
// send if someone else reads the customer's messages.
export const PRIORITY = ['abuse', 'medical', 'bereavement', 'financial', 'scams', 'disability'];

// Steps that apply to more than one category share one string, so they are
// listed once when a ticket has several signals.
const STEP_PSR = 'Offer to add the customer to the Priority Services Register (with their consent) if they are not already on it.';
const STEP_PAUSE_COLLECTIONS = 'Pause collections and debt recovery while the account is reviewed.';
const STEP_CONSENT_NOTE = 'Record what the customer has told you (with their consent) so they do not have to explain it again.';

// Added before everything else when a medical signal's evidence suggests
// suicidal thoughts or self-harm.
export const CRISIS_STEP =
  'Urgent: follow your company\'s crisis and escalation procedure now. If the customer may be at risk, signpost Samaritans, who are available 24/7.';
const CRISIS_PATTERN = /\b(suicid(e|al)|kill myself|end my life|self[- ]harm|don'?t want to (live|be here))\b/i;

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
    ],
    reply:
      'Thank you for getting in touch. We\'d like to help with your account.\n\n' +
      'Could you let us know the best way and time for us to contact you? ' +
      'Just reply with what suits you, and we\'ll stick to that.',
  },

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
      'Pause bills and collections on the account while it is sorted out.',
      'Do not ask for documents (such as a death certificate) in your first reply.',
      STEP_CONSENT_NOTE,
    ],
    reply:
      'I\'m so sorry for your loss, and thank you for letting us know.\n\n' +
      'There\'s no rush with anything on the account. We can look at pausing bills while things are sorted, ' +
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

  scams: {
    nextSteps: [
      'Stop any pending account changes or payments until they are confirmed with the customer.',
      'Verify the customer only through contact details already held on the account, not details given in the message.',
      'Signpost Action Fraud for reporting fraud and scams.',
      'Ask whether the customer would like to add a trusted person to help manage the account.',
    ],
    reply:
      'Thank you for getting in touch. We can look at holding any changes or payments on your account until we\'ve checked them with you.\n\n' +
      'To be safe, please don\'t share passwords, PINs or security codes with anyone who contacts you out of the blue. ' +
      'If you\'d like someone you trust to help with your account, we can look at setting that up too.',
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

// "Hi Sam," or "Hi there," when we do not have a usable name.
const greeting = (customerName) => {
  const name = typeof customerName === 'string' ? customerName.trim() : '';
  return `Hi ${name || 'there'},`;
};

// True when any medical signal quotes words about suicide or self-harm.
const suggestsCrisis = (signals) =>
  signals.some((s) => s.category === 'medical' && (s.evidence || []).some((e) => CRISIS_PATTERN.test(e)));

/**
 * Build guidance for a set of detected signals (the output of detectSignals).
 *
 * Returns { category, nextSteps, reply }:
 *   - category: the category the reply was chosen from (null if none);
 *   - nextSteps: steps from every category found, in priority order, no
 *     duplicates, with the crisis step first when it applies;
 *   - reply: the suggested reply, or '' when there are no known signals.
 */
export const buildGuidance = (signals, { customerName } = {}) => {
  // Accept signal objects or plain category keys; ignore unknown categories.
  const list = (signals || []).map((s) => (typeof s === 'string' ? { category: s } : s)).filter((s) => s && CATEGORIES[s.category]);
  const found = PRIORITY.filter((category) => list.some((s) => s.category === category));

  const nextSteps = suggestsCrisis(list) ? [CRISIS_STEP] : [];
  for (const category of found) {
    for (const step of GUIDANCE[category].nextSteps) {
      if (!nextSteps.includes(step)) nextSteps.push(step);
    }
  }

  const category = found[0] || null;
  const reply = category ? `${greeting(customerName)}\n\n${GUIDANCE[category].reply}` : '';
  return { category, nextSteps, reply };
};
