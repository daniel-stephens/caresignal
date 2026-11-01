// CareSignal status at a glance (jira:issueContext, UI Kit).
//
// This is the content of the small "CareSignal" panel on the right side of
// the issue view. Jira shows its header, with the status lozenge from the
// dynamicProperties function (../resolvers/status.js), on every JSM ticket.
// Once an agent has opened the panel, Jira keeps it open on other tickets, so
// this content then shows without a click.
//
// It reuses the agent panel's getPanel resolver (run as the signed-in agent)
// and the glanceStatus helper from ../shared/status.js, so the property is
// parsed in one place only. Details, evidence and Confirm/Dismiss stay in the
// agent panel.

import React, { useEffect, useState } from 'react';
import ForgeReconciler, { Inline, Lozenge, SectionMessage, Spinner, Stack, Strong, Text } from '@forge/react';
import { invoke } from '@forge/bridge';
import { glanceStatus, crisisBanner, GLANCE_UNAVAILABLE, PANEL_TITLE } from '../shared/status.js';

// Tells the agent where the agent panel is: the "CareSignal" button under the
// ticket summary.
const OPEN_PANEL_TEXT = 'Select CareSignal under the ticket summary to see the signals and decide.';
const UNAVAILABLE_TEXT = 'Reload the page, or select CareSignal under the ticket summary.';

const App = () => {
  const [status, setStatus] = useState(null);
  const [crisisStep, setCrisisStep] = useState(null);
  const [banner, setBanner] = useState(null);

  useEffect(() => {
    let active = true;
    (async () => {
      let result;
      try {
        result = await invoke('getPanel');
      } catch {
        result = null;
      }
      if (!active) return;
      if (result && result.ok) {
        setStatus(glanceStatus(result.view));
        setCrisisStep((result.view && result.view.crisisStep) || null);
        setBanner(crisisBanner(result.view));
      } else {
        setStatus(GLANCE_UNAVAILABLE);
      }
    })();
    return () => {
      active = false;
    };
  }, []);

  if (!status) return <Spinner size="small" label="Loading CareSignal status" />;

  // A crisis gets a red banner, so it cannot be missed. The title uses the
  // agent panel's wording (crisisBanner: "Possible risk to life", or "AI
  // check blocked" when the only crisis is a blocked AI check); the header
  // lozenge already says the same, so no second lozenge here.
  if (status.crisis && banner) {
    return (
      <SectionMessage appearance="error" title={`${PANEL_TITLE}: ${banner.title}`}>
        <Stack space="space.100">
          {banner.moderated ? <Text>{banner.text}</Text> : null}
          {crisisStep ? <Text>{crisisStep}</Text> : null}
          <Text>{OPEN_PANEL_TEXT}</Text>
        </Stack>
      </SectionMessage>
    );
  }

  return (
    <Stack space="space.100">
      <Inline space="space.100" alignBlock="center" shouldWrap>
        <Strong>{PANEL_TITLE}:</Strong>
        <Lozenge appearance={status.appearance}>{status.label}</Lozenge>
      </Inline>
      {status.hasSignals || status === GLANCE_UNAVAILABLE ? (
        <Text size="small" color="color.text.subtle">
          {status.hasSignals ? OPEN_PANEL_TEXT : UNAVAILABLE_TEXT}
        </Text>
      ) : null}
    </Stack>
  );
};

ForgeReconciler.render(
  <React.StrictMode>
    <App />
  </React.StrictMode>
);
