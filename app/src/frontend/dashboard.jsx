// CareSignal overview: the team-lead dashboard gadget (jira:dashboardGadget,
// UI Kit, issue #33). Uses only @forge/react components.
//
// One resource serves both modes. Jira opens the gadget in "edit" mode when
// it is first added and when someone chooses Edit; the context then has
// `extension.entryPoint === 'edit'` (Forge jira:dashboardGadget docs). The
// edit view saves the configuration with `view.submit(config)` from
// @forge/bridge, and Jira then shows the view again, with the saved values in
// `extension.gadgetConfiguration`.
//
// The figures come from the getDashboard resolver (../resolvers/dashboard.js),
// which runs JQL counts as the signed-in user. Once they have rendered, the
// view asks getDashboardMedian for the median time to decision, a slower
// paged search, and shows it when it arrives (PR #34 review, item 4).
//
// Cancel in edit mode: the jira:dashboardGadget docs document only
// `view.submit` for leaving edit mode (nothing about view.close for
// gadgets), so Cancel submits the saved configuration again, unchanged. It
// is shown only when there is a saved configuration to keep (PR #34 review,
// item 8). Only aggregates and ticket
// keys are shown: no quotes, no summaries, no customer names.

import React, { useEffect, useState } from 'react';
import ForgeReconciler, {
  Box,
  Button,
  ErrorMessage,
  Form,
  Heading,
  HelperMessage,
  HorizontalBarChart,
  Inline,
  Label,
  Link,
  Lozenge,
  RadioGroup,
  SectionMessage,
  Spinner,
  Stack,
  Strong,
  Text,
  Textfield,
  useForm,
  useProductContext,
} from '@forge/react';
import { invoke, view } from '@forge/bridge';
import {
  GADGET_TITLE,
  APPROXIMATE_TEXT,
  NO_WAITING_TEXT,
  NO_CATEGORIES_TEXT,
  DISMISS_RATE_HELP,
  PROJECT_LABEL,
  PROJECT_HELP,
  PERIOD_LABEL,
  SAVE_TEXT,
  CANCEL_TEXT,
  MEDIAN_LOADING_TEXT,
  periodOptions,
  editDefaults,
  configFromForm,
  savedConfig,
  cancelConfig,
  dashboardDisplay,
  medianDisplay,
} from './dashboardView.js';

// The edit form (issue #35, item 1). The project key field used to be a
// controlled Textfield (`value` from state, updated on every onChange). In
// UI Kit each keystroke makes a round trip from the field to the app and
// back, and a re-render that still carries an older `value` overwrites what
// was typed in the meantime: typing "ES" saved "S". The form now follows the
// documented UI Kit pattern instead, `Form` + `useForm` from @forge/react.
// Its fields are uncontrolled: `register` gives them `defaultValue`, never
// `value`, so the field itself owns the text, and `handleSubmit` hands the
// current values to `save` when Save is pressed.
//
// Field names, used by register() and read back in configFromForm.
const PROJECT_FIELD = 'projectKey';
const PERIOD_FIELD = 'days';
// RadioGroup takes no `id` (RadioGroupProps picks only name, aria-labelledby
// and a few others), so `labelFor` cannot reach it. The Label gets this id
// instead, and the group points at it with aria-labelledby, which is what
// associates the two (PR #34 review, item 5). UI Kit's Label still requires
// `labelFor`; it is given the group's name, which no element uses as an id,
// so it labels nothing on its own.
const PERIOD_LABEL_ID = 'caresignal-gadget-period-label';

// register() also returns an `id` (getFieldId(name)), which RadioGroup does
// not take, so it is left out for the radio group.
const withoutId = (field) => {
  const rest = { ...field };
  delete rest.id;
  return rest;
};

// Edit mode: project key and period. Nothing is saved until the key is valid.
// `previous` is what Cancel submits (the saved configuration, unchanged), or
// null when nothing is saved yet, and then Cancel is not shown.
const Edit = ({ initial, previous }) => {
  const { handleSubmit, register, getFieldId } = useForm({ defaultValues: editDefaults(initial) });
  const [error, setError] = useState(null);
  const [saving, setSaving] = useState(false);

  // handleSubmit calls this with { projectKey, days }, read from the fields.
  const save = async (data) => {
    const result = configFromForm(data);
    if (result.error) {
      setError(result.error);
      return;
    }
    setError(null);
    setSaving(true);
    try {
      await view.submit(result.config);
    } catch {
      setSaving(false);
    }
  };

  const cancel = async () => {
    setSaving(true);
    try {
      await view.submit(previous);
    } catch {
      setSaving(false);
    }
  };

  return (
    <Form onSubmit={handleSubmit(save)}>
      <Stack space="space.200">
        <Stack space="space.050">
          <Label labelFor={getFieldId(PROJECT_FIELD)}>{PROJECT_LABEL}</Label>
          {/* Uncontrolled: register() supplies name, id, defaultValue and
              onChange, and no `value`. Do not add one (issue #35). */}
          <Textfield {...register(PROJECT_FIELD)} isInvalid={Boolean(error)} />
          {error ? <ErrorMessage>{error}</ErrorMessage> : <HelperMessage>{PROJECT_HELP}</HelperMessage>}
        </Stack>
        <Stack space="space.050">
          <Label id={PERIOD_LABEL_ID} labelFor={PERIOD_FIELD}>
            {PERIOD_LABEL}
          </Label>
          <RadioGroup
            {...withoutId(register(PERIOD_FIELD))}
            aria-labelledby={PERIOD_LABEL_ID}
            options={periodOptions()}
          />
        </Stack>
        <Inline space="space.100">
          {/* type="submit" sends the Form, which runs handleSubmit(save). */}
          <Button appearance="primary" type="submit" isDisabled={saving}>
            {SAVE_TEXT}
          </Button>
          {previous ? (
            <Button appearance="subtle" type="button" onClick={cancel} isDisabled={saving}>
              {CANCEL_TEXT}
            </Button>
          ) : null}
        </Inline>
      </Stack>
    </Form>
  );
};

// One headline figure, such as "Escalated 12". Crisis is red when above 0.
const Tile = ({ tile }) => (
  <Box padding="space.100" backgroundColor={tile.crisis ? 'color.background.danger' : 'color.background.neutral'}>
    <Stack space="space.050">
      <Text size="small" color="color.text.subtle">
        {tile.label}
      </Text>
      <Heading size="medium">{tile.value}</Heading>
    </Stack>
  </Box>
);

// View mode.
const Overview = ({ config }) => {
  const { projectKey, days } = config;
  const [shown, setShown] = useState(null);
  // undefined while loading, then the medianDisplay result (null hides it).
  const [decision, setDecision] = useState(undefined);

  useEffect(() => {
    let active = true;
    setShown(null);
    setDecision(undefined);
    (async () => {
      let result;
      try {
        // The resolver validates these again; it never trusts the payload.
        result = await invoke('getDashboard', { projectKey, days });
      } catch {
        result = null;
      }
      if (!active) return;
      const display = dashboardDisplay(result);
      setShown(display);
      // Only once the counts are on screen, and only when they loaded.
      if (display.state !== 'ready') return;
      let median;
      try {
        median = await invoke('getDashboardMedian', { projectKey, days });
      } catch {
        median = null;
      }
      if (active) setDecision(medianDisplay(median));
    })();
    return () => {
      active = false;
    };
  }, [projectKey, days]);

  if (!shown) return <Spinner label="Loading CareSignal overview" />;
  if (shown.state !== 'ready') {
    return (
      <SectionMessage appearance={shown.state === 'error' ? 'error' : 'warning'} title={GADGET_TITLE}>
        <Text>{shown.text}</Text>
      </SectionMessage>
    );
  }

  const { scope, tiles, review, categories, waiting } = shown;
  return (
    <Stack space="space.200">
      <Text color="color.text.subtle">{scope}</Text>

      <Inline space="space.100" shouldWrap>
        {tiles.map((tile) => (
          <Tile key={tile.label} tile={tile} />
        ))}
      </Inline>

      <Stack space="space.100">
        <Heading size="small">Waiting for review</Heading>
        <Text size="small" color="color.text.subtle">
          {waiting.scope}
        </Text>
        <Inline space="space.100" alignBlock="center" shouldWrap>
          <Strong>{waiting.count}</Strong>
          <Text>escalated tickets pending review</Text>
        </Inline>
        {waiting.oldest ? (
          <Inline space="space.100" alignBlock="center" shouldWrap>
            <Text>Oldest:</Text>
            <Text>
              <Link href={waiting.oldest.href} openNewTab>
                {waiting.oldest.key}
              </Link>
            </Text>
            <Text color="color.text.subtle">{waiting.oldest.age}</Text>
          </Inline>
        ) : waiting.empty ? (
          <Text color="color.text.subtle">{NO_WAITING_TEXT}</Text>
        ) : null}
      </Stack>

      <Stack space="space.100">
        <Heading size="small">Review status</Heading>
        <Inline space="space.100" alignBlock="center" shouldWrap>
          {review.items.map((item) => (
            <Lozenge key={item.label} appearance={item.appearance}>
              {`${item.label}: ${item.value}`}
            </Lozenge>
          ))}
        </Inline>
        <Inline space="space.100" alignBlock="center" shouldWrap>
          <Text>Dismiss rate:</Text>
          <Strong>{review.dismissRate}</Strong>
        </Inline>
        <Text size="small" color="color.text.subtle">
          {DISMISS_RATE_HELP}
        </Text>
        {decision === undefined ? (
          <Text size="small" color="color.text.subtle">
            {MEDIAN_LOADING_TEXT}
          </Text>
        ) : decision ? (
          <Text>
            {`${decision.label}: `}
            <Strong>{decision.text}</Strong>
            {` (${decision.note})`}
          </Text>
        ) : null}
      </Stack>

      <Stack space="space.100">
        <Heading size="small">Flagged by category</Heading>
        {categories.empty ? (
          <Text color="color.text.subtle">{NO_CATEGORIES_TEXT}</Text>
        ) : (
          <>
            {categories.chart.length ? (
              <HorizontalBarChart
                data={categories.chart}
                xAccessor="label"
                yAccessor="count"
                height={240}
                // Room on the right so the x-axis's last tick label is not
                // clipped at the gadget's edge (issue #35, item 3). The
                // bars' entry animation has no prop, so it is left as is.
                plotMarginRight="space.200"
                showBorder={false}
                hideMenu
              />
            ) : null}
            {/* The same figures as text, for screen readers and for any
                category whose count could not be loaded ("—"). */}
            {categories.rows.map((row) => (
              <Inline key={row.label} space="space.100" alignBlock="center" shouldWrap>
                <Text>{row.label}</Text>
                <Strong>{row.count}</Strong>
              </Inline>
            ))}
          </>
        )}
      </Stack>

      <Text size="small" color="color.text.subtlest">
        {APPROXIMATE_TEXT}
      </Text>
    </Stack>
  );
};

const App = () => {
  const context = useProductContext();
  if (!context) return <Spinner label="Loading CareSignal overview" />;
  const extension = context.extension || {};
  const config = savedConfig(extension.gadgetConfiguration);
  return extension.entryPoint === 'edit' ? (
    <Edit initial={config} previous={cancelConfig(extension.gadgetConfiguration)} />
  ) : (
    <Overview config={config} />
  );
};

ForgeReconciler.render(
  <React.StrictMode>
    <App />
  </React.StrictMode>
);
