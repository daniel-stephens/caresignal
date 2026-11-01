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
// All figures come from the getDashboard resolver (../resolvers/dashboard.js),
// which runs JQL counts as the signed-in user. Only aggregates and ticket
// keys are shown: no quotes, no summaries, no customer names.

import React, { useEffect, useState } from 'react';
import ForgeReconciler, {
  Box,
  Button,
  ErrorMessage,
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
  periodOptions,
  configToSave,
  savedConfig,
  dashboardDisplay,
} from './dashboardView.js';

const PROJECT_FIELD_ID = 'caresignal-gadget-project';
const PERIOD_FIELD_ID = 'caresignal-gadget-period';

// UI Kit passes an event-like object ({ target: { value } }) to onChange for
// text fields and radio groups. Accept a bare value too, to be safe.
const valueOf = (event) => (event && event.target ? event.target.value : event);

// Edit mode: project key and period. Nothing is saved until the key is valid.
const Edit = ({ initial }) => {
  const [projectKey, setProjectKey] = useState(initial.projectKey);
  const [days, setDays] = useState(String(initial.days));
  const [error, setError] = useState(null);
  const [saving, setSaving] = useState(false);

  const save = async () => {
    const result = configToSave({ projectKey, days });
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

  return (
    <Stack space="space.200">
      <Stack space="space.050">
        <Label labelFor={PROJECT_FIELD_ID}>{PROJECT_LABEL}</Label>
        <Textfield id={PROJECT_FIELD_ID} value={projectKey} onChange={(e) => setProjectKey(String(valueOf(e) ?? ''))} />
        {error ? <ErrorMessage>{error}</ErrorMessage> : <HelperMessage>{PROJECT_HELP}</HelperMessage>}
      </Stack>
      <Stack space="space.050">
        <Label labelFor={PERIOD_FIELD_ID}>{PERIOD_LABEL}</Label>
        <RadioGroup
          id={PERIOD_FIELD_ID}
          name="days"
          options={periodOptions()}
          value={days}
          onChange={(e) => setDays(String(valueOf(e)))}
        />
      </Stack>
      <Inline>
        <Button appearance="primary" onClick={save} isDisabled={saving}>
          {SAVE_TEXT}
        </Button>
      </Inline>
    </Stack>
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

  useEffect(() => {
    let active = true;
    (async () => {
      let result;
      try {
        // The resolver validates these again; it never trusts the payload.
        result = await invoke('getDashboard', { projectKey, days });
      } catch {
        result = null;
      }
      if (active) setShown(dashboardDisplay(result));
    })();
    return () => {
      active = false;
    };
  }, [projectKey, days]);

  if (!shown) return <Spinner label="Loading CareSignal overview" />;
  if (shown.state !== 'ready') {
    return (
      <SectionMessage appearance={shown.state === 'bad-project' ? 'warning' : 'error'} title={GADGET_TITLE}>
        <Text>{shown.text}</Text>
      </SectionMessage>
    );
  }

  const { scope, tiles, review, categories, waiting, decision } = shown;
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
            <Text color="color.text.subtle">waiting {waiting.oldest.age}</Text>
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
        {decision ? (
          <Text>
            Median time to decision: <Strong>{decision.text}</Strong>
            {` (${decision.capped ? 'latest ' : ''}${decision.sample} decided tickets)`}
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
  return extension.entryPoint === 'edit' ? <Edit initial={config} /> : <Overview config={config} />;
};

ForgeReconciler.render(
  <React.StrictMode>
    <App />
  </React.StrictMode>
);
