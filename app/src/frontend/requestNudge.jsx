// A small, gentle panel on each request in the help centre
// (jiraServiceManagement:portalRequestDetailPanel, UI Kit, issue #38).
//
// It shows the viewer's own state only, never anyone else's: the resolver
// reads the record of the signed-in person (from the Forge context), not the
// request's reporter. So a request participant who opens someone else's
// request sees their own state, and no one ever learns what another person
// shared.
//   - Nothing saved: "You can tell us how you would like us to support
//     you." and a link, "Tell us your support preferences", to the Profile
//     page.
//   - It shows on every request, resolved ones included. Hiding it on
//     resolved or closed requests would mean reading the request's status,
//     which needs a Jira Service Management read scope; the app keeps
//     `storage:app` as its only new scope (issue #38), so the wording is kept
//     gentle enough to sit on any request instead.
//   - Something saved: "Your support preferences are saved." and "Change
//     them".
//   - While loading, or if the call fails: nothing, so the request page is
//     never cluttered by an error from this panel.
//
// The link goes to the help centre's Profile page, where the "My support
// preferences" profile panel (./preferences.jsx) lives.

import React, { useEffect, useState } from 'react';
import ForgeReconciler, { Link, Stack, Text } from '@forge/react';
import { invoke } from '@forge/bridge';
import { NUDGE_TEXT, NUDGE_LINK, NUDGE_SAVED_TEXT, NUDGE_SAVED_LINK, PROFILE_PATH } from './preferencesView.js';

const App = () => {
  // undefined while loading, then true or false; null if it could not load.
  const [saved, setSaved] = useState(undefined);

  useEffect(() => {
    let active = true;
    (async () => {
      let result;
      try {
        result = await invoke('getMyPreferences');
      } catch {
        result = null;
      }
      if (!active) return;
      setSaved(result && result.ok ? Boolean(result.preferences) : null);
    })();
    return () => {
      active = false;
    };
  }, []);

  if (saved === undefined || saved === null) return null;
  return (
    <Stack space="space.050">
      <Text>{saved ? NUDGE_SAVED_TEXT : NUDGE_TEXT}</Text>
      <Text>
        <Link href={PROFILE_PATH}>{saved ? NUDGE_SAVED_LINK : NUDGE_LINK}</Link>
      </Text>
    </Stack>
  );
};

ForgeReconciler.render(
  <React.StrictMode>
    <App />
  </React.StrictMode>
);
