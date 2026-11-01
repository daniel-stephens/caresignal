# CareSignal — Build Plan

Oct 31, 2026 · Abusua Stephens

## Summary

We enter CareSignal in the **Specialized industries** track of Codegeist 2026 and submit by **Dec 22, 2026, 12:00 PM PT**. The pitch is *Consumer Duty evidence, generated automatically*: CareSignal is a compliance tool that happens to detect vulnerability, not a ticket classifier with a compliance slide.

- **What it does:** spots vulnerability signals in Jira Service Management tickets, flags them quietly for agents, suggests a caring reply and next steps, and records an audit trail a regulator would accept.
- **Why it wins:** a real, regulated problem with real buyers (FCA Consumer Duty, Ofgem Priority Services Register), deep use of Forge and Rovo, and a demo story people remember.
- **The main risk:** judges reading it as "yet another AI ticket triager." Leading with compliance evidence is the answer to that.
- **Demo focus:** one UK energy customer on home dialysis, from ticket to a disconnection being stopped.

## Judging criteria

The five criteria are each worth 20%. Innovation is the one most at risk, so the pitch, the compliance report and the demo all push the "evidence for regulators" angle.

| Criterion | What judges want | Our fit today | What we do about it |
| --- | --- | --- | --- |
| Technological Implementation | Thorough use of Forge and at least one Atlassian product; a working, non-trivial app | Strong | Forge trigger, issue panel, Forge SQL, Forge LLMs, Rovo agent, Rovo MCP tool, JSM APIs, all in one end-to-end flow |
| Design | A finished product, not a proof of concept | Needs work | Reserve a full polish week for the agent panel and the compliance dashboard; real empty, loading and error states |
| Potential Impact | A credible real problem, a real audience, and evidence the app solves it | Very strong | Cite FCA Consumer Duty and Ofgem PSR; show response time before and after; name the buyer (compliance and ops leads) |
| Innovation/Idea | Creative and different from existing ideas | At risk | Lead with the Consumer Duty evidence report; explainable signals with quoted phrases; feedback loop tuned per site |
| Presentation | Video shows it working end to end; pitch explains problem, audience, significance | Strong if scripted | One customer story in under 3 minutes, ending on the manager asking Rovo for the monthly evidence |

Criteria come from the [Codegeist 2026 Devpost page](https://codegeist2026.devpost.com/) via search results, since the page blocks automated reading. Re-check the full rules before submitting.

## Features

The must-haves make a complete, polished submission on their own. Stretch items only start once every must-have is demo-ready.

**Must-have**

1. **Signal detection on new tickets** across six categories: bereavement, serious illness or medical dependency, financial hardship, disability, abuse, confusion or scams.
    1. Each signal carries a confidence level and the exact phrase that triggered it, so agents and auditors can see why.
    2. Keyword and phrase rules always run; Forge LLMs add judgement for subtle cases.
2. **Quiet flagging:** raise priority, route to the trained team's queue, and post an internal (agent-only) comment explaining the signal. Nothing appears in the customer portal.
3. **Agent panel** on the ticket: signals with quoted evidence, a suggested caring reply, recommended next steps (pause collections, payment plan, Priority Services Register flag), and Confirm / Dismiss buttons.
4. **Audit trail:** every detection, agent decision, action taken and time to first response, stored in Forge SQL.
5. **Compliance evidence report (the hero feature):** a dashboard and export showing vulnerable customers identified, response times by category, actions taken, and dismissal rates, framed against FCA Consumer Duty outcomes.
6. **Rovo agent for managers:** answers questions like "How many bereavement cases did we receive this month, and how fast did we respond?" from the audit data.
7. **Admin settings:** which team receives flags, which categories are on, and the priority to set.

**Stretch**

- **Rovo MCP tool** exposing the audit data, to enter the Best MCP App bonus.
- **Feedback-tuned detection:** Confirm / Dismiss decisions adjust per-site thresholds and become examples for the LLM prompt.
- **Customer history:** link earlier tickets from the same reporter so repeat contacts are visible (a possible Teamwork Graph angle).
- **Industry presets:** energy, banking, telecoms, each with its own next-step wording.
- **Marketplace listing**, only if time allows; review adds lead time.

## Architecture

Everything runs on Forge, so ticket data never leaves Atlassian and the app can qualify for "Runs on Atlassian".

```
New JSM ticket
   │  (Forge trigger: issue created)
   ▼
Detection function
   ├─ 1. Rules: keyword + phrase lists per category  ──┐
   └─ 2. Forge LLM: category, confidence, evidence   ──┤ merged result
                                                       ▼
Actions (Jira / JSM REST APIs)          Audit store (Forge SQL)
   ├─ raise priority                       detections, decisions,
   ├─ move to Priority Care queue/team     actions, response times
   └─ internal comment (agent-only)              │
                                                 │
   ┌─────────────────────────────────────────────┼───────────────────────┐
   ▼                                             ▼                       ▼
Agent panel (UI Kit)                 Compliance report (UI Kit)   Rovo agent + MCP tool
signals, reply, next steps,          dashboard + CSV export        answers manager questions
Confirm / Dismiss → audit store                                    from the audit store
```

**Forge modules** (names to confirm against current Forge docs while scaffolding)

| Module | Purpose |
| --- | --- |
| Trigger on issue created | Runs detection on every new ticket |
| Trigger on comment created | Records the first agent response time for flagged tickets |
| Issue panel / issue context (UI Kit) | Agent panel with signals, suggested reply, Confirm / Dismiss |
| Project page (UI Kit) | Compliance evidence report and export |
| Admin page (UI Kit) | Team, categories and priority settings |
| Forge SQL | Audit trail tables |
| Forge LLMs | AI detection and reply drafting inside Atlassian (availability to confirm) |
| Rovo agent + actions | Manager Q&A over the audit data |
| Rovo MCP tool | Stretch: audit data exposed to MCP clients |

**Data model (Forge SQL)**

| Table | Key columns |
| --- | --- |
| `detections` | id, issue_key, project_key, category, confidence, evidence_phrase, source (rules / llm), detected_at |
| `decisions` | detection_id, agent_account_id, decision (confirm / dismiss), reason, decided_at |
| `actions` | issue_key, action (priority_raised, routed, psr_flag, collections_paused), actor, at |
| `responses` | issue_key, first_agent_response_at, minutes_to_response |

**Data minimisation:** health and abuse signals are special-category personal data under UK GDPR. We store only the short evidence phrase and the category, never the full ticket text, and the panel says signals are for a trained human to review.

## Bonus awards

We target two of the $1,500 bonus awards and keep the other two as options. The bonus list differs between sources, so confirm it on Devpost.

| Award | Prize | Plan | What it needs |
| --- | --- | --- | --- |
| Best Rovo Agent | $1,500 | Target | The manager agent, with well-written actions and a strong moment in the demo |
| Best MCP App | $1,500 | Target (stretch) | A Rovo MCP tool over the audit data; small to add once the data layer exists |
| Best Teamwork Graph Integration | $1,500 | Maybe | Customer history across tickets; only if the API fits cleanly |
| Best Marketplace Published App | $1,500 | Maybe | A Marketplace listing; start the review early or skip it |

## Demo video

The video tells one story in under 3 minutes: a UK energy customer on home dialysis whose disconnection notice gets stopped. Every shot shows the real app on the developer site.

| Time | Scene | What viewers see |
| --- | --- | --- |
| 0:00 to 0:20 | The problem | A busy queue. Narration: hidden among these are customers in crisis, and missing them breaks Consumer Duty. |
| 0:20 to 0:50 | The ticket arrives | "I'm on home dialysis and I've had a disconnection notice. Please don't cut off my power." Within seconds it jumps in priority and moves to the Priority Care queue. |
| 0:50 to 1:30 | The agent panel | Medical dependency signal with the quoted phrase, a suggested caring reply, next steps: pause disconnection, add the PSR flag. The agent edits the reply, sends it and clicks Confirm. |
| 1:30 to 1:50 | Subtle and false cases | "Things have been hard since mum went" is caught as possible bereavement. "My phone died" is flagged weakly and the agent dismisses it. Humans stay in control. |
| 1:50 to 2:20 | Compliance evidence | The manager opens the report: cases by category, median response time, actions taken, ready to hand to a regulator. |
| 2:20 to 2:45 | Rovo | The manager asks: "How many bereavement cases this month, and how fast did we respond?" Rovo answers from the audit data. |
| 2:45 to 3:00 | Close | "No customer in crisis gets a copy-paste reply." Built on Forge; data stays in Atlassian. |

## Timeline

Seven weeks to Dec 22. We aim to submit on **Dec 20**, leaving two days of buffer.

| Week | Dates | Goal | Done when |
| --- | --- | --- | --- |
| 1 | Nov 1 to Nov 7 | Setup and core flow | Dev site with JSM, `forge login`, app deployed; rule-based detection raises priority, routes and posts an internal comment |
| 2 | Nov 8 to Nov 14 | Agent panel | Panel shows signals, evidence, suggested reply, next steps; Confirm / Dismiss work |
| 3 | Nov 15 to Nov 21 | Audit trail and settings | Forge SQL tables filled by every step; admin page works. **Decide on the Marketplace listing.** |
| 4 | Nov 22 to Nov 28 | Compliance report and LLM | Report page with export; Forge LLM detection merged with rules (rules-only fallback stays) |
| 5 | Nov 29 to Dec 5 | Rovo | Rovo agent answers the manager questions; MCP tool and feedback tuning if on track |
| 6 | Dec 6 to Dec 12 | Design polish and testing | Panel and report polished; 50-ticket test set run, accuracy noted |
| 7 | Dec 13 to Dec 19 | Demo and write-up | Demo data seeded, video recorded and edited, Devpost text and screenshots done |
| Buffer | Dec 20 to Dec 22 | Submit | Submitted Dec 20; last two days only for fixes |

## Risks

| Risk | Impact | Mitigation |
| --- | --- | --- |
| Judges see a generic AI ticket triager | Low Innovation score | Lead with the compliance evidence report in the pitch, the video and the Devpost title |
| Forge LLMs unavailable or limited | Weaker detection | Rules engine is complete on its own; LLM is an enhancement, not a dependency |
| Detection misfires during the demo | Lost trust in the video | Record against a seeded, tested ticket set; rules give predictable results |
| Sensitive data concerns | Judges or buyers uneasy | Store evidence phrases only; agent-only visibility; "supports, never diagnoses" wording in the UI |
| Scope creep from stretch items | Unpolished core | Stretch starts only when every must-have is demo-ready; polish week is fixed |
| Marketplace review too slow | Miss that bonus | Decide by Nov 21; skip if not started |
| Forge module names or APIs changed | Rework | Confirm modules in week 1 while scaffolding |

## Submission checklist

- [ ] App installed and working on the developer site
- [ ] Demo video under 3 minutes, showing the full flow
- [ ] Devpost write-up: problem, audience, how it works, how it was built, what's next
- [ ] Screenshots of the agent panel, compliance report and Rovo answer
- [ ] Code repository link (check whether it must be public)
- [ ] Track selected: Specialized industries
- [ ] Bonus awards entered (Rovo agent, MCP if built)
- [ ] Re-read the official rules for any changed requirement

## Open questions

- Are Forge LLMs available to our account, and with which models?
- What does the official rules page say about video length, repository access and bonus eligibility?
- Do we build solo or with a team?
- Should the demo use UK energy only, or show a second industry briefly?
