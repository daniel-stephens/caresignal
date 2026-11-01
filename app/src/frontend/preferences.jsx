// "My support preferences": a panel on the customer's Profile page in the
// Jira Service Management help centre (jiraServiceManagement:portalProfilePanel,
// UI Kit, issue #38). Uses only @forge/react components.
//
// What the customer sees, in order:
//   1. First visit: a short, calm introduction (why we ask, that it is
//      optional, and that only the people who answer their requests can
//      see it) and one button.
//   2. The form: six small groups, each saying why we ask. Nothing is
//      ticked to begin with; everything can be skipped. Each checkbox label
//      makes sense on its own ("Contact me by email"), because UI Kit cannot
//      wrap a group of checkboxes in a fieldset with a legend. The checkbox is
//      the source of truth: text typed next to an unticked box is not kept.
//      The Priority Services Register group shows only when
//      portal resolver says so (`registerOffer`, from showRegisterOffer() and
//      the admin industry preset, issue #37).
//   3. Once saved: a plain summary of what they told us, with "Change" and
//      "Remove my preferences". Removing asks once more, inline (no browser
//      dialog), then deletes the record for good.
//
// All words are in ./preferencesView.js, so they can be reviewed and tested
// as writing. Free text is always shown inside <Text>, as plain text.
//
// The form is uncontrolled, like the dashboard gadget's edit form
// (./dashboard.jsx, issue #35): `useForm().register` gives each field its
// `defaultValue` or `defaultChecked`, never `value`, so the field owns what is
// typed and no keystroke is lost to a re-render. `handleSubmit` hands the
// current values to `save`.
//
// The resolvers (../resolvers/preferences.js) work on the signed-in person's
// own record only, taken from the Forge context; no accountId is ever sent.

import React, { useCallback, useEffect, useState } from 'react';
import ForgeReconciler, {
  Box,
  Button,
  Checkbox,
  ErrorMessage,
  Form,
  FormFooter,
  FormHeader,
  FormSection,
  Heading,
  HelperMessage,
  Inline,
  Label,
  LoadingButton,
  SectionMessage,
  Spinner,
  Stack,
  Text,
  TextArea,
  Textfield,
  useForm,
} from '@forge/react';
import { invoke } from '@forge/bridge';
import { CONTACT_OPTIONS, FORMAT_OPTIONS, LIMITS, fieldsFromForm, formDefaults } from '../shared/preferences.js';
import {
  INTRO_TITLE,
  INTRO_TEXT,
  PRIVATE_TEXT,
  START_BUTTON,
  FORM_DESCRIPTION,
  CONTACT_TITLE,
  CONTACT_WHY,
  NO_PHONE_LABEL,
  FORMAT_TITLE,
  FORMAT_WHY,
  LANGUAGE_LABEL,
  LANGUAGE_HELP,
  TIME_TITLE,
  TIME_WHY,
  EXTRA_TIME_LABEL,
  HELPER_TITLE,
  HELPER_WHY,
  HAS_HELPER_LABEL,
  HELPER_NAME_LABEL,
  HELPER_RELATIONSHIP_LABEL,
  HELPER_RELATIONSHIP_HELP,
  HELPER_KEEP_TEXT,
  HELPER_CONSENT_TEXT,
  HELPER_PERMISSION_TEXT,
  PSR_TITLE,
  PSR_WHY,
  PSR_LABEL,
  NOTES_LABEL,
  NOTES_HELP,
  SAVE_BUTTON,
  CANCEL_BUTTON,
  SUMMARY_TITLE,
  CHANGE_BUTTON,
  REMOVE_BUTTON,
  SAVED_TITLE,
  SAVED_TEXT,
  CONFIRM_TITLE,
  CONFIRM_TEXT,
  CONFIRM_YES,
  CONFIRM_NO,
  REMOVED_TITLE,
  REMOVED_TEXT,
  LOADING_LABEL,
  LOAD_ERROR_TITLE,
  LOAD_ERROR_TEXT,
  TRY_AGAIN_BUTTON,
  REMOVE_ERROR_TITLE,
  REMOVE_ERROR_TEXT,
  SIGNED_OUT_TEXT,
  saveErrorFor,
  clearedNoticeFor,
  customerSummary,
} from './preferencesView.js';

// Call a resolver and always get { ok, ... } back, even if invoke rejects.
const call = async (name, payload) => {
  try {
    const result = await invoke(name, payload);
    return result && typeof result === 'object' ? result : { ok: false, error: { code: 'unexpected' } };
  } catch {
    return { ok: false, error: { code: 'unexpected' } };
  }
};

// A short message shown above the content after an action.
const Notice = ({ notice }) =>
  notice ? (
    <SectionMessage appearance={notice.appearance} title={notice.title}>
      <Text>{notice.text}</Text>
    </SectionMessage>
  ) : null;

// One labelled text field with its hint, or its error in place of the hint.
const TextInput = ({ register, getFieldId, name, label, help, error }) => (
  <Stack space="space.050">
    <Label labelFor={getFieldId(name)}>{label}</Label>
    {/* Uncontrolled: register() gives defaultValue, never `value`. */}
    <Textfield {...register(name)} maxLength={LIMITS[name]} isInvalid={Boolean(error)} />
    {error ? <ErrorMessage>{error}</ErrorMessage> : help ? <HelperMessage>{help}</HelperMessage> : null}
  </Stack>
);

// ---------------------------------------------------------------------------
// The form

const PreferencesForm = ({ record, registerOffer, onSaved, onCancel }) => {
  const { handleSubmit, register, getFieldId } = useForm({ defaultValues: formDefaults(record) });
  const [saving, setSaving] = useState(false);
  // { field, title?, text }: field is a form field name, or null for a
  // general problem shown above the buttons.
  const [problem, setProblem] = useState(null);

  const fieldError = (name) => (problem && problem.field === name ? problem.text : null);

  // handleSubmit calls this with every field's current value.
  const save = async (values) => {
    // The same check the resolver makes, so a mistake shows straight away.
    const local = fieldsFromForm(values, { registerOffer });
    if (local.error) {
      setProblem(saveErrorFor(local));
      return;
    }
    setProblem(null);
    setSaving(true);
    const result = await call('saveMyPreferences', { preferences: values });
    setSaving(false);
    if (result.ok) onSaved(result);
    else setProblem(saveErrorFor(result));
  };

  // Shown above the buttons: a general problem, or the summary of a field
  // problem (the customer has just pressed Save at the bottom of the form,
  // far from the field, and a screen reader may not announce the field's own
  // error).
  const general = problem ? (problem.field ? problem.summary || null : problem) : null;

  return (
    <Form onSubmit={handleSubmit(save)}>
      {/* No title: the module title, "My support preferences", heads the panel. */}
      <FormHeader description={FORM_DESCRIPTION} />

      <FormSection title={CONTACT_TITLE} description={CONTACT_WHY}>
        <Stack space="space.050">
          {CONTACT_OPTIONS.map((option) => (
            <Checkbox key={option.value} {...register(`contact_${option.value}`)} label={option.form} />
          ))}
          <Checkbox {...register('noPhone')} label={NO_PHONE_LABEL} isInvalid={Boolean(fieldError('noPhone'))} />
          {fieldError('noPhone') ? <ErrorMessage>{fieldError('noPhone')}</ErrorMessage> : null}
        </Stack>
      </FormSection>

      <FormSection title={FORMAT_TITLE} description={FORMAT_WHY}>
        <Stack space="space.100">
          <Stack space="space.050">
            {FORMAT_OPTIONS.map((option) => (
              <Checkbox key={option.value} {...register(`format_${option.value}`)} label={option.form} />
            ))}
          </Stack>
          <TextInput
            register={register}
            getFieldId={getFieldId}
            name="language"
            label={LANGUAGE_LABEL}
            help={LANGUAGE_HELP}
            error={fieldError('language')}
          />
        </Stack>
      </FormSection>

      <FormSection title={TIME_TITLE} description={TIME_WHY}>
        <Checkbox {...register('extraTime')} label={EXTRA_TIME_LABEL} />
      </FormSection>

      <FormSection title={HELPER_TITLE} description={HELPER_WHY}>
        <Stack space="space.100">
          <Checkbox {...register('hasHelper')} label={HAS_HELPER_LABEL} />
          <TextInput
            register={register}
            getFieldId={getFieldId}
            name="helperName"
            label={HELPER_NAME_LABEL}
            error={fieldError('helperName')}
          />
          <TextInput
            register={register}
            getFieldId={getFieldId}
            name="helperRelationship"
            label={HELPER_RELATIONSHIP_LABEL}
            help={HELPER_RELATIONSHIP_HELP}
            error={fieldError('helperRelationship')}
          />
          <Text size="small" color="color.text.subtle">
            {HELPER_KEEP_TEXT}
          </Text>
          <Text size="small" color="color.text.subtle">
            {HELPER_CONSENT_TEXT}
          </Text>
          <Text size="small" color="color.text.subtle">
            {HELPER_PERMISSION_TEXT}
          </Text>
        </Stack>
      </FormSection>

      {registerOffer ? (
        <FormSection title={PSR_TITLE} description={PSR_WHY}>
          <Checkbox {...register('psrInfo')} label={PSR_LABEL} />
        </FormSection>
      ) : null}

      <FormSection>
        <Stack space="space.050">
          <Label labelFor={getFieldId('notes')}>{NOTES_LABEL}</Label>
          <TextArea
            {...register('notes')}
            maxLength={LIMITS.notes}
            minimumRows={4}
            resize="vertical"
            isInvalid={Boolean(fieldError('notes'))}
          />
          {fieldError('notes') ? <ErrorMessage>{fieldError('notes')}</ErrorMessage> : <HelperMessage>{NOTES_HELP}</HelperMessage>}
        </Stack>
      </FormSection>

      <FormFooter align="start">
        <Stack space="space.150">
          {general ? (
            <SectionMessage appearance="warning" title={general.title}>
              <Text>{general.text}</Text>
            </SectionMessage>
          ) : null}
          <Inline space="space.100" alignBlock="center">
            <LoadingButton appearance="primary" type="submit" isLoading={saving}>
              {SAVE_BUTTON}
            </LoadingButton>
            <Button appearance="subtle" type="button" onClick={onCancel} isDisabled={saving}>
              {CANCEL_BUTTON}
            </Button>
          </Inline>
        </Stack>
      </FormFooter>
    </Form>
  );
};

// ---------------------------------------------------------------------------
// First visit, and after removing

const Intro = ({ onStart }) => (
  <Stack space="space.150">
    <Heading size="medium" as="h2">
      {INTRO_TITLE}
    </Heading>
    {INTRO_TEXT.map((line) => (
      <Text key={line}>{line}</Text>
    ))}
    <Text color="color.text.subtle">{PRIVATE_TEXT}</Text>
    <Box>
      <Button appearance="primary" onClick={onStart}>
        {START_BUTTON}
      </Button>
    </Box>
  </Stack>
);

// ---------------------------------------------------------------------------
// Saved: a calm summary, with Change and Remove

const Summary = ({ record, registerOffer, onChange, onRemoved }) => {
  const summary = customerSummary(record, undefined, { registerOffer });
  const [confirming, setConfirming] = useState(false);
  const [removing, setRemoving] = useState(false);
  const [failed, setFailed] = useState(false);

  const remove = async () => {
    setRemoving(true);
    setFailed(false);
    const result = await call('removeMyPreferences');
    setRemoving(false);
    if (result.ok) onRemoved();
    else setFailed(true);
  };

  if (!summary) return null;
  return (
    <Stack space="space.200">
      <Stack space="space.050">
        <Heading size="medium" as="h2">
          {SUMMARY_TITLE}
        </Heading>
        <Text color="color.text.subtle">{summary.savedLine}</Text>
      </Stack>

      <Box padding="space.200" backgroundColor="color.background.neutral.subtle">
        <Stack space="space.200">
          {summary.groups.map((group) => (
            <Stack key={group.key} space="space.050">
              <Heading size="xsmall" as="h3">
                {group.title}
              </Heading>
              {group.lines.map((line, i) => (
                <Text key={i}>{line}</Text>
              ))}
            </Stack>
          ))}
        </Stack>
      </Box>

      {failed ? (
        <SectionMessage appearance="warning" title={REMOVE_ERROR_TITLE}>
          <Text>{REMOVE_ERROR_TEXT}</Text>
        </SectionMessage>
      ) : null}

      {confirming ? (
        // The confirm step, inline: one more clear choice before deleting.
        <SectionMessage appearance="warning" title={CONFIRM_TITLE}>
          <Stack space="space.150">
            <Text>{CONFIRM_TEXT}</Text>
            <Inline space="space.100" alignBlock="center">
              <LoadingButton appearance="danger" isLoading={removing} onClick={remove}>
                {CONFIRM_YES}
              </LoadingButton>
              <Button appearance="default" isDisabled={removing} onClick={() => setConfirming(false)}>
                {CONFIRM_NO}
              </Button>
            </Inline>
          </Stack>
        </SectionMessage>
      ) : (
        <Inline space="space.100" alignBlock="center">
          <Button appearance="primary" onClick={onChange}>
            {CHANGE_BUTTON}
          </Button>
          <Button appearance="subtle" onClick={() => setConfirming(true)}>
            {REMOVE_BUTTON}
          </Button>
        </Inline>
      )}
    </Stack>
  );
};

// ---------------------------------------------------------------------------

const App = () => {
  // 'loading' | 'error' | 'signed-out' | 'ready'
  const [state, setState] = useState('loading');
  const [record, setRecord] = useState(null);
  // Whether to offer the Priority Services Register group. The portal
  // resolver decides from the admin industry preset (issue #37); the offer
  // shows unless it says no.
  const [registerOffer, setRegisterOffer] = useState(true);
  const [editing, setEditing] = useState(false);
  const [notice, setNotice] = useState(null);

  const load = useCallback(async () => {
    setState('loading');
    const result = await call('getMyPreferences');
    if (result.ok) {
      setRecord(result.preferences || null);
      setRegisterOffer(result.registerOffer !== false);
      setState('ready');
    } else {
      setState(result.error && result.error.code === 'not-signed-in' ? 'signed-out' : 'error');
    }
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  if (state === 'loading') return <Spinner size="medium" label={LOADING_LABEL} />;
  if (state === 'signed-out') return <Text>{SIGNED_OUT_TEXT}</Text>;
  if (state === 'error') {
    return (
      <SectionMessage appearance="warning" title={LOAD_ERROR_TITLE}>
        <Stack space="space.100">
          <Text>{LOAD_ERROR_TEXT}</Text>
          <Box>
            <Button onClick={load}>{TRY_AGAIN_BUTTON}</Button>
          </Box>
        </Stack>
      </SectionMessage>
    );
  }

  const startEditing = () => {
    setNotice(null);
    setEditing(true);
  };

  if (editing) {
    return (
      <PreferencesForm
        record={record}
        registerOffer={registerOffer}
        onCancel={() => setEditing(false)}
        onSaved={(result) => {
          setRecord(result.preferences || null);
          if (typeof result.registerOffer === 'boolean') setRegisterOffer(result.registerOffer);
          setEditing(false);
          // An empty save deletes the record: say whether there was one.
          const hadRecord = Boolean(record);
          setNotice(
            result.preferences ? { appearance: 'success', title: SAVED_TITLE, text: SAVED_TEXT } : clearedNoticeFor(hadRecord)
          );
        }}
      />
    );
  }

  return (
    <Stack space="space.200">
      <Notice notice={notice} />
      {record ? (
        <Summary
          record={record}
          registerOffer={registerOffer}
          onChange={startEditing}
          onRemoved={() => {
            setRecord(null);
            setNotice({ appearance: 'success', title: REMOVED_TITLE, text: REMOVED_TEXT });
          }}
        />
      ) : (
        <Intro onStart={startEditing} />
      )}
    </Stack>
  );
};

ForgeReconciler.render(
  <React.StrictMode>
    <App />
  </React.StrictMode>
);
