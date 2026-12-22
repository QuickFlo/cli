# Building & editing QuickFlo dashboards

Read this when the task is to **author or modify a dashboard** (build one, add/edit widgets, fix a widget that looks wrong). The output is a dashboard JSON you `check` then `push`. Do **not** assume the platform monorepo is checked out locally — discover everything through the CLI.

The engine **fails silently on a bad field reference**. A missing key reads as NULL (Postgres) / `''` (ClickHouse), so a typo'd ref matches zero rows and never raises: the widget just renders empty. That single fact drives everything below. Never trust a widget you have not queried.

## Discover before building (CLI-first)

The server is the source of truth for what is queryable.

```bash
quickflo dashboards sources list                        # sources + dim/measure counts + the ds_ alias
quickflo dashboards meta -j                             # EVERY measure + dimension, exact ds_-prefixed names
quickflo dashboards sources get <src> -j                # one source's schema (fields, types, calc fields)
quickflo dashboards sources distinct <src> <dimension>  # the REAL values of a dimension
quickflo dashboards list -j                             # existing dashboards to learn patterns from
quickflo dashboards pull -d ./dashboards                # real files to copy as a scaffold
```

**Never invent a `ds_` alias or a field name.** Copy them from `meta`, character for character.

## Field references

Source-namespaced: `ds_<uuid-with-underscores>.<field>`. The field segment is the **exact schema key** — spaces, underscores, and case included. `ds_abc.CAMPAIGN TYPE` and `ds_abc.CAMPAIGN_TYPE` are different refs, and only the one matching the schema resolves. `check` catches this and suggests the right key, so lean on it rather than squinting.

Measures per source: `count`, `ratePerSecond` / `ratePerMinute` / `ratePerHour` / `ratePerDay`, and for numeric fields flagged as measures, `<field>Sum` / `Avg` / `Min` / `Max` / `CountDistinct`.

A dimension may carry an inline date bucket: `<field>:<bucket>` with `hourOfDay`, `dayOfWeek`, `day`, `month`, `quarter`, `year`, `15min`, `30min` (e.g. `ds_abc.recordTimestamp:hourOfDay`).

## Computed fields live on the data source

Two field families are defined on the **source**, not the widget, and widgets reference them **by name** through the `ds_` alias like any schema field:

- **Calculated fields** — jsep formulas over schema fields, e.g. `IF(NOT(IN(DISPOSITION, $ds.data_mapping.dispositions.is_not_contact)), 1, 0)`. A `$ds.<table>.<key>.<field>` chain reads a data-store entry **in the querying org at query time** — the referenced table must exist in whatever org runs the widget, or the formula silently matches nothing.
- **Window dimensions** — `row_number` rank fields (`{name, label, function: "row_number", partitionBy, orderBy, direction?, semantic?}`), e.g. "attempt # per DNIS". ClickHouse-served sources only.

**The trap:** `sources update -f body.json` CANNOT write either family — the server accepts only `recordSchema.{name,fields}` and silently strips the rest (the CLI warns when your body contains them). They ride dedicated commands:

```bash
quickflo dashboards sources fields <src>                     # list both families (names, formulas, ids)
quickflo dashboards sources calc-field set <src> -f f.json   # upsert by name: {name, label, type, expression, formula?, measure?, format?}
quickflo dashboards sources calc-field delete <src> <name>
quickflo dashboards sources window-dim set <src> -f f.json   # upsert by name: {name, label, function, partitionBy, orderBy, ...}
quickflo dashboards sources window-dim delete <src> <name>
```

**Cross-org:** `dashboards export` snapshots both families, and `dashboards import` reconciles them onto each mapped target source by name (create missing, update drifted, never delete) before creating the dashboard — so imported widget refs resolve. `--no-sync-fields` skips this; `--dry-run` previews it. Two things import cannot fix: a window dimension on a Postgres-served target is rejected (surfaced as a warning), and any `$ds.*` data-store table a formula reads must be populated in the target org yourself (`data-stores export`/`import`).

## The trap `check` cannot catch: value casing

`check` validates that a **field** exists. It cannot know which **value** you meant — both are legal strings. Filter matching is exact, and casing is **per-source, not a platform convention**. The same conceptual field really does differ between sources in the same org:

```bash
quickflo dashboards sources distinct "Five9 Call Log" "CALL TYPE"
# → 3rd party transfer, Inbound, Manual, Outbound, Preview, Station   ← Title Case

quickflo dashboards sources distinct "Campaign Feed" "CAMPAIGN TYPE"
# → OUTBOUND, PREVIEW, MANUAL                                          ← UPPERCASE
```

There is no house rule to infer from, so pattern-matching on a name you have seen elsewhere is guessing. **Always `sources distinct` before filtering on a value you have not personally seen in query results.** This is the single most common way a dashboard ends up confidently displaying nothing.

> **An empty `distinct` result is ambiguous.** It means "no values" OR "you got the field name wrong" — a bad dimension returns `[]` with no error, same as the query path. Confirm the name against `meta` before concluding the data is missing.

## Dashboard file format

`pull` writes one self-contained JSON per dashboard; `push` reads the same shape.

```json
{
  "id": "<uuid>",
  "name": "Ops Overview",
  "timezone": "America/New_York",
  "layout": [{ "widgetId": "<uuid or file-local id>", "x": 0, "y": 0, "w": 6, "h": 4 }],
  "widgets": [
    {
      "id": "<uuid>",
      "title": "Calls by campaign",
      "chartType": "bar",
      "dataSourceId": "<uuid>",
      "queryConfig": {
        "measures": ["ds_abc.count"],
        "dimensions": ["ds_abc.CAMPAIGN TYPE"],
        "filters": [{ "dimension": "ds_abc.CAMPAIGN TYPE", "operator": "equals", "values": ["OUTBOUND"] }],
        "order": { "ds_abc.count": "desc" },
        "limit": 20
      }
    }
  ]
}
```

Widget reconcile on `push` is by `id`: a **UUID** `id` updates that widget in place; any **non-UUID** id (e.g. `"conversion-card"`) creates a new one and wires it into the layout. Widgets removed from the file are deleted. Referenced data sources must already exist.

A layout item with `"hidden": true` keeps its widget off the page. The widget still exists, keeps its place for when it is shown again, and is still read by an Agent Insights widget on the dashboard. Use it for supporting charts that should feed a report without being on screen.

## Agent Insights and actions

An Agent Insights widget reads the dashboard's data widgets on a schedule and publishes a report of findings. It has no data source and no query of its own: the server refuses `dataSourceId` or `queryConfig` on it. Add it to the dashboard file's `widgets`, put its `id` in `layout`, then check and push the dashboard as usual. `dashboards check` checks data widgets only: the server checks the Insights settings when the dashboard is saved.

```json
{
  "id": "staffing-report",
  "title": "Staffing report",
  "chartType": "agent-insights",
  "displayConfig": {
    "insights": {
      "schemaVersion": 1,
      "goal": "Find queues where waiting contacts exceed ready agents. Give the numbers behind each finding and say what data is missing.",
      "dateRange": "last 7 days",
      "refresh": "daily",
      "timezone": "America/Chicago",
      "maxFindings": 5
    }
  }
}
```

A full-width report uses `w: 12, h: 9` in the layout.

| Field | Rule |
| --- | --- |
| `schemaVersion` | Required. Always `1`. |
| `goal` | Required. What the report should look for, up to 30,000 characters. |
| `dateRange` | Required. The period each report covers, in the dashboard date range format: `today`, `yesterday`, `last 7 days`, `last 30 minutes`. |
| `refresh` | `daily` (default), `weekly` or `custom`. Daily and weekly reports run at the time of day, and weekday, the widget was created, read in `timezone`. |
| `cron` | Required when `refresh` is `custom`. Optional with `intervalMinutes`, where it names the hours and days (see below). Ignored otherwise. Five fields, with a single number from 0 to 59 in the minute field, so at most once an hour. |
| `timezone` | IANA name. Default `UTC`. |
| `maxFindings` | `3`, `5` or `10`. Default `5`. |
| `contextWorkflows` | Prerun tools. See Tools. |
| `agentTools` | Agent tools. See Tools. |

`dateRange` and the schedule are separate settings: a short period does not make reports run more often.

`quickflo triggers insight-settings <widget-uuid> -j` returns `creditsPerReport`, the price of each published report. It is the same for every widget and every schedule.

### A report every 15 or 30 minutes

Any Agent Insights widget can use this schedule, a new one included. It is written as `"intervalMinutes": 15` or `30`, with `refresh` set to `daily` or left out. Leave `intervalMinutes` out for every other schedule.

To run only in certain hours and days, add `cron`: a five-field expression whose minute field is the interval (`*/15` or `*/30`), read in the widget's `timezone`. Leave `cron` out to run all day, every day.

```json
{
  "intervalMinutes": 15,
  "dateRange": "last 7 days",
  "refresh": "daily",
  "cron": "*/15 9-16 * * 1-5",
  "timezone": "America/New_York"
}
```

That is every 15 minutes from 9:00 to 4:45pm, Monday to Friday, New York time: 160 reports a week in place of 672.

`dashboards push` checks how the schedule is written against the file before it sends anything.

The price per published report is the same on every schedule, so running all day this one costs `creditsPerReport` times 96 reports a day (15 minutes) or 48 (30 minutes): 288 or 144 credits a day at a price of 3, and 2,016 or 1,008 a week. A `cron` that limits the hours and days lowers it in proportion: the example above is 480 credits a week. Tell the owner that figure before making the change.

Otherwise it is a normal report. `goal`, `dateRange`, `maxFindings` and tools all work as on any other schedule, and the dashboard can hold any number of data widgets. Prerun tools run before each report, so their workflow runs add up at the same rate.

QuickFlo runs a limited number of these at once across all organizations, so at busy times a report can arrive late, and an interval missed while waiting is not made up.

The schedule travels with the widget: `dashboards import` and a package install keep it, and the reports and their cost start in the importing organization as soon as the widget exists there.

### Tools

Tools are workflows a report can run to read what is true now. There are two kinds, and a widget can have both.

| | Prerun tool | Agent tools |
| --- | --- | --- |
| Field | `contextWorkflows` | `agentTools` |
| When it runs | Before every report | Only when the report writer decides to call it |
| How many | Up to 2 workflows | Up to 8 entries, each a workflow or a tool pack |
| Inputs | Fixed values only | Fixed values, and values the report writer may choose |
| What it returns | A fixed shape: `observed_at` and `facts` | Whatever the workflow returns |
| Can back an Automatic action's repeat rule | Yes | No |

```json
"contextWorkflows": [
  {
    "workflowId": "aaaaaaaa-0000-4000-8000-000000000003",
    "inputs": [{"path": ["queue"], "source": "fixed", "value": "support"}],
    "maxAgeSeconds": 300
  }
],
"agentTools": [
  {"kind": "inline", "templateId": "aaaaaaaa-0000-4000-8000-000000000004", "fixedInputs": {"region": "west"}},
  {"kind": "pack", "packageInstallId": "aaaaaaaa-0000-4000-8000-000000000005", "filters": {"onlyTags": ["read"]}}
]
```

**Prerun tool.** Each entry has exactly `workflowId`, `inputs` and `maxAgeSeconds` (1 to 86400, default 300). `inputs` uses the action input format below with `"source": "fixed"` only. The workflow must be in the same organization, carry the `tool` tag, and not ask for approval. It must also belong to the same package install as the dashboard, or to none when the dashboard is not from a package. It must finish within 30 seconds and return at most 8,000 bytes in this shape:

```json
{
  "observed_at": "2026-12-21T15:04:05Z",
  "facts": {"waiting": 14, "ready_agents": 3, "queue": "support"}
}
```

`observed_at` is an ISO date and time with an offset. `facts` holds up to 32 values: names start with a letter and use letters, digits and underscores, up to 80 characters; values are a string of up to 500 characters, a number, a boolean or null. An optional `selection` object (`selection_id`, `version`, `expires_at`, `count`) names a group the workflow selected without listing its members. A result older than `maxAgeSeconds`, counted from `observed_at`, is left out of the report.

**Agent tools.** This is the same tool selection the `ai.agent` step uses (see Tool workflows in [building-workflows.md](building-workflows.md)). An entry is one workflow, `{"kind": "inline", "templateId": "<workflow-uuid>"}` (`kind` defaults to `inline`), or an installed tool pack, `{"kind": "pack", "packageInstallId": "<install-uuid>"}` with optional `filters` (`only`, `except`, `onlyTags`, `exceptTags`). Both accept `fixedInputs` and `selectableInputs`. Values must be literal: a `{{ }}` or `{% %}` expression is refused. After packs expand, the widget can offer at most 200 tools. A report makes at most 6 tool calls, each limited to 30 seconds, and reads the first 16,000 bytes of each result. A tool that asks for approval is left out, because nobody is there to approve while a report is written.

Nothing limits an agent tool to reading. Select only workflows that are safe for the report writer to call on its own.

**What the server checks, and when.** `dashboards push` is checked for shape only: the keys, types and counts above. Whether each workflow exists, carries the `tool` tag, belongs to the right package, and can run without approval is checked when an administrator approves the tools. So a file that breaks one of those rules is accepted by `push`, and the administrator's save then fails. The same goes for a selection that offers more than 200 tools, or only tools that ask for approval. `dashboards import` also leaves out a tool the organization has neither by id nor by name (see the move recipe below).

**When tools run.** Tools run for a report on the present, on every schedule. They do not run for a report on a chosen past period.

**Approval.** Reports use a widget's tools only after an administrator has approved them, and the tools then run as that person.

- Approval happens when a signed-in person with both `dashboards:admin` and `workflows:admin` saves the widget's settings in the app. There is no separate approve step and no CLI command for it.
- A CLI push or import authenticates with a personal access token, so it never approves tools. Until someone approves, reports are still written, without the tools.
- Changing anything under `displayConfig.insights` removes an existing approval. A push that leaves those settings unchanged keeps it.
- `quickflo triggers insight-context-status <widget-uuid> -j` returns `{enabled, authorizedBy, authorizedAt}`. It needs `dashboards:admin`.
- `dashboards pull`, `push`, `export` and `import` never carry an approval.

Tool runs are ordinary workflow executions and are charged as such. They are recorded with trigger type `agent-tool` and the trigger name `Insight prerun tool` or `Insight agent tool: <tool name>`. Find them with `quickflo workflows executions list --workflow '<tool workflow>'`.

### Actions

An action lets a finding start a workflow. It is a trigger of type `insight` on the workflow it starts, and it points at one Agent Insights widget. Keep the widget's `goal` about what to look for, and put what to do about it in actions. One widget can have several actions.

```bash
quickflo triggers insight-inputs 'Request backup' -j        # the workflow's input paths and their limits
quickflo triggers list --widget <widget-uuid> -j            # the actions on a widget
quickflo triggers list --where type:eq:insight -j           # every action in the organization
```

`request-backup.json`:

```json
{
  "type": "insight",
  "name": "request-backup",
  "config": {
    "insight": {
      "dashboardName": "Staffing Operations",
      "widgetTitle": "Staffing report",
      "label": "Request backup",
      "detectionKey": "staffing_gap",
      "criteria": "Waiting contacts exceed ready agents for a queue, with enough data to size the gap.",
      "subjectType": "queue",
      "mode": "confirm",
      "inputs": [
        {"path": ["queue"], "source": "user", "choices": ["sales", "support"]},
        {"path": ["agents"], "source": "suggested", "minimum": 1, "maximum": 3}
      ]
    }
  }
}
```

| Field | Rule |
| --- | --- |
| `dashboardName` + `widgetTitle` | The widget, by name. The CLI resolves them to `dashboardId` and `widgetId`, which you can write directly in their place. Use one pair, not both. The dashboard name must be unique in the organization and the title unique among the dashboard's Agent Insights widgets. |
| `label` | The button text, 1 to 100 characters. |
| `detectionKey` | A stable name for the condition: lowercase letters, digits and underscores, starting with a letter, up to 100 characters. |
| `criteria` | When the report should offer the action, 1 to 1,000 characters. Describe something the data can show. |
| `subjectType` | What a finding is about, for example `queue`. Same format as `detectionKey`, up to 80 characters. |
| `mode` | `confirm` is **Requires approval**: a person reviews and approves each run. `automatic` is **Automatic**: scheduled reports start the workflow. Default `confirm`. |
| `inputs` | What the workflow receives. See below. |
| `cooldownMinutes` | Automatic only. Minutes before the same action can run again for the same subject, 1 to 525600. |
| `onceUntilResolved` | Automatic only. `{"workflowName": "<prerun tool>"}` or `{"workflowId": "<uuid>"}`. Runs once per subject until that prerun tool reports the condition cleared. |

No other key is accepted. Use `cooldownMinutes` or `onceUntilResolved`, not both, and neither with `confirm`. With neither, an Automatic action can run on every scheduled report that finds the condition.

**Inputs.** `inputs` is a list with one entry per workflow input the action may fill. An input that is not listed is not sent.

- `{"path": ["agents"], "source": "fixed", "value": 2}`: always this value.
- `{"path": ["agents"], "source": "suggested", "minimum": 1, "maximum": 3}`: the report suggests a value. With Requires approval the reviewer can change it.
- `{"path": ["queue"], "source": "user", "choices": ["sales", "support"]}`: the reviewer chooses. Not allowed with Automatic.

`path` is the list of keys leading to one input, taken from `insight-inputs`. It must lead to a string, number, boolean or null input. `choices` applies to strings only, `minimum` and `maximum` to numbers only, and they can narrow what the workflow allows, never widen it. An input the workflow marks as not for an agent must be `fixed`. With Automatic, every required input must be supplied, and every `suggested` input must be bounded: a boolean, a set of choices, or a number with both `minimum` and `maximum`.

```bash
quickflo triggers create -w 'Request backup' --type insight --from-file request-backup.json
quickflo triggers get request-backup
quickflo triggers enable request-backup     # Requires approval: turn it on
quickflo triggers disable request-backup    # turn it off; reports keep running
```

An action is saved turned off by `triggers create` and by `triggers push`, including a push that updates an existing action. `triggers update --from-file` also turns a changed action off, unless a Requires approval action is saved with `--enabled true`. An Automatic action is always saved off and turned on separately.

**What the workflow receives.** Every run gets `initial.insight`, so `insight` is a reserved input name. It holds `version`, `widget_id`, `dashboard_id`, `report_id` and `finding_id` when there are any, and `observation`: `detection_key`, `subject`, `evaluation_id`, `source`, `window`, `evaluated_at`, `freshness`, `coverage`, `evidence_refs`, `facts`, `status`, and `selection` when a prerun tool returned one. The workflow owns the business logic: it must validate its inputs and recheck the current state before changing anything. End it with a Return whose data has `outcome`, `applied` or `no_change`, and a short `summary`: Activity shows both.

### Approve an action

```bash
quickflo triggers insight-proposals <widget-uuid> -j
quickflo triggers insight-review <widget-uuid> <report-uuid> <proposal-uuid> -j
quickflo triggers insight-confirm <widget-uuid> <report-uuid> <proposal-uuid> --input-file approved.json
quickflo triggers insight-activity <widget-uuid> -j
```

`insight-proposals` lists the actions the current report offers. `insight-review` returns the input `schema`, the `fixed` values, the `suggestions` and `expiresAt`, and starts nothing. `insight-confirm` reads the review again, merges the given inputs over the suggestions, asks for a yes at the terminal, and starts the workflow. `--input`, `--input-file` and `--input-stdin` take the same JSON object, for example `{"queue": "support", "agents": 2}`. Fixed values are filled in by the server. Without a terminal, `--yes` is required.

An AI agent stops at the review: it shows the person the review and the inputs it prepared, and the person approves. Do not pass `--yes` on your own judgment, do not run the workflow directly in place of approving, and do not swap in another proposal when one has expired. Only Requires approval actions can be approved this way. `insight-activity` lists each run with its `id`, `status`, inputs and result.

### Run a failed action again

```bash
quickflo triggers insight-activity <widget-uuid> -j                                            # the failed run's id
quickflo triggers insight-review <widget-uuid> <report-uuid> <proposal-uuid> --retry-of <activity-id> -j
quickflo triggers insight-confirm <widget-uuid> <report-uuid> <proposal-uuid> --retry-of <activity-id>
```

`--retry-of` works only for the latest run of that suggestion, only after it failed, and only while the suggestion is still current. The review then also returns `values`, what the failed run was sent, and `insight-confirm` starts from them in place of the suggestions. Fixed inputs and long text are not restored. The same approval rules apply.

### Automatic actions

- The workflow must be runnable (not a template) and must not ask for approval.
- Only scheduled reports on the present start Automatic actions. A report someone runs by hand, or a report on a past period, does not.
- `onceUntilResolved` names a workflow that is one of the widget's prerun tools. That tool must return the facts `subject_type`, `subject_id`, `detection_key`, `coverage` (`complete`) and `status`, and the widget's tools must be approved before the action can be turned on.
- Turning an Automatic action on needs a signed-in administrator: do it in the app. The server refuses a personal access token, so `triggers enable` with the usual CLI login fails for an Automatic action.
- After it is turned on, a change to the widget's settings, the dashboard's data widgets or the workflow holds the action back until an administrator turns it off and on again.

```bash
quickflo triggers insight-automations <widget-uuid> -j        # are Automatic actions paused on this widget
quickflo triggers insight-pause-automations <widget-uuid>     # signed-in administrator only
quickflo triggers insight-resume-automations <widget-uuid>
```

Pausing stops Automatic actions on the widget. Reports and Requires approval actions keep working.

### Move an Agent Insights widget to another organization

Organization A is the source and B the target. Each is its own profile (`quickflo auth list`), so every command names its profile with `QF_PROFILE`. Do not rely on the active profile. Use one working folder per move.

1. **Workflows.** Pull the workflows the widget's tools and actions use from A, validate each one against B, then push to B.

   ```bash
   QF_PROFILE=org-a quickflo workflows pull -d ./move/workflows -n 'Queue snapshot'
   QF_PROFILE=org-b quickflo workflows validate ./move/workflows/queue-snapshot.json -j
   QF_PROFILE=org-b quickflo workflows push -d ./move/workflows --dry-run
   QF_PROFILE=org-b quickflo workflows push -d ./move/workflows
   ```

   Repeat `pull` per workflow, or use `-t <tag>` to pull by tag. `validate` warns about a connection the workflow uses that B does not have. Create it in B first: `QF_PROFILE=org-a quickflo connections pull -d ./move/connections` then `QF_PROFILE=org-b quickflo connections push -d ./move/connections`. The pulled files hold secrets in plain text, so delete them afterward. OAuth connections are skipped by both commands: create those in B with `connections create --type <type> --name <same name>`. A tool pack or a workflow that comes from a package is not pushed: install the same package in B.

2. **Dashboard.** Export from A, import into B.

   ```bash
   QF_PROFILE=org-a quickflo dashboards export 'Staffing Operations' --out ./move/staffing.json
   QF_PROFILE=org-b quickflo dashboards import -f ./move/staffing.json --dry-run
   QF_PROFILE=org-b quickflo dashboards import -f ./move/staffing.json -j
   ```

   Data sources are matched by name, or with `--map <export-id|name>=<source>`: they must already exist in B. If B already has a dashboard with the same name the import is refused: pass `--name '<new name>'`, and use that name as `dashboardName` in the action files of step 3. The widget keeps its tool ids in the file, and a top-level `insightTools` list says what each id is: `{id, name}` for a workflow, `{id, name, packageSlug}` for a workflow from a package, `{id, packageSlug}` for a tool pack. The import rule for each tool is: the id if B has it, the name if it does not. A name must match exactly one workflow B owns, or one workflow or pack of that package installed in B. `import` prints what each name resolved to, and `--dry-run` shows this without importing. A tool that resolves neither way is left out and reported on stderr, and the widget is still imported. The `-j` output lists these in `insightChanges` as `{widget, removedTools}`. The app's Export button writes the same file and its import dialog reads it by the same rule, except that the app matches tool packs and workflows from a package by id only: use `dashboards import` when the widget has those.

3. **Actions.** Pull the actions from A, push to B.

   ```bash
   QF_PROFILE=org-a quickflo triggers pull -d ./move/triggers --where type:eq:insight
   QF_PROFILE=org-b quickflo triggers push -d ./move/triggers --dry-run
   QF_PROFILE=org-b quickflo triggers push -d ./move/triggers
   ```

   Remove any file for an action on another widget before pushing. A pulled action names its workflow, its dashboard and widget (`dashboardName`, `widgetTitle`) and its `onceUntilResolved` workflow by name. If pull warns that it kept ids, the name was not unique in A: rename there and pull again. Push fails for a file whose workflow, dashboard or widget is missing in B, or whose name matches more than one, and says which.

4. **In B's app.** These steps need a person and cannot be done from the CLI:

   - Open the widget's settings and save them once, signed in with dashboard and workflow administration. That approves the tools. Until then reports are written without them. If import left tools out, choose replacements here first.
   - Turn each action on. A Requires approval action can also be turned on with `QF_PROFILE=org-b quickflo triggers enable <name>`. An Automatic action needs the signed-in administrator, and one that uses `onceUntilResolved` can be turned on only after the tools are approved.

Report history, findings and Activity stay in A. The widget in B starts with no reports.

## Filtering

Three layers, all AND-ed at query time.

**Structured rows** — `filters: [{ dimension, operator, values }]`. Rows AND together. Within one `equals` row, multiple values are OR (SQL `IN`), so "status is A or B" is ONE row with two values. Operators: `equals`, `notEquals`, `contains`, `notContains`, `gt`, `gte`, `lt`, `lte`, `set`, `notSet`, `hasValue` (not null and not empty text).

> Every operator except `equals` takes **exactly one** value. Give `notEquals` two values and the engine **silently drops the row** — the filter vanishes and the widget matches everything. "Not A and not B" is two `notEquals` rows.

**Formula filter** — `filterFormula`, a boolean expression string, for what structured rows cannot express: OR across *different* fields, NOT groups, nested logic, field-to-field comparison.

```json
"filterFormula": "IN([CAMPAIGN TYPE], 'OUTBOUND', 'PREVIEW') or retries > 3"
```

- `IN(field, 'A', 'B')` is a **function call**, not an infix `in`.
- Field names inside a formula are the **bare schema keys of the widget's own source** (no `ds_` prefix). Joined-source fields are not available.
- `[Bracket]` any key that is not a valid identifier (spaces, leading digit).
- The **text is the source of truth**. Never hand-author `filterExpression` — it is compiled from the text and any AST you write is overwritten.

**Dashboard global filters** — `filterConfig` on the dashboard renders the filter bar; `filterDefaults` preselects values.

Filters apply BEFORE aggregation (SQL `WHERE`), including on calculated fields — so do not duplicate a filter condition inside a calc-field formula.

## Chart types

- `stat-card` — one headline number (one measure, no dimensions).
- `bar` — categorical comparison; also top-N with `order` + `limit`.
- `line` / `area` — trends over time (needs a timeDimension with a granularity). Area emphasizes volume.
- `pie` / `doughnut` — share of a whole, LOW cardinality only (≤ ~8 values). Never with a calculated field computed from totals (a share or rate such as occupancy): slices add values up, and those do not add up, so the widget shows an explanation instead of a chart. Use a bar chart or stat card.
- `funnel` — ordered stage drop-off.
- `table` — raw rows, many columns. Good default for detail.
- `stats-table` — one row per dimension value, several measure columns (leaderboards).
- `pivot-table` — dimension values or metrics as rows, a dimension as columns; see Pivot formatting and heatmaps below.

Layout is a 12-column grid: stat-cards read well at `w=3 h=2`, charts at `w=6 h=4`, tables/pivots at `w=12 h=5`.

## Pivot formatting and heatmaps

Read this when creating or editing a pivot, setting color targets, or explaining heatmap colors.
Formatting belongs in the widget's `displayConfig.pivotConfig`; query fields remain in `queryConfig`.
Copy source aliases and measure keys from the discovered schema. The `ds_example` references below are illustrative.

Totals (`showTotals`, on by default) are calculated by the database over the records behind each total, never by adding cells up, so an average, a distinct count, or a share such as occupancy totals correctly. A value filter hides cells but a total still covers every record the record filters allow. The pivot leaves out records with no row or column value. A metrics pivot totals each metric in its TOTAL column and has no bottom TOTAL row, because different metrics do not add up. To check a pivot's totals from the CLI, send its query with `"totals": true` (`dashboards query -f q.json --raw`) and read `totals`: one entry per smaller grouping, `dimensions: []` being the grand total.

### Choose the pivot orientation

- **Field values** (`measureOrientation: "cells"`, the default): select row and column dimensions in `queryConfig.dimensions`; set `rowDimension` and `columnDimension` in `pivotConfig`. The first selected measure supplies cell values. Use the singular `heatmapTone` and `heatmapScale` settings.
- **Metrics** (`measureOrientation: "rows"`): select measures in `queryConfig.measures` and one column dimension in `queryConfig.dimensions`; set `columnDimension` in `pivotConfig`. Use `measureFormats`, `heatmapTones`, and `heatmapScales` maps keyed by each selected measure. Prefer fully qualified measure keys; short keys are also supported. Each metric can have its own units, direction, and scale.

Metric-row example, for a query selecting `ds_example.conversionRateAvg` and `ds_example.campaign`:

```json
{
  "pivotConfig": {
    "measureOrientation": "rows",
    "columnDimension": "ds_example.campaign",
    "cellFormatting": "heatmap",
    "measureFormats": { "ds_example.conversionRateAvg": "percent" },
    "heatmapTones": { "ds_example.conversionRateAvg": "positive" },
    "heatmapScales": {
      "ds_example.conversionRateAvg": {
        "mode": "fixed",
        "lower": 5,
        "midpoint": 10,
        "upper": 15
      }
    }
  }
}
```

For field-value pivots, use these singular settings within `pivotConfig`:

```json
{
  "cellFormatting": "heatmap",
  "heatmapTone": "negative",
  "heatmapScale": { "mode": "fixed", "lower": 1, "midpoint": 3, "upper": 5 }
}
```

### Color meaning and scale are separate choices

Set `cellFormatting: "heatmap"` to enable color, or `"none"` to disable it.

- `positive` — **Higher is favorable**: lower is red, midpoint is uncolored, upper is green.
- `negative` — **Higher is unfavorable**: lower is green, midpoint is uncolored, upper is red.
- `neutral` — magnitude only: light to dark, without good/bad meaning.

**Compare with peers:** omit the scale or set `mode: "peers"`. The observed minimum and maximum determine colors, separately within each metric row or across a field-value table. Colors can change with filters and date range; an identical-valued range has no heatmap shading.

**Fixed limits:** set `mode: "fixed"` and all three finite numeric limits, with `lower < midpoint < upper`. Colors blend separately from lower to midpoint and midpoint to upper. Values at or below lower use the lower-end color; values at or above upper use the upper-end color. Identical-valued rows still receive their target-based color. Blank cells and totals are not heatmapped.

For example, `negative` with limits 99, 99.5, 100 makes every value at or below 99 strongly green, including 0. Choose targets from the user's stated goal or known metric definition. If those targets are unknown, ask for them or use peer comparison; label example targets as examples.

### Units and ratio cells

`measureFormats` supports `number`, `percent` (raw fraction, 0.25 → 25%), and `duration` (raw seconds). A source value already stored as 0 to 100 becomes a calculated field (`[RATE] / 100`) that divides it by 100, with format percent.
**Fixed limits for percent use displayed percentage points:** enter `15` for 15%, even when the raw value is `0.15`. Duration limits are in seconds; number limits use the raw numeric units.

For field-value ratio cells, set `cellDisplay` to `{ "mode": "ratio", "numerator": "<qualified measure>", "denominator": "<qualified measure>", "format": "percent" }`; include both measures in the query. The same percentage-point rule applies. To switch back to ordinary measure values, explicitly replace `cellDisplay` with `{ "mode": "measure" }` so a saved ratio is cleared.

When editing, preserve unrelated display options and other metrics' settings. Verify the query's values and units before choosing limits; successful query validation alone does not validate color targets.

## Shares, rates, and value formats

### Calculated from totals: the formula decides

A calculated field normally runs **per record**, before aggregation, and a numeric one is selected as `<name>Sum` / `Avg` / `Min` / `Max` / `CountDistinct`. A formula that calls `SUM`, `AVG`, `MIN`, `MAX`, `COUNT()`, or `COUNT_DISTINCT` is instead **computed from totals**: once per widget row (per agent, per day, or the whole team) from that row's totals. Use it for every share, rate, and average of totals:

- Occupancy: `SUM([HANDLE TIME]) / (SUM([HANDLE TIME]) + SUM([WAIT TIME]))`
- Not Ready share: `SUM([NOT READY TIME]) / SUM([LOGIN TIME])`
- Average handle time: `SUM([HANDLE TIME]) / COUNT()`

Add busy time up from the states or columns that are busy. Never get it by subtracting from login time: login time that sits in no state would count as busy.

Rules: every field sits inside a total (a per-record expression inside one is fine: `SUM([LOGIN TIME] - [NOT READY TIME])`); no total inside another; `COUNT()` takes no argument; `type` is `number`. Select it as `ds_SOURCE.<name>`, **no suffix**. It works as a value in every chart, as a value filter, and as a sort key; it can never be a dimension, a filter row, a raw-table column, or a pie/doughnut value.

Never compute a share per record (`[a] / [b]`) and then sum or average it: that is not the share of the totals, and team rows come out wrong.

Names: a field's name must not equal a value the source already offers (`count`, a rate, or another field's `<name>Sum`/`<name>Avg`); the save is refused. Changing a saved field's formula between per record and from totals renames its measures, so widgets still selecting the old name return an error that says which one to select: update those widgets in the same change.

### Format lives on the field

Give the field a `format` and every widget reads it right with no per-widget setup: `percent` (raw fraction, 0.25 → 25%), `duration` (raw seconds → h:mm:ss), or `number`. Percent always means a fraction: divide a 0 to 100 source value by 100 in the formula. A per-record field's `Sum`/`Avg`/`Min`/`Max` measures keep its format; `CountDistinct` is a plain number. Stat cards, stats-tables, pivots, chart tooltips, and PDF exports all use it.

`calc-field set` sends the parsed formula tree as `expression` (the server does not parse `formula` text; `formula` is the display copy). Field refs are `Identifier` nodes named by the exact schema key, spaces included; a total is a `CallExpression`:

```bash
cat > share.json <<'EOF'
{
  "name": "notReadyShare", "label": "Not Ready Share", "type": "number", "format": "percent",
  "formula": "SUM([NOT READY TIME]) / SUM([LOGIN TIME])",
  "expression": {
    "type": "BinaryExpression", "operator": "/",
    "left": { "type": "CallExpression", "callee": { "type": "Identifier", "name": "SUM" },
      "arguments": [{ "type": "Identifier", "name": "NOT READY TIME" }] },
    "right": { "type": "CallExpression", "callee": { "type": "Identifier", "name": "SUM" },
      "arguments": [{ "type": "Identifier", "name": "LOGIN TIME" }] }
  }
}
EOF
quickflo dashboards sources calc-field set <src> -f share.json
quickflo dashboards query -s <src> -m notReadyShare -d "AGENT NAME"   # per agent
quickflo dashboards query -s <src> -m notReadyShare                   # whole team: the same formula over all records
```

Copy an existing field's tree from `sources fields <src> -j` when in doubt about node shapes.

### Per-widget formats

A summary `stats-table` (not `currentSnapshot`) can override formats in `displayConfig.statsTableConfig.measureFormats`, and a metric-row pivot in `pivotConfig.measureFormats` (see above): selected measure → `number`, `percent`, or `duration`, fully qualified or by short key. A measure without an entry uses its field's `format`, so set an entry only to override it, `number` included.

```json
{ "displayConfig": { "statsTableConfig": { "measureFormats": { "ds_SOURCE.LOGIN TIMESum": "duration" } } } }
```

Removing a measure from the query removes its format override, so edit both together.

## The verify → check → push loop (do not skip)

Two different gates. Run both.

```bash
# 1. VERIFY the data: does this query return plausible rows?
quickflo dashboards query -s "Calls" -m count -d "CAMPAIGN TYPE"     # bare fields auto-prefix with the source alias
quickflo dashboards query -f ./q.json --raw                          # full queryConfig body

# 2. CHECK the config: server-side validation, your typechecker.
quickflo dashboards check ./dashboards/ops.json -j                   # exit 0 = clean, 3 = errors
cat ./ops.json | quickflo dashboards check --from-stdin -j

# 3. PUSH only after both are clean.
quickflo dashboards push -d ./dashboards --dry-run
quickflo dashboards push -d ./dashboards
```

`check` reports `{ ok, errors, warnings }` and today catches: field refs that do not exist (with a "did you mean"), refs belonging to a source the widget neither uses nor joins, unqualified refs, unknown `ds_` aliases, filter rows missing a dimension, and payload shape problems. It does **not** yet catch multi-value operator misuse or formula field refs — and it can never catch a wrong *value*. So `check` clean means the config is structurally sound, not that the widget is right. **Only a query proves that.**

**Zero rows is a failure, not a result.** If a query comes back empty, suspect, in order: value casing (`sources distinct`), the date range, then the field ref.

## Why the CLI beats the in-app builder

Lean on these; they are the reason to work here.

- **Git is your undo.** `pull` → commit → edit → `check` → `push`. Every change is diffable, reviewable, and revertable per-hunk, and it survives the session.
- **`--dry-run`** shows exactly what `push` would reconcile before it touches anything.
- **Bulk.** Edit ten dashboards in one pass; `export`/`import` moves them across orgs (sources remapped by name).

## Workflow when given a task

1. **Discover**: `sources list` → `meta -j` for exact names → `sources distinct` for any value you will filter on.
2. **Plan briefly**: state the widgets and why those chart types.
3. **Verify the data first**: `dashboards query` each widget's shape. If it returns nothing, fix that before writing any file.
4. **Write**: edit the pulled JSON (or a new file). Full contents, no fragments.
5. **Check**: `dashboards check <file> -j`, fix every error, re-run until exit 0.
6. **Push**: `--dry-run` first, then `push`. Confirm the active org.
7. **Explain** non-obvious choices (chart type, filter logic, calc fields).

Ambiguous request → ask before building. If no org/auth is available, say so rather than guessing field names.

## Real-time stats tables and field-dependent thresholds

Use `chartType: "stats-table"` and `displayConfig.currentSnapshot` for the latest
record values. Inspect the source schema, distinct values, and actual query rows
before choosing fields or rule values. The examples below assume those fields
exist; replace `ds_SOURCE` with the source's actual analytics alias. Include every
presentation input in `queryConfig.dimensions`, even a hidden discriminator.
Do not aggregate those dimensions into measures.

A numeric temperature column can have defaults plus different limits per model:

```json
{
  "queryConfig": { "dimensions": ["ds_SOURCE.id", "ds_SOURCE.temperature", "ds_SOURCE.model"] },
  "displayConfig": {
    "currentSnapshot": {
      "recipe": "current-snapshot",
      "fields": { "key": "ds_SOURCE.id" },
      "defaultView": "over-limit",
      "columns": [{
        "type": "field", "field": "ds_SOURCE.temperature", "label": "Temperature",
        "highlight": {
          "mode": "absolute", "direction": "high", "warningAt": 70, "criticalAt": 90,
          "thresholdOverrides": {
            "field": "ds_SOURCE.model",
            "rules": [{ "value": "Model A", "warning": 80, "critical": 95 }]
          }
        }
      }]
    }
  }
}
```

Elapsed columns place overrides inside each category. Here waiting tickets use
five/ten minutes by default; urgent tickets use one/two minutes:

```json
{
  "queryConfig": { "dimensions": ["ds_SOURCE.id", "ds_SOURCE.status", "ds_SOURCE.statusSince", "ds_SOURCE.priority"] },
  "displayConfig": {
    "currentSnapshot": {
      "recipe": "current-snapshot",
      "fields": { "key": "ds_SOURCE.id" },
      "defaultView": "all",
      "columns": [{
        "type": "elapsed-time", "category": "ds_SOURCE.status", "since": "ds_SOURCE.statusSince",
        "severity": { "mode": "absolute" },
        "categories": [{
          "value": "Waiting", "label": "Waiting", "warningAfterMs": 300000, "criticalAfterMs": 600000,
          "thresholdOverrides": {
            "field": "ds_SOURCE.priority",
            "rules": [{ "value": "Urgent", "warning": 60000, "critical": 120000 }]
          }
        }]
      }]
    }
  }
}
```

- Numeric limits use the source value's native units (including percentages).
  Both limits are required. `high` means `warning <= critical`; `low` means
  `warning >= critical`. Equality triggers the alert.
- Elapsed defaults **and override limits are milliseconds**, finite nonnegative
  integers. An omitted elapsed limit disables that severity. A matching rule
  replaces the whole pair; it does not inherit an omitted limit.
- One exact scalar field per override set, at most 100 unique rules. Match raw
  strings, finite numbers, or booleans; `0`, `"0"`, `false`, and `"false"` are
  different. The distinct-values endpoint returns strings: inspect query rows
  for the actual wire type. Ordinary boolean dimensions can arrive as strings.
  Unknown, null, and missing values use defaults. Remove a rule to inherit again.
- The same reason under different elapsed categories can have different limits.
  Reason codes, model names and policy limits must come from the dataset and user;
  they are not built-in QuickFlo/Five9 concepts.
- `since` must measure the interval the policy means. If a reason changes without
  changing state, a state-start timestamp does not measure time in the new reason.
  Verify upstream timestamp resets before rollout; thresholds do not fix timestamps.
- `defaultView: "over-limit"` saves the filtered view; `"all"` saves all rows.
  Viewers can change their local view. Filtering uses any eligible fixed limit,
  including low numeric limits. Peer highlighting and forced highlight colors do
  not define membership. Preserve unrelated display settings on edits.
- Copy/paste, native pull/push, portable export/import, and package publish/install
  retain policies and the saved default. Cross-org imports remap field references,
  **not** raw rule values: target source values must match or be explicitly edited.

Validate the complete native file before applying it (push dry-run is a change
preview, not threshold validation):

```bash
quickflo dashboards check ./dashboards/live.json -j
quickflo dashboards push -d ./dashboards --dry-run
quickflo dashboards push -d ./dashboards
```

Release together with server/UI support for field-dependent thresholds. The CLI
must include displayConfig validation forwarding and real-time export remapping;
older clients/servers may silently omit validation or lose references. These
changes are developed against CLI 1.24.0; the installed binary can differ from the
checkout. Use a release containing these changes, not the version number alone.
Regenerate bundled guides with `deno task bundle:guides` after editing this guide.
