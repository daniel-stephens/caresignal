# CareSignal

No customer in crisis gets a copy-paste reply.

CareSignal is a Forge app for Jira Service Management that spots vulnerability signals in incoming tickets (bereavement, serious illness or medical dependency, financial hardship, disability, abuse, confusion or scams), flags them quietly for agents, suggests a caring response, and keeps an audit trail as evidence for regulators.

Built for [Codegeist 2026](https://codegeist2026.devpost.com/), Specialized industries track.

- `app/` — the Forge app
- `CareSignal-Plan.md` — build plan
- `CareSignal — App Description.pdf` — app description

## Setting up the Priority Care queue

CareSignal saves its result on each ticket as the `caresignal` issue property, and Jira can search it with JQL. Jira has no public REST API for creating a Service Management queue, so you set this queue up by hand once per project:

1. In the service project, open **Queues**, click **+** and choose **Create queue**.
2. Name it **Priority Care**.
3. Under **Filter by**, choose **JQL** and enter:

   ```
   resolution = Unresolved AND caresignalEscalated = "true" AND caresignalStatus != "dismissed" ORDER BY priority DESC, created ASC
   ```

4. Optional: add the **Priority** column so the order is visible.
5. Click **Create**. Limit who can see the queue to the specially trained team by using project roles.

Other useful searches:

| JQL | Shows |
|---|---|
| `caresignalCrisis = "true"` | tickets with possible risk to life. Handle these first. |
| `caresignalFlagged = "true" AND caresignalStatus = "pending"` | every flagged ticket not yet reviewed |
| `caresignalCategory = "medical"` | tickets in one category (`medical`, `bereavement`, `financial`, `disability`, `abuse`, `scams`) |

Tickets created before the app was installed have no property. Use **Check this ticket** in the CareSignal panel to process them.

Verified on caresignal-dev on 2026-11-01. Test ticket ES-1 (bereavement, medical and financial) was flagged and its priority raised to High. It got an internal note (`jsdPublic: false`, no public comments) and appeared in the Priority Care queue.

## LLM settings

Detection uses the phrase rules plus a Forge LLM (Atlassian-hosted Claude). Two Forge environment variables control it:

- `CARESIGNAL_LLM`: set to `off` to use the phrase rules only (for example `forge variables set CARESIGNAL_LLM off`). The LLM is on by default.
- `CARESIGNAL_LLM_MODEL`: the model id. The default is `claude-haiku-4-5-20251001`. If the model is retired or unknown, CareSignal picks an active model from the Forge LLM model list.

If the LLM fails, times out (8 s at most) or is rate limited, the ticket is handled by the phrase rules alone. The stored `caresignal` property records this in `llmStatus` and `llmError`.
