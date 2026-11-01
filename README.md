# CareSignal

No customer in crisis gets a copy-paste reply.

CareSignal is a Forge app for Jira Service Management that spots vulnerability signals in incoming tickets (bereavement, serious illness or medical dependency, financial hardship, disability, abuse, confusion or scams), flags them quietly for agents, and suggests a caring response. It records each ticket's signals, short quotes and the agent's decision on the ticket, and the compliance report turns them into figures you can give a regulator. Since #55 it also keeps an append-only audit log (detections, every Confirm and Dismiss, the actions it took, re-opens and settings changes, never customer text) and lets a team lead save a report as a frozen, hashed snapshot. See "Audit log and saved reports" for what that does and does not prove.

Built for [Codegeist 2026](https://codegeist2026.devpost.com/), Specialized industries track.

- `app/` — the Forge app
- `CareSignal-Plan.md` — build plan
- `CareSignal — App Description.pdf` — app description

## Getting started

After installing CareSignal, a Jira admin opens **Jira settings > Apps > CareSignal settings**. The **Get started** section at the top walks through four steps:

1. **Create the Priority Care queue.** The page shows the queue's JQL with a **Copy JQL** button and the five steps (also [below](#setting-up-the-priority-care-queue)); Jira has no API for creating queues.
2. **Check that CareSignal is working.** Three health checks, each with what to do if it fails: the AI check can reach the Forge LLM (or is turned off), Jira knows the CareSignal search fields (a JQL search with the `caresignalFlagged` alias works; this does not prove that every older ticket is indexed), and when CareSignal last checked a ticket. They show only pass or fail, counts and times, never ticket keys or text.
3. **Check recent tickets.** Tickets created before the install have no result, so the panel, the gadget and the report start empty. Pick a service project and click **Check recent tickets**. A confirmation first states the project, at most how many tickets will be checked (Jira's count of unchecked tickets, capped at 100), the 30-day window, that tickets with a possible risk to life always get an internal note and a priority of at least High, whatever the settings say, that other escalated tickets may have their priority raised and get an internal note (when those settings are on), and that each ticket uses the AI check (when it is on). Nothing changes until you click **Confirm and start**. CareSignal then checks the unresolved, unchecked tickets created in the last 30 days, oldest first, up to 100 per run, with your settings. Resolved tickets are never changed: the search leaves them out, and each ticket's resolution is read again just before it is checked, because a ticket can be resolved during a run; the page shows how many were skipped for that reason. Tickets that already have a result (including confirmed or dismissed ones) are never checked again. Progress shows on the page; **Stop** and **Resume** are there too, and you can leave the page while it runs.
4. **See the results** in the **CareSignal report** (a service project's sidebar) and the **CareSignal overview** dashboard gadget.

**How Check recent tickets works.** Each ticket goes through the same code as the panel's **Check this ticket** (`app/src/processing/checkTicket.js`, which calls `processIssue`). A resolver can only run for 25 seconds, so the work runs on a Forge async events queue (`consumer` module `caresignal-backfill-consumer`, function `backfill-worker`, `timeoutSeconds: 300`). The admin's click stores the run's state in Forge storage and pushes one event. Each worker step checks tickets for up to 2 minutes as the app (like the issue-created trigger), saves its place after every ticket (the search cursor and the tickets done on the current page) and pushes the next event. Every event carries the run id and a step number, and a worker only acts when both match the stored state, so a stopped or replaced run, or a duplicate or late event, does nothing. A Jira rate limit or outage asks Forge to retry the step. **Stop** writes only a separate stop key for the run (`caresignal-backfill-stop:<runId>`), never the run's state. The worker reads it before every ticket and around every save, and once it is there every save the worker makes records the run as stopped, so a worker save can never put a stopped run back to running. The page shows "Stopping" until the worker has done that. **Resume** gives the run a new run id and step and carries on from the saved place. A run that has not reported for 20 minutes shows as stalled and can be resumed. Forge's limits (checked 1 Nov 2026) are far above what a run needs: 50 events per push, 500 events per minute, a chain of at most 1,000 pushes, events kept for 24 hours, and consumer functions up to 900 seconds. One run also stops after looking at 3,000 tickets. The starting point is a fixed date 30 days back, written in the app user's time zone (read from `/rest/api/3/myself` as the app, because Jira reads JQL dates in the searching user's zone). If that zone cannot be read, the date is written in UTC 29 days back, so up to 14 hours of skew never reach past 30 days. Only Jira admins can start, stop or resume a run (each resolver checks "Administer Jira" as the user). No scope is added: async events need none.

## Data flow and storage

CareSignal runs only on Atlassian: Forge functions, the Forge LLM, Jira itself and the Forge Key-Value Store (KVS, including its Custom Entity Store). The committed `app/manifest.yml` has no `remote`, no external fetch and no web trigger.

```mermaid
flowchart LR
  T["Ticket summary + description,<br/>or a customer comment"] --> R["Phrase rules<br/>(Forge function)"]
  T -->|"at most 6,000 characters,<br/>only if the AI check is on"| L["Forge LLM<br/>(Atlassian-hosted Claude)"]
  R --> P["caresignal issue property<br/>(categories, quotes, decision)"]
  L --> P
  P --> N["Internal note (quotes)"]
  P --> A["Agent panel and status"]
  P -->|"counts, durations, keys"| C["Gadget, report, Rovo, MCP"]
  K["KVS: settings, settings log,<br/>customer support preferences"]
  K -.->|"settings: AI check on or off"| L
  K -.->|"customer's own preferences"| A
  P -.->|"categories, decisions, actions;<br/>no quotes"| E["KVS entities: audit log,<br/>saved reports"]
  C -->|"Save this report"| E
```

**What leaves the ticket.** For a new ticket CareSignal reads the summary, description, priority, project and reporter. For a later public customer comment it reads the ticket and the comment's first 10,000 characters. For its own use it also reads the ticket's existing comments (to find a note it already posted) and the edit metadata (the priorities the ticket allows); neither is sent to the LLM. The phrase rules read the text inside the Forge function. When the AI check is on, the summary and description (or, for a comment, the comment alone) also go to the Forge LLM, inside CareSignal's prompt, cut to at most 6,000 characters: the first 4,000, a short marker saying text was removed, and the last 1,942. The text is sent as the customer wrote it (only normalised: compatibility forms folded with NFKC, invisible characters removed, and `<`, `>` and their look-alikes turned into `(` and `)`), so any names, health details or other personal data in it go to the Forge LLM too. No other Jira field is sent: no reporter, account ids, attachments or other comments. Atlassian describes Forge LLMs as "Atlassian-hosted" models for adding AI "without leaving the Atlassian platform", and requests go through the same moderation checks as Atlassian's own AI features ([Forge LLMs](https://developer.atlassian.com/platform/forge/runtime-reference/forge-llms-api/)). The Forge LLM docs do not say which region the model runs in or whether prompts are kept. Turning off **Use the AI check** (or setting `CARESIGNAL_LLM` to `off`) stops every LLM call.

**Personal data.** A signal about health or disability can be special category data under UK GDPR, and abuse, bereavement and financial hardship are sensitive too. CareSignal stores:

- **The `caresignal` issue property** (in Jira, on the ticket): categories, confidence and crisis flags; at most 2 quotes per category from the ticket and 2 from later comments, each at most 140 characters; Priority Services Register suggestions, each with one quoted sentence of at most 140 characters (`psr`, `pendingPsr`); the review status, `decidedBy` (the agent's accountId) and `decidedAt`; `history` (dismissals re-opened by a later customer comment, with the dismissing agent's accountId; at most 10, and fewer if the property is trimmed, see below); `detectedAt`, `firstDetectedAt`, comment ids and LLM status codes. Never the full ticket or comment.
- **Internal notes** (Jira comments, `jsdPublic: false`): the categories and the same quotes from the customer's text.
- **KVS**: the settings (with the accountId of the last admin to save), the settings log (the last 20 changes: who, when, what) and one support-preferences record per customer, keyed by accountId, with capped free text.
- **KVS Custom Entity Store** (#55): the audit log (ticket and comment ids, categories, confidence, crisis and source, decisions with the agent's accountId, actions, re-opens, settings changes with the admin's accountId; no quotes, no customer accountId) and saved reports (the two CSV files, the project key, the period, the hashes and the accountId of whoever saved it). Each report run also keeps a one-day draft of its figures (counts and ticket keys) so it can be saved.
- **Forge logs**: ticket and comment ids, HTTP statuses and error codes. No ticket, comment or preference text.

The suggested reply is built when the panel opens and is not stored.

**Who can see what.** The agent panel and status panel are in the agent view only (no `unlicensedAccess`), for anyone who can open the ticket in Jira: signals, quotes, the suggested reply, the customer's own preferences and, when the reporter is a portal customer, up to 5 of their other flagged tickets that were not dismissed, from any project the agent can browse (key, created date, category labels, review status and a crisis marker; no quotes or summaries). Internal notes are seen by Jira users who can see the ticket's internal comments, never by portal customers. The issue property is not shown in the portal, but Jira lets anyone with *Browse projects* on the ticket read it through the REST API, and anyone with *Browse projects* and *Edit issues* change it ([issue properties](https://developer.atlassian.com/cloud/jira/platform/rest/v3/api-group-issue-properties/)); whether a portal-only customer account can call that API has not been tested. The overview gadget, the report, the Rovo agent and the MCP tools run as the viewer and give counts, durations, dates and ticket keys only, never quotes or names. Portal customers see only **My support preferences** and its pointer on each request, and only their own record.

**Egress.** None. Runs on Atlassian has three requirements: the app uses only Atlassian-hosted compute and storage; it supports data residency that matches the host Atlassian app; and customers can control external data egress (for example analytics and logs) through admin controls. An eligible app must not egress data, except for analytics ([Runs on Atlassian](https://developer.atlassian.com/platform/forge/runs-on-atlassian/)). CareSignal sends no analytics. Atlassian says an app keeps that eligibility after adding the `llm` module ([Forge LLM API reference](https://developer.atlassian.com/platform/forge/runtime-reference/forge-llms-api-reference/)). Atlassian applies eligibility automatically, and the Forge CLI can check it (see the Runs on Atlassian page). KVS is data-residency enabled, but Forge "may sometimes execute an app's invocation from a location other than" the site's ([Forge data residency](https://developer.atlassian.com/platform/forge/data-residency/)). Eligibility is a platform property, not a data protection assessment.

**Retention and erasure.** CareSignal sets no retention period of its own. The issue property and internal notes are ordinary Jira data on the ticket. They stay until the ticket is deleted, including after CareSignal is uninstalled, because CareSignal has no uninstall handler that removes them. `history` keeps at most 10 entries. Before every write the property is trimmed to stay under about 24 KB (`PROPERTY_SAFE_BYTES`, below Jira's 32 KB limit): the ids of comments with no signals go first, then the oldest `history` entries (down to the newest one), then finished comment records, then comment quotes. So `history` can hold fewer than 10. The settings log keeps 20. A customer's preferences are deleted when they remove them or save an empty form. On uninstall, Forge soft-deletes KVS data and deletes it after Atlassian's retention period ([hosted storage data lifecycle](https://developer.atlassian.com/platform/forge/storage-reference/hosted-storage-data-lifecycle/)). CareSignal reports the accountIds it keeps in KVS (support preferences, the settings and the settings log) to Atlassian every 7 days, deletes a closed account's preferences and clears a closed admin from the settings (#44; see "Personal data reporting and closed accounts" under "My support preferences"). The accountIds in the issue property (`decidedBy`, `history`) are not reported or cleared: a known gap, tracked in #62.

**The issue property is not the audit trail.** Anyone with *Edit issues* can change the property, `history` and comment quotes can be trimmed (above), and notes can be edited or deleted. An agent can switch between Confirm and Dismiss, and on the ticket each switch overwrites the earlier decision (`decidedBy`, `decidedAt`). Since #55 every decision, including each switch, is also written to the append-only audit log, which nobody can edit from Jira; see "Audit log and saved reports".

**Limits.** CareSignal supports the judgement of a trained person. It never diagnoses, never decides for the customer and never registers anyone. It only raises a ticket's priority and adds an internal note, and an agent confirms or dismisses every signal.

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

Tickets created before the app was installed have no property. Use **Check recent tickets** on the settings page (see [Getting started](#getting-started)) for the last 30 days, or **Check this ticket** in the CareSignal panel for one ticket.

Verified on caresignal-dev on 2026-11-01. Test ticket ES-1 (bereavement, medical and financial) was flagged and its priority raised to High. It got an internal note (`jsdPublic: false`, no public comments) and appeared in the Priority Care queue.

## Priority Services Register suggestions

When the evidence quotes match a Priority Services Register (PSR) need (for example "on oxygen" suggests **Oxygen use**, "my partner died" suggests **Temporary – Life changes**), the panel lists the suggested needs, each with its quote. It also gives a summary the agent can copy into their CRM and a reminder that registration needs the customer's consent. The suggested reply gets one sentence offering the register, but never in a crisis reply or when abuse was found. The internal note gets one line naming the needs. Once an agent dismisses the signals, the PSR section is hidden. The suggestions are stored in the `psr` field of the `caresignal` property.

A few needs are not tied to any vulnerability signal: young children, pensionable age, temporary life changes and "unable to communicate in English". When a ticket already has at least one signal that is not low, CareSignal also looks for these in the full text (summary, description and checked customer comments), with the same patterns and idiom guards. So "I'm on oxygen at home. My 3 year old daughter lives with me." suggests both **Oxygen use** and **Families with young children**. The suggestion quotes only the matching sentence (at most 140 characters), never the full text. A ticket with no signals gets no suggestions. In the full text, life changes only match the strong phrases (died, passed away, bereaved, made redundant, lost my job). Guards cover a child who lives elsewhere (checked in the clause around the match and in the next sentence), idioms such as "crying like a baby", other people's or workplace pensions, and negations such as "I'm not retired yet". "Expecting a baby" is not suggested, because the need is for children aged 5 or under who live in the home.

Comment order: a customer comment with no signals can name one of these needs before the ticket has a signal. CareSignal then keeps only the need and its quoted sentence (at most 140 characters, never the comment) in the `pendingPsr` field. When a signal arrives later, from a comment or a re-run of the issue trigger, the quotes are checked again and moved to `psr`. So "My 2 year old lives with me." followed by "I'm on oxygen." gives the same suggestions as the reverse order. Known limits: the ticket description is only scanned when the issue trigger runs. A need named in the description of a ticket whose first signal arrives in a later comment is not suggested. Sentences split like the detection rules, so a line break in a hard-wrapped email ("My 3 year" / "old daughter") splits the sentence and can miss the match.

Matching is deterministic (keyword patterns in `app/src/detection/psr.js`, no LLM call). CareSignal never registers anyone. Needs are shown by description only. Industry code numbers are left out because we could not confirm them from two published sources that agree.

## Later customer comments

Customers often explain their situation in a reply, not in the first message. CareSignal also checks **public comments from the customer side**: the reporter, or a portal customer. Internal comments, agent replies (any licensed account that is not the reporter), app comments and CareSignal's own notes are skipped. Each comment goes through the same detection as a new ticket. What it finds is merged into the `caresignal` property by category: the higher confidence wins, and a crisis from any source stays on. Each comment quote is stored once, with its comment id. The panel marks a signal "from a comment" when a comment added the category or its crisis flag, and "raised by a comment" when the category was already in the ticket and a comment only raised its confidence. The status lozenge counts only the first kind, and says "Crisis · from a comment" only when every crisis flag came from a comment.

A comment raises the priority and adds an internal note (which quotes the comment) only when it adds a new category, takes the ticket over the escalation threshold, or adds a crisis. A dismissed ticket goes back to pending when a comment brings a new or raised medium or high signal, or a crisis; the earlier decision is kept in `history`, and an internal note says the ticket was re-opened by a later comment and quotes it. A confirmed ticket stays confirmed. If the note cannot be posted for a reason that would not change on a retry (for example HTTP 400 or 403), CareSignal does not try again for that comment.

Limits: at most 20 comments **with signals** are recorded per ticket. A comment with no signals ("thanks", "any update?") only has its id remembered (up to 100), does not count toward the 20, and does not make an agent's open panel go stale. Only the first 10,000 characters of a comment are read, and an edited comment is not checked again. The stored property is trimmed before every write (oldest no-signal ids, older history, finished comment records, then comment quotes) so it stays well under Jira's 32 KB limit; the ticket's own signals, quotes and decision are never trimmed.

**Automation rules that comment as the customer.** An Automation for Jira rule whose actor is "User who triggered the event" posts its comments as that user. When the customer triggered the rule, CareSignal sees a public comment from the customer side and checks it. If the rule repeats the customer's words (for example `{{comment.body}}`), the same text is checked twice. This is harmless, because the merge is idempotent and nothing is counted twice, but it uses a detection call. To avoid it, set the rule's actor to "Automation for Jira" (an app account, which CareSignal skips) or make the comment internal.

## Earlier flagged tickets from this reporter

So a customer does not have to explain their situation again ("tell us once"), the panel lists up to 5 other tickets from the same reporter that CareSignal flagged, newest first: the key (a link that opens in a new tab), the created date, the category labels, the review status and a crisis marker. Nothing is quoted from those tickets, and their summary is not even requested; the agent opens a ticket to read more. Dismissed tickets are left out, because an agent already decided those signals did not apply. When an earlier ticket has confirmed signals, the section shows "Seen before". The search runs as the agent (`asUser()`, `POST /rest/api/3/search/jql` with the `caresignalFlagged` and `caresignalStatus` aliases), so it only lists tickets the agent can open, and it needs no new scope. It runs when the panel loads, in its own resolver, so a failed search leaves the rest of the panel as it is. The status lozenge and the internal note do not use history.

**Only portal customers.** History is looked up only when the reporter is a portal customer (`accountType` `customer`). When an agent raises a ticket from the Jira "Create" button or forwards an email, or an integration user or app creates it, the reporter is an `atlassian` or `app` account that raises tickets about many different people, so there is no search and no section. A customer who has a full Atlassian account does not get the section either; that is the safer way to fail. The search is also skipped if the reporter's accountId is not of the usual shape (`[A-Za-z0-9:_-]`, up to 128 characters).

**Limitation: shared customer accounts.** Jira cannot tell us whether one customer account stands for one person. A debt advice charity, a social worker, a housing association or a shared household mailbox may raise tickets for several people from one account, and their history would then mix different people's labels. The section therefore says "from this reporter", never "this customer", and when the search finds 5 or more flagged tickets it adds: "This reporter has raised several flagged tickets. If this is a shared or organisation account, these may be about different people." Agents should treat the labels as a prompt to check with the customer, not as facts about them.

## CareSignal overview dashboard gadget

Team leads and vulnerability champions can add a **CareSignal overview** gadget to a Jira dashboard. It shows, for one period and optionally one project:

- tickets **flagged**, **escalated** (a medium or high confidence signal) and **crisis** (possible risk to life; red when above 0);
- **waiting for review**: escalated tickets still pending, with the key of the oldest one (a link) and how long ago it was created ("created 12 days ago"; CareSignal has no reliable "escalated at" time, because a later comment can escalate a ticket). These two figures cover **all pending tickets created in the last 12 months**, whatever the period, so an old backlog never drops out of a short view;
- **review status**: pending, confirmed and dismissed counts, and the **dismiss rate** (dismissed ÷ decided), a quality signal for the detector;
- the **median time to decision (decided tickets only)**, from ticket created to the agent's Confirm or Dismiss, from the latest 200 decided tickets at most. Tickets still pending are not in it, so slow reviews do not show here: read it next to the waiting figures. It loads just after the other figures;
- flagged tickets **by category** (the six categories), as a UI Kit `HorizontalBarChart` with the same figures as text below it.

It shows counts and ticket keys only: no quotes, no summaries, no customer names. Every figure has its own query, so if one fails it shows "—" and the rest still show. If a project key is set and Jira refuses every count (the project does not exist, or you cannot browse it), the gadget says "Project SUPP not found, or you can't see it" instead. If Jira rate-limits a query (HTTP 429), it is retried once after a short wait (at most 2 seconds).

**Adding it to a dashboard**

1. In Jira, open **Dashboards**, then open a dashboard you can edit (or **Create dashboard**).
2. Click **Edit** (or **Add gadget**), search for **CareSignal overview** and click **Add**.
3. The gadget opens in edit mode. Enter a **Project key** such as `SUP`, or leave it empty for every service desk project you can see. Choose a **Period**: last 7, 30 or 90 days. Click **Save**.
4. To change it later, open the gadget's **⋯** menu and choose **Edit**. **Cancel** leaves edit mode and keeps the saved settings.

**How the figures are worked out.** The gadget's resolver runs as the person viewing the dashboard (`asUser()`), so each viewer only counts tickets they can browse; two leads can see different numbers on the same dashboard. Counts use `POST /rest/api/3/search/approximate-count` with the JQL aliases above, for example `created >= -30d AND caresignalFlagged = "true" AND caresignalStatus = "dismissed"` (13 counts in all; the waiting count uses `created >= -365d` instead of the period). Jira describes these as estimates, and very recent changes may take a moment to appear. The oldest waiting ticket and the median use `POST /rest/api/3/search/jql`; the median is a second resolver call (`getDashboardMedian`) made after the counts have rendered, and reads only `decidedAt` from the `caresignal` property. Both need only `read:jira-work`, which the app already has, so the gadget adds no scope, and it stays eligible for Runs on Atlassian. The period counts tickets **created** in that period (except the waiting figures, as above). A blocked AI check is stored as a medical crisis signal, so it is counted under medical and crisis until an agent reviews it. A ticket with signals in two categories counts in both.

Note: Atlassian plans to deprecate `jira:dashboardGadget` by 17 May 2027 in favour of the new `dashboards:widget` module; the gadget will need to move to it before then.

## Compliance evidence report

The overview gadget answers "what needs attention now?". The **CareSignal report** answers "what can we show for last month?": a period report for one service project that a team lead or compliance lead can export as CSV and hand to a regulator, instead of sampling tickets by hand.

**Opening and exporting it**

1. Open the service project in Jira. In the project's left navigation, under **Apps**, click **CareSignal report** (a `jira:projectPage`, shown in service projects only).
2. The report runs straight away for the current project and the **last full calendar month**. To change it, enter another **Project key**, choose **Calendar month** (the last 24 months) or **Custom range** (up to 12 months, both days included), and click **Run report**.
3. Under **Export**, click the download button on each file: `caresignal-ES-2026-10-01-to-2026-10-31-summary.csv` (every figure, with what it covers) and `…-tickets.csv` (one row per flagged ticket read). If a browser blocks the download, **Show CSV text to copy** shows the same text to paste into a file.

**What each figure means.** Every figure says what it covers. If a query fails, the figure shows "—" and the reason, never 0, and the rest still show.

1. **Identified**: tickets created in the period, how many CareSignal checked, and how many it flagged (with the share of all tickets created), escalated (a medium or high signal) and crisis, in total and per category. A ticket with signals in two categories counts in both. These are Jira's approximate counts with the same JQL clauses as the gadget, so for the same tickets the two agree.
2. **Response**: time from the ticket being created to its **first response**, meaning the first public comment by someone who is not the reporter, not a portal customer and not an app account (the comment author rules from "Later customer comments", the other way round). Internal notes, including CareSignal's own, never count. The median and the 90th percentile (nearest rank) are given for all escalated tickets and for escalated tickets in each category, next to a **baseline**: tickets in the same project that CareSignal checked and did not flag (`caresignalFlagged = "false"`), created on the same dates as the escalated tickets read (from the earliest to the latest created date, inside the period; the whole period when no escalated tickets were read), so the two samples are comparable. The page and the CSV state the dates each sample covers. Tickets with no reply yet, and tickets whose comments could not be read, are counted in their own columns, never dropped.
3. **Review**: pending, confirmed and dismissed counts, the dismiss rate, the median time from detection to the agent's decision, and how many decisions a later customer comment re-opened (from `history`). Detection is `firstDetectedAt` (below), or the latest re-open for a re-opened ticket.
4. **Actions taken**: tickets whose priority CareSignal raised, internal notes added (the ticket's note and any comment notes), and Priority Services Register needs suggested, per need. PSR needs are shown only for presets with a register (energy, water). If an admin turned off *Raise the priority* or *Add an internal note*, the page says that only crisis tickets got that action.
5. **How this supports the Consumer Duty**: short text tying each section to the FCA consumer support outcome (PRIN 2A.6), outcome monitoring (PRIN 2A.9), FG21/1's advice to compare outcomes for vulnerable customers with other customers (paragraphs 5.2 and 5.9), and, for the energy preset, Ofgem's Priority Services Register. It says the figures are evidence to support your own assessment; it never says "compliant". Sources are cited in `app/src/frontend/reportView.js`.
6. **About this data**: who and what the report covers, the caps, what is not covered, and when it ran.

**Data rules.** The report runs as the viewer (`asUser()`), so it covers only tickets they can browse, and says so. It reads CareSignal's `caresignal` issue property and the tickets' comments, and shows counts, durations, dates, ticket keys and CareSignal's own words only: no quotes, summaries, names, account ids or comment text, in the page or the CSV. The code copies allow-listed fields only (`app/src/report/figures.js`), and a test checks that none of that text can reach the page or the files. Periods are whole days in the viewer's Jira time zone (Jira reads JQL dates such as `created >= "2026-10-01" AND created < "2026-11-01"` in the user's profile time zone); the page names the zone. Tickets are counted by the day they were created. All data access is in one module (`app/src/report/source.js`). The report still reads the issue property, not the audit log (#55): the log only covers events from the version that added it onward, so a report over an older period would be empty. To keep the figures you hand over, save the report (below).

**First detection time.** `detectedAt` in the property is rewritten every time CareSignal checks a ticket again (a trigger retry, **Check this ticket**). The report needs a time that does not move, so CareSignal now also stores `firstDetectedAt`: when the first signal was found, by the ticket or by a later comment, set once and never changed. Tickets flagged before this change use their stored `detectedAt` (the last check), so their time to decision may be too short; the report counts them and says so. When such a ticket is processed again (a later comment, or **Check this ticket**), that `detectedAt` is copied into `firstDetectedAt` with `firstDetectedAtFrom: "detectedAt"`, so the report still counts it with the same caveat. New detections never get that marker.

**Limits.** A Forge function stops after 25 seconds, so the report reads at most **200 flagged tickets** and **200 baseline tickets** (oldest first), up to 300 comments per ticket, 8 tickets at a time. The main figures and the baseline are two separate resolver calls. Each sets one deadline 18 seconds after it starts: no search page, ticket or comment page is started after it, and a 429 retry whose wait would cross it is skipped. When a cap or the time limit is reached, the page and the summary CSV say so; tickets not reached count as "not checked". Otherwise a 429 is retried once, like the gadget. In the tickets CSV, *Created (UTC)* and *Decided at (UTC)* are ISO times in UTC. Not covered: tickets created before CareSignal was installed (compare *Tickets created* with *Checked by CareSignal*), deleted tickets, and deleted comments (if the first reply was deleted, the next one counts). An edited reply counts from when it was first posted.

**Scopes.** None added. Counts, searches and `GET /rest/api/3/issue/{key}/comment` all need only `read:jira-work`. The page is UI Kit with a Forge function resolver, so the app stays eligible for Runs on Atlassian.

**Saving a report (#55).** Under **Export**, **Save this report** freezes the figures on the page. The server keeps its own copy of every report it computes for a day (a draft tied to the viewer), and saving builds the two CSV files from that copy, never from the browser, so nobody can save figures the report did not compute. Each saved file ends with the time the figures were generated, the time they were saved, the snapshot id and, on its last line, the SHA-256 of every byte above that line (the UTF-8 byte order mark included). **Saved reports for ES** lists the project's last 20 saved reports, newest first, with who saved them; each file downloads exactly as stored, and the hash is checked again on every read. To check a file yourself: `sed '$d' caresignal-ES-…-summary.csv | shasum -a 256` must print the hash on its last line. Saving the same run twice gives the same snapshot. Saved reports cannot be edited or deleted from the app. Anyone who can open the report page and browse the project can list and download them; a saved report can list keys of tickets the viewer cannot browse, because it shows what the person who saved it could see.

## Audit log and saved reports

A regulator's first question about evidence is "can this be altered after the fact?". The issue property can be (see "Data flow and storage"), so since #55 CareSignal also writes an **append-only audit log**, and the report page can save **frozen snapshots** (see "Saving a report" above).

**What is logged.** One event per real change, never customer text:

| Event | When | Fields |
|---|---|---|
| detection | a ticket is checked (also when nothing is found), or a customer comment brings signals | issue id, comment id, categories with confidence, crisis flag and source (rules, llm, both, comment), escalated, AI check status |
| decision | every Confirm and Dismiss, including a switch from one to the other | issue id, decision, the status before it, the agent's accountId, time |
| action | CareSignal raised the priority or added an internal note | issue id, what, the note's comment id, the ticket or comment run that did it |
| reopen | a customer comment re-opened a dismissed ticket | issue id, comment id |
| settings | an admin saved a change on the settings page | changed fields, old and new values for the preset and the on/off settings (not the priority name), the admin's accountId, revision |

Events go through one module (`app/src/audit/events.js` builds them, `app/src/audit/log.js` writes them), called from `processIssue`, `processComment`, the panel's `decide` and `check`, and the settings save. Every field goes through an allow-list: ids must be digits, categories and statuses fixed words, accountIds the accountId pattern; anything else is dropped. The only accountIds are those of the agent who decided and the admin who saved; never the customer's.

**Append-only and idempotent.** Each event is stored under an id that is the SHA-256 of what makes it one change (for a ticket check: the signals before and after; for a comment: its id; for a decision: the agent and the decision's time), written once with KVS `keyPolicy: FAIL_IF_EXISTS`. A trigger retry produces the same id, so nothing is written twice; no code path updates an event. A failed audit write never blocks the ticket, the decision or the save: it is logged as counts and error names only (for example `CareSignal audit: 1 of 2 events not written (RATE_LIMIT_EXCEEDED)`).

**Storage choice.** The KVS Custom Entity Store (`audit-event` and `report-snapshot` entities in `app/manifest.yml`, scope `storage:app`, no new scope). Forge SQL is also Forge-hosted and data-residency enabled ([Forge data residency](https://developer.atlassian.com/platform/forge/data-residency/)), so it would keep the app eligible for Runs on Atlassian. We did not use it because adding it "will require a major version upgrade" and its tables are created by a migration that runs after install (the Forge SQL tutorial runs it from a scheduled trigger "within an hour of app installation"), so events in that window could be lost ([Forge SQL](https://developer.atlassian.com/platform/forge/storage-reference/sql/)). The entity store needs no migration, gives write-once keys and time-ordered indexes (for the retention purge and a per-ticket view), and is already in the app's scope.

**Limits.** Nothing before this version is in the log: tickets checked, decided or re-opened earlier have no events, and the log does not replay the issue property. "Append-only" is a property of CareSignal's code, not of the storage: KVS is not write-once media, and a new deploy of the app could in principle change or delete entries. There is no page to browse the log yet; it is stored as evidence and for a later viewer. A crash in the short gap after Jira accepts a priority change or note and before the event is written can lose that one action event (never duplicate it). Like all Forge storage, the log is deleted after the app is uninstalled.

**Retention: 5 years.** Audit events and saved reports are deleted 5 years after they were written, by a weekly scheduled trigger (`caresignal-audit-retention`). Five years is the longest of the record-keeping minimums we found for comparable records in the FCA Handbook: SYSC 9.1.2R ("A common platform firm must retain records related to its MiFID business for a period of at least five years") and DISP Sch 1 (complaint records under DISP 1.9.1R: three years, five for collective portfolio management) ([SYSC 9.1](https://www.handbook.fca.org.uk/handbook/SYSC/9/1.html), [DISP Sch 1](https://www.handbook.fca.org.uk/handbook/DISP/Sch/1/1.html)). It is a default, not legal advice: a firm with a longer duty, or a shorter period under its own data protection policy, should change `RETENTION_YEARS` in `app/src/audit/log.js`. KVS's own expiry (`ttl`) is not used because its maximum is one year.

**Account ids and closed-account erasure (#44).** The audit log and saved reports hold staff accountIds only: the agent who confirmed or dismissed, the admin who saved settings, the person who saved a report. They are bare accountId references, never profile data, kept as an accountability record for the retention period, the same treatment #44 (PR #60) gives `decidedBy` in the issue property and the settings log's `by`. They are not reported to Atlassian's personal data reporting API and not erased when an account closes, because rewriting an entry would break the append-only log; they are deleted with the entry after 5 years, or with app storage on uninstall. Customer accountIds never enter the log or the snapshots, so #44's erasure of customer preferences is unaffected. If Atlassian requires these accountIds to be reported, that is a follow-up and a trade-off against the append-only rule.

## Settings and industry presets

A Jira admin controls CareSignal from **Jira settings > Apps > CareSignal settings**. No developer is needed. Only Jira admins see the page. Its resolvers also check the **Administer Jira** permission as the signed-in user (`GET /rest/api/3/mypermissions?permissions=ADMINISTER`) before they read or write anything.

| Setting | Default | What it does |
|---|---|---|
| Industry preset | Energy (UK) | Sets the wording: next steps, suggested replies, the register section and the regulator line at the end of the internal note. |
| Raise the priority of escalated tickets | on | Raises the priority once per ticket, never lowers it. A crisis is always raised (see below). |
| Raise to | High | Any of the site's priorities. It is used only when the ticket's priority scheme allows it and the ticket's priority is lower. A crisis is raised to at least High. |
| Add an internal note to escalated tickets | on | The agent-only note on escalated tickets and on comments that escalate. A crisis always gets the note. |
| Use the AI check | on | The Forge LLM check. The `CARESIGNAL_LLM` variable still works as a kill switch: the LLM runs only when both allow it. The help text warns that turning it off means some crisis disclosures will not be detected. |
| Check later customer comments | on | See "Later customer comments" above. When off, comment events are ignored, and the help text warns that a crisis disclosed in a later comment will not be detected. |
| Show earlier flagged tickets from the same reporter | on | The customer history section in the panel. When off, no search runs. |

The defaults are the behaviour before the settings page existed, so nothing changes until an admin saves something. A test checks this byte for byte: the stored property, the note, every Jira call and the panel for all 157 tickets in `app/test/fixtures/tickets.json` (`app/scripts/energy-snapshot.mjs`, `app/test/fixtures/energy-snapshot.json`). A step that is turned off is skipped completely, so turning it back on works for tickets checked after that. Tickets already checked keep what was stored. The panel always shows them with the current preset's wording.

**Presets.** Detection (the six categories, confidence, escalation and crisis) is the same for every preset. Only the wording changes:

| Preset | Register section | Note footer |
|---|---|---|
| Energy (UK) | Priority Services Register, energy needs list (Ofgem) | none (unchanged) |
| Water (UK) | Priority Services Register, water needs list (Ofwat PSR standards) | Ofwat Service For All and PSR standards |
| Telecoms (UK) | none. The next steps suggest recording the customer's needs with consent. | Ofcom General Condition C5 and the guide to treating vulnerable customers fairly |
| Financial services (UK) | none. The panel says: "Record the customer's needs in line with FCA FG21/1, with their consent or after the appropriate checks, so they do not have to explain them again. Explain how the information will be used." | FCA FG21/1 and the Consumer Duty |

- **Water.** The medical steps ask about a constant water supply (for example home dialysis) rather than power. Disconnection is not mentioned, because household water cannot be cut off for unpaid bills in England and Wales. The PSR offer mentions bottled water if the supply is interrupted. The needs list keeps the energy patterns for illness, physical impairment, sight, hearing, speech, English (Ofwat adds Welsh), dementia or cognitive impairment, developmental conditions, mental health, pensionable age and young children, in Ofwat's wording. It matches home dialysis only, not powered pumps. It leaves out the needs about powered equipment or gas safety (oxygen, stair lift, careline, medicine fridge and similar) and the two temporary needs, because no water source we checked lists them.
- **Telecoms.** The steps cover not restricting the service while the account is reviewed, asking whether anyone relies on the line (for example for telecare), priority fault repair for disabled customers (General Condition C5.11), and social tariffs.
- **Financial services.** The steps cover reasonable adjustments, pausing collections or fees, and recording needs with the customer's consent or after the appropriate checks (FG21/1 paragraphs 3.17 to 3.20: the TEXAS model is "explicit consent is sought or checks made", and firms need not rely on consent to process the data).
**A crisis overrides the two action settings.** When any signal carries the crisis flag (a possible risk to life), on a new ticket or in a later comment, CareSignal always adds the internal note and always raises the priority, whatever *Raise the priority* and *Add an internal note* say. Those two settings apply to other escalations only. Both actions are internal and can be undone; a missed crisis cannot. The crisis priority is at least High: a target at or above High is used as it is; a target below High (or one the ticket's scheme does not allow) becomes "High" from the scheme's allowed values, or "Highest" when the scheme has no "High". CareSignal never picks "the first priority in the list", because Jira does not document that list's order. If a non-crisis escalation already used up the once-per-ticket priority check with a target below High, a later crisis checks once more (`crisisPriorityChecked` in the property). With the default settings, crisis tickets behave exactly as before (the energy snapshot proves it).

- Abuse, scams and crisis wording is the same in every preset. The sources are cited in `app/src/shared/settings.js`, `app/src/detection/guidance.js` and `app/src/detection/psr.js`.

**Storage and change log.** Settings are stored in the Forge Key-Value Store (`@forge/kvs`, scope `storage:app`), with a version and a revision. A save made on top of a newer revision is refused, so two admins never silently overwrite each other (the revision must be a whole number; anything else is refused). A stored value with an unknown version keeps the fields this version knows (so an action turned off stays off) and fills the rest with defaults. A value saved by a *newer* CareSignal (for example after a rollback) is read the same way, but never saved over: the page says the settings come from a newer version and turns Save off, because this version would drop the fields it does not know. A save reads both the settings and the change log strictly: if either cannot be read, nothing is written, so a storage error can never wipe the log. The triggers, the panel, the history section and the portal read the settings once per invocation. If the read fails, they log it and use the defaults for the safety actions (raise the priority, add the note, check later comments), but keep **the AI check and the customer history off**, because an admin may have turned those off for data-protection reasons (ticket text sent to the Forge LLM, another ticket's details shown to agents). The admin page says so and offers no Save until the settings can be read. The log keeps only the last 20 changes, and the page shows them: who made each one, when, and which fields changed, with old and new values for the preset and the on/off settings. Priority names are not recorded. When an admin's Atlassian account is closed, the weekly personal data report clears their accountId from the settings and the log, and the page shows "Unknown user" (see "Personal data reporting and closed accounts"). KVS is Forge-hosted storage, so the app stays eligible for Runs on Atlassian.

The priority list comes from `GET /rest/api/3/priority`, which Jira marks as deprecated. Its replacement needs the `manage:jira-configuration` scope, and `storage:app` is the only new scope this change allows. If the list cannot be loaded, the page offers the saved priority and "High".

## Ask Rovo

Team leads and vulnerability champions can ask the **CareSignal Insights** Rovo agent about the same figures as the overview gadget, in plain language. Open Rovo chat in Jira, choose **CareSignal Insights** from the agents, and ask, for example:

- "How many bereavement cases did we receive this month, and how fast did we respond?"
- "Give me the CareSignal overview for the last 30 days."
- "How many escalated tickets are waiting for review, and which is the oldest?"
- "What is the dismiss rate in ES this quarter?"

**What it answers.** The agent has four actions and answers only from them:

| Action | Gives |
|---|---|
| `get-overview` | flagged, escalated and crisis counts, flagged tickets per category, the review status (pending, confirmed, dismissed) and the dismiss rate |
| `get-category-stats` | for one category (`medical`, `bereavement`, `financial`, `disability`, `abuse`, `scams`): flagged tickets and the median time to decision |
| `get-review-backlog` | escalated tickets still pending review, and the oldest one's key and age (tickets created in the last 12 months, like the gadget) |
| `get-response-times` | time to first response, median and 90th percentile, for escalated tickets (all, or one category) against the baseline of unflagged tickets on the same dates, with the tickets with no reply yet and not checked |

For the demo question, "How many bereavement cases did we receive this month, and how fast did we respond?", the agent calls `get-category-stats` for the count and `get-response-times` for the response, and answers both. The time to decision is a separate figure and is never given as the response time.

Each answer says which project and period the figures cover. With no project, the figures cover every service desk project you can see. A figure whose query failed comes back as "couldn't get this figure", never as a number, and the agent says so.

**Periods.** CareSignal counts tickets **created** in the last 7, 30 or 90 days, counted back from now, the same choices as the gadget. Words are mapped like this:

| You say | Counted as |
|---|---|
| "this week", "last week", "past week", "7 days" | last 7 days |
| "this month", "last month", "past month", "4 weeks", "30 days" (or no period) | last 30 days |
| "this quarter", "last quarter", "last 3 months", "90 days" | last 90 days |

So "last month" is the last 30 days, not the previous calendar month, and the answer says so. Other periods ("today", "this year", a date range) are refused with the periods CareSignal can count, never guessed. The full list of phrases is `PERIOD_PHRASES` in `app/src/rovo/insights.js`.

**Time to first response.** `get-response-times` gives the compliance evidence report's figures, from the report's own code (`app/src/report/`): the same first-response rules (the first public comment by someone who is not the reporter, a portal customer or an app), the same sample (the oldest 200 flagged tickets of the period, then the escalated ones among them), and the same baseline (up to 200 tickets CareSignal checked and did not flag, created on the dates the escalated tickets read cover, widened by a day each side in UTC because Jira reads dates in your time zone). Durations use the report page's words ("2 h 0 min"). Two differences, because it is one action: the period is the last 7, 30 or 90 days, not calendar dates, and the project is optional. So for the same tickets the figures match the report page; for the same range, run the report on dates that match the last 30 days. The answer lists in `limits` anything that was capped or cut short.

Time limit: the Forge invocation limits give `action` modules (Rovo actions and MCP tools) 55 seconds, but nothing documents how long Rovo chat waits, so the action stops starting new Jira calls 11 seconds after it starts for the escalated tickets and 20 seconds after it starts for the baseline, inside the 25 seconds the report's resolvers have. Tickets not reached count as "not checked", and the answer says so.

**What it can't answer.** No outcomes, resolution times or per-agent figures, and no audit trail of decisions over time (an append-only audit log is planned in #55).

**Data rules.** The same as the gadget. The actions run as the person asking (`asUser()`), so Jira only counts tickets they can browse, and a project they can't see gets "not found, or you can't see it" and no figures. Answers hold counts, ticket keys and durations only: no quotes, summaries, customer names or comment text. Asked about a specific customer or what a ticket says, the agent declines and points to the CareSignal panel on the ticket.

**How it works.** The `rovo:agent` module and four `action` modules are in `app/manifest.yml`; each action has its own Forge function in `app/src/rovo/`, because the Forge docs do not say whether a function is told which action called it. The actions reuse the gadget's code: `get-overview` calls the gadget's `getDashboard` resolver, and `get-category-stats` and `get-review-backlog` use its query builders and query functions (`createDashboardQueries` in `app/src/resolvers/dashboard.js`), with the same retry on HTTP 429. The category median adds the category's clause to the gadget's decided-ticket JQL. `get-response-times` reuses the compliance report's data source and figures (`app/src/report/source.js`, `figures.js` and `responses.js`, which the report's resolvers also use), and reads comments with `GET /rest/api/3/issue/{key}/comment`, like the report. The actions are read-only (`actionVerb: GET`), need only `read:jira-work`, and add no scope; they run on Forge functions, so the app stays eligible for Runs on Atlassian. Rovo must be enabled on the site.

## MCP tools

The same figures are also available as **MCP tools**, so a team lead can ask from an MCP client such as Claude, or from a custom agent in Rovo Studio, as well as from the CareSignal Insights agent. CareSignal uses Forge's `rovo:mcp` module, which Atlassian lists as **Preview** (supported, but it may change at shorter notice).

| Tool | Inputs | Gives (same as) |
|---|---|---|
| `caresignal_overview` | `period` (7, 30 or 90; default 30), `projectKey` (optional) | flagged, escalated and crisis counts, flagged per category, review status and dismiss rate (`get-overview`) |
| `caresignal_category_stats` | `category` (required: `medical`, `bereavement`, `financial`, `disability`, `abuse` or `scams`), `period`, `projectKey` | flagged count and median time to decision for one category (`get-category-stats`) |
| `caresignal_review_backlog` | `projectKey` (optional) | escalated tickets waiting for review, and the oldest one's key and age; tickets created in the last 12 months (`get-review-backlog`) |
| `caresignal_response_times` | `category` (optional, one of the six), `period`, `projectKey` | time to first response, median and p90, for escalated tickets against the unflagged baseline on the same dates, with counts of no reply yet and not checked, and any caps or time-outs in `limits` (`get-response-times`) |

`period` is a number of days counted back from now (tickets **created** in that period): 7, 30 or 90 (as a number), default 30. `projectKey` is a Jira project key such as `ES` (an uppercase letter, then uppercase letters, digits or `_`), not a project name; leave it out for every service desk project you can see. Each tool returns JSON text: `{ ok, scope, figures, notes }` (`caresignal_response_times` adds `sample` and `limits`), or `{ ok: false, error, message }` for a bad input or a project you can't see. All four are read-only; no tool changes a ticket.

**Connecting a client** (as the Forge docs describe it; third-party clients are Preview):

1. A site or org admin turns the tools on. External MCP access is off by default: in **Atlassian Administration**, open **Apps > Sites >** your site **> Connected apps**, select **CareSignal**, and under **Tools** turn on the tools to expose. This is per site.
2. Add CareSignal's MCP server to your client: `https://mcp.atlassian.com/forge/5b9e2e81-0c6b-4cae-9900-0fa45d45343f` (the UUID is the app ID in `app/manifest.yml`). For example, in Claude Code: `claude mcp add --transport http caresignal https://mcp.atlassian.com/forge/5b9e2e81-0c6b-4cae-9900-0fa45d45343f`, then `/mcp` to connect.
3. The client opens an Atlassian consent screen. Choose your site (only sites with CareSignal installed and the tools turned on are listed), review the scopes and tools, and approve.

In Rovo Studio, create or edit a custom agent and add the CareSignal tools under **Connected apps**.

Atlassian notes a known issue: from a third-party client, a tool that runs as the user can fail unless you have a consent entry for the app in your Atlassian account's [Connected apps](https://id.atlassian.com/manage-profile/apps). The docs don't say how to get one. Allowing CareSignal access in Jira should create it, so if a tool fails this way, open the CareSignal overview gadget in Jira once, choose **Allow access** if asked, and try again (not yet checked on a live site). Atlassian's suggested workaround is to run the tools as the app; CareSignal does not, because then a lead could count tickets they cannot browse.

**Data rules.** The same as the gadget and the Rovo agent. Each tool runs as the person calling it (`asUser()`), so Jira only counts tickets they can browse, and a project they can't see gets "not found, or you can't see it" and no figures. Outputs hold counts, ticket keys and durations only: no quotes, summaries, customer names or comment text. A figure whose query failed is "couldn't get this figure", never 0, and every answer has a `scope` saying which project and period it covers.

**How it works.** The `rovo:mcp` module in `app/manifest.yml` lists four `action` modules (`caresignal_*`), each with its own Forge function. `app/src/rovo/mcp.js` wraps the Rovo agent's code in `app/src/rovo/insights.js`, so a tool and the matching agent action give the same answer for the same input (checked in `app/test/mcp.test.mjs`); the only difference is that a tool returns the answer as JSON text. The tools have their own actions, with descriptions and inputs written for any client's model, so the CareSignal Insights agent and its actions are unchanged. They need only `read:jira-work` and add no scope, and run on Forge functions, so the app stays eligible for Runs on Atlassian.

## My support preferences (customer portal)

CareSignal guesses at needs from what customers write. The more respectful way is to ask. In the help centre, customers can tell us how they want to be supported, in their own words and in their own time, and they can change it or delete it whenever they like ("tell us once"). The customer UI never says "flagged", "detected", "vulnerable" or "risk": it talks about support and preferences. Nothing is pre-ticked, everything is optional, and the tests check the wording (including GOV.UK style: no contractions such as "don't").

**What customers see.** Two UI Kit panels, both with `unlicensedAccess: [customer]` (portal customers have no Jira licence; anonymous visitors are not supported):

- **Profile page → "My support preferences"** (`jiraServiceManagement:portalProfilePanel`). In words, the screens are:
  1. *First visit.* A heading, "How we can support you", then: "You can tell us how you would like us to help you. Then you will not have to tell us again each time you get in touch. Everything here is optional. Share as much or as little as you like. You can change it or remove it at any time. Only the people who answer your requests can see this." One button: **Tell us your preferences**.
  2. *The form.* No second title (the panel is already titled "My support preferences"), just: "Everything is optional. Skip anything that does not apply to you." Six short groups, each saying why we ask. Every checkbox label makes sense on its own, because UI Kit cannot group checkboxes in a fieldset with a legend, so a screen reader may read only the label:
     - **How should we contact you?** "So we can contact you in the way that works for you. Tick any that suit you." Contact me by email, Contact me by text message, Contact me by phone call, Contact me by letter, Please do not phone me.
     - **Would another format help?** "So you can read and understand what we send you." Send me things in large print, in braille, as audio, in easy read; Use another language with me, and a "Which language?" box ("For example, Welsh or Polish. We only keep this if you tick "Use another language with me".").
     - **Time to talk things through.** "So we can go at a pace that suits you." I may need extra time, or for things to be explained more than once.
     - **Someone who helps you.** "So we know who helps you with your account." Someone helps me manage my account, "Their name" and "How they know you" ("For example, my daughter or my carer."), then: "We only keep their details if you tick "Someone helps me manage my account"." "Only add someone if they are happy for you to tell us about them." "Telling us their name does not give them access to your account. We will still need your permission before we talk to them."
     - **Free extra support.** "Energy and water companies keep a free list of people who may need extra help, for example during a power cut. It is called the Priority Services Register." I would like to hear about the Priority Services Register. This group only makes sense for UK energy and water suppliers, so it sits behind one switch, `showRegisterOffer(settings)` in `app/src/shared/preferences.js`. It follows the industry preset in the admin settings (see "Settings and industry presets" above): on for Energy and Water, off for Telecoms and Financial services. The portal resolver reads the settings on every call; if they cannot be read, the offer is shown. When it is off, the form hides the group, the customer's summary leaves it out and a save never keeps it.
     - **Anything else you would like us to know**, a text box: "Only tell us what you are happy to share. Only the people who answer your requests can see this. Up to 500 characters."
     Then **Save my preferences** and **Cancel**. The checkbox is the source of truth: unticking "Use another language with me" or "Someone helps me manage my account" drops the text typed with it when the form is saved, so a customer can withdraw a helper's name just by unticking. If an answer needs fixing, the error shows next to the field *and* above the buttons, where the customer pressed Save: "Please check one answer. You ticked "Contact me by phone call" and "Please do not phone me". Untick one of them, then save again."
  3. *Saved.* A green "Thank you: Your preferences are saved. Our support team will see them when they help you." Below it, a calm summary in the customer's own words ("How to contact me: Email, Letter · Please do not phone me", "Someone who helps me: Sam (my son)", ...), "Saved on 1 November 2026. Only the people who answer your requests can see this.", and two buttons: **Change** and **Remove my preferences**.
  4. *Removing.* An inline step, not a browser dialog: "Remove your preferences? This deletes everything you have told us here. Our support team will not see it any more. You can tell us again at any time." **Yes, remove them** / **Keep them**. Then: "Your preferences have been removed. We have deleted what you told us on this page. You can add your preferences again whenever you like."
  5. *Saving with nothing ticked.* This deletes the record too, and the message says what happened. If something was saved before: "Your preferences have been removed. You unticked everything, so we deleted what you told us before. You can add your preferences again at any time." If not: "Nothing saved. You did not choose anything. That is fine. You can come back at any time."
- **Each request → "Support preferences"** (`jiraServiceManagement:portalRequestDetailPanel`, in the request's side panel). If nothing is saved: "You can tell us how you would like us to support you." with a link, **Tell us your support preferences**, to the Profile page. If something is saved: "Your support preferences are saved." and **Change them**. It shows the *viewer's* own state, never the reporter's, so a request participant never learns what someone else shared. If it cannot load, it shows nothing. It shows on resolved requests too: hiding it there would need a request-read scope, and `storage:app` stays the only new scope.

**What agents see.** At the top of the CareSignal agent panel, when the ticket's reporter is a portal customer (`accountType: customer`) with saved preferences: "Customer's own support preferences. Shared by the customer on 1 November 2026. Only the customer can change this, from their help centre profile." and one line per choice (for example "Contact by: Email, Letter", "Do not phone: The customer asked us not to phone them.", "Someone helps them manage their account: Sam (my son). Check you have the customer's permission before you discuss the account with them.", "In their own words: ..."). Agents cannot edit it. The reporter is read as the agent (`asUser()`), so the section only appears on tickets the agent can open. Licensed staff can open the help centre profile too, but their own preferences never show: a ticket an agent raised for themselves shows nothing. A request raised on behalf of a customer has the customer as reporter, so it shows theirs.

**Who can see it (scope).** The record belongs to the person, not to one help centre: it is keyed by their accountId only. So it appears on every request that person reports, in every Jira Service Management project on this site, to anyone who can open that request and see the CareSignal panel. On a site with, say, IT, HR and Facilities desks, all three see the same preferences. That is why the customer copy says "Only the people who answer your requests can see this", not "only our support team". Scoping it to one help centre is possible later (the request panel's context carries the portal ID), but today the promise is per site.

**Storage and privacy.** One Forge KVS record per person (`@forge/kvs`, scope `storage:app`), key `caresignal-preferences:<accountId>`, with `version` and `updatedAt`. The portal resolvers run on their own function (`portal-resolver`), which defines only `getMyPreferences`, `saveMyPreferences` and `removeMyPreferences`; each one uses `req.context.accountId` and ignores any accountId in the payload, so a customer can only read or write their own record. The shared anonymous accountId (`unidentified`) is refused, and so is `unknown`, which the Forge user privacy guidelines say apps should not store or report. Free text is length-capped (language 60, helper name 80, relationship 60, notes 500 characters), stored as plain text and always shown as text, never as markup. Saving an empty form, or **Remove my preferences**, deletes the record; no copy is kept anywhere else (an agent may still have copied a detail into a request by hand, which is why the copy says "on this page"). Nothing a customer writes is ever logged. When the app is uninstalled, Forge soft-deletes its hosted storage, these records included, and deletes it after Atlassian's retention period. The [Forge hosted storage data lifecycle](https://developer.atlassian.com/platform/forge/storage-reference/hosted-storage-data-lifecycle/) docs do not give the number of days; they say a new installation can be relinked to the old data if a request is made within 21 days of uninstalling. Reporting stored accountIds to Atlassian and erasing data for closed accounts is described in the next paragraph. UI Kit, a Forge function and Forge KVS, with no egress, keep the app eligible for Runs on Atlassian.

**Personal data reporting and closed accounts.** As the Forge user privacy guidelines ask, CareSignal reports the accountIds it holds in Forge storage to Atlassian's personal data reporting API (`privacy.reportPersonalData` from `@forge/api`, scope `report:personal-data`, the only scope #44 adds) once every 7 days: every saved preferences record, with its `updatedAt`, and the admins in the settings (`updatedBy`) and the settings log (`by`), with the time of their latest save. `unknown` and `unidentified` are never reported. A daily scheduled trigger (`caresignal-privacy-report`, function `privacy-reporter`) starts a cycle only if the last one began 7 or more days ago, and claims it with one atomic KVS write that returns the marker it replaced (`keyPolicy: 'OVERRIDE'`, `returnValue: 'PREVIOUS'`), so of two runs at the same moment only one goes on; a cycle starts 7 to 8 days after the last. For each preferences account Atlassian answers `closed`, it deletes that person's record (`kvs.delete`, which removes all of it; nothing else holds a copy). For each admin answered `closed`, it sets `updatedBy` and that admin's `by` entries in the log to null, which the settings page shows as "Unknown user". Just before writing, it reads the settings revision and the log again; if an admin saved in the meantime, the clear is skipped for this cycle (counted in the logs) and done next cycle, because the account stays closed. A very small window remains: an admin save that commits after that last read and before the write is overwritten, together with its log entry. It cannot be closed while the settings are plain KVS keys, because `@forge/kvs` 2.1.1 supports transaction conditions only on custom entities. `updated` means the person's Atlassian profile changed; we keep no copy of profile data, so it is only counted. The preferences are read with a KVS query, 90 per page, which is the batch size of `privacy.reportPersonalData`, so each page is exactly one report call. A cycle that nears the function time limit hands its KVS cursor to a Forge queue (`caresignal-privacy`), whose consumer (`privacy-continue`) carries on. If a report fails with HTTP 429 or 5xx, the page goes back onto the queue with a delay (`Retry-After` when given, at most 15 minutes) and is retried up to 3 times. After that, or after any other failure such as a 400, the page is skipped: nothing on it is deleted, the logs count it, and the cycle carries on with the next page. If a cycle ends without reporting anything because reports failed, whether in its first run or after its retries in the queue run out, the marker from before the cycle is put back, so the next daily run tries again instead of waiting a week (each queue event carries the count reported so far and that earlier start time). A failed delete is retried next cycle, because the account is still closed. Queue events are delivered at least once and are retried after a timeout or error, so an event can arrive twice; each event carries its cycle's start time and is dropped if the cycle marker is gone or started more than an hour away from it (a later cycle, or a rolled-back one), but a redelivered event can still report one page twice in a cycle. Records a customer removes themselves are not reported (the guidelines do not ask for that). The logs give counts and error names only, never an accountId or anything a customer wrote. The guidelines say to follow a `Cycle-Period` the API returns instead of 7 days, but `privacy.reportPersonalData` (`@forge/api` 8.4) returns only the accounts, not the headers, so CareSignal uses the default 7 days. A new scope is a major version upgrade, so site admins must approve the update. The code is in `app/src/privacy/reporter.js` and `app/src/privacyTrigger.js`.

**Known gap: accountIds in the issue property.** The `caresignal` issue property holds `decidedBy`, the accountId of the agent who confirmed or dismissed a flag (and the same in `history` when a dismissed ticket is re-opened). These are not reported to Atlassian and are not cleared when an account is closed. The guidelines do not exempt them: the Forge user privacy guide's own sample "targets the use case where personal data is only being stored in Forge storage or Atlassian app entity properties" ([user privacy guidelines](https://developer.atlassian.com/platform/forge/user-privacy-guidelines/)), and an issue property is an entity property. This is an accepted risk for now, not something the guidelines allow. Reporting them would mean a JQL search across every service desk ticket each cycle. They are shown with UI Kit's `<User>`, which Atlassian renders as a former user once the account is closed and its profile erased, and they go when the ticket is deleted. The property is the ticket's review record, not an audit trail (see "Not yet an audit trail"). Follow-up issue #62 covers these accountIds, together with the accountIds in the append-only audit log planned in #55.

## LLM settings

Detection uses the phrase rules plus a Forge LLM (Atlassian-hosted Claude). An admin can turn it off with **Use the AI check** on the settings page (see above). Two Forge environment variables also control it:

- `CARESIGNAL_LLM`: set to `off` to use the phrase rules only (for example `forge variables set CARESIGNAL_LLM off`). The LLM is on by default. It overrides the settings page as a kill switch.
- `CARESIGNAL_LLM_MODEL`: the model id. The default is `claude-haiku-4-5-20251001`. If the model is retired or unknown, CareSignal picks an active model from the Forge LLM model list.

If the LLM fails, times out (8 s at most) or is rate limited, the ticket is handled by the phrase rules alone. The stored `caresignal` property records this in `llmStatus` and `llmError`.

## Live evaluation (dev only)

`@forge/llm` only runs inside Forge, so the rules + LLM score can't be measured from a laptop. A dev-only web trigger runs the real detection on test tickets inside Forge, and two local scripts send the tickets and score the results.

The web trigger is **not** in the committed `manifest.yml`. It must be a `dynamic` web trigger, only `static` web triggers can be part of "Runs on Atlassian", and `forge lint` says adding one is a major version upgrade. So one command adds it, deploys to development, and puts `manifest.yml` back straight away. Never deploy it to production. These guards are in place:

- `node scripts/live-eval-manifest.mjs deploy` only deploys to development. It refuses any other environment, and it puts `manifest.yml` back even if a step fails or you press Ctrl-C.
- `npm run lint` and `npm test` fail if `manifest.yml` has the trigger. Forge has no hook for our own checks before `forge deploy`, so run `npm run lint` before any production deploy.
- The handler returns 404 unless `CARESIGNAL_EVAL_KEY` is set and Forge reports the development environment (an unknown environment is refused too). It needs the key in the `x-caresignal-eval-key` header, compared in constant time. It logs counts only, never ticket text.

Run these from `app/`:

1. Make a long random key and set it as an encrypted Forge variable in development:

   ```
   export CARESIGNAL_EVAL_KEY=$(openssl rand -hex 32)
   forge variables set --environment development --encrypt CARESIGNAL_EVAL_KEY "$CARESIGNAL_EVAL_KEY"
   ```

2. Deploy the web trigger to development and get its URL. This one command adds the trigger to `manifest.yml`, runs `forge deploy -e development` (approve the major version upgrade when asked), upgrades the dev site install, runs `forge webtrigger create` (it needs the trigger in the local manifest), and then puts `manifest.yml` back. Copy the URL it prints:

   ```
   node scripts/live-eval-manifest.mjs deploy --site <your-site>.atlassian.net
   git status   # manifest.yml must show no change
   ```

   You can check the "Runs on Atlassian" state with `forge eligibility -e development` before and after.

3. Send the tickets and save the results. The key comes from the `CARESIGNAL_EVAL_KEY` shell variable set in step 1. Only `id` and `text` are sent:

   ```
   node scripts/run-live-eval.mjs <tickets.json> '<web trigger url>' --out live-results.json
   ```

   Tickets are checked first: duplicate ids (compared as strings), text over 20,000 characters, and body size. Tickets that fail are not sent and are listed by id only; the rest still run. Results are saved after every batch and on Ctrl-C. If the run stops (for example because of a wrong key), fix the problem and run the same command with `--resume`. Tickets that already ran are not sent again.

4. Score rules only against rules + LLM, with the LLM failure count and p50/p95 latency:

   ```
   node scripts/eval.mjs --results live-results.json --heldout <tickets.json>
   node scripts/eval.mjs --results live-results.json --heldout <tickets.json> --ran-only
   ```

   The "Rules + LLM" heading says how many tickets had an LLM answer. Tickets with no live result are scored with the rules only (the production fallback), and a warning says how many there are. `--ran-only` scores both detectors on only the tickets that really ran in Forge, to show what the LLM adds.

5. Turn it off: unset the key and deploy development again with the normal manifest (which has no trigger), so the trigger is taken off the dev site:

   ```
   forge variables unset --environment development CARESIGNAL_EVAL_KEY
   forge deploy -e development
   ```

Notes:

- `live-results*.json` holds evidence quotes from the tickets. `.gitignore` covers it, and the runner refuses an `--out` file with any other name. Don't commit it.
- Each call runs at most 10 tickets, 3 at a time, and stops starting new ones after about 11 s, so a call ends within about 20 s. Forge allows a web trigger 55 s, so this leaves plenty of room. Tickets it had no time for come back as `skipped`, and the script sends them again.
- Retries: network errors, timeouts (65 s per request), 429 (it waits for `Retry-After`) and 5xx are retried with backoff. Each ticket is in at most 4 requests in total. Tickets where detection threw (`error`) are not resent, because they would most likely fail again. If the trigger refuses a batch (400 or 413), the batch is split up to find the ticket it refuses, and that ticket is marked `rejected`.
- If you ever need to edit the manifest by hand, `node scripts/live-eval-manifest.mjs add`, `remove` and `status` still work. `remove` fails loudly if it can't take the trigger out cleanly.
- Ticket files can be a bare array or `{ "tickets": [...] }`. A ticket with `crisis: true` and an empty `expect` counts as one that should escalate.
