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
