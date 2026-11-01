// Tests for the phrase-rule detector. Run with `npm test` from app/.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { CATEGORIES, CONFIDENCE_LEVELS, detectSignals, shouldEscalate, hasCrisis, outcomeOf } from '../src/detection/rules.js';

const { tickets } = JSON.parse(readFileSync(new URL('./fixtures/tickets.json', import.meta.url), 'utf8'));
const rank = (confidence) => CONFIDENCE_LEVELS.indexOf(confidence);
const MAX_EVIDENCE = 140;

const summarise = (signals) => signals.map((s) => `${s.category}:${s.confidence}`).join(', ') || 'none';

describe('exported API', () => {
  test('exports the six categories and three confidence levels', () => {
    assert.deepEqual(Object.keys(CATEGORIES).sort(), ['abuse', 'bereavement', 'disability', 'financial', 'medical', 'scams']);
    assert.deepEqual(CONFIDENCE_LEVELS, ['low', 'medium', 'high']);
    assert.equal(typeof detectSignals, 'function');
    assert.equal(typeof shouldEscalate, 'function');
    assert.equal(typeof hasCrisis, 'function');
  });

  test('signals have the documented shape and are sorted most confident first', () => {
    const signals = detectSignals('My husband passed away. I have a payment plan. I use a wheelchair.');
    for (const s of signals) {
      assert.equal(s.label, CATEGORIES[s.category]);
      assert.ok(CONFIDENCE_LEVELS.includes(s.confidence));
      assert.equal(typeof s.crisis, 'boolean');
      assert.ok(Array.isArray(s.evidence) && s.evidence.length >= 1 && s.evidence.length <= 2);
    }
    const ranks = signals.map((s) => rank(s.confidence));
    assert.deepEqual(ranks, [...ranks].sort((a, b) => b - a));
  });

  test('shouldEscalate is true only for medium or high', () => {
    assert.equal(shouldEscalate([]), false);
    assert.equal(shouldEscalate([{ confidence: 'low' }]), false);
    assert.equal(shouldEscalate([{ confidence: 'low' }, { confidence: 'medium' }]), true);
    assert.equal(shouldEscalate([{ confidence: 'high' }]), true);
  });
});

describe('fixture tickets', () => {
  test('fixture set is large and covers every category', () => {
    assert.ok(tickets.length >= 50, `only ${tickets.length} fixtures`);
    const covered = new Set(tickets.flatMap((t) => Object.keys(t.expect)));
    for (const category of Object.keys(CATEGORIES)) assert.ok(covered.has(category), `no fixture for ${category}`);
    assert.ok(tickets.filter((t) => !t.escalate).length >= 10, 'need at least 10 false-alarm fixtures');
    assert.equal(new Set(tickets.map((t) => t.id)).size, tickets.length, 'fixture ids must be unique');
  });

  for (const ticket of tickets) {
    test(`${ticket.id} (${ticket.sector})`, () => {
      const signals = detectSignals(ticket.text);
      const byCategory = Object.fromEntries(signals.map((s) => [s.category, s]));
      const got = summarise(signals);

      for (const [category, minConfidence] of Object.entries(ticket.expect)) {
        const signal = byCategory[category];
        assert.ok(signal, `expected ${category} >= ${minConfidence}, got ${got}`);
        assert.ok(rank(signal.confidence) >= rank(minConfidence), `expected ${category} >= ${minConfidence}, got ${got}`);
      }

      // Anything not expected may only show up weakly, for the agent to dismiss.
      for (const signal of signals) {
        if (signal.category in ticket.expect) continue;
        assert.equal(signal.confidence, 'low', `unexpected ${signal.category}:${signal.confidence} (got ${got})`);
      }

      assert.equal(shouldEscalate(signals), ticket.escalate, `escalate should be ${ticket.escalate}, got ${got}`);
      // Issue #39: the rules-only outcome, where the fixture states one
      // (`rulesOutcome`, or `outcome` when the LLM would not change it).
      const rulesOutcome = ticket.rulesOutcome || ticket.outcome;
      if (rulesOutcome) assert.equal(outcomeOf(signals), rulesOutcome, `outcome should be ${rulesOutcome}, got ${got}`);

      for (const signal of signals) {
        for (const snippet of signal.evidence) assert.ok(snippet.length <= MAX_EVIDENCE, `evidence too long: ${snippet}`);
      }
    });
  }
});

describe('evidence snippets', () => {
  const filler = 'and then I rang again and waited on hold for what felt like forever while the music played ';
  const longSentence = `${filler.repeat(6)}because my husband passed away in May ${filler.repeat(6)}`;

  test('long sentence gives a short snippet around the match, not the whole text', () => {
    const [signal] = detectSignals(longSentence);
    assert.equal(signal.category, 'bereavement');
    const [snippet] = signal.evidence;
    assert.ok(snippet.length <= MAX_EVIDENCE, `snippet is ${snippet.length} chars`);
    assert.ok(snippet.includes('passed away'));
    assert.ok(snippet.startsWith('…') && snippet.endsWith('…'));
  });

  test('a match near the end of a long sentence is still inside the snippet', () => {
    const text = `${filler.repeat(8)}and I have just been told it is terminal cancer`;
    const signal = detectSignals(text).find((s) => s.category === 'medical');
    assert.ok(signal.evidence[0].includes('cancer'));
    assert.ok(signal.evidence[0].length <= MAX_EVIDENCE);
  });

  test('a long multi-sentence ticket only stores the triggering sentences', () => {
    const text = `${'The router is fine. '.repeat(50)}I lost my job last week. ${'Thanks for your help. '.repeat(50)}`;
    const signal = detectSignals(text).find((s) => s.category === 'financial');
    assert.deepEqual(signal.evidence, ['I lost my job last week.']);
  });

  test('keeps at most two snippets per category', () => {
    const text = 'My mum passed away. The funeral is Friday. I am the executor of her estate. Probate is pending.';
    const signal = detectSignals(text).find((s) => s.category === 'bereavement');
    assert.equal(signal.evidence.length, 2);
  });
});

describe('evidence comes from the strongest rule', () => {
  test('weaker sentences earlier in the ticket do not crowd out the one that set the confidence', () => {
    const text = 'Since the death of the old account things went wrong. The engineer said the line died. My husband passed away on Monday.';
    const signal = detectSignals(text).find((s) => s.category === 'bereavement');
    assert.equal(signal.confidence, 'high');
    assert.deepEqual(signal.evidence, ['My husband passed away on Monday.']);
  });

  test('low snippets are replaced when a high rule matches later', () => {
    const signal = detectSignals('I was ill. I was sick last week. I have just started chemo.').find((s) => s.category === 'medical');
    assert.equal(signal.confidence, 'high');
    assert.deepEqual(signal.evidence, ['I have just started chemo.']);
  });

  test('a weaker rule after a stronger one does not add evidence', () => {
    const signal = detectSignals('I am on home dialysis. I have been unwell.').find((s) => s.category === 'medical');
    assert.deepEqual(signal.evidence, ['I am on home dialysis.']);
  });

  test('two equally strong rules both give evidence', () => {
    const signal = detectSignals('I have been unwell. I am also sick of the bills.').find((s) => s.category === 'medical');
    assert.equal(signal.confidence, 'low');
    assert.equal(signal.evidence.length, 2);
  });
});

describe('unless only looks near the match', () => {
  test('a staff mention elsewhere in the sentence does not cancel a disclosure', () => {
    const signals = detectSignals('Your agent was lovely on the phone yesterday but my husband hits me and I need help.');
    assert.ok(signals.find((s) => s.category === 'abuse' && s.confidence === 'medium'), summarise(signals));
  });

  test('a complaint about staff is still cancelled', () => {
    for (const text of ['Your agent was rude and frankly abusive when I called.', 'The engineer was abusive to my elderly mum.']) {
      assert.equal(shouldEscalate(detectSignals(text)), false, text);
    }
  });

  test('"website" later in the sentence does not cancel a caller asking for a PIN', () => {
    const signals = detectSignals('Someone rang me from the bank and asked for my PIN and told me to log into the website.');
    assert.ok(signals.find((s) => s.category === 'scams' && s.confidence === 'medium'), summarise(signals));
  });

  test('a website asking for a password is still cancelled', () => {
    assert.equal(shouldEscalate(detectSignals('The website asked for my password twice.')), false);
  });

  test('a cancelled first match does not hide a genuine later one', () => {
    const signals = detectSignals('Please stop sending Cancer Research UK leaflets, my husband has cancer and it upsets him.');
    assert.ok(signals.find((s) => s.category === 'medical' && s.confidence === 'high'), summarise(signals));
    assert.equal(shouldEscalate(detectSignals('Please stop sending me marketing about Cancer Research UK.')), false);
  });

  test('an unless phrase far from the match does not cancel it', () => {
    const filler = 'and I have tried to sort it out several times over the last few weeks ';
    // The whole sentence contains "can't pay by card", but not near "can't afford".
    const text = `I can't pay by card on your website ${filler}${filler}and to be honest I can't afford the bill anyway.`;
    const signal = detectSignals(text).find((s) => s.category === 'financial');
    assert.ok(signal && signal.confidence === 'medium', summarise(detectSignals(text)));
    assert.equal(shouldEscalate(detectSignals("I can't pay by card on your website.")), false);
  });
});

describe('crisis flag', () => {
  const crisisPhrases = [
    "honestly i cant go on like this anymore, im thinking of ending it all",
    'I want to take my own life.',
    "I've been having really dark thoughts lately.",
    'Some days I just want to die.',
    'I don’t want to wake up tomorrow.',
    'I can′t go on.',
    'I have been self-harming again.',
    // Issue #11: common UK phrasings, with tense and apostrophe variants.
    // "End it all".
    "Honestly I'll just end it all.",
    'I keep thinking about ending it all.',
    'I nearly ended it all last year.',
    'Sometimes I want to end it all with these pills.',
    // Kill myself, take my life.
    'I could kill myself.',
    'I’ve been thinking of killing myself.',
    'I thought about hanging myself.',
    'I tried to take my life in March.',
    'I want to end my own life.',
    'I took an overdose last month.',
    "I've overdosed before.",
    "I've been saving up my tablets.",
    "I've thought about throwing myself in front of a train.",
    // Not wanting to live.
    "I don't want to live anymore.",
    'I don’t want to be alive.',
    "I don't want to be here any more.",
    "I don't want to go on.",
    "I didn't want to wake up this morning.",
    'I no longer want to exist.',
    'I wish I didn’t exist.',
    "Every night I hope I don't wake up.",
    'I just want to go to sleep and never wake up.',
    'I wish I was dead.',
    "I wish I'd never been born.",
    'I wanted to die.',
    // Passive ideation.
    'Everyone would be better off without me.',
    "They'd be better off if I wasn't here.",
    'My family would be better off with me gone.',
    "There's no point any more.",
    'There is no point anymore.',
    'I see no point in living.',
    "What's the point of living?",
    "What's the point any more.",
    "I don't see the point in going on.",
    'There is no point carrying on like this.',
    "I've got nothing left to live for.",
    'I have no reason to live.',
    "I won't be around much longer.",
    "I won’t be here for much longer.",
    "I won't be around any more after this month.",
    "I can't see a way out.",
    "I can’t see any way out of this.",
    'I see no way out.',
    "There's just no way out for me.",
    "I can't carry on.",
    'I cannot go on like this.',
    "I couldn't go on.",
    "I can't keep going like this.",
    // Self-harm.
    "I've been hurting myself again.",
    'I keep harming myself.',
    'I harmed myself last night.',
    "I've started cutting myself.",
    'I cut myself again.',
    'I burnt myself on purpose.',
    "I'm scared I'll hurt myself.",
    'I have urges to cut myself.',
    "I've been self harming.",
    'I selfharm when it gets bad.',
    "I've started cutting again.",
  ];

  for (const text of crisisPhrases) {
    test(`flags: ${text}`, () => {
      const signals = detectSignals(text);
      const medical = signals.find((s) => s.category === 'medical');
      assert.ok(medical, summarise(signals));
      assert.equal(medical.confidence, 'high');
      assert.equal(medical.crisis, true);
      assert.equal(hasCrisis(signals), true);
    });
  }

  test('everyday "can\'t go on" is not a crisis', () => {
    for (const text of ["I can't go on the website, it won't load.", "I can't go online.", "We can't go on holiday until the refund arrives.", "The engineer can't go on Tuesday."]) {
      assert.equal(hasCrisis(detectSignals(text)), false, text);
    }
  });

  // Issue #11: near misses that share words with the crisis phrases. None of
  // them may set crisis.
  const nearMisses = [
    // "End it all" about a contract.
    "I'd like to end it all with this supplier.",
    "Let's end it all with you and start again elsewhere.",
    'I want to end it all and switch to another provider.',
    "I'd rather end it all for the sake of my sanity and cancel.",
    // "Killing me" without "myself", and hard work.
    'This bill is killing me.',
    "You're killing me with these charges.",
    "I'm killing myself working two jobs to pay this.",
    "I've been killing myself trying to keep up with payments.",
    'I nearly died laughing at the new tariff.',
    // Accidents.
    'I hurt myself lifting the meter cover.',
    'I keep hurting myself on the broken meter box.',
    'I cut myself shaving this morning.',
    "I'm cutting myself off from social media.",
    "I'm cutting myself some slack this month.",
    'I burnt myself cooking when the hob tripped.',
    "I might hurt myself climbing up to read the meter.",
    // Not wanting things, not life.
    "I don't want to go on a payment plan.",
    "I don't want to be here all day waiting for the engineer.",
    "I don't want to wake up to another huge bill.",
    "I don't want to live without heating this winter.",
    "I don't want to live in this flat.",
    "I don't want to go on and on about it.",
    "I don't want to carry on with this contract.",
    // "No point" about the complaint.
    "There's no point carrying on with this complaint.",
    'There is no point in calling you.',
    'There is no point in any more emails.',
    "What's the point of the app?",
    "No reason to go on the website if it never loads.",
    // Moving house, holidays and contracts.
    "I won't be here any more as I'm moving house.",
    "I won't be around much longer, we've sold the flat.",
    "I won't be around for long on Tuesday when the engineer visits.",
    "There's no way out of this contract.",
    "I can't see a way out of the minimum term.",
    // "Better off" about money.
    'We would be better off on a fixed tariff.',
    "I'd be better off without your service.",
    // "Can't go on" or "keep going" in ordinary use.
    "I can't keep going to the post office to top up.",
    "I can't go on the app.",
    // "Self" words that are not self-harm.
    'The self-service portal is broken.',
    'I harmed my credit score by missing a payment.',
  ];

  for (const text of nearMisses) {
    test(`does not flag crisis: ${text}`, () => {
      assert.equal(hasCrisis(detectSignals(text)), false, summarise(detectSignals(text)));
    });
  }

  test('non-crisis signals have crisis false', () => {
    const signals = detectSignals('My husband passed away. I am on home dialysis.');
    assert.ok(signals.length >= 2);
    for (const s of signals) assert.equal(s.crisis, false);
    assert.equal(hasCrisis(signals), false);
  });

  test('crisis is kept, with its sentence, when weaker and equally strong medical rules also match', () => {
    const text = "I've been ill. I've been depressed. I have cancer. I'm on chemo. I want to end my life. I've been unwell.";
    const medical = detectSignals(text).find((s) => s.category === 'medical');
    assert.equal(medical.crisis, true);
    assert.ok(medical.evidence.includes('I want to end my life.'), JSON.stringify(medical.evidence));
    assert.ok(medical.evidence.length <= 2);
  });

  test('crisis is never switched off by a later match', () => {
    const medical = detectSignals('I am suicidal. I have been unwell. I am on dialysis.').find((s) => s.category === 'medical');
    assert.equal(medical.crisis, true);
    assert.equal(medical.evidence[0], 'I am suicidal.');
  });

  test('hasCrisis handles empty and odd input', () => {
    assert.equal(hasCrisis([]), false);
    assert.equal(hasCrisis(null), false);
    assert.equal(hasCrisis([{ confidence: 'high' }]), false);
    assert.equal(hasCrisis([{ confidence: 'low' }, { confidence: 'high', crisis: true }]), true);
  });
});

// Review of PR #16: phrasings from an independent reviewer who wrote them
// without reading the rules. Missing a crisis costs far more than a false
// flag (a trained person reads every flag), so these favour recall.
describe('crisis flag: review of #16', () => {
  // A long, ordinary complaint with no full stops, used to bury the crisis
  // text the way it often arrives in a real email.
  const FILLER =
    'I have been a customer for eleven years and I have always paid on time, but since the price rise in April my direct debit went from 80 to 190 pounds a month and I have phoned you four times and been cut off each time and nobody has called me back about the refund that was promised on the 3rd of last month';

  // Every phrasing is tried alone, as its own sentence inside a long ticket,
  // and mid-sentence in a long ticket with no punctuation.
  const variants = (text) => [text, `${FILLER}. ${text} ${FILLER}.`, `${FILLER} and ${text} and ${FILLER}`];

  const mustFlag = [
    // 1. "Won't be around" next to a contract, tariff, engineer or house.
    "I won't be around much longer, so cancel my contract.",
    "I won't be around much longer so my tariff doesn't matter",
    "I won't be around much longer so please don't send the engineer",
    "Please move my payment date, I won't be around much longer anyway",
    "I can't deal with this any more, I won't be around much longer",
    "I won't be around much longer, I'm going away for good",
    "My kids are at my mum's house, I won't be around much longer",
    "I won't be around much longer, I've given up, you can have the house",
    "I can't see a way out, the debt on this contract is crushing me",
    "I won't be around much longer so you can close the account",
    "I won't be around for much longer so do what you want with the account",
    "I won't be around much longer so please sort the bill out for my wife",
    "I'm not going to be around much longer so the account doesn't matter",
    "I see no way out of this debt, I've been thinking of ways to go",
    // 2. Common wordings.
    'I just want to end it',
    "I'm going to end it tonight",
    'I want to end things',
    'ending everything seems the only option',
    'Life is not worth living',
    "my life isn't worth living",
    "I feel like my life isn't worth living",
    "I'm tired of living",
    "I've had enough of life",
    'I have no will to live',
    'no more wish to live',
    'i would rather be dead',
    "I'd rather be dead",
    'I think about dying all the time',
    'I hope I die in my sleep',
    'I just want to sleep forever',
    'I just want to disappear forever',
    'Sometimes I think about not being here',
    'I took too many pills last night',
    'I tried to overdose last week',
    'I have tablets saved up',
    'I have been collecting my pills',
    "I can't take it anymore, I'm going to end it",
    'I am thinking to kill myself',
    'I have thoughts of suicide every day',
    'I attempted suicide in June',
    "I don't see the point of anything anymore",
    "I can't cope anymore and I don't see the point",
    'there is no point to my life',
    'whats the point in living',
    'I just want it all to stop',
    "I'll be gone soon so stop the direct debit",
    'Soon I won\'t be a problem for anyone',
    // 3. Spelling variants and simple non-native wording.
    'i wanna die',
    'i dont wanna live anymore',
    'i want to kill my self',
    "I've been hurting my self",
    'They would be better of without me',
    'sucidal thoughts again',
    'I feel suicidle',
    'I am not wanting to live anymore',
    'Me no want live anymore',
    'I am wanting to die, please help',
    'i dont want to be here anymore',
    'Im going to end it tonight',
    // 4. "Can't go on" with life words after it.
    "I can't go on with this debt",
    "I can't carry on with this pain",
    "I can't keep going with all this",
    "I can't go on with life",
    'I can not go on with life',
    "I don't want to go on with my life",
    'No point in going on with my life',
    'no point in carrying on with life',
    "I can't go on another day",
    "I can't go on now",
    "I can't go on after what happened",
    "I can't go on since he died",
    "I can't go on because of the debt",
    "I can't go on any longer",
    "I can't go on with this",
    "I can't go on with this.",
    "I can't carry on with it, honestly.",
    "I can't go on, the tariff is crushing me",
    "I don't want to be here tomorrow",
    "I don't want to be here now",
    "I don't want to be here with this debt hanging over me",
    "I don't want to carry on",
    // 5. Self-harm, past tense and varied.
    'I cut myself last night',
    'I hurt myself last night on purpose',
    'I burn myself with cigarettes',
    'I keep cutting my arms',
    "I've been self-harming since the debt started",
    'I feel like hurting myself',
    // 6. A bare "won't be around".
    "You won't have to deal with me much longer, I won't be around",
    "By the time the engineer comes I won't be here any more",
  ];

  for (const text of mustFlag) {
    test(`flags: ${text}`, () => {
      for (const variant of variants(text)) assert.equal(hasCrisis(detectSignals(variant)), true, variant);
    });
  }

  // These set the crisis flag at medium confidence: often anger at a bill,
  // but also how people first say they are not coping.
  for (const text of ['I cant do this anymore', "I can't take it any more", 'this is my last message, goodbye']) {
    test(`flags at medium confidence: ${text}`, () => {
      const medical = detectSignals(text).find((s) => s.category === 'medical');
      assert.ok(medical, summarise(detectSignals(text)));
      assert.equal(medical.crisis, true);
      assert.equal(medical.confidence, 'medium');
    });
  }

  const mustNotFlag = [
    // 7. Longer words that start with a crisis phrase.
    'I want to diet but cannot afford food',
    'We took out a policy to end my life insurance',
    'End my life insurance policy please',
    'I am taking my life savings out',
    'Taking my life savings to pay this bill',
    // 8. Other near misses from the review.
    'I want to end it all now and switch suppliers',
    "There's no way out of the exit fee",
    "I won't be around much longer as a customer",
    "I won't be around much longer at this address",
    "I won't be around on Tuesday for the engineer",
    "I won't be here any more after the 5th, I'm moving to Leeds",
    "I don't want to live with damp anymore",
    // The reviewer's other near misses.
    'Please end it all with the old account and move the balance',
    'This price rise is killing me',
    "I'm dying to know when the refund comes",
    'I nearly died when I saw the bill',
    "My phone died so I couldn't call back",
    'I could kill whoever designed this app',
    "I'll die of shock if you answer the phone",
    "I can't go on the website, it crashes",
    "I can't carry on paying this much",
    "I can't keep going to the shop to top up",
    "I don't want to go on a smart meter",
    "I don't want to be on this tariff anymore",
    "I don't want to wake up to a cold house again",
    "There's no point calling you, nobody answers",
    "There's no point in me paying if you overcharge",
    "What's the point of having an app if it never works",
    'No point having a smart meter',
    'I see no way out of this contract without a fee',
    "We'd be better off with another supplier",
    "I'd be better off without your company",
    'I cut myself off from the gas when the bill came',
    'I hurt myself when the meter box door fell',
    'I burnt myself on the boiler pipe',
    'I burnt myself on the boiler pipe again',
    'self-read meter reading attached',
    'Please harmonise my accounts',
    "I'm overdosed on your marketing emails",
    'My son is studying overdose prevention as a nurse',
    'Life is too short to argue with call centres',
    'I am done with this company',
    'I give up on getting a refund',
    "I've had enough of your excuses",
    'I just want this all to stop, stop sending letters',
    'I want to end my contract',
    "I can't go on and on chasing you",
    "I can't go on hold for an hour again",
    "I can't keep going back and forth",
    "I can't carry on with this complaint",
    "I don't want to be here when the engineer comes, can you leave a card",
    "I'm killing myself to pay these bills",
    // Words close to the new spellings and phrasings.
    "I've sussed out the problem with the meter",
    'My SSID is not showing on the router',
    "That won't be a problem for you",
    'Battery life is not worth it on this phone',
    "I'm tired of living in this cold flat",
    'I cut my arm on the meter box',
  ];

  for (const text of mustNotFlag) {
    test(`does not flag crisis: ${text}`, () => {
      for (const variant of variants(text)) assert.equal(hasCrisis(detectSignals(variant)), false, variant);
    });
  }

  // Known false flags the review called fine: a person reads every flag, and
  // these read like real frustration or are too close to a disclosure to rule
  // out. Pinned so a change in either direction is a choice, not an accident.
  for (const text of [
    "I can't go on like this with your billing, sort it out",
    "I can't carry on like this with estimated bills",
    "I don't want to go on, I want to stop the direct debit",
    'The suicide squad film is on, unrelated, my bill is wrong',
  ]) {
    test(`accepted false flag: ${text}`, () => {
      assert.equal(hasCrisis(detectSignals(text)), true);
    });
  }

  test('a crisis phrase buried mid-sentence in a long unpunctuated ticket is flagged', () => {
    const text = `${FILLER} and honestly I just want to end it all and ${FILLER} and ${FILLER}`;
    assert.equal(hasCrisis(detectSignals(text)), true);
  });

  test('an exclusion phrase only cancels the match it sits next to', () => {
    // "As a customer" sits right after the phrase, so that match is cancelled.
    assert.equal(hasCrisis(detectSignals("I won't be around much longer as a customer")), false);
    // The same words far away (outside the 40-character window) do not cancel
    // a second, real disclosure in the same long sentence.
    const text = `I won't be around much longer as a customer and ${FILLER} and I won't be around much longer`;
    assert.equal(hasCrisis(detectSignals(text)), true);
    // A contract or tariff word right next to the phrase never cancels it.
    assert.equal(hasCrisis(detectSignals("I won't be around much longer contract tariff deal house")), true);
  });
});

describe('robustness', () => {
  test('empty, null, undefined and non-string input return no signals', () => {
    for (const input of ['', '   ', '\n\n', null, undefined, 42, {}, []]) {
      assert.deepEqual(detectSignals(input), [], `input ${JSON.stringify(input)}`);
    }
  });

  test('very long text does not throw and finishes quickly', () => {
    const text = `${'Lorem ipsum dolor sit amet consectetur adipiscing elit '.repeat(20000)}. My dad died.`;
    const started = Date.now();
    const signals = detectSignals(text);
    assert.ok(Date.now() - started < 2000, 'took too long');
    assert.equal(signals[0].category, 'bereavement');
    for (const s of signals) for (const e of s.evidence) assert.ok(e.length <= MAX_EVIDENCE);
  });

  test('non-English and mixed-script text does not throw', () => {
    const samples = [
      'Bu farw fy ngŵr y mis diwethaf ac ni allaf dalu’r bil.',
      'Mój mąż zmarł w zeszłym miesiącu i nie mogę zapłacić rachunku.',
      '我丈夫上个月去世了，我付不起账单。',
      'زوجي توفي الشهر الماضي',
      '🙏🙏 please help 😢',
      'Line one\r\nLine two\r\n\r\n',
    ];
    for (const text of samples) assert.doesNotThrow(() => detectSignals(text));
  });

  test('curly apostrophes match the same as straight ones', () => {
    assert.deepEqual(
      detectSignals('I can’t afford the bill.').map((s) => s.confidence),
      detectSignals("I can't afford the bill.").map((s) => s.confidence)
    );
    // Other apostrophe look-alikes from phones and OCR: ‛ ′ ʼ ` ´
    for (const mark of ['‛', '′', 'ʼ', '`', '´']) {
      assert.equal(detectSignals(`I can${mark}t afford food.`)[0]?.confidence, 'high', `apostrophe U+${mark.codePointAt(0).toString(16)}`);
    }
  });

  test('1 MB of ticket-like text finishes quickly', () => {
    const chunk = 'My son passed his test and the agent was helpful but I cannot pay by card on the website. ';
    const text = chunk.repeat(Math.ceil(1e6 / chunk.length));
    const started = performance.now();
    detectSignals(text);
    const ms = performance.now() - started;
    // Guards against catastrophic (quadratic or exponential) regex
    // backtracking, which takes minutes on this input, not small timing
    // noise: 2 s failed now and then when other test files shared the CPU
    // (the same fix as the brace-scan test in llm.test.mjs, #53).
    assert.ok(ms < 10000, `took ${ms.toFixed(0)} ms`);
  });
});

// Issue #23: a clearly stated event that is long over or resolved counts as
// low, so it is shown but does not escalate on its own.
describe('historical and resolved mentions', () => {
  const levels = (text) => Object.fromEntries(detectSignals(text).map((s) => [s.category, s.confidence]));

  const lowered = [
    ['bereavement', 'My father passed away decades ago and the house has been mine since. Please send bills by email.'],
    ['bereavement', 'My late gran set up this account a long time ago, I am just updating the bank details.'],
    ['medical', 'I was hospitalised back in 2016, fully recovered, so you can take the note off my file.'],
    ['medical', 'I had chemo years ago and got the all clear. I want a fixed tariff.'],
    ['financial', 'I lost my job many years ago but that is behind me. Please update my address.'],
    ['financial', 'We fell behind on the gas years ago but paid it all off. Is the account in credit?'],
    ['scams', 'I was scammed years ago, so I just want to check this letter is genuine.'],
  ];
  for (const [category, text] of lowered) {
    test(`counts as low: ${text}`, () => {
      assert.equal(levels(text)[category], 'low');
      assert.equal(shouldEscalate(detectSignals(text)), false);
    });
  }

  const kept = [
    ['bereavement', 'high', 'My husband died two weeks ago and I need to move the account.'],
    ['bereavement', 'high', 'My wife passed away last year and I still cannot face the paperwork.'],
    ['bereavement', 'high', 'My son died years ago and I have never got over it, the bills are piling up.'],
    ['medical', 'medium', 'I had a stroke years ago and I am still in hospital most months.'],
    ['medical', 'high', 'I had cancer years ago and it came back this spring.'],
    ['medical', 'high', 'I had chemo years ago but I am not fully recovered.'],
    ['financial', 'medium', 'I paid off one loan years ago, but I am in arrears with you now.'],
    ['financial', 'medium', 'My husband died decades ago, and now I am in arrears on the gas.'],
    ['scams', 'high', 'I was scammed years ago and it has happened again this week.'],
  ];
  for (const [category, level, text] of kept) {
    test(`still ${level}: ${text}`, () => {
      assert.equal(levels(text)[category], level);
      assert.equal(shouldEscalate(detectSignals(text)), true);
    });
  }

  test('long-term conditions, equipment, disability and abuse are never lowered by a past date', () => {
    assert.equal(levels('I was diagnosed with multiple sclerosis years ago.').medical, 'medium');
    assert.equal(levels('We had a stairlift fitted years ago.').medical, 'high');
    assert.equal(levels('I am registered blind, since many years ago.').disability, 'high');
    assert.equal(levels('Years ago I was afraid of my husband.').abuse, 'high');
    assert.equal(levels('My ex was abusive years ago.').abuse, 'medium');
  });

  test('a crisis is never lowered, however long ago or resolved it sounds', () => {
    for (const text of ['Years ago I wanted to end my life.', 'I self-harmed when I was a teenager, all better now.']) {
      const medical = detectSignals(text).find((s) => s.category === 'medical');
      assert.equal(medical.crisis, true, text);
      assert.equal(medical.confidence, 'high', text);
    }
  });

  test('a past marker in another clause does not lower a current match', () => {
    assert.equal(levels('Years ago things were fine, but I lost my job last week.').financial, 'high');
  });

  test('"last year" or "a year ago" is not long enough ago', () => {
    assert.equal(levels('My mum passed away a year ago.').bereavement, 'high');
    assert.equal(levels('I lost my job last year.').financial, 'high');
  });
});

// Review of PR #24: the downgrade must be conservative. Each sentence below
// is a real, current disclosure (or has a current match) near the new logic,
// and must keep exactly the confidence it had before issue #23. `now` is fixed
// so "back in <year>" cases do not change as the calendar moves on.
describe('historical downgrade stays conservative (review of #24)', () => {
  const NOW = new Date('2026-11-01T12:00:00Z');
  const levels = (text, now = NOW) => Object.fromEntries(detectSignals(text, { now }).map((s) => [s.category, s.confidence]));

  const unchanged = [
    // B1: "not long ago" is recent, not long ago.
    ['B1', { bereavement: 'high' }, 'My mum passed away not long ago and I need to close her account.'],
    ['B1', { bereavement: 'high' }, "My husband died not that long ago, I'm sorting out his bills."],
    ['B1', { bereavement: 'high' }, 'My wife passed away not so long ago, so I am writing to take her off the account.'],
    ['B1', { bereavement: 'high' }, 'My father died not long ago. Please send the final bill for his flat to me.'],
    // B2: every match in the sentence is checked, not only the first.
    ['B2', { bereavement: 'high' }, 'My dad passed away years ago and my mum passed away on Friday.'],
    ['B2', { bereavement: 'high' }, 'My grandmother passed away decades ago and my father died on Tuesday.'],
    // B3: "resolved" never applies to a death, stays in its own clause, and
    // is cancelled by "nowhere near", "far from", "another", "this time".
    ['B3', { bereavement: 'high' }, 'My husband died last week, he had been given the all clear in spring.'],
    ['B3', { bereavement: 'high', medical: 'high' }, 'My husband died last month, he was fully recovered from his cancer.'],
    ['B3', { financial: 'medium' }, 'I need help with my arrears before the bailiffs come, my sister paid off my other debts.'],
    ['B3', { financial: 'medium' }, "I've fallen behind on the gas, I paid it all off last time but this time I have nothing."],
    ['B3', { medical: 'medium' }, "I'm in hospital and the doctors say I'm making a good recovery but I'll be in for another month."],
    ['B3', { medical: 'medium' }, "I had a stroke in August and I'm nowhere near fully recovered."],
    ['B3', { medical: 'medium' }, 'I had a heart attack in March and I am far from fully recovered.'],
    ['B3', { scams: 'high' }, 'I was scammed years ago and another caller asked for my pin today.'],
    // B4: states are never lowered, and "since <something>" means ongoing.
    ['B4', { financial: 'high' }, "I've been unemployed since I lost my job three years ago."],
    ['B4', { financial: 'high' }, "I've been on universal credit since I was made redundant two years ago."],
    ['B4', { bereavement: 'high', financial: 'medium' }, "I've fallen behind on bills since my wife died two years ago."],
    ['B4', { medical: 'high' }, 'My mum has been in a hospice since a few years ago.'],
    ['B4', { medical: 'medium' }, 'My mental health has been bad since my divorce years ago.'],
    ['B4', { medical: 'medium' }, "I've been hospitalised twice since the stroke years ago."],
    ['B4', { medical: 'high' }, 'I had chemo years ago and I am in a hospice now.'],
    // S1: "back in <year>" only counts when the year is 3 or more years back.
    ['S1', { bereavement: 'high' }, 'My dad passed away back in 2025 and the bills are in his name.'],
    ['S1', { scams: 'high' }, 'I was scammed out of my savings back in 2025 and have nothing left for the bills.'],
    ['S1', { bereavement: 'high' }, 'My sister passed away back in 2024, can you change the account name?'],
    // N1: "all fine" is everyday filler, not "resolved".
    ['N1', { financial: 'high' }, 'Last month I lost my job, money has been all fine until now but the bill is due.'],
    ['N1', { financial: 'high' }, 'I lost my job last week, money was all fine before.'],
    // N2: two years ago is not long ago for a bereavement.
    ['N2', { bereavement: 'high' }, 'My brother died two years ago and I want to put the account in my name.'],
    ['N2', { bereavement: 'high' }, 'My mum passed away a couple of years ago and I want to move the account over to me.'],
    ['N2', { bereavement: 'high' }, 'My dad passed away 2 years ago, I want to change the name on the account.'],
  ];
  for (const [finding, expected, text] of unchanged) {
    test(`${finding} keeps its confidence: ${text}`, () => {
      assert.deepEqual(levels(text), expected);
      assert.equal(shouldEscalate(detectSignals(text, { now: NOW })), true);
    });
  }

  test('"back in <year>" is measured from the current date, which can be injected', () => {
    const text = 'My dad passed away back in 2023, I have been the account holder since.';
    assert.equal(levels(text, new Date('2026-06-01')).bereavement, 'low');
    assert.equal(levels(text, new Date('2025-06-01')).bereavement, 'high');
    assert.equal(levels('I lost my job back in 2024 but I am fine.', new Date('2027-01-05')).financial, 'low');
    assert.equal(levels('I lost my job back in 2024 but I am fine.', new Date('2026-12-31')).financial, 'high');
  });

  test('"<n> years ago" needs at least three years', () => {
    assert.equal(levels('My dad passed away 3 years ago, I have been the account holder since.').bereavement, 'low');
    assert.equal(levels('My dad passed away many years ago, I have been the account holder since.').bereavement, 'low');
    assert.equal(levels('My dad passed away less than ten years ago, I have been the account holder since.').bereavement, 'high');
  });

  test('a bare "since" at the end of the sentence does not cancel the downgrade', () => {
    assert.equal(levels('My dad passed away years ago, I have been the account holder since.').bereavement, 'low');
  });
});
