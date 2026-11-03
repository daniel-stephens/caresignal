// Convert Atlassian Document Format (ADF) to plain text.
//
// Jira Cloud REST API v3 returns rich-text fields such as `description` as an
// ADF tree: { type: 'doc', content: [{ type: 'paragraph', content: [...] }] }.
// Detection works on plain text, so we walk the tree and collect the text.
//
// Rules:
//   - `text` nodes contribute their text.
//   - `hardBreak` (Shift+Enter) becomes a newline.
//   - `mention` / `emoji` / `date` / `status` / inline cards contribute their
//     visible label, so a sentence around them still reads naturally.
//   - Block nodes (paragraphs, headings, list items, quotes, code blocks, table
//     cells...) end with a newline. The detector splits sentences on newlines,
//     so evidence snippets never run across two paragraphs.
//   - `null`/`undefined` (no description) gives an empty string, and a plain
//     string (e.g. REST API v2 or an email-created ticket) is returned as-is.

// Nodes that are laid out as their own block. A newline is added after each.
const BLOCK_NODES = new Set([
  'paragraph',
  'heading',
  'blockquote',
  'codeBlock',
  'listItem',
  'bulletList',
  'orderedList',
  'taskItem',
  'taskList',
  'decisionItem',
  'decisionList',
  'panel',
  'rule',
  'tableCell',
  'tableHeader',
  'tableRow',
  'table',
  'mediaSingle',
  'mediaGroup',
  'expand',
  'nestedExpand',
]);

// Walk one node (and its children), appending text pieces to `out`.
const walk = (node, out) => {
  if (node == null) return;
  if (typeof node === 'string') {
    out.push(node);
    return;
  }
  if (Array.isArray(node)) {
    node.forEach((child) => walk(child, out));
    return;
  }
  if (typeof node !== 'object') return;

  const attrs = node.attrs || {};
  switch (node.type) {
    case 'text':
      out.push(node.text || '');
      return;
    case 'hardBreak':
      out.push('\n');
      return;
    case 'mention':
      // attrs.text is usually "@Display Name"; fall back to a neutral token.
      out.push(attrs.text || '@user');
      return;
    case 'emoji':
      out.push(attrs.text || attrs.shortName || '');
      return;
    case 'date':
      out.push(attrs.timestamp ? new Date(Number(attrs.timestamp)).toISOString().slice(0, 10) : '');
      return;
    case 'status':
      out.push(attrs.text || '');
      return;
    case 'inlineCard':
    case 'blockCard':
    case 'embedCard':
      out.push(attrs.url || '');
      if (node.type !== 'inlineCard') out.push('\n');
      return;
    default:
      break;
  }

  walk(node.content, out);
  if (BLOCK_NODES.has(node.type)) out.push('\n');
};

/**
 * Turn an ADF document (or a plain string, or null) into plain text.
 * Runs of blank lines are collapsed and the result is trimmed.
 */
export const adfToText = (doc) => {
  if (doc == null) return '';
  if (typeof doc === 'string') return doc.trim();

  const out = [];
  walk(doc, out);
  return out
    .join('')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
};

// Media nodes: a photo, a file or a video. adfToText drops them.
const MEDIA_NODES = new Set(['media', 'mediaSingle', 'mediaGroup', 'mediaInline']);
// Node types adfToText reads: their text, their label or their children.
const READ_NODES = new Set([
  'doc',
  'text',
  'hardBreak',
  'mention',
  'emoji',
  'date',
  'status',
  'inlineCard',
  'blockCard',
  'embedCard',
  'layoutSection',
  'layoutColumn',
  ...BLOCK_NODES,
]);

/**
 * True when an ADF document holds something adfToText cannot show as text
 * (PR #52 review round 6, S1): a media node (a photo, file or video, also
 * inside a mediaSingle or mediaGroup), or a node of a type adfToText does
 * not know that has no children to read (an extension, a placeholder and the
 * like). A plain string or null holds nothing hidden.
 *
 * Used so a comment with an attachment never counts as a calm thank-you on a
 * ticket an agent marked as a support need: CareSignal cannot read the
 * attachment, so a person must look at it.
 */
export const hasUnreadContent = (node) => {
  if (node == null || typeof node !== 'object') return false;
  if (Array.isArray(node)) return node.some(hasUnreadContent);
  if (MEDIA_NODES.has(node.type)) return true;
  const children = Array.isArray(node.content) ? node.content : [];
  if (typeof node.type === 'string' && !READ_NODES.has(node.type) && children.length === 0) return true;
  return children.some(hasUnreadContent);
};
