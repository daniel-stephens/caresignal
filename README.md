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

## Live evaluation (dev only)

`@forge/llm` only runs inside Forge, so the rules + LLM score can't be measured from a laptop. A dev-only web trigger runs the real detection on test tickets inside Forge, and two local scripts send the tickets and score the results.

The web trigger is **not** in the committed `manifest.yml`. It must be a `dynamic` web trigger, and `forge lint` says adding one is a major version upgrade that loses "Runs on Atlassian". So you add it for a development deploy only and remove it when you are done. Never deploy it to production. The handler also protects itself: it returns 404 unless `CARESIGNAL_EVAL_KEY` is set, always returns 404 in production, and needs the key in the `x-caresignal-eval-key` header (compared in constant time). It logs counts only, never ticket text.

Run these from `app/`:

1. Make a long random key and set it as an encrypted Forge variable in development:

   ```
   export CARESIGNAL_EVAL_KEY=$(openssl rand -hex 32)
   forge variables set --environment development --encrypt CARESIGNAL_EVAL_KEY "$CARESIGNAL_EVAL_KEY"
   ```

2. Add the web trigger to the manifest, check it, and deploy to development. The deploy asks you to approve a major version upgrade. Then upgrade the install on the dev site so the site admin approval goes through:

   ```
   node scripts/live-eval-manifest.mjs add
   forge lint
   forge deploy -e development
   forge install --upgrade --site <your-site>.atlassian.net --product jira --environment development
   ```

3. Get the web trigger URL. Pick the dev site install and the `caresignal-live-eval` trigger if asked:

   ```
   forge webtrigger create -f caresignal-live-eval -e development -s <your-site>.atlassian.net -p jira
   ```

4. Send the tickets (batches of 10, with retries) and save the results. The key comes from the `CARESIGNAL_EVAL_KEY` shell variable set in step 1. Only `id` and `text` are sent:

   ```
   node scripts/run-live-eval.mjs <tickets.json> '<web trigger url>' --out live-results.json
   ```

5. Score rules only against rules + LLM, with the LLM failure count and p50/p95 latency:

   ```
   node scripts/eval.mjs --results live-results.json --heldout <tickets.json>
   ```

6. Turn it off: remove the trigger, unset the key, and deploy development again. Check that `git status` shows `manifest.yml` unchanged:

   ```
   node scripts/live-eval-manifest.mjs remove
   forge variables unset --environment development CARESIGNAL_EVAL_KEY
   forge deploy -e development
   ```

Notes:

- `live-results.json` holds evidence quotes from the tickets. It is in `.gitignore`; don't commit it.
- Each call runs at most 10 tickets, 3 at a time, and stops starting new ones after about 11 s, so a call ends within about 20 s. Tickets it had no time for come back as `skipped`, and the script sends them again.
- A ticket with no usable result is scored with the rules only (the production fallback) and counted in the LLM failures.
- Ticket files can be a bare array or `{ "tickets": [...] }`. A ticket with `crisis: true` and an empty `expect` counts as one that should escalate.
