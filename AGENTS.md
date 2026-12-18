# Survey Digestor Development Guide

These instructions are for agents that work on this repo. They do not go into the job image.

The survey pipeline's own rules (what a run does, the chapter contract and the `consolidated.json` field names) are in [`.claude/skills/process-survey/survey-rules.md`](.claude/skills/process-survey/survey-rules.md). The prod job reads them through the `process-survey` skill. When you change the dashboard, the consolidation or the agents, read that file first and keep it in step with the code.

## What This System Does

When a user provides a CSV/XLSX survey export, the system runs 4 specialized AI analysis agents in parallel, consolidates their outputs, generates a chaptered HTML dashboard (with an embedded narrated recap video), and deploys it behind the Walrus portal, which signs SSW staff in with SSW IdentityServer.

## Architecture at a Glance

```
Survey Export (CSV/XLSX)
       │
       ▼
  /process-survey skill
  ┌──────────────────────────────────────┐
  │ 1. Validate & classify columns       │
  │ 2. Run 4 agents in parallel          │
  │    ├─ quantitative-analyzer          │
  │    ├─ qualitative-analyzer           │
  │    ├─ sentiment-analyzer             │
  │    └─ red-flag-detector              │
  │ 3. Run consolidator                  │
  │ 4. Generate dashboard from template  │
  │ 5. Deploy to Azure Blob static site │
  └──────────────────────────────────────┘
       │
       ▼
  Public URL + local dashboard
```

## Repository Structure

```
SSW.FatDigester9999/
├── .claude/
│   ├── agents/                          # 5 analysis agent prompts
│   │   ├── quantitative-analyzer.md     # Numeric/scale question analysis
│   │   ├── qualitative-analyzer.md      # Free-text theme extraction
│   │   ├── sentiment-analyzer.md        # Emotional tone profiling
│   │   ├── red-flag-detector.md         # Topic signals + recommendations
│   │   └── consolidator.md              # Harmonization, people profiles, dedup
│   └── skills/                          # User-facing skill definitions
│       ├── process-survey/SKILL.md      # PRIMARY — full pipeline
│       ├── process-survey/survey-rules.md  # Runtime rules for every survey run
│       └── list-surveys/SKILL.md        # Utility — list processed surveys
├── templates/
│   ├── survey-dashboard.html            # SSW-branded dashboard template
├── surveys/                             # .gitignored — generated output
│   └── {survey-name}/
│       └── {YYYY-MM-DD}/
│           ├── data.csv
│           ├── analysis/                # Agent outputs (JSON)
│           └── dashboard/              # Generated HTML
├── AGENTS.md                            # This file (dev agents only)
├── README.md                            # Public documentation
└── package.json
```

## Analysis Agents

All 5 agents live in `.claude/agents/`. The first 4 run **in parallel** against the survey data; the consolidator runs **after all 4 complete**.

| Agent | File | Input | Output | What It Does |
|-------|------|-------|--------|-------------|
| Quantitative Analyzer | `quantitative-analyzer.md` | Survey data | `quantitative.json` | Distributions, means, correlations, top/bottom scores, polarization detection |
| Qualitative Analyzer | `qualitative-analyzer.md` | Survey data | `qualitative.json` | Theme extraction, representative quotes, score-text contradictions |
| Sentiment Analyzer | `sentiment-analyzer.md` | Survey data | `sentiment.json` | Emotional profile, candor assessment, quant-qual alignment check |
| Red Flag Detector | `red-flag-detector.md` | Survey data | `red-flags.json` | Attrition risks, toxic patterns, management blind spots, burnout signals |
| **Consolidator** | `consolidator.md` | All 4 JSONs | **`consolidated.json`** | Cross-validation, topic dedup, people profile assembly, recommendations |

**`consolidated.json` is the single source of truth.** The dashboard is generated from it, never from raw agent outputs.

### Focus Prompt

Every agent receives an optional focus directive. Focus is **additive** — full analysis always happens, but the focus area gets extra depth. The consolidator synthesizes focus findings into a dedicated `focusSummary`.

### When to Modify an Agent

- **Changing what an agent analyzes**: Edit its `.claude/agents/*.md` prompt. Each agent has a single analytical lens — don't make one agent do another's job.
- **Changing output format**: Update the agent's JSON schema in its prompt, then update the consolidator to consume the new format, then update `templates/survey-dashboard.html` placeholders if it affects the dashboard.
- **Adding a new agent**: See [Extending the System](#extending-the-system).

## Skills

Skills in `.claude/skills/` are user-facing workflows.

| Skill | Purpose | When to Modify |
|-------|---------|----------------|
| `process-survey` | **Primary** — full pipeline from CSV/XLSX to deployed dashboard | Adding/removing pipeline steps |
| `list-surveys` | Show all processed surveys and history | Changing listing format |

## Data Flow

```
surveys/{survey-name}/
├── {YYYY-MM-DD}/                       # Analysis folder (self-contained)
│   ├── data.csv                        # Input (copy of source)
│   ├── analysis/
│   │   ├── quantitative.json           # Intermediate (agent output)
│   │   ├── qualitative.json            # Intermediate
│   │   ├── sentiment.json              # Intermediate
│   │   ├── red-flags.json              # Intermediate
│   │   └── consolidated.json           # Definitive — dashboard reads this
│   └── dashboard/
│       ├── index.html                  # Final deliverable (HTML dashboard)
│       └── walkthrough.mp4             # Recap video (embedded in index.html)
```

## Best Practices

### Agent Development

**One agent, one lens.** Each agent has a single analytical responsibility. The quantitative analyzer never extracts themes; the sentiment analyzer never does demographic cross-tabs. This enables parallel execution and makes debugging straightforward.

**Always consolidate before generating dashboards.** Without the consolidator: themes overlap, metrics conflict, the same topic appears in 5 chapters, and privacy rules may be violated.

**Use the template, don't write HTML from scratch.** Dashboards are generated from `templates/survey-dashboard.html` by replacing `{{PLACEHOLDER}}` variables with content from `consolidated.json`.

### Data Handling

**Email exclusion is absolute.** If the survey data contains email columns, they must be completely excluded from all analysis and output.

**Quote attribution is standard.** All verbatim quotes must include the respondent's name. These are not anonymous surveys — responses are attributed.

### Dashboard Content

**Each insight belongs to exactly one chapter.** The dashboard is an episode you click through; don't repeat a score as a theme, or a theme as a signal:

| Chapter | Content |
|---|---|
| The topic | The idea, rule/video/task, every question asked (Q1…Qn), what was left out |
| Where the team is at | Story beats over the structured answers, distributions, rule/video ratings, team stance |
| In their own words | Free-text themes and quotes, every free-text answer |
| Hot takes | Real disagreements (debates) and standout answers |
| What's next | Hard truths, signals, adoption gaps, recommendations, verdict |
| All questions | Every question in form order with every answer verbatim and who left it blank (raw, uncurated) |
| People | Individual respondent profiles: every question, their answer or "No answer" |

**Score decisively.** 7/10 is mediocre in surveys, not good. Real satisfaction starts at 8+. Don't let averages disguise reality.

## Extending the System

### Adding a New Agent

1. Create `.claude/agents/{agent-name}.md` with frontmatter:
   ```yaml
   ---
   name: agent-name
   description: One-line description.
   ---
   ```
2. Define what it analyzes that no existing agent covers
3. Specify a JSON output format with example data
4. Update the consolidator prompt to integrate the new agent's output
5. Update `process-survey` skill to include the new agent in parallel execution
6. If the output affects the dashboard, add a `{{PLACEHOLDER}}` in `templates/survey-dashboard.html`

### Adding a New Skill

1. Create `.claude/skills/{skill-name}/SKILL.md` with frontmatter:
   ```yaml
   ---
   name: skill-name
   description: When to use this skill.
   user-invocable: true
   ---
   ```
2. Document step-by-step instructions
3. Define input requirements and output format

### Modifying the Dashboard Template

`templates/survey-dashboard.html` uses Tailwind CSS v4, Alpine.js (chapter navigation), Chart.js (stance radar), and SSW brand colors (Red `#CC4141`, Charcoal `#333333`).

1. Add `{{NEW_PLACEHOLDER}}` in the template
2. Document expected HTML structure in `.claude/skills/process-survey/survey-rules.md`
3. Update dashboard generation logic to populate from `consolidated.json`

## Pull Requests

When creating a pull request, read `.github/pull_request_template.md` and use it as the PR body. `gh pr create --body` bypasses the template, so fill it in yourself:

1. Keep every heading and bold label, in the template's order.
2. Follow each `INSTRUCTIONS` comment, then replace it with your answer.
3. Report only evidence and reviews that actually happened. Where something wasn't verified, say so.

The body is ready when every section has an answer and no HTML comments remain.
