// "Get started" section at the top of the CareSignal settings page (issue
// #56). Uses only @forge/react components. The wording and the logic for
// what to show live in ./getStartedView.js (unit tested); the resolvers are
// in ../resolvers/getStarted.js and check that the user is a Jira admin.
//
// Four parts:
//   1. the Priority Care queue JQL, with a copy button, and the steps to
//      create the queue (Jira has no API for it);
//   2. health checks: pass or fail, counts and times only;
//   3. "Check recent tickets" for one service project, with progress, Stop
//      and Resume. The work runs on a Forge queue, so the admin can leave
//      the page; while a run is going, the page asks for progress every
//      POLL_MS;
//   4. where to see the results (the report and the overview gadget).

import React, { useCallback, useEffect, useState } from 'react';
import {
  Box,
  Button,
  Heading,
  HelperMessage,
  Inline,
  Label,
  Link,
  List,
  ListItem,
  Lozenge,
  Modal,
  ModalBody,
  ModalFooter,
  ModalHeader,
  ModalTitle,
  ModalTransition,
  ProgressBar,
  SectionMessage,
  Select,
  Spinner,
  Stack,
  Text,
  Textfield,
  xcss,
} from '@forge/react';
import { invoke } from '@forge/bridge';
import {
  GET_STARTED_INTRO,
  QUEUE_TITLE,
  QUEUE_INTRO,
  QUEUE_STEPS,
  QUEUE_JQL_LABEL,
  COPY_TEXT,
  COPIED_TEXT,
  COPY_FAILED_TEXT,
  HEALTH_TITLE,
  CHECK_AGAIN_TEXT,
  BACKFILL_TITLE,
  BACKFILL_LEAD,
  BACKFILL_POINTS,
  PROJECT_LABEL,
  PROJECT_KEY_HELP,
  START_TEXT,
  STOP_TEXT,
  RESUME_TEXT,
  CONFIRM_TITLE,
  CONFIRM_START_TEXT,
  CONFIRM_CANCEL_TEXT,
  confirmLines,
  RESULTS_TITLE,
  REPORT_TEXT,
  GADGET_TEXT,
  DASHBOARDS_LINK,
  PRIORITY_CARE_JQL,
  POLL_MS,
  projectLink,
  getStartedErrorText,
  healthRows,
  projectOptions,
  backfillDisplay,
} from './getStartedView.js';
import { Card } from './Card.jsx';

// Call a resolver and always get { ok, ... } back, even if invoke rejects.
const call = async (name, payload) => {
  try {
    const result = await invoke(name, payload);
    return result && typeof result === 'object' ? result : { ok: false, error: { code: 'unexpected' } };
  } catch {
    return { ok: false, error: { code: 'unexpected' } };
  }
};

const JQL_FIELD_ID = 'caresignal-queue-jql';

// Keeps the tab's lines a readable length on a wide screen (issue #75).
// maxWidth is one of the properties UI Kit's xcss allows on Box.
const PAGE_STYLE = xcss({ maxWidth: '760px' });
const PROJECT_FIELD_ID = 'caresignal-backfill-project';

// 1. The queue JQL and the steps to create the queue.
const QueueStep = () => {
  const [copy, setCopy] = useState(null);
  const copyJql = async () => {
    // UI Kit has no copy component. The browser's clipboard may be blocked
    // in the app's frame; then the admin is told to copy by hand.
    try {
      await navigator.clipboard.writeText(PRIORITY_CARE_JQL);
      setCopy(COPIED_TEXT);
    } catch {
      setCopy(COPY_FAILED_TEXT);
    }
  };
  return (
    <Stack space="space.100">
      <Heading size="small">{QUEUE_TITLE}</Heading>
      <Text>{QUEUE_INTRO}</Text>
      <List type="ordered">
        {QUEUE_STEPS.map((step) => (
          <ListItem key={step}>{step}</ListItem>
        ))}
      </List>
      <Label labelFor={JQL_FIELD_ID}>{QUEUE_JQL_LABEL}</Label>
      <Textfield id={JQL_FIELD_ID} value={PRIORITY_CARE_JQL} isReadOnly isMonospaced />
      <Inline space="space.100" alignBlock="center">
        <Button onClick={copyJql}>{COPY_TEXT}</Button>
        {copy ? <Text color="color.text.subtle">{copy}</Text> : null}
      </Inline>
    </Stack>
  );
};

// 2. The health checks.
const HealthStep = ({ health, onRefresh, refreshing }) => (
  <Stack space="space.150">
    <Heading size="small">{HEALTH_TITLE}</Heading>
    {/* A tight list (issue #75): the lozenge and the check's name on one
        line, the detail as small subtle text under it. */}
    <Stack space="space.100">
      {healthRows(health).map((row) => (
        <Stack key={row.key} space="space.025">
          <Inline space="space.100" alignBlock="center" shouldWrap>
            <Lozenge appearance={row.lozenge.appearance}>{row.lozenge.text}</Lozenge>
            <Text weight="semibold">{row.label}</Text>
          </Inline>
          <Text size="small" color="color.text.subtle">
            {row.detail}
          </Text>
          {row.action ? <Text size="small">{row.action}</Text> : null}
        </Stack>
      ))}
    </Stack>
    <Box>
      <Button onClick={onRefresh} isDisabled={refreshing}>
        {CHECK_AGAIN_TEXT}
      </Button>
    </Box>
  </Stack>
);

// 3. Check recent tickets.
const BackfillStep = ({ projects, initial, unavailable }) => {
  const [run, setRun] = useState(initial || null);
  const [project, setProject] = useState(null);
  const [typedKey, setTypedKey] = useState('');
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState(unavailable ? getStartedErrorText({ code: 'unavailable' }) : null);
  const options = projectOptions(projects);
  // A text field when the project list could not be read or may be cut off
  // at Jira's 50 per page.
  const typeKey = !Array.isArray(projects) || projects.length >= 50;
  // The confirmation (previewBackfill's result) while it is open.
  const [preview, setPreview] = useState(null);
  const display = backfillDisplay(run);
  const running = run && (run.status === 'running' || run.status === 'stopping') && !run.stale;

  // While a run is going, ask for progress every POLL_MS.
  useEffect(() => {
    if (!running) return undefined;
    const timer = setTimeout(async () => {
      const result = await call('getBackfill');
      if (result.ok) setRun(result.backfill || null);
    }, POLL_MS);
    return () => clearTimeout(timer);
  }, [running, run]);

  const act = async (name, payload) => {
    setBusy(true);
    setNotice(null);
    const result = await call(name, payload);
    setBusy(false);
    if (result.backfill !== undefined) setRun(result.backfill || null);
    if (!result.ok) setNotice(getStartedErrorText(result.error));
  };

  const projectKey = typeKey ? typedKey.trim().toUpperCase() : project && project.value;

  // Step one: read only. Counts the tickets and opens the confirmation;
  // nothing is changed until the admin clicks Confirm and start.
  const askToStart = async () => {
    setBusy(true);
    setNotice(null);
    const result = await call('previewBackfill', { projectKey });
    setBusy(false);
    if (result.backfill !== undefined) setRun(result.backfill || null);
    if (result.ok && result.preview) setPreview(result.preview);
    else setNotice(getStartedErrorText(result.error));
  };

  const confirmStart = async () => {
    const key = preview && preview.projectKey;
    setPreview(null);
    await act('startBackfill', { projectKey: key });
  };

  return (
    <Stack space="space.150">
      <Heading size="small">{BACKFILL_TITLE}</Heading>
      {/* A short lead, then the details as a list (issue #75). */}
      <Stack space="space.050">
        <Text>{BACKFILL_LEAD}</Text>
        <List type="unordered">
          {BACKFILL_POINTS.map((point) => (
            <ListItem key={point}>{point}</ListItem>
          ))}
        </List>
      </Stack>
      {notice ? (
        <SectionMessage appearance="error">
          <Text>{notice}</Text>
        </SectionMessage>
      ) : null}
      {display.title ? (
        <SectionMessage appearance={display.appearance}>
          <Stack space="space.100">
            <Text>{display.title}</Text>
            {display.progress !== null ? <ProgressBar value={display.progress} ariaLabel="Check recent tickets progress" /> : null}
            {display.lines.map((line) => (
              <Text key={line}>{line}</Text>
            ))}
          </Stack>
        </SectionMessage>
      ) : null}
      <Stack space="space.050">
        <Label labelFor={PROJECT_FIELD_ID}>{PROJECT_LABEL}</Label>
        {typeKey ? (
          // Uncontrolled (no `value`): a controlled Textfield can lose
          // keystrokes between UI Kit round trips (issue #35). onChange only
          // keeps a copy for the Start button.
          <Textfield id={PROJECT_FIELD_ID} onChange={(e) => setTypedKey((e && e.target && e.target.value) || '')} />
        ) : (
          <Select inputId={PROJECT_FIELD_ID} options={options} value={project} onChange={(option) => setProject(option || null)} />
        )}
        {typeKey ? <HelperMessage>{PROJECT_KEY_HELP}</HelperMessage> : null}
      </Stack>
      {/* An Inline, not a ButtonGroup: inside a Stack a ButtonGroup
          stretched the buttons across the page. These stay normal width. */}
      <Inline space="space.100" alignBlock="center" shouldWrap>
        <Button appearance="primary" onClick={askToStart} isDisabled={busy || !display.canStart || !projectKey}>
          {START_TEXT}
        </Button>
        {display.canStop ? (
          <Button onClick={() => act('stopBackfill')} isDisabled={busy}>
            {STOP_TEXT}
          </Button>
        ) : null}
        {display.canResume ? (
          <Button onClick={() => act('resumeBackfill')} isDisabled={busy}>
            {RESUME_TEXT}
          </Button>
        ) : null}
      </Inline>
      <ModalTransition>
        {preview ? (
          <Modal onClose={() => setPreview(null)}>
            <ModalHeader>
              <ModalTitle>{CONFIRM_TITLE}</ModalTitle>
            </ModalHeader>
            <ModalBody>
              <Stack space="space.100">
                {confirmLines(preview).map((line) => (
                  <Text key={line}>{line}</Text>
                ))}
              </Stack>
            </ModalBody>
            <ModalFooter>
              <Button appearance="subtle" onClick={() => setPreview(null)}>
                {CONFIRM_CANCEL_TEXT}
              </Button>
              <Button appearance="primary" onClick={confirmStart} isDisabled={busy}>
                {CONFIRM_START_TEXT}
              </Button>
            </ModalFooter>
          </Modal>
        ) : null}
      </ModalTransition>
    </Stack>
  );
};

// 4. Where to see the results.
const ResultsStep = ({ projectKey }) => {
  const link = projectLink(projectKey);
  return (
    <Stack space="space.100">
      <Heading size="small">{RESULTS_TITLE}</Heading>
      <Text>
        {REPORT_TEXT} {link ? <Link href={link.href} openNewTab>{link.text}</Link> : null}
      </Text>
      <Text>
        {GADGET_TEXT} <Link href={DASHBOARDS_LINK.href} openNewTab>{DASHBOARDS_LINK.text}</Link>
      </Text>
    </Stack>
  );
};

/**
 * Load what the Get started tab shows (getGetStarted). The settings page
 * (./admin.jsx) calls this once, because it also uses the result to pick
 * the tab it opens on (defaultSettingsTab in ./settingsView.js), and passes
 * it to <GetStarted>. Returns { data, error, refreshing, load }.
 */
export const useGetStarted = () => {
  const [data, setData] = useState(null);
  const [error, setError] = useState(null);
  const [refreshing, setRefreshing] = useState(false);

  const load = useCallback(async () => {
    setRefreshing(true);
    const result = await call('getGetStarted');
    setRefreshing(false);
    if (result.ok) {
      setData(result);
      setError(null);
    } else {
      setError(result.error);
    }
    return result;
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  return { data, error, refreshing, load };
};

// The Get started tab. The tab itself is named "Get started", so there is no
// second heading here, only the intro.
export const GetStarted = ({ data, error, refreshing, onRefresh }) => {
  let body;
  if (error) {
    body = (
      <SectionMessage appearance="error">
        <Text>{getStartedErrorText(error)}</Text>
      </SectionMessage>
    );
  } else if (!data) {
    body = <Spinner size="medium" label="Loading Get started" />;
  } else {
    const firstProject = Array.isArray(data.projects) && data.projects.length ? data.projects[0].key : null;
    body = (
      <Stack space="space.300">
        <Card>
          <HealthStep health={data.health} onRefresh={onRefresh} refreshing={refreshing} />
        </Card>
        <Card>
          <BackfillStep projects={data.projects} initial={data.backfill} unavailable={data.backfillUnavailable === true} />
        </Card>
        <Card>
          <ResultsStep projectKey={(data.backfill && data.backfill.projectKey) || firstProject} />
        </Card>
      </Stack>
    );
  }

  // Each step sits in its own Card, so the four steps read as four groups.
  // The width is capped, so lines stay short on a wide screen (issue #75).
  return (
    <Box xcss={PAGE_STYLE}>
      <Stack space="space.300">
        <Text>{GET_STARTED_INTRO}</Text>
        <Card>
          <QueueStep />
        </Card>
        {body}
      </Stack>
    </Box>
  );
};
