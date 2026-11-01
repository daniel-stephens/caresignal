// Tests for ADF -> plain text. Run with `npm test` from app/.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

import { adfToText } from '../src/processing/adf.js';

const doc = (...content) => ({ type: 'doc', version: 1, content });
const p = (...content) => ({ type: 'paragraph', content });
const t = (text) => ({ type: 'text', text });

describe('adfToText', () => {
  test('null, undefined and empty documents give an empty string', () => {
    assert.equal(adfToText(null), '');
    assert.equal(adfToText(undefined), '');
    assert.equal(adfToText(doc()), '');
    assert.equal(adfToText({ type: 'doc', version: 1 }), '');
  });

  test('plain strings are returned trimmed', () => {
    assert.equal(adfToText('  my mum passed away  '), 'my mum passed away');
  });

  test('joins text nodes and separates paragraphs with newlines', () => {
    const text = adfToText(doc(p(t('Hello '), t('there.')), p(t('Second paragraph.'))));
    assert.equal(text, 'Hello there.\nSecond paragraph.');
  });

  test('hardBreak becomes a newline', () => {
    assert.equal(adfToText(doc(p(t('Line one'), { type: 'hardBreak' }, t('Line two')))), 'Line one\nLine two');
  });

  test('mentions use their display text, with a fallback', () => {
    const text = adfToText(
      doc(p(t('Hi '), { type: 'mention', attrs: { id: 'abc', text: '@Sam Agent' } }, t(', and '), { type: 'mention', attrs: { id: 'x' } }))
    );
    assert.equal(text, 'Hi @Sam Agent, and @user');
  });

  test('walks nested lists, quotes, panels and tables', () => {
    const text = adfToText(
      doc(
        { type: 'heading', attrs: { level: 2 }, content: [t('Account issue')] },
        {
          type: 'bulletList',
          content: [
            { type: 'listItem', content: [p(t('My husband died last month'))] },
            {
              type: 'listItem',
              content: [p(t('Nested:')), { type: 'orderedList', content: [{ type: 'listItem', content: [p(t('deep item'))] }] }],
            },
          ],
        },
        { type: 'blockquote', content: [p(t('quoted'))] },
        { type: 'panel', attrs: { panelType: 'info' }, content: [p(t('in a panel'))] },
        {
          type: 'table',
          content: [{ type: 'tableRow', content: [{ type: 'tableCell', content: [p(t('cell A'))] }, { type: 'tableCell', content: [p(t('cell B'))] }] }],
        }
      )
    );
    for (const piece of ['Account issue', 'My husband died last month', 'Nested:', 'deep item', 'quoted', 'in a panel', 'cell A', 'cell B']) {
      assert.ok(text.split('\n').includes(piece), `expected line "${piece}" in:\n${text}`);
    }
    assert.ok(!/\n{3,}/.test(text), 'blank-line runs are collapsed');
  });

  test('ignores unknown nodes and marks without throwing', () => {
    const text = adfToText(doc(p({ type: 'text', text: 'bold', marks: [{ type: 'strong' }] }, { type: 'mystery' }), { type: 'media', attrs: {} }));
    assert.equal(text, 'bold');
  });

  test('emoji and inline cards contribute readable text', () => {
    const text = adfToText(doc(p(t('Sad '), { type: 'emoji', attrs: { shortName: ':cry:', text: '😢' } }, t(' see '), { type: 'inlineCard', attrs: { url: 'https://example.com' } })));
    assert.equal(text, 'Sad 😢 see https://example.com');
  });
});
