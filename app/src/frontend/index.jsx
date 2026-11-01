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
  Text,
  TextArea,
  User,
} from '@forge/react';
import { invoke } from '@forge/bridge';
import {
  FOOTER_TEXT,
  REPLY_HELP,
  NOT_CHECKED_TEXT,
  CHECKING_TEXT,
  CRISIS_TITLE,
  DECISION_HELP,
  statusLozenge,
  signalDisplay,
  crisisBanner,
  formatDateTime,
  errorText,
  decisionText,
  panelBody,
  noticeFor,
  PSR_TITLE,
  PSR_INTRO_TEXT,
  PSR_CONSENT_TEXT,
  PSR_COPY_TITLE,
  PSR_COPY_HELP,
  psrDisplay,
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
} from './view.js';
import { AGENT_TITLE, AGENT_READ_ONLY_TEXT, agentPreferencesDisplay } from './preferencesView.js';

// Links the "Suggested reply" heading to the text area, so a screen reader
// reads the heading as the field's name.
const REPLY_HEADING_ID = 'caresignal-reply-heading';
// The same for the "Copy PSR summary" heading and its text area.
const PSR_SUMMARY_HEADING_ID = 'caresignal-psr-summary-heading';

// Call a resolver and always get { ok, ... } back, even if invoke rejects.
const call = async (name, payload) => {
  try {
    const result = await invoke(name, payload);
    return result && typeof result === 'object' ? result : { ok: false, error: { code: 'unexpected' } };
  } catch {
    return { ok: false, error: { code: 'unexpected' } };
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

// One signal. What to show comes from signalDisplay (./view.js), so a blocked
// AI check is shown as "AI check blocked", never as a medical finding.
const SignalItem = ({ signal }) => {
  const shown = signalDisplay(signal);
  return (
    <Stack space="space.050">
      <Inline space="space.100" alignBlock="center" shouldWrap>
        <Strong>{shown.title}</Strong>
        {shown.confidence ? <Lozenge appearance={shown.confidence.appearance}>{shown.confidence.text}</Lozenge> : null}
        {shown.crisis ? <Lozenge appearance="removed" isBold>{CRISIS_TITLE}</Lozenge> : null}
        {/* A later customer comment added this signal or its crisis flag
            (issue #27), or only raised the confidence of a ticket signal. */}
        {shown.fromComment ? <Lozenge appearance="new">{FROM_COMMENT_TEXT}</Lozenge> : null}
        {shown.raisedByComment ? <Lozenge appearance="default">{RAISED_BY_COMMENT_TEXT}</Lozenge> : null}
      </Inline>
      {shown.evidence.map((quote, i) => (
        <Text key={i}>
          <Em>“{quote}”</Em>
        </Text>
      ))}
      {/* A quote from the ticket summary, not the description. */}
      {shown.subjectEvidence.map((quote, i) => (
        <Text key={`subject-${i}`}>
          {shown.subjectPrefix}: <Em>“{quote}”</Em>
        </Text>
      ))}
      {/* A quote from a later customer comment. */}
      {shown.commentEvidence.map((quote, i) => (
        <Text key={`comment-${i}`}>
          {shown.commentPrefix}: <Em>“{quote}”</Em>
        </Text>
      ))}
      {shown.note ? <Text>{shown.note}</Text> : null}
      {shown.emptyText ? <Text color="color.text.subtle">{shown.emptyText}</Text> : null}
    </Stack>
  );
};

// Priority Services Register suggestions (issue #25): each suggested need
// with the quote behind it, the consent line, and a read-only text area with
// a summary the agent can copy into their CRM. Nothing is shown when there
// are no suggestions, or once the ticket is dismissed (see buildView).
const PsrSection = ({ view }) => {
  const items = psrDisplay(view);
  if (items.length === 0) return null;
  return (
    <Stack space="space.100">
      <Heading size="small">{PSR_TITLE}</Heading>
      <Text color="color.text.subtle">{PSR_INTRO_TEXT}</Text>
      {items.map((item) => (
        <Stack key={item.key} space="space.050">
          <Text>
            <Strong>{item.need}</Strong>
          </Text>
          {item.why ? (
            <Text>
              {item.prefix ? `${item.prefix}: ` : ''}
              <Em>“{item.why}”</Em>
            </Text>
          ) : null}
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
//   - a ticket an agent marked shows a calm note, the hint that the priority
//     is theirs to lower, and "Move back to Priority Care";
//   - a Priority Care ticket that may be marked (never a crisis or abuse)
//     shows CareSignal's suggestion when it has one, and "Mark as support
//     need", which first asks for an inline confirm that says it removes the
//     ticket from Priority Care.
// "Mark as support need" with its inline confirm.
const MarkSupportControl = ({ view, deciding, onMarkSupport }) => {
  const [confirming, setConfirming] = useState(false);
  // A successful mark swaps the view, and this control unmounts while the
  // call is still awaited (round 4, N5): only reset it while mounted.
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const busy = Boolean(deciding);
  if (!confirming) {
    return (
      <Box>
        <Button isDisabled={busy} onClick={() => setConfirming(true)}>
          Mark as support need
        </Button>
      </Box>
    );
  }
  return (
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
  );
};

// The top of the panel: the marked note, or the suggestion with the button.
const SupportSection = ({ view, deciding, onMarkSupport }) => {
  const busy = Boolean(deciding);
  if (view.supportNote) {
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
  }
  if (!view.canMarkSupport || !view.suggestion) return null;
  return (
    <SectionMessage appearance="information" title={view.suggestion.title}>
      <Stack space="space.100">
        <Text>{view.suggestion.text}</Text>
        <MarkSupportControl view={view} deciding={deciding} onMarkSupport={onMarkSupport} />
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

  const status = statusLozenge(view.status);
  const decidedLine = decisionText(view);
  const banner = crisisBanner(view);

  return (
    <Stack space="space.200">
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

      {/* Issue #39: a support need an agent marked, or CareSignal's calm
          suggestion and the "Mark as support need" button. */}
      {!banner ? <SupportSection view={view} deciding={deciding} onMarkSupport={onMarkSupport} /> : null}

      {notice}

      <Inline space="space.100" alignBlock="center" shouldWrap>
        <Strong>Status</Strong>
        <Lozenge appearance={status.appearance}>{status.text}</Lozenge>
      </Inline>
      {decidedLine ? (
        <Inline space="space.050" alignBlock="center" shouldWrap>
          <Text color="color.text.subtle">{decidedLine}</Text>
          {view.decidedBy ? <User accountId={view.decidedBy} /> : <Text>{view.decidedByFormer ? 'a former user' : 'an unknown user'}</Text>}
        </Inline>
      ) : null}
      {view.detectedAt ? (
        <Text size="small" color="color.text.subtle">
          Checked {formatDateTime(view.detectedAt)}
          {view.priorityRaised ? ' · priority raised' : ''}
          {view.noteAdded ? ' · internal note added' : ''}
        </Text>
      ) : null}

      <Stack space="space.150">
        <Heading size="small">Signals</Heading>
        {view.signals.map((signal) => (
          <SignalItem key={signal.category} signal={signal} />
        ))}
      </Stack>

      {view.nextSteps.length ? (
        <Stack space="space.100">
          <Heading size="small">Suggested next steps</Heading>
          <List type="ordered">
            {view.nextSteps.map((step, i) => (
              <ListItem key={i}>{step}</ListItem>
            ))}
          </List>
        </Stack>
      ) : null}

      <PsrSection view={view} />
      <RegisterNote view={view} />

      {view.reply ? (
        <Stack space="space.100">
          <Heading size="small" id={REPLY_HEADING_ID}>
            Suggested reply
          </Heading>
          <TextArea
            aria-labelledby={REPLY_HEADING_ID}
            value={reply}
            onChange={(event) => setReply(event && event.target ? event.target.value : reply)}
            minimumRows={6}
            resize="vertical"
          />
          <Text size="small" color="color.text.subtle">
            {REPLY_HELP}
          </Text>
          {reply !== view.reply ? (
            <Box>
              <Button appearance="subtle" onClick={() => setReply(view.reply)}>
                Reset to suggested reply
              </Button>
            </Box>
          ) : null}
        </Stack>
      ) : null}

      {/* On a marked ticket the decision is the mark: Confirm and Dismiss are
          hidden, and "Move back to Priority Care" above undoes it (round 4,
          N3). */}
      {view.canDecide !== false ? (
        <Stack space="space.100">
          <Heading size="small">Your decision</Heading>
          <Text color="color.text.subtle">{DECISION_HELP}</Text>
          {/* An Inline keeps Confirm and Dismiss side by side. A ButtonGroup
              inside this Stack spread the two buttons across the panel. */}
          <Inline space="space.100" alignBlock="center">
            <LoadingButton
              appearance="primary"
              isLoading={deciding === 'confirm'}
              isDisabled={Boolean(deciding) || view.status === 'confirmed'}
              onClick={() => onDecide('confirm')}
            >
              Confirm
            </LoadingButton>
            <LoadingButton
              appearance="default"
              isLoading={deciding === 'dismiss'}
              isDisabled={Boolean(deciding) || view.status === 'dismissed'}
              onClick={() => onDecide('dismiss')}
            >
              Dismiss
            </LoadingButton>
          </Inline>
          {/* Without a suggestion an agent can still mark a Priority Care
              ticket as a support need (issue #39). */}
          {view.canMarkSupport && !view.suggestion ? (
            <MarkSupportControl view={view} deciding={deciding} onMarkSupport={onMarkSupport} />
          ) : null}
        </Stack>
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
