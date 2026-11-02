// "CareSignal settings" admin page (jira:adminPage, UI Kit, issue #37).
// Uses only @forge/react components.
//
// Jira shows this page under Jira settings > Apps, which only Jira admins can
// open. The resolvers (../resolvers/settings.js) check again that the user
// is an admin before they read or write anything, and the page shows an
// error instead of the form when they say no.
//
// The form follows the documented UI Kit pattern (Form + useForm), with
// uncontrolled fields: register() gives each field its default value, and
// handleSubmit hands the current values to `save`. This is the pattern the
// dashboard gadget moved to in issue #35, because a controlled field can
// lose what was typed between UI Kit round trips. After a save the form is
// rendered again with a new `key`, so it starts from the saved values.

import React, { useCallback, useEffect, useState } from 'react';
import ForgeReconciler, {
  Box,
  Button,
  DynamicTable,
  Form,
  Heading,
  HelperMessage,
  Label,
  SectionMessage,
  Select,
  Spinner,
  Stack,
  Tab,
  TabList,
  TabPanel,
  Tabs,
  Text,
  Toggle,
  User,
  useForm,
} from '@forge/react';
import { invoke } from '@forge/bridge';
import {
  PAGE_INTRO,
  FIELD_TEXT,
  PRESET_REGISTER_TEXT,
  SAVE_TEXT,
  SAVED_TEXT,
  UNCHANGED_TEXT,
  AUDIT_EMPTY_TEXT,
  AUDIT_HELP,
  FALLBACK_TEXT,
  NEWER_TEXT,
  PRIORITIES_UNAVAILABLE_TEXT,
  settingsErrorText,
  presetSelectOptions,
  retentionOptions,
  priorityOptions,
  formDefaults,
  settingsFromForm,
  auditRows,
  SETTINGS_TABS,
  settingsTabIndex,
  defaultSettingsTab,
} from './settingsView.js';
import { formatDateTime } from './view.js';
import { GetStarted, useGetStarted } from './GetStarted.jsx';
import { Card } from './Card.jsx';

// UI Kit Tabs need an id.
const TABS_ID = 'caresignal-settings-tabs';

// Call a resolver and always get { ok, ... } back, even if invoke rejects.
const call = async (name, payload) => {
  try {
    const result = await invoke(name, payload);
    return result && typeof result === 'object' ? result : { ok: false, error: { code: 'unexpected' } };
  } catch {
    return { ok: false, error: { code: 'unexpected' } };
  }
};

// One on/off setting: the toggle, its label and its help text. The name
// comes from the <Label> (linked by id) only; a `label` prop on the Toggle as
// well could make a screen reader say it twice (PR #43 review, item 12).
const ToggleField = ({ name, register, getFieldId }) => (
  <Stack space="space.050">
    <Label labelFor={getFieldId(name)}>{FIELD_TEXT[name].label}</Label>
    <Toggle {...register(name)} />
    <HelperMessage>{FIELD_TEXT[name].help}</HelperMessage>
  </Stack>
);

// The settings form. `data` is what getSettings returned.
const SettingsForm = ({ data, onSaved }) => {
  const defaults = formDefaults(data.settings, data.priorities);
  const { handleSubmit, register, getFieldId } = useForm({ defaultValues: defaults });
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState(null);
  // Only for the help text under the preset; the field itself stays
  // uncontrolled.
  const [preset, setPreset] = useState(defaults.preset && defaults.preset.value);
  // No Save when the settings could not be read, or were saved by a newer
  // CareSignal (a save here would lose its settings; PR #43 review item 3).
  const readOnly = data.source === 'fallback' || data.newer === true;

  const save = async (values) => {
    setSaving(true);
    setNotice(null);
    const settings = settingsFromForm(values, data.settings, data.priorities);
    const result = await call('saveSettings', { settings, revision: data.revision });
    setSaving(false);
    if (result.ok) {
      onSaved(result, result.unchanged ? UNCHANGED_TEXT : SAVED_TEXT);
      return;
    }
    if (result.error && (result.error.code === 'conflict' || result.error.code === 'newer-version')) {
      // Someone else saved, or a newer CareSignal did: reload, and say why.
      onSaved(null, settingsErrorText(result.error), 'warning');
      return;
    }
    setNotice({ appearance: 'error', text: settingsErrorText(result.error) });
  };

  const presetField = register('preset');
  // Each section keeps its heading and sits in its own Card (issue #71), with
  // more room between the fields, so the form reads as five calm groups.
  return (
    <Form onSubmit={handleSubmit(save)}>
      <Stack space="space.300">
        {notice ? (
          <SectionMessage appearance={notice.appearance}>
            <Text>{notice.text}</Text>
          </SectionMessage>
        ) : null}

        <Card>
          <Stack space="space.150">
            <Heading size="small">Industry</Heading>
            <Stack space="space.050">
              <Label labelFor={getFieldId('preset')}>{FIELD_TEXT.preset.label}</Label>
              <Select
                {...presetField}
                inputId={getFieldId('preset')}
                options={presetSelectOptions()}
                onChange={(option) => {
                  setPreset(option && option.value);
                  return presetField.onChange(option);
                }}
              />
              <HelperMessage>{FIELD_TEXT.preset.help}</HelperMessage>
              {PRESET_REGISTER_TEXT[preset] ? <Text color="color.text.subtle">{PRESET_REGISTER_TEXT[preset]}</Text> : null}
            </Stack>
          </Stack>
        </Card>

        <Card>
          <Stack space="space.250">
            <Heading size="small">Automatic actions on escalated tickets</Heading>
            <ToggleField name="raisePriority" register={register} getFieldId={getFieldId} />
            <Stack space="space.050">
              <Label labelFor={getFieldId('targetPriority')}>{FIELD_TEXT.targetPriority.label}</Label>
              <Select
                {...register('targetPriority')}
                inputId={getFieldId('targetPriority')}
                options={priorityOptions(data.priorities, data.settings && data.settings.targetPriority)}
              />
              <HelperMessage>{FIELD_TEXT.targetPriority.help}</HelperMessage>
              {data.priorities ? null : <Text color="color.text.subtle">{PRIORITIES_UNAVAILABLE_TEXT}</Text>}
            </Stack>
            <ToggleField name="addNote" register={register} getFieldId={getFieldId} />
          </Stack>
        </Card>

        <Card>
          <Stack space="space.250">
            <Heading size="small">Checking</Heading>
            <ToggleField name="aiCheck" register={register} getFieldId={getFieldId} />
            <ToggleField name="monitorComments" register={register} getFieldId={getFieldId} />
          </Stack>
        </Card>

        <Card>
          <Stack space="space.250">
            <Heading size="small">Agent panel</Heading>
            <ToggleField name="showHistory" register={register} getFieldId={getFieldId} />
          </Stack>
        </Card>

        <Card>
          <Stack space="space.250">
            <Heading size="small">Audit log</Heading>
            <Stack space="space.050">
              <Label labelFor={getFieldId('auditRetentionYears')}>{FIELD_TEXT.auditRetentionYears.label}</Label>
              <Select {...register('auditRetentionYears')} inputId={getFieldId('auditRetentionYears')} options={retentionOptions()} />
              <HelperMessage>{FIELD_TEXT.auditRetentionYears.help}</HelperMessage>
            </Stack>
          </Stack>
        </Card>

        <Box>
          {/* type="submit" sends the Form, which runs handleSubmit(save). */}
          <Button appearance="primary" type="submit" isDisabled={saving || readOnly}>
            {SAVE_TEXT}
          </Button>
        </Box>
      </Stack>
    </Form>
  );
};

// The change log: who, when, what. On its own tab, named AUDIT_TITLE
// ("Recent changes"), so it has no second heading.
const AuditLog = ({ audit }) => {
  const rows = auditRows(audit);
  return (
    <Stack space="space.150">
      <Text color="color.text.subtle">{AUDIT_HELP}</Text>
      {rows.length === 0 ? (
        <Text>{AUDIT_EMPTY_TEXT}</Text>
      ) : (
        <DynamicTable
          head={{
            cells: [
              { key: 'when', content: 'When' },
              { key: 'by', content: 'Who' },
              { key: 'what', content: 'What changed' },
            ],
          }}
          rows={rows.map((row) => ({
            key: row.key,
            cells: [
              { key: 'when', content: row.when },
              { key: 'by', content: row.by ? <User accountId={row.by} /> : 'Unknown user' },
              { key: 'what', content: row.what },
            ],
          }))}
        />
      )}
    </Stack>
  );
};

const App = () => {
  const [data, setData] = useState(null);
  const [error, setError] = useState(null);
  const [notice, setNotice] = useState(null);
  // Changes on every load, so the form starts again from the saved values.
  const [formKey, setFormKey] = useState(0);
  // The Get started checks (issue #56). They load in parallel with the
  // settings and can take a few seconds (the AI check has a 5 second
  // timeout), so nothing on the page waits for them.
  const getStarted = useGetStarted();
  // The selected tab's key (see SETTINGS_TABS). The tabs show at once, on
  // Settings, with each tab showing its own spinner until its data is in.
  const [tab, setTab] = useState('settings');
  // True once the admin clicks a tab. Until then, the tab is chosen again
  // when the checks arrive (defaultSettingsTab, issue #71); after that the
  // page never moves them away from the tab they chose.
  const [chosen, setChosen] = useState(false);
  // True once the checks have picked the tab, so it is only picked once.
  const [picked, setPicked] = useState(false);

  useEffect(() => {
    if (chosen || picked) return;
    if (getStarted.data || getStarted.error) {
      setPicked(true);
      setTab(defaultSettingsTab(getStarted.data || null));
    }
  }, [chosen, picked, getStarted.data, getStarted.error]);

  const chooseTab = (index) => {
    setChosen(true);
    setTab(SETTINGS_TABS[index] ? SETTINGS_TABS[index].key : 'start');
  };

  const load = useCallback(async () => {
    const result = await call('getSettings');
    if (result.ok) {
      setData(result);
      setError(null);
    } else {
      setError(result.error);
    }
    setFormKey((k) => k + 1);
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  const onSaved = async (result, text, appearance = 'success') => {
    setNotice({ appearance, text });
    if (result && result.ok) {
      setData((old) => ({
        ...old,
        settings: result.settings,
        revision: result.revision,
        audit: result.audit,
        updatedAt: result.updatedAt || old.updatedAt,
        source: 'stored',
      }));
      setFormKey((k) => k + 1);
    } else {
      await load();
    }
  };

  // What getSettings gave back is shown on two tabs: the form on Settings,
  // the change log on Recent changes. Both show the same error or spinner
  // until it has loaded.
  const pending = error ? (
    <SectionMessage appearance="error">
      <Text>{settingsErrorText(error)}</Text>
    </SectionMessage>
  ) : !data ? (
    <Spinner size="medium" label="Loading CareSignal settings" />
  ) : null;

  const settingsTab = (
    <Stack space="space.300">
      <Text>{PAGE_INTRO}</Text>
      {pending || (
        <Stack space="space.300">
          {data.source === 'fallback' ? (
            <SectionMessage appearance="warning">
              <Text>{FALLBACK_TEXT}</Text>
            </SectionMessage>
          ) : null}
          {data.newer === true ? (
            <SectionMessage appearance="warning">
              <Text>{NEWER_TEXT}</Text>
            </SectionMessage>
          ) : null}
          {notice ? (
            <SectionMessage appearance={notice.appearance}>
              <Text>{notice.text}</Text>
            </SectionMessage>
          ) : null}
          {data.updatedAt ? (
            <Text size="small" color="color.text.subtle">
              Last saved {formatDateTime(data.updatedAt)}
            </Text>
          ) : null}
          <SettingsForm key={formKey} data={data} onSaved={onSaved} />
        </Stack>
      )}
    </Stack>
  );

  const changesTab = pending || <AuditLog audit={data.audit} />;

  const panels = {
    start: <GetStarted data={getStarted.data} error={getStarted.error} refreshing={getStarted.refreshing} onRefresh={getStarted.load} />,
    settings: settingsTab,
    changes: changesTab,
  };

  // No page heading: Jira already shows the module title ("CareSignal
  // settings", PAGE_TITLE) at the top of an admin page. Each tab names its
  // part of the page. The tabs show straight away on Settings, so the form
  // appears as soon as getSettings returns. When the Get started checks
  // arrive they may move the page to Get started, but only if the admin has
  // not clicked a tab yet.
  return (
    <Tabs id={TABS_ID} selected={settingsTabIndex(tab)} onChange={chooseTab}>
      <TabList>
        {SETTINGS_TABS.map((t) => (
          <Tab key={t.key}>{t.label}</Tab>
        ))}
      </TabList>
      {SETTINGS_TABS.map((t) => (
        <TabPanel key={t.key}>
          <Box paddingBlockStart="space.300">{panels[t.key]}</Box>
        </TabPanel>
      ))}
    </Tabs>
  );
};

ForgeReconciler.render(
  <React.StrictMode>
    <App />
  </React.StrictMode>
);
