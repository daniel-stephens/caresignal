// CareSignal agent panel (jira:issuePanel, UI Kit). Uses only @forge/react
// components. All data comes from the resolvers in ../resolvers/panel.js.

import React, { useCallback, useEffect, useState } from 'react';
import ForgeReconciler, {
  Box,
  Button,
  ButtonGroup,
  EmptyState,
  Em,
  Heading,
  Inline,
  List,
  ListItem,
  LoadingButton,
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
  CONFLICT_TEXT,
  ACTION_ERRORS_TEXT,
  REPLY_HELP,
  statusLozenge,
  confidenceLozenge,
  formatDateTime,
  errorText,
  decisionText,
} from './view.js';

// Call a resolver and always get { ok, ... } back, even if invoke rejects.
const call = async (name, payload) => {
  try {
    const result = await invoke(name, payload);
    return result && typeof result === 'object' ? result : { ok: false, error: { code: 'unexpected' } };
  } catch {
    return { ok: false, error: { code: 'unexpected' } };
  }
};

const Footer = () => (
  <Text size="small" color="color.text.subtlest">
    {FOOTER_TEXT}
  </Text>
);

const SignalItem = ({ signal }) => {
  const confidence = confidenceLozenge(signal.confidence);
  return (
    <Stack space="space.050">
      <Inline space="space.100" alignBlock="center" shouldWrap>
        <Strong>{signal.label}</Strong>
        <Lozenge appearance={confidence.appearance}>{confidence.text}</Lozenge>
        {signal.crisis ? <Lozenge appearance="removed" isBold>Possible risk to life</Lozenge> : null}
      </Inline>
      {signal.evidence.length ? (
        signal.evidence.map((quote, i) => (
          <Text key={i}>
            <Em>“{quote}”</Em>
          </Text>
        ))
      ) : (
        <Text color="color.text.subtle">No quoted text was stored for this signal.</Text>
      )}
    </Stack>
  );
};

const SignalsView = ({ view, notice, deciding, onDecide }) => {
  const [reply, setReply] = useState(view.reply);
  // Reset the draft when the suggested reply itself changes.
  useEffect(() => {
    setReply(view.reply);
  }, [view.reply]);

  const status = statusLozenge(view.status);
  const decidedLine = decisionText(view);

  return (
    <Stack space="space.200">
      {view.crisis ? (
        <SectionMessage appearance="error" title="Possible risk to life">
          <Text>
            One or more signals suggest the customer may be at risk. Follow your crisis procedure first, before anything
            else on this ticket.
          </Text>
        </SectionMessage>
      ) : null}

      {notice}

      <Inline space="space.100" alignBlock="center" shouldWrap>
        <Strong>Status</Strong>
        <Lozenge appearance={status.appearance}>{status.text}</Lozenge>
      </Inline>
      {decidedLine ? (
        <Inline space="space.050" alignBlock="center" shouldWrap>
          <Text color="color.text.subtle">{decidedLine}</Text>
          {view.decidedBy ? <User accountId={view.decidedBy} /> : <Text>an unknown user</Text>}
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

      {view.reply ? (
        <Stack space="space.100">
          <Heading size="small">Suggested reply</Heading>
          <TextArea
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

      <Stack space="space.100">
        <Heading size="small">Your decision</Heading>
        <Text color="color.text.subtle">
          Confirm if the signals look right after reading the ticket. Dismiss if they do not apply.
        </Text>
        <ButtonGroup label="Decision">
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
        </ButtonGroup>
      </Stack>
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
    if (result.ok) {
      setView(result.view);
      if (result.actionErrors) setNotice({ appearance: 'warning', text: ACTION_ERRORS_TEXT });
    } else {
      setNotice({ appearance: 'error', text: errorText(result.error) });
    }
    setChecking(false);
  };

  const decide = async (decision) => {
    setDeciding(decision);
    setNotice(null);
    const result = await call('decide', { decision, revision: view && view.revision });
    if (result.ok) {
      setView(result.view);
      if (result.conflict) setNotice({ appearance: 'warning', text: CONFLICT_TEXT });
      else setNotice({ appearance: 'success', text: decision === 'confirm' ? 'Signals confirmed.' : 'Signals dismissed.' });
    } else {
      setNotice({ appearance: 'error', text: errorText(result.error) });
    }
    setDeciding(null);
  };

  const noticeBox = notice ? (
    <SectionMessage appearance={notice.appearance}>
      <Text>{notice.text}</Text>
    </SectionMessage>
  ) : null;

  let body;
  if (loading) {
    body = (
      <Inline space="space.100" alignBlock="center">
        <Spinner size="medium" label="Loading CareSignal" />
        <Text>Loading CareSignal…</Text>
      </Inline>
    );
  } else if (loadError) {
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
  } else if (!view || view.state === 'not-checked') {
    body = (
      <Stack space="space.100">
        {noticeBox}
        <EmptyState
          header="Not checked yet"
          description="CareSignal has not checked this ticket. This usually means it was created before the app was installed."
          primaryAction={
            <LoadingButton appearance="primary" isLoading={checking} onClick={check}>
              Check this ticket
            </LoadingButton>
          }
        />
      </Stack>
    );
  } else if (view.state === 'not-service-desk') {
    body = (
      <SectionMessage appearance="information" title="Not a service desk ticket">
        <Text>CareSignal only checks tickets in Jira Service Management projects.</Text>
      </SectionMessage>
    );
  } else if (view.state === 'clear') {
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
  } else {
    body = <SignalsView view={view} notice={noticeBox} deciding={deciding} onDecide={decide} />;
  }

  return (
    <Stack space="space.300">
      {body}
      <Footer />
    </Stack>
  );
};

ForgeReconciler.render(
  <React.StrictMode>
    <App />
  </React.StrictMode>
);
