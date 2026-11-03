// CareSignal agent panel (jira:issuePanel, UI Kit). Uses only @forge/react
// components. All data comes from the resolvers in ../resolvers/panel.js,
// and the customer history from ../resolvers/history.js.

import React, { useCallback, useEffect, useRef, useState } from 'react';
import ForgeReconciler, {
  Box,
  Button,
  EmptyState,
  Em,
  Heading,
  Inline,
  List,
  ListItem,
  LoadingButton,
  Link,
  Lozenge,
  SectionMessage,
  Spinner,
  Stack,
  Strong,
  Tab,
  TabList,
  TabPanel,
  Tabs,
  Text,
  TextArea,
  User,
  xcss,
} from '@forge/react';
import { invoke } from '@forge/bridge';
import {
  FOOTER_TEXT,
  REPLY_HELP,
  NOT_CHECKED_TEXT,
  CHECKING_TEXT,
  CRISIS_TITLE,
  DECISION_HELP,
  EVIDENCE_TITLE,
  headerStatusLozenge,
  signalGlance,
  checkedLine,
  evidenceDisplay,
  nextStepsDisplay,
  panelTabs,
  crisisBanner,
  formatDateTime,
  errorText,
  decisionText,
  panelBody,
  noticeFor,
  PSR_INTRO_TEXT,
  PSR_CONSENT_TEXT,
  PSR_COPY_TITLE,
  PSR_COPY_HELP,
  psrGroups,
  FROM_COMMENT_TEXT,
  RAISED_BY_COMMENT_TEXT,
  HISTORY_TITLE,
  HISTORY_INTRO_TEXT,
  HISTORY_SEEN_BEFORE_TEXT,
  HISTORY_SEEN_BEFORE_HELP,
  HISTORY_MORE_TEXT,
  HISTORY_CRISIS_TEXT,
  HISTORY_SHARED_TEXT,
  historyDisplay,
  showsHistory,
  sendReplyButton,
  replyDraftCheck,
  replyNotice,
  SEND_UNKNOWN,
  SEND_REPLY_CONFIRM_LABEL,
  SEND_REPLY_CONFIRM_TITLE,
  SEND_REPLY_CONFIRM_TEXT,
  SEND_REPLY_CRISIS_TEXT,
} from './view.js';
import { AGENT_TITLE, AGENT_READ_ONLY_TEXT, agentPreferencesDisplay } from './preferencesView.js';

// Links the "Suggested reply" heading to the text area, so a screen reader
// reads the heading as the field's name.
const REPLY_HEADING_ID = 'caresignal-reply-heading';
// The same for the "Copy PSR summary" heading and its text area.
const PSR_SUMMARY_HEADING_ID = 'caresignal-psr-summary-heading';
// The same for the read-only copy of the text "Send reply" will send.
const SEND_PREVIEW_HEADING_ID = 'caresignal-send-preview-heading';
// UI Kit Tabs need an id.
const TABS_ID = 'caresignal-panel-tabs';

// The summary header at the top of a flagged ticket (issue #71): a light
// border and rounded corners set it apart from the evidence and tabs below.
// Only properties UI Kit's xcss allows (border colour, width, style, radius).
const HEADER_STYLE = xcss({
  borderColor: 'color.border',
  borderWidth: 'border.width',
  borderStyle: 'solid',
  borderRadius: 'radius.medium',
});

// Call a resolver and always get { ok, ... } back, even if invoke rejects.
// `failCode` is the code used when there is no usable answer: 'unexpected'
// by default. sendReply passes SEND_UNKNOWN, because a failed invoke (a
// network drop or a timeout) does not tell us whether the reply was posted
// (PR #73 review S2).
const call = async (name, payload, failCode = 'unexpected') => {
  try {
    const result = await invoke(name, payload);
    return result && typeof result === 'object' ? result : { ok: false, error: { code: failCode } };
  } catch {
    return { ok: false, error: { code: failCode } };
  }
};

// Earlier flagged tickets from the same reporter (issue #31). Only for a
// portal customer reporter; see ../resolvers/history.js. It calls its
// own resolver (getHistory, ../resolvers/history.js) once, after the main
// panel has loaded, so a slow or failed search never holds up the panel.
// Shows nothing when there are no earlier tickets or the search failed.
// Only labels and the status are shown, never text from the other tickets;
// the key links to the ticket (a relative /browse/KEY link, so it stays on
// this Jira site) for an agent who needs to read more. Links open in a new
// tab, so the agent keeps their place (and any unsent reply) on this ticket.
const HistorySection = () => {
  const [history, setHistory] = useState(null);

  useEffect(() => {
    let active = true;
    (async () => {
      const result = await call('getHistory');
      if (active) setHistory(historyDisplay(result));
    })();
    return () => {
      active = false;
    };
  }, []);

  if (!history) return null;
  return (
    <Stack space="space.100">
      <Inline space="space.100" alignBlock="center" shouldWrap>
        <Heading size="small">{HISTORY_TITLE}</Heading>
        {history.seenBefore ? <Lozenge appearance="new">{HISTORY_SEEN_BEFORE_TEXT}</Lozenge> : null}
      </Inline>
      <Text color="color.text.subtle">{HISTORY_INTRO_TEXT}</Text>
      {history.seenBefore ? <Text>{HISTORY_SEEN_BEFORE_HELP}</Text> : null}
      {history.shared ? <Text color="color.text.subtle">{HISTORY_SHARED_TEXT}</Text> : null}
      {history.items.map((item) => (
        <Stack key={item.key} space="space.050">
          <Inline space="space.100" alignBlock="center" shouldWrap>
            <Text>
              <Link href={item.href} openNewTab>
                {item.key}
              </Link>
            </Text>
            {item.date ? <Text color="color.text.subtle">{item.date}</Text> : null}
            <Lozenge appearance={item.status.appearance}>{item.status.text}</Lozenge>
            {item.crisis ? (
              <Lozenge appearance="removed" isBold>
                {HISTORY_CRISIS_TEXT}
              </Lozenge>
            ) : null}
          </Inline>
          {item.labels.length ? <Text>{item.labels.join(' · ')}</Text> : null}
        </Stack>
      ))}
      {history.more ? (
        <Text size="small" color="color.text.subtle">
          {HISTORY_MORE_TEXT}
        </Text>
      ) : null}
    </Stack>
  );
};

// The reporter's own support preferences (issue #38), at the top of the
// panel: what the customer chose to tell us from their help centre profile,
// in their words. Read-only; only the customer can change it. Its own
// resolver (getCustomerPreferences, ../resolvers/preferences.js), so it never
// holds up the rest of the panel. Shows nothing when there is nothing saved.
const CustomerPreferencesSection = () => {
  const [shown, setShown] = useState(null);

  useEffect(() => {
    let active = true;
    (async () => {
      const result = await call('getCustomerPreferences');
      if (active) setShown(agentPreferencesDisplay(result));
    })();
    return () => {
      active = false;
    };
  }, []);

  if (!shown) return null;
  return (
    <Box padding="space.150" backgroundColor="color.background.information">
      <Stack space="space.100">
        <Heading size="small">{AGENT_TITLE}</Heading>
        <Text size="small" color="color.text.subtle">
          {shown.sharedLine} {AGENT_READ_ONLY_TEXT}
        </Text>
        {shown.items.map((item) => (
          <Text key={item.key}>
            <Strong>{item.label}: </Strong>
            {item.quote ? <Em>“{item.text}”</Em> : item.text}
          </Text>
        ))}
      </Stack>
    </Box>
  );
};

const Footer = () => (
  <Text size="small" color="color.text.subtlest">
    {FOOTER_TEXT}
  </Text>
);

// One signal category in the summary header: its name and its lozenges. What
// to show comes from signalGlance (./view.js), so a blocked AI check is shown
// as "AI check blocked", never as a medical finding.
const SignalChip = ({ item }) => (
  <Inline space="space.050" alignBlock="center" shouldWrap>
    <Strong>{item.title}</Strong>
    {item.confidence ? <Lozenge appearance={item.confidence.appearance}>{item.confidence.text}</Lozenge> : null}
    {item.crisis ? (
      <Lozenge appearance="removed" isBold>
        {CRISIS_TITLE}
      </Lozenge>
    ) : null}
    {/* A later customer comment added this signal or its crisis flag
        (issue #27), or only raised the confidence of a ticket signal. */}
    {item.fromComment ? <Lozenge appearance="new">{FROM_COMMENT_TEXT}</Lozenge> : null}
    {item.raisedByComment ? <Lozenge appearance="default">{RAISED_BY_COMMENT_TEXT}</Lozenge> : null}
  </Inline>
);

// A quote, with "Summary: " or "From a comment: " in front when it did not
// come from the ticket description.
const Quote = ({ quote, prefix }) => (
  <Text>
    {prefix ? `${prefix}: ` : ''}
    <Em>“{quote}”</Em>
  </Text>
);

// Why the ticket was flagged: each quote once, under the categories it backs
// (see evidenceDisplay in ./view.js).
const EvidenceSection = ({ view }) => {
  const lines = evidenceDisplay(view);
  if (lines.length === 0) return null;
  return (
    <Stack space="space.150">
      <Heading size="xsmall">{EVIDENCE_TITLE}</Heading>
      {lines.map((line) => (
        <Stack key={line.key} space="space.025">
          <Text size="small" weight="semibold" color="color.text.subtle">
            {line.labels.join(' · ')}
          </Text>
          {line.quote ? <Quote quote={line.quote} prefix={line.prefix} /> : null}
          {line.note ? <Text color={line.subtle ? 'color.text.subtle' : 'color.text'}>{line.note}</Text> : null}
        </Stack>
      ))}
    </Stack>
  );
};

// Priority Services Register suggestions (issue #25), on their own tab: the
// needs grouped by the quote behind them, the consent line, and a read-only
// text area with a summary the agent can copy into their CRM. Nothing is
// shown when there are no suggestions, or once the ticket is dismissed (see
// buildView); the tab itself is then hidden too (see panelTabs).
const PsrSection = ({ view }) => {
  const groups = psrGroups(view);
  if (groups.length === 0) return null;
  return (
    <Stack space="space.150">
      <Text color="color.text.subtle">{PSR_INTRO_TEXT}</Text>
      {groups.map((group) => (
        <Stack key={group.key} space="space.025">
          <Text>
            <Strong>{group.needs.join(' · ')}</Strong>
          </Text>
          {group.why ? <Quote quote={group.why} prefix={group.prefix} /> : null}
        </Stack>
      ))}
      <SectionMessage appearance="information">
        <Text>{PSR_CONSENT_TEXT}</Text>
      </SectionMessage>
      {view.psrSummary && view.status !== 'dismissed' ? (
        <Stack space="space.050">
          <Heading size="xsmall" id={PSR_SUMMARY_HEADING_ID}>
            {PSR_COPY_TITLE}
          </Heading>
          <TextArea
            aria-labelledby={PSR_SUMMARY_HEADING_ID}
            value={view.psrSummary}
            isReadOnly
            minimumRows={4}
            resize="vertical"
          />
          <Text size="small" color="color.text.subtle">
            {PSR_COPY_HELP}
          </Text>
        </Stack>
      ) : null}
    </Stack>
  );
};

// The financial services preset has no register (issue #37). Instead of the
// PSR section, the panel asks the agent to record the customer's needs in
// line with FCA FG21/1, with their consent or after the appropriate checks
// (paragraphs 3.17 to 3.20; see FCA_REGISTER_TEXT in
// ../resolvers/panel.js). Nothing when the view has no such note.
const RegisterNote = ({ view }) => {
  const note = view && view.registerNote;
  if (!note || view.status === 'dismissed') return null;
  return (
    <Stack space="space.100">
      <Heading size="small">{note.title}</Heading>
      <SectionMessage appearance="information">
        <Text>{note.text}</Text>
      </SectionMessage>
    </Stack>
  );
};

// Support needs (issue #39). CareSignal never lowers urgency on its own:
//   - a ticket an agent marked shows a calm note at the top, the hint that
//     the priority is theirs to lower, and "Move back to Priority Care";
//   - a Priority Care ticket that may be marked (`view.canMarkSupport`,
//     never a crisis or abuse) shows "Mark as support need" as a quiet
//     secondary action on the same row as Confirm and Dismiss, after a
//     gap (issue #75). It first asks for an inline confirm, under the row,
//     that says it removes the ticket from Priority Care.
//
// Confirm, Dismiss and "Mark as support need" (with its inline confirm), in
// the summary header.
const DecisionControls = ({ view, deciding, onDecide, onMarkSupport, showMark }) => {
  const [confirming, setConfirming] = useState(false);
  // A successful mark swaps the view, and this control may unmount while the
  // call is still awaited (round 4, N5): only reset it while mounted.
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  // When Mark is no longer offered (for example after a mark or a crisis),
  // close the inline confirm, so it never reopens by itself if Mark comes
  // back later.
  useEffect(() => {
    if (!showMark) setConfirming(false);
  }, [showMark]);
  const busy = Boolean(deciding);
  return (
    <Stack space="space.075">
      {/* An Inline keeps Confirm and Dismiss side by side. A ButtonGroup
          inside a Stack spread the two buttons across the panel. */}
      <Inline space="space.100" alignBlock="center" shouldWrap>
        <LoadingButton
          appearance="primary"
          isLoading={deciding === 'confirm'}
          isDisabled={busy || view.status === 'confirmed'}
          onClick={() => onDecide('confirm')}
        >
          Confirm
        </LoadingButton>
        <LoadingButton
          appearance="default"
          isLoading={deciding === 'dismiss'}
          isDisabled={busy || view.status === 'dismissed'}
          onClick={() => onDecide('dismiss')}
        >
          Dismiss
        </LoadingButton>
        {/* A quiet secondary action: mark a Priority Care ticket as a
            support need (issue #39). Never on crisis or abuse. */}
        {showMark && !confirming ? (
          <Box paddingInlineStart="space.200">
            <Button appearance="subtle" isDisabled={busy} onClick={() => setConfirming(true)}>
              Mark as support need
            </Button>
          </Box>
        ) : null}
      </Inline>
      <Text size="small" color="color.text.subtle">
        {DECISION_HELP}
      </Text>
      {showMark && confirming ? (
        <Stack space="space.100">
          <Text>{view.markSupportConfirm}</Text>
          <Inline space="space.100" alignBlock="center">
            <LoadingButton
              appearance="primary"
              isLoading={deciding === 'markSupport'}
              isDisabled={busy}
              onClick={async () => {
                await onMarkSupport(false);
                if (mounted.current) setConfirming(false);
              }}
            >
              Yes, mark as support need
            </LoadingButton>
            <Button appearance="subtle" isDisabled={busy} onClick={() => setConfirming(false)}>
              Cancel
            </Button>
          </Inline>
        </Stack>
      ) : null}
    </Stack>
  );
};

// The top of the panel on a ticket an agent marked: the note and the undo.
const SupportSection = ({ view, deciding, onMarkSupport }) => {
  const busy = Boolean(deciding);
  if (!view.supportNote) return null;
  return (
    <SectionMessage appearance="information" title={view.supportNote.title}>
      <Stack space="space.100">
        <Text>{view.supportNote.text}</Text>
        {view.supportNote.hint ? <Text color="color.text.subtle">{view.supportNote.hint}</Text> : null}
        {view.canUndoSupport ? (
          <Box>
            <LoadingButton isLoading={deciding === 'undoSupport'} isDisabled={busy} onClick={() => onMarkSupport(true)}>
              Move back to Priority Care
            </LoadingButton>
          </Box>
        ) : null}
      </Stack>
    </SectionMessage>
  );
};

// "Send reply" (issue #40), under the suggested reply on the Reply tab. Two
// clicks, never automatic:
//   1. "Send reply" (on a crisis ticket "Send reply (crisis procedure
//      first)", a quiet button) opens an inline confirm. It shows the exact
//      text that will be sent, says the customer will see it, and offers
//      "Yes, send to customer" and Cancel. No modal dialog.
//   2. "Yes, send to customer" calls the sendReply resolver
//      (../resolvers/reply.js), which posts a public comment AS THE AGENT.
// Both buttons are disabled while a send is running, and the resolver has
// its own double-send guard. The state lives in SignalsView (`send`), so a
// tab switch during a send does not lose the result. Nothing here changes
// the ticket's status: Confirm stays the agent's own decision.
const SendReplyControl = ({ view, draft, send, onStart, onCancel, onSend }) => {
  const button = sendReplyButton(view);
  const sending = send.step === 'sending';
  const notice = send.result ? replyNotice(send.result) : null;
  const noticeBox = notice ? (
    <SectionMessage appearance={notice.appearance}>
      <Text>{notice.text}</Text>
    </SectionMessage>
  ) : null;

  if (send.step === 'idle') {
    const draftCheck = replyDraftCheck(draft);
    return (
      <Stack space="space.100">
        {noticeBox}
        <Box>
          <Button appearance={button.appearance} isDisabled={!draftCheck.ok} onClick={() => onStart(draftCheck.text)}>
            {button.label}
          </Button>
        </Box>
        {/* Why the button is disabled: empty, or over the length limit. */}
        {!draftCheck.ok ? (
          <Text size="small" color="color.text.subtle">
            {draftCheck.message}
          </Text>
        ) : null}
      </Stack>
    );
  }

  // The inline confirm, with the text exactly as it will be sent (trimmed).
  return (
    <SectionMessage appearance={button.crisis ? 'error' : 'warning'} title={SEND_REPLY_CONFIRM_TITLE}>
      <Stack space="space.100">
        {noticeBox}
        {button.crisis ? (
          <Text>
            <Strong>{SEND_REPLY_CRISIS_TEXT}</Strong>
          </Text>
        ) : null}
        <Text>{SEND_REPLY_CONFIRM_TEXT}</Text>
        <Heading size="xsmall" id={SEND_PREVIEW_HEADING_ID}>
          Text that will be sent
        </Heading>
        <TextArea aria-labelledby={SEND_PREVIEW_HEADING_ID} value={send.text} isReadOnly minimumRows={4} resize="vertical" />
        <Inline space="space.100" alignBlock="center">
          <LoadingButton
            appearance={button.confirmAppearance}
            isLoading={sending}
            isDisabled={sending}
            onClick={onSend}
          >
            {SEND_REPLY_CONFIRM_LABEL}
          </LoadingButton>
          <Button appearance="subtle" isDisabled={sending} onClick={onCancel}>
            Cancel
          </Button>
        </Inline>
      </Stack>
    </SectionMessage>
  );
};

const SignalsView = ({ view, notice, deciding, onDecide, onMarkSupport }) => {
  const [reply, setReply] = useState(view.reply);
  // Reset the draft when the suggested reply itself changes.
  useEffect(() => {
    setReply(view.reply);
  }, [view.reply]);

  // "Send reply" (issue #40): step 'idle', 'confirm' or 'sending'; `text` is
  // the trimmed text the confirm shows and sends; `result` the last answer.
  const [send, setSend] = useState({ step: 'idle', text: '', result: null });
  // A ref as well as the state, so a second click that lands before React
  // re-renders the disabled button still cannot start a second call.
  const sendingRef = useRef(false);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const startSend = (text) => setSend({ step: 'confirm', text, result: null });
  const cancelSend = () => setSend({ step: 'idle', text: '', result: null });
  const sendReply = async () => {
    if (sendingRef.current) return;
    sendingRef.current = true;
    const text = send.text;
    setSend({ step: 'sending', text, result: null });
    const result = await call('sendReply', { text }, SEND_UNKNOWN);
    sendingRef.current = false;
    if (!mounted.current) return;
    // Sent (or already sent): collapse the confirm and say so. An error
    // keeps the confirm open with the error, so the agent can try again or
    // cancel.
    setSend(result.ok ? { step: 'idle', text: '', result } : { step: 'confirm', text, result });
  };

  const status = headerStatusLozenge(view);
  const decidedLine = decisionText(view);
  const banner = crisisBanner(view);
  const glance = signalGlance(view);
  const checked = checkedLine(view);
  const tabs = panelTabs(view);
  const steps = nextStepsDisplay(view);

  // What each tab shows. Built from panelTabs, so a tab with nothing in it
  // (no PSR suggestions, or a dismissed ticket) is not shown at all.
  const tabPanel = (key) => {
    if (key === 'reply') {
      return (
        <Stack space="space.100">
          <Heading size="xsmall" id={REPLY_HEADING_ID}>
            Suggested reply
          </Heading>
          <TextArea
            aria-labelledby={REPLY_HEADING_ID}
            value={reply}
            onChange={(event) => setReply(event && event.target ? event.target.value : reply)}
            // Locked while the confirm is open, so what is sent is exactly
            // what the confirm shows.
            isReadOnly={send.step !== 'idle'}
            minimumRows={6}
            resize="vertical"
          />
          <Text size="small" color="color.text.subtle">
            {REPLY_HELP}
          </Text>
          {reply !== view.reply && send.step === 'idle' ? (
            <Box>
              <Button appearance="subtle" onClick={() => setReply(view.reply)}>
                Reset to suggested reply
              </Button>
            </Box>
          ) : null}
          {/* Issue #40: send the reply above to the customer. */}
          <SendReplyControl
            view={view}
            draft={reply}
            send={send}
            onStart={startSend}
            onCancel={cancelSend}
            onSend={sendReply}
          />
        </Stack>
      );
    }
    if (key === 'steps') {
      return (
        <Stack space="space.200">
          {steps.map((group) => (
            <Stack key={group.key} space="space.050">
              {group.title ? <Heading size="xsmall">{group.title}</Heading> : null}
              <List type="unordered">
                {group.steps.map((step) => (
                  <ListItem key={step}>{step}</ListItem>
                ))}
              </List>
            </Stack>
          ))}
          <RegisterNote view={view} />
        </Stack>
      );
    }
    return <PsrSection view={view} />;
  };

  return (
    <Stack space="space.200">
      {/* A crisis always comes first, above everything else. */}
      {banner ? (
        <SectionMessage appearance="error" title={banner.title}>
          <Stack space="space.100">
            <Text>{banner.text}</Text>
            {view.crisisStep ? (
              <Text>
                <Strong>First step: </Strong>
                {view.crisisStep}
              </Text>
            ) : null}
          </Stack>
        </SectionMessage>
      ) : null}

      {/* Issue #39: the note on a support need an agent marked. Never under
          the crisis banner. */}
      {!banner ? <SupportSection view={view} deciding={deciding} onMarkSupport={onMarkSupport} /> : null}

      {notice}

      {/* The summary header (issue #71): status, the categories at a glance,
          and the decision, so the agent does not scroll to decide. */}
      <Box padding="space.200" xcss={HEADER_STYLE}>
        <Stack space="space.150">
          {/* Status and the categories on one row, wrapping when the panel
              is narrow (issue #75). */}
          <Inline space="space.200" rowSpace="space.100" alignBlock="center" shouldWrap>
            <Inline space="space.100" alignBlock="center">
              <Strong>Status</Strong>
              <Lozenge appearance={status.appearance}>{status.text}</Lozenge>
            </Inline>
            {glance.map((item) => (
              <SignalChip key={item.key} item={item} />
            ))}
          </Inline>

          {/* On a marked ticket the decision is the mark: Confirm and Dismiss
              are hidden, and "Move back to Priority Care" above undoes it
              (round 4, N3). "Mark as support need" never shows under the
              crisis banner. */}
          {view.canDecide !== false ? (
            <DecisionControls
              view={view}
              deciding={deciding}
              onDecide={onDecide}
              onMarkSupport={onMarkSupport}
              showMark={Boolean(view.canMarkSupport) && !banner}
            />
          ) : null}

          {decidedLine || checked ? (
            <Stack space="space.025">
              {decidedLine ? (
                <Inline space="space.050" alignBlock="center" shouldWrap>
                  <Text size="small" color="color.text.subtle">
                    {decidedLine}
                  </Text>
                  {view.decidedBy ? (
                    <User accountId={view.decidedBy} />
                  ) : (
                    <Text size="small">{view.decidedByFormer ? 'a former user' : 'an unknown user'}</Text>
                  )}
                </Inline>
              ) : null}
              {checked ? (
                <Text size="small" color="color.text.subtle">
                  {checked}
                </Text>
              ) : null}
            </Stack>
          ) : null}
        </Stack>
      </Box>

      <EvidenceSection view={view} />

      {/* Reply first, so it is the default tab. The key changes when a tab
          comes or goes (for example the PSR tab after Dismiss), so the tabs
          start again on Reply instead of pointing at a missing tab. The
          reply draft lives in this component, so it is kept. */}
      {tabs.length ? (
        <Tabs id={TABS_ID} key={tabs.map((t) => t.key).join('-')}>
          <TabList>
            {tabs.map((t) => (
              <Tab key={t.key}>{t.label}</Tab>
            ))}
          </TabList>
          {tabs.map((t) => (
            <TabPanel key={t.key}>
              <Box paddingBlockStart="space.200">{tabPanel(t.key)}</Box>
            </TabPanel>
          ))}
        </Tabs>
      ) : null}
    </Stack>
  );
};

const App = () => {
  const [loading, setLoading] = useState(true);
  const [view, setView] = useState(null);
  const [loadError, setLoadError] = useState(null);
  // A message shown above the panel content after an action.
  const [notice, setNotice] = useState(null);
  const [checking, setChecking] = useState(false);
  const [deciding, setDeciding] = useState(null);

  const load = useCallback(async () => {
    setLoading(true);
    setLoadError(null);
    const result = await call('getPanel');
    if (result.ok) setView(result.view);
    else setLoadError(result.error);
    setLoading(false);
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  const check = async () => {
    setChecking(true);
    setNotice(null);
    const result = await call('check');
    if (result.ok) setView(result.view);
    setNotice(noticeFor('check', result));
    setChecking(false);
  };

  const decide = async (decision) => {
    setDeciding(decision);
    setNotice(null);
    const result = await call('decide', { decision, revision: view && view.revision });
    if (result.ok) setView(result.view);
    setNotice(noticeFor(decision, result));
    setDeciding(null);
  };

  // "Mark as support need" (undo false) or "Move back to Priority Care"
  // (undo true), issue #39.
  const markSupport = async (undo) => {
    const action = undo ? 'undoSupport' : 'markSupport';
    setDeciding(action);
    setNotice(null);
    // The support revision (round 4, B2): it changes with every customer
    // comment, quiet ones too, so a mark from a stale panel gets a conflict
    // and the fresh view.
    const result = await call('markSupport', { undo, revision: view && (view.supportRevision || view.revision) });
    if (result.ok) setView(result.view);
    setNotice(noticeFor(action, result));
    setDeciding(null);
  };

  const noticeBox = notice ? (
    <SectionMessage appearance={notice.appearance}>
      <Text>{notice.text}</Text>
    </SectionMessage>
  ) : null;

  let body;
  const shown = panelBody({ loading, loadError, view });
  switch (shown) {
    case 'loading':
      // The spinner label is read aloud; no second "Loading" text.
      body = <Spinner size="medium" label="Loading CareSignal" />;
      break;
    case 'error':
      body = (
        <SectionMessage appearance="error" title="CareSignal could not load">
          <Stack space="space.100">
            <Text>{errorText(loadError)}</Text>
            <Box>
              <Button onClick={load}>Try again</Button>
            </Box>
          </Stack>
        </SectionMessage>
      );
      break;
    case 'checking':
      // A brand-new ticket: the trigger is probably still running, so offer
      // Reload, not "Check this ticket" (which could run at the same time).
      body = (
        <Stack space="space.100">
          {noticeBox}
          <EmptyState
            header={CHECKING_TEXT.header}
            description={CHECKING_TEXT.description}
            primaryAction={<Button onClick={load}>Reload</Button>}
          />
        </Stack>
      );
      break;
    case 'not-service-desk':
      body = (
        <Stack space="space.100">
          {noticeBox}
          <SectionMessage appearance="information" title="Not a service desk ticket">
            <Text>CareSignal only checks tickets in Jira Service Management projects.</Text>
          </SectionMessage>
        </Stack>
      );
      break;
    case 'clear':
      body = (
        <Stack space="space.100">
          {noticeBox}
          <EmptyState
            header="No signals found"
            description={`CareSignal found no signs of vulnerability in this ticket${
              view.detectedAt ? ` (checked ${formatDateTime(view.detectedAt)})` : ''
            }. Always use your own judgement.`}
          />
        </Stack>
      );
      break;
    case 'signals':
      body = <SignalsView view={view} notice={noticeBox} deciding={deciding} onDecide={decide} onMarkSupport={markSupport} />;
      break;
    default:
      body = (
        <Stack space="space.100">
          {noticeBox}
          <EmptyState
            header={NOT_CHECKED_TEXT.header}
            description={NOT_CHECKED_TEXT.description}
            primaryAction={
              <LoadingButton appearance="primary" isLoading={checking} onClick={check}>
                Check this ticket
              </LoadingButton>
            }
          />
        </Stack>
      );
  }

  return (
    <Stack space="space.300">
      <CustomerPreferencesSection />
      {body}
      {showsHistory(shown) ? <HistorySection /> : null}
      <Footer />
    </Stack>
  );
};

ForgeReconciler.render(
  <React.StrictMode>
    <App />
  </React.StrictMode>
);
