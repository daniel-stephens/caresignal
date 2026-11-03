// Plain helpers for the "Get started" section of the CareSignal settings
// page (issue #56, see ./GetStarted.jsx): wording, the health check rows and
// the "Check recent tickets" progress. Kept out of the .jsx file so they can
// be unit tested without UI Kit.
//
// Everything shown here is pass/fail, counts and times. No ticket key, text
// or name ever reaches this section.

import { PRIORITY_CARE_JQL, HEALTH, BACKFILL_STATUS, BACKFILL_REASON, BACKFILL_CAP, BACKFILL_DAYS } from '../shared/getStarted.js';
import { durationWords } from '../shared/dashboard.js';
import { formatDateTime } from './view.js';

export { PRIORITY_CARE_JQL };

export const GET_STARTED_TITLE = 'Get started';
export const GET_STARTED_INTRO =
  'Four steps from install to a working Priority Care queue. The checks below show only pass or fail, counts and times, never ticket details.';

// 1. The queue. Jira has no API for creating a Service Management queue, so
// the admin creates it by hand; the same steps are in the README.
export const QUEUE_TITLE = '1. Create the Priority Care queue';
export const QUEUE_INTRO = 'Do this once in each service project. Jira has no way for an app to create a queue, so it takes five clicks:';
export const QUEUE_STEPS = [
  'In the service project, open Queues, click + and choose Create queue.',
  'Name it Priority Care.',
  'Under Filter by, choose JQL and paste the query below.',
  'Optional: add the Priority column so the order is visible.',
  'Click Create. Limit who can see the queue to your specially trained team by using project roles.',
];
export const QUEUE_JQL_LABEL = 'Priority Care queue JQL';
export const COPY_TEXT = 'Copy JQL';
export const COPIED_TEXT = 'Copied.';
export const COPY_FAILED_TEXT = 'Your browser did not let CareSignal copy. Select the text in the box and copy it (Ctrl+C, or Cmd+C on a Mac).';

// 2. Health checks.
export const HEALTH_TITLE = '2. Check that CareSignal is working';
export const CHECK_AGAIN_TEXT = 'Check again';

// 3. Check recent tickets.
export const BACKFILL_TITLE = '3. Check recent tickets';
// The intro as a short lead sentence and a list (issue #75), same words.
export const BACKFILL_LEAD = 'Tickets created before CareSignal was installed have not been checked, so the panel, the gadget and the report start empty.';
export const BACKFILL_POINTS = [
  `This checks the unresolved, unchecked tickets created in the last ${BACKFILL_DAYS} days in one service project, oldest first, up to ${BACKFILL_CAP} tickets per run.`,
  'It uses your settings on the Settings tab, so escalated tickets get the same priority change and internal note as new tickets.',
  'Resolved tickets are skipped, even if they are resolved while the run is going.',
  'Tickets that already have a result, including any an agent confirmed or dismissed, are never checked again.',
  'You confirm before anything starts.',
];
export const BACKFILL_INTRO = [BACKFILL_LEAD, ...BACKFILL_POINTS].join(' ');
export const PROJECT_LABEL = 'Service project';
export const PROJECT_KEY_HELP = 'The project key, such as SUP.';
export const START_TEXT = 'Check recent tickets';
export const STOP_TEXT = 'Stop';
export const RESUME_TEXT = 'Resume';

// The confirmation before a run starts (PR #63 review, item 2).
export const CONFIRM_TITLE = 'Check recent tickets?';
export const CONFIRM_START_TEXT = 'Confirm and start';
export const CONFIRM_CANCEL_TEXT = 'Cancel';
export const CRISIS_CONFIRM_LINE =
  'Tickets with a possible risk to life always get an internal note and a priority of at least High, whatever these settings say.';

/**
 * The confirmation's lines, from previewBackfill's `preview`: the project,
 * at most how many tickets, the window, and what each ticket may get.
 */
export const confirmLines = (preview) => {
  const p = preview || {};
  const project = p.projectName && p.projectName !== p.projectKey ? `${p.projectName} (${p.projectKey})` : p.projectKey || 'the project';
  const cap = Number.isInteger(p.cap) && p.cap > 0 ? p.cap : BACKFILL_CAP;
  const atMost = Number.isInteger(p.atMost) && p.atMost >= 0 ? p.atMost : cap;
  const days = Number.isInteger(p.days) && p.days > 0 ? p.days : BACKFILL_DAYS;
  const lines = [
    `Project: ${project}.`,
    `CareSignal will check at most ${plural(atMost, 'ticket', 'tickets')}${Number.isInteger(p.estimate) ? '' : ` (Jira could not count them, so this is the most one run checks)`}.`,
    `Only unresolved tickets created in the last ${days} days that CareSignal has not checked yet. Resolved tickets are skipped.`,
  ];
  const target = typeof p.targetPriority === 'string' && p.targetPriority ? ` to ${p.targetPriority}` : '';
  // A possible risk to life always gets both actions, whatever the settings
  // (processIssue.js `actionsFor`), so this line is always shown (PR #63
  // review round 2).
  lines.push(CRISIS_CONFIRM_LINE);
  if (p.raisePriority && p.addNote) {
    lines.push(`Other tickets that need priority care may have their priority raised${target} and get an internal note.`);
  } else if (p.raisePriority) {
    lines.push(`Other tickets that need priority care may have their priority raised${target}. Internal notes are turned off for them in the settings.`);
  } else if (p.addNote) {
    lines.push('Other tickets that need priority care may get an internal note. Priority changes are turned off for them in the settings.');
  } else {
    lines.push('Priority changes and internal notes are turned off in the settings, so other tickets only get a CareSignal result.');
  }
  if (p.aiCheck) lines.push('Each ticket also uses the AI check (the Atlassian-hosted Forge LLM).');
  return lines;
};

// 4. See the results.
export const RESULTS_TITLE = '4. See the results';
export const REPORT_TEXT = 'CareSignal report: open a service project and choose CareSignal report in its sidebar.';
export const GADGET_TEXT =
  'Overview gadget: open a dashboard, click Edit, then Add gadget, search for CareSignal overview and click Add. Enter a project key or leave it empty, choose a period and click Save.';
export const DASHBOARDS_LINK = { href: '/jira/dashboards', text: 'Open dashboards' };
export const projectLink = (projectKey) =>
  typeof projectKey === 'string' && /^[A-Z][A-Z0-9_]*$/.test(projectKey)
    ? { href: `/jira/servicedesk/projects/${projectKey}`, text: `Open ${projectKey}` }
    : null;

const ERRORS = {
  'not-admin': 'Only Jira admins can use this section.',
  'bad-project': 'Choose a service project.',
  'project-not-found': 'That project was not found, or you cannot see it.',
  'not-service-desk': 'That is not a service project. CareSignal only checks Jira Service Management tickets.',
  'already-running': 'A run is already going. Wait for it to finish, or stop it first.',
  'nothing-to-stop': 'There is no run to stop.',
  'nothing-to-resume': 'There is no run to resume.',
  queue: 'CareSignal could not queue the work. Try again in a minute.',
  unavailable: 'CareSignal could not read its storage. Reload the page to try again.',
  unexpected: 'Something went wrong. Reload the page to try again.',
};

/** The text for an error code from the Get started resolvers. */
export const getStartedErrorText = (error) => ERRORS[error && error.code] || ERRORS.unexpected;

// The lozenge for each health result.
const LOZENGE = {
  [HEALTH.PASS]: { appearance: 'success', text: 'Working' },
  [HEALTH.FAIL]: { appearance: 'removed', text: 'Needs attention' },
  [HEALTH.OFF]: { appearance: 'default', text: 'Off' },
  [HEALTH.NONE]: { appearance: 'moved', text: 'Nothing yet' },
  [HEALTH.UNKNOWN]: { appearance: 'default', text: 'Could not check' },
};

const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;

const UNKNOWN_ROW = { detail: 'CareSignal could not run this check just now.', action: 'Click Check again in a minute.' };

const llmRow = (llm = {}) => {
  if (llm.status === HEALTH.PASS) {
    return { detail: 'The AI check can reach the Atlassian-hosted model.', action: null };
  }
  if (llm.status === HEALTH.OFF && llm.code === 'setting') {
    return { detail: 'The AI check is turned off on the Settings tab. Tickets are checked with the phrase rules only.', action: 'Turn on Use the AI check on the Settings tab to catch subtler wording.' };
  }
  if (llm.status === HEALTH.OFF) {
    return {
      detail: 'The AI check is turned off for the whole app by the CARESIGNAL_LLM variable. Tickets are checked with the phrase rules only.',
      action: 'Ask your developer to remove the CARESIGNAL_LLM variable to turn it back on.',
    };
  }
  if (llm.status === HEALTH.FAIL) {
    return {
      detail: 'CareSignal could not reach the Forge LLM, so tickets are checked with the phrase rules only.',
      action:
        'If CareSignal was just updated, a site admin may need to approve the update under Jira settings > Apps > Manage apps. Otherwise click Check again later.',
    };
  }
  return UNKNOWN_ROW;
};

const indexRow = (index = {}) => {
  if (index.status === HEALTH.PASS) {
    return {
      detail: `Jira knows the CareSignal search fields${Number.isInteger(index.count) ? ` (it finds about ${plural(index.count, 'checked ticket', 'checked tickets')})` : ''}.`,
      action: null,
    };
  }
  if (index.status === HEALTH.FAIL) {
    return {
      detail: 'Jira does not know the CareSignal search fields yet, so the Priority Care queue, the gadget and the report find nothing.',
      action: 'Jira adds them when CareSignal is installed or updated. Wait a few minutes and click Check again. If it still fails, update or reinstall CareSignal.',
    };
  }
  return UNKNOWN_ROW;
};

const lastCheckedRow = (last = {}, now, locale) => {
  if (last.status === HEALTH.PASS) {
    const ago = durationWords(now.getTime() - Date.parse(last.at));
    const when = formatDateTime(last.at, locale);
    return { detail: `Newest ticket checked: ${when}${ago ? ` (${ago} ago)` : ''}.`, action: null };
  }
  if (last.status === HEALTH.NONE) {
    return {
      detail: 'CareSignal has not checked any ticket yet.',
      action: 'Create a test ticket in a service project, or use Check recent tickets below.',
    };
  }
  return UNKNOWN_ROW;
};

/**
 * The health check rows: [{ key, label, lozenge, detail, action }].
 * `health` is what getGetStarted returned.
 */
export const healthRows = (health, { now = new Date(), locale } = {}) => {
  const h = health || {};
  const rows = [
    { key: 'llm', label: 'AI check (Forge LLM)', result: h.llm, text: llmRow(h.llm) },
    { key: 'index', label: 'Search fields (JQL)', result: h.index, text: indexRow(h.index) },
    { key: 'lastChecked', label: 'Last ticket checked', result: h.lastChecked, text: lastCheckedRow(h.lastChecked, now, locale) },
  ];
  return rows.map(({ key, label, result, text }) => ({
    key,
    label,
    lozenge: LOZENGE[result && result.status] || LOZENGE[HEALTH.UNKNOWN],
    detail: text.detail,
    action: text.action,
  }));
};

/** The project picker options: [{ label, value }]. */
export const projectOptions = (projects) =>
  (Array.isArray(projects) ? projects : [])
    .filter((p) => p && typeof p.key === 'string')
    .map((p) => ({ label: p.name && p.name !== p.key ? `${p.name} (${p.key})` : p.key, value: p.key }));

// How many tickets the run expects to check: the cap, or fewer when Jira's
// count says there are fewer unchecked tickets.
export const backfillTarget = (run) => {
  const cap = Number.isInteger(run && run.cap) && run.cap > 0 ? run.cap : BACKFILL_CAP;
  return Number.isInteger(run && run.estimate) ? Math.min(cap, run.estimate) : cap;
};

const countsLine = (run) => {
  const parts = [`${plural(run.checked, 'ticket', 'tickets')} checked`];
  parts.push(`${run.flagged} flagged`, `${run.escalated} escalated`);
  if (run.skipped) parts.push(`${run.skipped} already had a result`);
  if (run.resolved) parts.push(`${run.resolved} skipped because they were resolved`);
  return `${parts.join(', ')}.`;
};

/**
 * What the page shows for the backfill: { appearance, title, lines, progress,
 * canStart, canStop, canResume }. `run` is the public run state (or null).
 */
export const backfillDisplay = (run, { locale } = {}) => {
  if (!run) {
    return { appearance: null, title: null, lines: [], progress: null, canStart: true, canStop: false, canResume: false };
  }
  const key = run.projectKey || 'the project';
  const lines = [countsLine(run)];
  if (run.failed) lines.push(`${plural(run.failed, 'ticket', 'tickets')} could not be checked. They will be tried again on the next run.`);
  if (run.actionErrors) {
    lines.push(`On ${plural(run.actionErrors, 'ticket', 'tickets')} the priority change or the internal note failed. Open them from the Priority Care queue and act on them by hand.`);
  }
  const started = formatDateTime(run.startedAt, locale);
  const updated = formatDateTime(run.updatedAt, locale);
  if (started) lines.push(`Started ${started}${updated && updated !== started ? `, last update ${updated}` : ''}.`);

  const target = backfillTarget(run);
  const progress = target > 0 ? Math.min(1, run.checked / target) : 1;

  const active = run.status === BACKFILL_STATUS.RUNNING || run.status === BACKFILL_STATUS.STOPPING;
  if (active && run.stale) {
    return {
      appearance: 'warning',
      title: `The run for ${key} has not reported for a while. Resume it to carry on from where it stopped.`,
      lines,
      progress,
      canStart: true,
      canStop: true,
      canResume: true,
    };
  }
  if (run.status === BACKFILL_STATUS.RUNNING) {
    const of = Number.isInteger(run.estimate) ? `about ${target}` : `up to ${target}`;
    return {
      appearance: 'information',
      title: `Checking recent tickets in ${key}: ${run.checked} of ${of}. You can leave this page; it carries on.`,
      lines,
      progress,
      canStart: false,
      canStop: true,
      canResume: false,
    };
  }
  if (run.status === BACKFILL_STATUS.STOPPING) {
    return {
      appearance: 'warning',
      title: `Stopping checking ${key} after the current ticket.`,
      lines,
      progress,
      canStart: false,
      canStop: false,
      canResume: false,
    };
  }
  if (run.status === BACKFILL_STATUS.STOPPED) {
    return { appearance: 'warning', title: `Stopped checking ${key}. Resume carries on from where it stopped.`, lines, progress, canStart: true, canStop: false, canResume: true };
  }
  if (run.status === BACKFILL_STATUS.FAILED) {
    const why =
      run.reason === BACKFILL_REASON.QUEUE
        ? 'CareSignal could not queue the next step.'
        : run.reason === BACKFILL_REASON.SEARCH
          ? 'Jira refused the search.'
          : 'Something went wrong.';
    return { appearance: 'error', title: `Checking ${key} stopped: ${why} Resume to try again.`, lines, progress, canStart: true, canStop: false, canResume: true };
  }
  // Done.
  const title =
    run.reason === BACKFILL_REASON.CAP
      ? `Checked the most tickets one run allows (${run.cap}) in ${key}. More are left: run it again to check the next ones.`
      : run.reason === BACKFILL_REASON.SCAN_CAP
        ? `Looked at the most tickets one run allows in ${key}. Run it again to carry on.`
        : `Done: every ticket created in the last ${run.days || BACKFILL_DAYS} days in ${key} has been looked at.`;
  return { appearance: 'success', title, lines, progress: 1, canStart: true, canStop: false, canResume: false };
};

// How often the page asks for progress while a run is going.
export const POLL_MS = 5000;
