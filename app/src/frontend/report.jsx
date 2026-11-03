// CareSignal compliance evidence report (jira:projectPage, UI Kit, issue #46).
// Uses only @forge/react components.
//
// A team lead or compliance lead opens it from the service project's
// sidebar, chooses a period (a calendar month, by default the last full
// one, or a custom range of up to 12 months) and a project (by default the
// current one), and gets a dashboard (issue #67) under the period form, in
// five tabs: Overview (headline tiles, charts and the Identified table),
// Response, Review & actions, Consumer Duty (with About this data), and
// Export & saved reports. The tiles and the chart data come from
// ./reportCharts.js; every tile shows a figure the other tabs and the CSV
// already show.
// The figures come from the getReport resolver, then the unflagged baseline
// from getReportBaseline (../resolvers/report.js), both as the viewer.
//
// Layout (issue #75): Jira already shows the page title, so the page has no
// second title. The form is one compact row; each tab groups its content in
// light bordered cards (./Card.jsx, the same style as the settings page),
// with figures as small stat tiles and tables.
//
// Export: two CSV files (summary and tickets), each offered as a UI Kit
// FileCard (Preview). Its `onDownload` may return a Promise<Blob>, and
// FileCard then "will automatically trigger a browser download using the
// fileName" (Forge FileCard docs, checked 1 Nov 2026). UI Kit has no other
// documented way to start a download. The same CSV text can also be shown
// in a read-only text area to copy, in case a browser blocks the download.
//
// The form follows the gadget's pattern (issue #35): Form + useForm with
// uncontrolled fields, so typing is never overwritten by a re-render.
//
// Saved reports (issue #55): "Save this report" asks the saveReport
// resolver to freeze the figures this page just got (the server keeps its
// own copy of them as a draft, so the browser never sends figures), and the
// "Saved reports" section lists the project's saved reports. Each saved
// file downloads exactly as stored, with its SHA-256 line at the end.

import React, { useEffect, useMemo, useState } from 'react';
import ForgeReconciler, {
  BarChart,
  Box,
  Button,
  DatePicker,
  DonutChart,
  DynamicTable,
  ErrorMessage,
  FileCard,
  Form,
  Heading,
  HorizontalBarChart,
  Inline,
  Label,
  LineChart,
  List,
  ListItem,
  Lozenge,
  RadioGroup,
  SectionMessage,
  Select,
  Spinner,
  Stack,
  Strong,
  Tab,
  TabList,
  TabPanel,
  Tabs,
  Text,
  TextArea,
  Textfield,
  User,
  useForm,
  useProductContext,
  xcss,
} from '@forge/react';
import { invoke } from '@forge/bridge';
import { todayIn } from '../shared/report.js';
import {
  PAGE_TITLE,
  RUNS_AS_TEXT,
  NOT_COMPLIANCE_TEXT,
  FIELDS,
  PERIOD_TYPES,
  formDefaults,
  monthOptions,
  periodTypeOf,
  requestFromForm,
  reportDisplay,
  baselineDisplay,
  baselineRequest,
  summaryRows,
  SAVE_HELP_TEXT,
  SAVE_UNAVAILABLE_TEXT,
  SAVED_EMPTY_TEXT,
  VERIFY_TEXT,
  savedWhoText,
  saveResultText,
  savedReportText,
  hashText,
} from './reportView.js';
import { summaryCsv, ticketsCsv, csvFileName } from './reportCsv.js';
import {
  CATEGORY_PALETTE,
  NO_REPLY_TIMES_TEXT,
  overviewTiles,
  categoryChartData,
  responseChartData,
  reviewChartData,
  weeklyFlaggedData,
} from './reportCharts.js';
import { Card } from './Card.jsx';

// RadioGroup takes no `id`; the Label points at it with aria-labelledby
// (the same approach as the gadget).
const PERIOD_TYPE_LABEL_ID = 'caresignal-report-period-type';
const withoutId = (field) => {
  const rest = { ...field };
  delete rest.id;
  return rest;
};

// Box styles. Only properties UI Kit's xcss allows on Box: widths, flexGrow,
// display, and border colour, width, style and radius.
//
// The fields of the period type that is not chosen stay mounted but hidden
// (display: none), so a value the viewer picked is kept when they switch
// back and forth, and the form still submits every field.
const HIDDEN = xcss({ display: 'none' });
const SHOWN = xcss({ display: 'block' });
const PROJECT_FIELD = xcss({ width: '120px' });
const MONTH_FIELD = xcss({ minWidth: '200px' });

// A stat tile: a white card with a light border. Every tile starts at the
// same width and grows by the same amount, so the tiles in a row are equal.
const TILE = xcss({
  width: '150px',
  flexGrow: '1',
  borderColor: 'color.border',
  borderWidth: 'border.width',
  borderStyle: 'solid',
  borderRadius: 'radius.medium',
});
// The crisis tile when the count is above 0: a red border instead of a
// pink fill.
const CRISIS_TILE = xcss({
  width: '150px',
  flexGrow: '1',
  borderColor: 'color.border.danger',
  borderWidth: 'border.width.selected',
  borderStyle: 'solid',
  borderRadius: 'radius.medium',
});

const Controls = ({ defaults, months, onRun }) => {
  const { handleSubmit, register, getFieldId } = useForm({ defaultValues: defaults });
  const [error, setError] = useState(null);
  // Only to show the fields for the chosen period type; the form keeps the
  // value itself (requestFromForm reads it on submit).
  const [periodType, setPeriodType] = useState(periodTypeOf(defaults && defaults[FIELDS.periodType]));

  const run = (data) => {
    const result = requestFromForm(data);
    if (result.error) {
      setError(result.error);
      return;
    }
    setError(null);
    onRun(result.request);
  };

  const periodField = withoutId(register(FIELDS.periodType));
  const onPeriodChange = (event) => {
    periodField.onChange(event);
    setPeriodType(periodTypeOf(event));
  };

  // One compact row: project key, period, the fields for that period, and
  // Run report. The privacy note sits under it as small subtle text.
  return (
    <Card padding="space.200">
      <Form onSubmit={handleSubmit(run)}>
        <Stack space="space.100">
          <Inline space="space.200" rowSpace="space.150" shouldWrap alignBlock="end">
            <Box xcss={PROJECT_FIELD}>
              <Stack space="space.050">
                <Label labelFor={getFieldId(FIELDS.projectKey)}>Project key</Label>
                <Textfield {...register(FIELDS.projectKey)} />
              </Stack>
            </Box>
            <Stack space="space.050">
              <Label id={PERIOD_TYPE_LABEL_ID} labelFor={FIELDS.periodType}>
                Period
              </Label>
              <RadioGroup {...periodField} onChange={onPeriodChange} aria-labelledby={PERIOD_TYPE_LABEL_ID} options={PERIOD_TYPES} />
            </Stack>
            <Box xcss={periodType === 'month' ? SHOWN : HIDDEN}>
              <Box xcss={MONTH_FIELD}>
                <Stack space="space.050">
                  <Label labelFor={getFieldId(FIELDS.month)}>Calendar month</Label>
                  <Select {...register(FIELDS.month)} inputId={getFieldId(FIELDS.month)} options={months} />
                </Stack>
              </Box>
            </Box>
            <Box xcss={periodType === 'range' ? SHOWN : HIDDEN}>
              <Inline space="space.100" alignBlock="end">
                <Stack space="space.050">
                  <Label labelFor={getFieldId(FIELDS.from)}>Custom range: from</Label>
                  <DatePicker {...register(FIELDS.from)} />
                </Stack>
                <Stack space="space.050">
                  <Label labelFor={getFieldId(FIELDS.to)}>to (inclusive)</Label>
                  <DatePicker {...register(FIELDS.to)} />
                </Stack>
              </Inline>
            </Box>
            <Button appearance="primary" type="submit">
              Run report
            </Button>
          </Inline>
          {error ? (
            <ErrorMessage>{error}</ErrorMessage>
          ) : (
            <Text size="small" color="color.text.subtle">
              {RUNS_AS_TEXT}
            </Text>
          )}
        </Stack>
      </Form>
    </Card>
  );
};

const Covers = ({ children }) => (
  <Text size="small" color="color.text.subtle">
    {children}
  </Text>
);

// A heading with its small "what this covers" line under it.
const SectionHead = ({ title, covers }) => (
  <Stack space="space.050">
    <Heading size="small" as="h2">
      {title}
    </Heading>
    {covers ? <Covers>{covers}</Covers> : null}
  </Stack>
);

// One stat tile (issue #75): the label on top, a large figure, and an
// optional small caption. A crisis count above 0 gets a red border and its
// label as a red lozenge. `note` says why a figure is empty.
// `size` is "large" for the Overview's headline tiles, "medium" elsewhere.
const StatTile = ({ label, value, caption, note, crisis, size = 'medium' }) => (
  <Box padding="space.150" xcss={crisis ? CRISIS_TILE : TILE}>
    <Stack space="space.050">
      {crisis ? (
        <Box>
          <Lozenge appearance="removed" isBold>
            {label}
          </Lozenge>
        </Box>
      ) : (
        <Text size="small" color="color.text.subtle">
          {label}
        </Text>
      )}
      {/* as="span": a figure, not a page heading. */}
      <Heading size={size} as="span">
        {value}
      </Heading>
      {note ? <Text size="small">{note}</Text> : null}
      {caption ? <Covers>{caption}</Covers> : null}
    </Stack>
  </Box>
);

// A row of equal stat tiles, wrapping on a narrow screen.
const TileRow = ({ children }) => (
  <Inline space="space.100" rowSpace="space.100" shouldWrap>
    {children}
  </Inline>
);

// The space above and between a tab's sections.
const Panel = ({ children }) => (
  <Box paddingBlockStart="space.200">
    <Stack space="space.300">{children}</Stack>
  </Box>
);

// One chart, or a short sentence when there is nothing to draw.
const ChartOr = ({ data, empty, children }) => (data ? children : <Covers>{empty}</Covers>);

const responseSubtitle = (baseline) => {
  if (baseline.state === 'loading') return 'Minutes. The unflagged baseline is still loading.';
  if (baseline.state === 'failed') return 'Minutes. The unflagged baseline could not be loaded.';
  return 'Minutes, escalated tickets against the unflagged baseline';
};

// Overview tab (issue #67): headline tiles, then up to four charts. Every
// tile value is a figure from the other tabs and the summary CSV
// (reportCharts.js).
// The DonutChart has no prop to label its centre (DonutChartProps in
// @atlaskit/forge-react-types: innerRadius and outerRadius only), so its
// "Total value" stays as UI Kit draws it.
const Overview = ({ result, display, baseline }) => {
  const tiles = overviewTiles(display, baseline, result);
  const categories = categoryChartData(result);
  const response = responseChartData(result, baseline);
  const review = reviewChartData(result);
  const weekly = weeklyFlaggedData(result);
  return (
    <Stack space="space.300">
      <TileRow>
        {tiles.map((tile) => (
          <StatTile
            key={tile.key}
            label={tile.label}
            value={tile.value}
            caption={tile.compare}
            note={tile.note}
            crisis={tile.crisis}
            size="large"
          />
        ))}
      </TileRow>

      <ChartOr data={categories} empty="No flagged tickets in this period, so there is no category chart.">
        <HorizontalBarChart
          title="Categories"
          subtitle="Flagged, escalated and crisis tickets per category"
          data={categories}
          // Forge's HorizontalBarChart takes the category label as x and
          // the number as y (its docs' examples; checked live 2 Nov 2026).
          xAccessor="category"
          yAccessor="count"
          colorAccessor="series"
          colorPalette={CATEGORY_PALETTE}
          height={320}
        />
      </ChartOr>

      {/* Time to first reply: the chart, the times too long for it (named
          with the table's words), or a sentence when there is none. */}
      <Stack space="space.050">
        <ChartOr
          data={response && response.rows}
          empty={
            response
              ? 'Every time to first reply is 48 hours or more, so they are listed below instead of charted.'
              : `${NO_REPLY_TIMES_TEXT}, so there is no time-to-first-reply chart.`
          }
        >
          <BarChart
            title="Time to first reply"
            subtitle={responseSubtitle(baseline)}
            data={response && response.rows}
            xAccessor="measure"
            yAccessor="minutes"
            colorAccessor="group"
            height={320}
          />
        </ChartOr>
        {response && response.left.length ? (
          <Covers>{`Not charted, because the Response tab shows them in days and hours: ${response.left.join('; ')}.`}</Covers>
        ) : null}
      </Stack>

      <ChartOr data={review} empty="No review decisions to show for this period.">
        <DonutChart
          title="Review decisions"
          subtitle="Flagged tickets created in the period"
          data={review}
          labelAccessor="label"
          valueAccessor="count"
          colorAccessor="label"
          height={320}
        />
      </ChartOr>

      <ChartOr data={weekly} empty="No per-week chart: no flagged tickets were read, or the period falls within one week.">
        <Stack space="space.050">
          <LineChart
            title="Flagged per week"
            subtitle="Flagged tickets read, by the week they were created. (part) marks a week the period only partly covers."
            data={weekly && weekly.rows}
            xAccessor="week"
            yAccessor="count"
            height={280}
          />
          <Covers>
            {weekly && weekly.shown !== weekly.total
              ? `${weekly.shown} of ${weekly.total} flagged tickets read are shown; the others have no creation time.`
              : `Covers ${display.actions.covers.charAt(0).toLowerCase()}${display.actions.covers.slice(1)}`}
          </Covers>
        </Stack>
      </ChartOr>
    </Stack>
  );
};

const table = (columns, rows) => ({
  head: { cells: columns.map(([key, content]) => ({ key, content })) },
  rows: rows.map((row) => ({ key: row.key, cells: columns.map(([key]) => ({ key, content: row[key] })) })),
});

const RESPONSE_COLUMNS = [
  ['label', 'Group'],
  ['tickets', 'Tickets'],
  ['responded', 'With a reply'],
  ['median', 'Median'],
  ['p90', '90th percentile'],
  ['noResponse', 'No reply yet'],
  ['notChecked', 'Not checked'],
];

// "Save this report" (issue #55). Only the draft id goes to the server.
const SaveReport = ({ draftId, onSaved }) => {
  const [state, setState] = useState(null);
  if (!draftId) return <Covers>{SAVE_UNAVAILABLE_TEXT}</Covers>;
  const save = async () => {
    setState({ saving: true });
    let result;
    try {
      result = await invoke('saveReport', { draftId });
    } catch {
      result = null;
    }
    setState({ message: saveResultText(result) });
    if (result && result.ok) onSaved();
  };
  return (
    <Stack space="space.100">
      <Covers>{SAVE_HELP_TEXT}</Covers>
      <Inline>
        <Button appearance="primary" isDisabled={Boolean(state && state.saving)} onClick={save}>
          {state && state.saving ? 'Saving…' : 'Save this report'}
        </Button>
      </Inline>
      {state && state.message ? (
        <SectionMessage appearance={state.message.appearance}>
          <Text>{state.message.text}</Text>
        </SectionMessage>
      ) : null}
    </Stack>
  );
};

// A saved file, fetched again when it is downloaded, so it is always the
// stored text, byte for byte.
const savedFile = (id, kind) => async () => {
  const result = await invoke('getSavedReport', { id });
  const file = result && result.ok && result.snapshot.files.find((f) => f.kind === kind);
  if (!file) throw new Error('CareSignal could not load the saved report');
  return new Blob([file.text], { type: 'text/csv;charset=utf-8' });
};

// The saved reports as a table (issue #75): what was saved, who saved it,
// and its files, each with its hash.
const SAVED_COLUMNS = [
  ['report', 'Report'],
  ['savedBy', 'Saved by'],
  ['files', 'Files'],
];
const savedRows = (reports) =>
  reports.map((r) => ({
    key: r.id,
    report: <Text>{savedReportText(r)}</Text>,
    savedBy: r.savedBy ? <User accountId={r.savedBy} /> : r.savedByFormer ? <Text>a former user</Text> : null,
    files: (
      <Stack space="space.100">
        {r.files.map((f) => (
          <Stack key={f.kind} space="space.025">
            <FileCard fileName={f.name} fileType="text/csv" onDownload={savedFile(r.id, f.kind)} />
            <Covers>{hashText(f.sha256)}</Covers>
          </Stack>
        ))}
      </Stack>
    ),
  }));

// The project's saved reports, newest first (issue #55). `version` changes
// after a save, so the list loads again.
const SavedReports = ({ projectKey, version }) => {
  const [list, setList] = useState(undefined);
  useEffect(() => {
    let active = true;
    setList(undefined);
    (async () => {
      let result;
      try {
        result = await invoke('listReports', { projectKey });
      } catch {
        result = null;
      }
      if (active) setList(result);
    })();
    return () => {
      active = false;
    };
  }, [projectKey, version]);

  return (
    <Card padding="space.200">
      <Stack space="space.150">
        <SectionHead title={`Saved reports for ${projectKey}`} covers={VERIFY_TEXT} />
        {list === undefined ? <Spinner label="Loading saved reports" /> : null}
        {list === null || (list && !list.ok) ? <Text>CareSignal could not load the saved reports.</Text> : null}
        {list && list.ok ? <Covers>{savedWhoText(list.visible)}</Covers> : null}
        {list && list.ok && list.reports.length === 0 ? <Text>{SAVED_EMPTY_TEXT}</Text> : null}
        {list && list.ok && list.reports.length ? <DynamicTable {...table(SAVED_COLUMNS, savedRows(list.reports))} /> : null}
      </Stack>
    </Card>
  );
};

const EXPORT_TEXT =
  'Two CSV files: the summary figures, and one row per flagged ticket read (key, created, categories, highest confidence, crisis, review status, decided at, minutes to first response, priority raised, note added, PSR needs). No ticket text, names, account ids or comments.';

const Export = ({ result, display, baseline, onSaved }) => {
  const [showText, setShowText] = useState(false);
  const summary = summaryCsv(summaryRows(display, baseline, result));
  const tickets = ticketsCsv(result.rows);
  const file = (text) => async () => new Blob([text], { type: 'text/csv;charset=utf-8' });
  return (
    <Stack space="space.200">
      <Card padding="space.200">
        <Stack space="space.150">
          <SectionHead title="Export" covers={EXPORT_TEXT} />
          <Stack space="space.100">
            <FileCard fileName={csvFileName(result.scope, 'summary')} fileType="text/csv" onDownload={file(summary)} />
            {result.rows ? (
              <FileCard fileName={csvFileName(result.scope, 'tickets')} fileType="text/csv" onDownload={file(tickets)} />
            ) : (
              <Text>The flagged tickets could not be read, so there is no tickets file.</Text>
            )}
          </Stack>
          <Inline>
            <Button appearance="subtle" onClick={() => setShowText(!showText)}>
              {showText ? 'Hide CSV text' : 'Show CSV text to copy'}
            </Button>
          </Inline>
          {showText ? (
            <Stack space="space.100">
              <Covers>If the download does not start, copy the text below into a text editor and save it as a .csv file.</Covers>
              <TextArea isReadOnly isMonospaced value={summary} minimumRows={6} />
              {result.rows ? <TextArea isReadOnly isMonospaced value={tickets} minimumRows={6} /> : null}
            </Stack>
          ) : null}
        </Stack>
      </Card>
      <Card padding="space.200">
        <SaveReport key={result.draftId || 'none'} draftId={result.draftId} onSaved={onSaved} />
      </Card>
    </Stack>
  );
};

// Review & actions tab (issue #75): two cards of stat tiles, then the PSR
// needs and the settings notes.
const ReviewActions = ({ display }) => (
  <Stack space="space.300">
    <Card padding="space.200">
      <Stack space="space.150">
        <SectionHead title="Review" covers={display.review.covers} />
        <TileRow>
          {display.review.items.map((item) => (
            <StatTile key={item.label} label={item.label} value={item.value} caption={item.note ? `(${item.note})` : null} />
          ))}
        </TileRow>
      </Stack>
    </Card>

    <Card padding="space.200">
      <Stack space="space.150">
        <SectionHead title="Actions taken" covers={display.actions.covers} />
        <TileRow>
          {display.actions.items.map((item) => (
            <StatTile key={item.label} label={item.label} value={item.value} />
          ))}
        </TileRow>
        {display.actions.psr ? (
          <Stack space="space.050">
            <Text>
              {'Priority Services Register needs suggested: '}
              <Strong>{`${display.actions.psr.tickets} tickets`}</Strong>
            </Text>
            {display.actions.psr.needs.length ? (
              <List type="unordered">
                {display.actions.psr.needs.map((n) => (
                  <ListItem key={n.need}>{`${n.need}: ${n.count}`}</ListItem>
                ))}
              </List>
            ) : null}
          </Stack>
        ) : null}
        {display.actions.psrMissing ? <Text>Priority Services Register needs suggested: —</Text> : null}
        {display.actions.settingsNotes.length ? (
          <Stack space="space.050">
            {display.actions.settingsNotes.map((note) => (
              <Covers key={note}>{note}</Covers>
            ))}
          </Stack>
        ) : null}
      </Stack>
    </Card>
  </Stack>
);

// Consumer Duty tab (issue #75): the note first, one card per paragraph
// with its title as a heading, and "About this data" in a subdued card at
// the end.
const ConsumerDuty = ({ display }) => (
  <Stack space="space.300">
    <Stack space="space.150">
      {/* Heading levels: h2 for a tab's sections, h3 for cards inside one. */}
      <Heading size="small" as="h2">
        How this supports the Consumer Duty
      </Heading>
      <SectionMessage appearance="information">
        <Text>{NOT_COMPLIANCE_TEXT}</Text>
      </SectionMessage>
      {display.duty.map((p) => (
        <Card key={p.title} padding="space.200">
          <Stack space="space.075">
            <Heading size="xsmall" as="h3">
              {p.title}
            </Heading>
            <Text>{p.text}</Text>
          </Stack>
        </Card>
      ))}
    </Stack>

    <Card padding="space.200" subdued>
      <Stack space="space.100">
        <Heading size="xsmall" as="h3">
          About this data
        </Heading>
        <List type="unordered">
          {display.about.map((line) => (
            <ListItem key={line}>{line}</ListItem>
          ))}
        </List>
      </Stack>
    </Card>
  </Stack>
);

const Report = ({ request, onSaved, savedReports }) => {
  const [result, setResult] = useState(null);
  const [baselineResult, setBaselineResult] = useState(undefined);

  useEffect(() => {
    let active = true;
    setResult(null);
    setBaselineResult(undefined);
    (async () => {
      let main;
      try {
        main = await invoke('getReport', request);
      } catch {
        main = false;
      }
      if (!active) return;
      setResult(main);
      if (!main || !main.ok) return;
      // Only once the main figures are on screen (its own time limit).
      let base;
      try {
        // The draft id ties the baseline to this report's draft (issue #55).
        base = await invoke('getReportBaseline', { ...baselineRequest(request, main), ...(main.draftId ? { draftId: main.draftId } : {}) });
      } catch {
        base = null;
      }
      if (active) setBaselineResult(base);
    })();
    return () => {
      active = false;
    };
  }, [request]);

  // The tabs are always on screen, while the report runs too, so the saved
  // reports list (last in the Export tab) keeps its place in the tree and
  // is not loaded again on every Run. Until the figures are ready, each tab
  // shows the spinner or the error instead.
  const display = result === null ? null : reportDisplay(result);
  const ready = Boolean(display && display.state === 'ready');
  const status =
    result === null ? (
      <Spinner label="Running the report" />
    ) : ready ? null : (
      <SectionMessage appearance={display.state === 'error' ? 'error' : 'warning'} title={PAGE_TITLE}>
        <Text>{display.text}</Text>
      </SectionMessage>
    );
  const baseline = baselineDisplay(baselineResult);
  const responseRows = ready ? [...display.response.rows, ...(baseline.row ? [baseline.row] : [])] : [];

  return (
    <Stack space="space.200">
      {ready ? <Text color="color.text.subtle">{display.scope}</Text> : null}
      <Tabs id="caresignal-report-tabs">
        <TabList>
          <Tab>Overview</Tab>
          <Tab>Response</Tab>
          <Tab>Review & actions</Tab>
          <Tab>Consumer Duty</Tab>
          <Tab>Export & saved reports</Tab>
        </TabList>

        <TabPanel>
          <Panel>
            {ready ? (
              <Stack space="space.300">
                <Overview result={result} display={display} baseline={baseline} />
                <Card padding="space.200">
                  <Stack space="space.150">
                    <SectionHead title="Identified" covers={display.identified.covers} />
                    <TileRow>
                      {display.identified.tiles.map((tile) => (
                        <StatTile key={tile.label} label={tile.label} value={tile.value} crisis={tile.crisis} />
                      ))}
                    </TileRow>
                    <DynamicTable
                      {...table(
                        [
                          ['label', 'Category'],
                          ['flagged', 'Flagged'],
                          ['escalated', 'Escalated'],
                          ['crisis', 'Crisis'],
                        ],
                        display.identified.categories
                      )}
                    />
                  </Stack>
                </Card>
              </Stack>
            ) : (
              status
            )}
          </Panel>
        </TabPanel>

        <TabPanel>
          <Panel>
            {ready ? (
              <Card padding="space.200">
                <Stack space="space.150">
                  <SectionHead title="Response" covers={display.response.covers} />
                  <DynamicTable {...table(RESPONSE_COLUMNS, responseRows)} />
                  {baseline.state === 'loading' ? <Covers>Working out the unflagged baseline…</Covers> : null}
                  {baseline.state === 'failed' ? <Covers>The baseline could not be loaded, so its row shows —.</Covers> : null}
                  {baseline.state === 'ready' ? <Covers>{`Baseline: ${baseline.covers}`}</Covers> : null}
                  {baseline.state === 'ready' && baseline.timedOutText ? <Text>{baseline.timedOutText}</Text> : null}
                </Stack>
              </Card>
            ) : (
              status
            )}
          </Panel>
        </TabPanel>

        <TabPanel>
          <Panel>{ready ? <ReviewActions display={display} /> : status}</Panel>
        </TabPanel>

        <TabPanel>
          <Panel>{ready ? <ConsumerDuty display={display} /> : status}</Panel>
        </TabPanel>

        <TabPanel>
          <Panel>
            {!ready ? (
              status
            ) : baseline.state === 'loading' ? (
              <Spinner label="Preparing the export" />
            ) : (
              <Export result={result} display={display} baseline={baseline} onSaved={onSaved} />
            )}
            {/* Always in this place, so a Run does not reload the list. */}
            {savedReports}
          </Panel>
        </TabPanel>
      </Tabs>
    </Stack>
  );
};

const App = () => {
  const context = useProductContext();
  // null until the viewer runs the report; then the request object. A new
  // object on every Run, so running the same period again reloads it.
  const [request, setRequest] = useState(null);
  // Bumped after a save, so the saved reports list loads again.
  const [savedVersion, setSavedVersion] = useState(0);
  const projectKey = context && context.extension && context.extension.project ? context.extension.project.key : '';
  const timeZone = context ? context.timezone : null;
  // The default report (the current project, last full month) runs as soon
  // as the page opens. Memoised, so the Report effect does not run again on
  // every render.
  // Only strings in the dependencies, so a new context object with the same
  // values never starts the report again.
  const ready = Boolean(context);
  const today = todayIn(timeZone);
  const defaults = useMemo(() => (ready ? formDefaults(projectKey, today) : null), [ready, projectKey, today]);
  const defaultRequest = useMemo(() => {
    const r = defaults ? requestFromForm(defaults) : null;
    return r && r.request ? { ...r.request, timeZone } : null;
  }, [defaults, timeZone]);

  if (!context) return <Spinner label="Loading the report" />;
  const shown = request || defaultRequest;
  // No page heading: Jira already shows the page's title above it (#75).
  return (
    <Stack space="space.300">
      <Controls defaults={defaults} months={monthOptions(today)} onRun={(r) => setRequest({ ...r, timeZone })} />
      {shown ? (
        <Report
          request={shown}
          onSaved={() => setSavedVersion(savedVersion + 1)}
          savedReports={shown.projectKey ? <SavedReports projectKey={shown.projectKey} version={savedVersion} /> : null}
        />
      ) : (
        <Text color="color.text.subtle">Choose a project and a period, then run the report.</Text>
      )}
    </Stack>
  );
};

ForgeReconciler.render(
  <React.StrictMode>
    <App />
  </React.StrictMode>
);
