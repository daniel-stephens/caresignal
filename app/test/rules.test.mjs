// Tests for the phrase-rule detector. Run with `npm test` from app/.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { CATEGORIES, CONFIDENCE_LEVELS, detectSignals, shouldEscalate, hasCrisis } from '../src/detection/rules.js';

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
    const started = Date.now();
    detectSignals(text);
    assert.ok(Date.now() - started < 2000, 'took too long');
  });
});
