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

## Agent Insights and confirmed responses

An Agent Insights widget analyzes the dashboard and publishes findings. It has no data source or query configuration of its own. Add it to the dashboard file's `widgets`, use its file-local `id` in `layout`, then check and push the dashboard normally.

```json
{
  "id": "staffing-brief",
  "title": "Staffing briefing",
  "chartType": "agent-insights",
  "displayConfig": {
    "insights": {
      "goal": "Identify queues with a staffing shortfall using observed ready agents and waiting contacts. Explain evidence and missing data.",
      "dateRange": "last 30 minutes",
      "refresh": "daily",
      "schemaVersion": 1,
      "maxFindings": 5
    }
  }
}
```

For a full-width briefing use `w: 12, h: 9`. The refresh schedule is independent of the analysis window. `dateRange` and dashboard `defaultDateRange` also accept rolling presets like `last 15 minutes` or `last 30 minutes`. Daily and weekly reports are available, with a five-field `cron` and optional IANA `timezone` for custom schedules. Do not assume a short analysis window implies a 15-minute refresh. `dashboards query --date-range "last 30 minutes"` lets you verify the underlying data widget's measures. `dashboards check` validates data widgets, and the server validates the Insight configuration on save.

A response is its own Insight workflow trigger. Keep the widget goal concerned with analysis and put the response policy on the trigger. The same named detection can have several responses. Start with Confirm mode and require the operator to review suggested inputs. Automatic mode is available after explicit human authorization of a bounded policy.

```bash
quickflo dashboards get 'Staffing Operations' | jq '{dashboardId: .id, insights: [.widgets[] | select(.chartType == "agent-insights") | {id, title}]}'
quickflo triggers insight-inputs 'Request backup' -j
quickflo triggers list --widget <widget-uuid> -j
```

Use real dashboard and widget UUIDs from the first command. The second command returns available workflow input paths and policies. Use those paths exactly (each path is an array of literal segments). Here is an example `request-backup.json` for a workflow with a `queueId` input and bounded `agents` input:

```json
{
  "type": "insight",
  "name": "request-backup",
  "config": {
    "insight": {
      "dashboardId": "aaaaaaaa-0000-4000-8000-000000000001",
      "widgetId": "aaaaaaaa-0000-4000-8000-000000000002",
      "label": "Request backup",
      "detectionKey": "staffing_gap",
      "criteria": "Waiting contacts exceed available agents for a queue, with enough evidence to assess the shortfall.",
      "subjectType": "queue",
      "mode": "confirm",
      "inputs": [
        {"path": ["queueId"], "source": "user", "choices": ["sales", "support"]},
        {"path": ["agents"], "source": "suggested", "minimum": 1, "maximum": 3}
      ],
      "includeContext": false
    }
  }
}
```

A fixed value uses `{"path":["field"],"source":"fixed","value":true}`. User and suggested values must respect the workflow's own restrictions. Omitting a field makes it unavailable. Pick a stable `detectionKey` and `subjectType` (lowercase letters, digits and underscores), describe the observable condition in `criteria`, and use a recognizable button label. The workflow owns operational business logic and must validate its inputs. Enable only after reviewing the source, target and policy with dashboard and workflow administrator access.

```bash
quickflo triggers create -w 'Request backup' --type insight --from-file request-backup.json
quickflo triggers list --where type:eq:insight -j
quickflo triggers get request-backup
# After explicit authorization to enable the reviewed response:
quickflo triggers enable request-backup
# To pause a response separately from report generation:
quickflo triggers disable request-backup
```

The widget's Automations view shows configured responses. Inspect the current configuration and enablement before relying on it. Read proposals under the current report and the recent activity without starting any workflow:

```bash
quickflo triggers insight-proposals <widget-uuid> -j
quickflo triggers insight-review <widget-uuid> <report-uuid> <proposal-uuid> -j
quickflo triggers insight-activity <widget-uuid> -j
```

The review includes the affected subject, rationale, current permitted input schema, visible fixed values, suggestions, and expiry. The operator can adjust the suggested values and supply required human values using `quickflo triggers insight-confirm <widget-uuid> <report-uuid> <proposal-uuid> --input-file approved-inputs.json`; `--input` and `--input-stdin` accept the same JSON object. For example `{"agents":2,"queueId":"support"}` supplies the inputs from the example policy. Fixed fields are resolved by the server. Confirmation always refreshes the review and checks expiration. A terminal requires an affirmative response, and non-interactive confirmation specifically requires `--yes` after human approval. AI agents must stop at review and input preparation; they must not approve, call a direct workflow as a workaround, or silently replace an expired proposal. The server handles permission, fingerprint, evidence and supersession checks and durable execution deduplication. Inspect `insight-activity` for results and permitted execution IDs.

### Automatic responses and repeat behavior

After testing a confirmed response, a dashboard and workflow administrator can author an automatic configuration with `config.insight.mode: "automatic"`. Automatic policies allow fixed values and bounded AI-suggested values. An integer or number needs a finite range within the workflow's own restrictions; string values require authorized choices or verifiable grounded evidence within accepted restrictions. The workflow must be runnable and must not require approval. Remove Ask user fields and retain operational safety limits inside the workflow. Omit `cooldownMinutes` to allow every eligible evaluation or provide a positive number of minutes (e.g. 60), scoped to the trigger and stable subject. Multiple triggers respond independently.

Save the edited configuration with `triggers update --from-file`; the response is disabled. A human must review the exact source, target, and policy, then activate separately with `triggers enable <ref>` or the dashboard UI. Automatic activation requires a current signed-in dashboard and workflow administrator user session. The regular CLI PAT cannot grant this authority. Use the UI or an authorized user JWT if your human-approved CLI session supports it. The terminal requires an affirmative answer and a non-interactive operation requires `--yes` after that explicit approval. AI agents do not activate automatic responses. Automatic group selections are not supported for approval or dispatch; retain Confirm for leased groups. Only eligible scheduled evaluations can trigger automation; manual and historical report runs cannot spend live repeat state. An overdue, stale, blocked, or unverified proposal cannot be run automatically.

```bash
quickflo triggers insight-automations <widget-uuid> -j
quickflo triggers insight-pause-automations <widget-uuid>
quickflo triggers insight-resume-automations <widget-uuid>
quickflo triggers insight-activity <widget-uuid> -j
```

The widget-wide control pauses automatic responses while leaving scheduled reports and human confirmations active. Already-running work may finish. Resume preserves individual disables and cooldowns and skips missed evaluations. These are explicit human-approved mutations with the signed-in administrator session requirement; a PAT can read permitted state but is not a user authorization substitute. Inspect activity for response outcomes, suppression, next eligibility and permitted execution links. No automatic proposal can be manually confirmed with `insight-confirm`.

### Selected workflow context

Authors may add up to two explicit tool workflows to `displayConfig.insights.contextWorkflows` to supply extra aggregate facts for scheduled reports. Each must belong to the same organization and workspace or installation as the dashboard, carry the `tool` tag, and have no human-approval requirement. Choose only read-only/context-collecting workflows. Their input policies contain fixed literal values at declared scalar paths, with no suggested or operator inputs. Each selected workflow executes before scheduled analysis through the ordinary workflow engine and incurs its regular workflow charges. Manual and chosen historical periods do not run selected context.

For example, inside the existing `displayConfig.insights` object:

```json
"contextWorkflows": [
  {
    "workflowId": "aaaaaaaa-0000-4000-8000-000000000003",
    "inputs": [{"path": ["queueId"], "source": "fixed", "value": "support"}],
    "maxAgeSeconds": 300
  }
]
```

Use the destination's actual workflow UUID and its input contract. Return an object with ISO `observedAt`, at most 32 named scalar `facts`, and optionally an opaque source-owned `selection` containing `selectionId`, `version`, `expiresAt`, and nonnegative member `count`. Keep the result under 8,000 serialized bytes and finish within 30 seconds. Return aggregates and opaque references; member lists, raw records and fabricated selections are excluded. Expired or failed context is unavailable, not a zero or a verified clear.

After checking and saving this configuration, an authorized dashboard and workflow administrator must explicitly authorize the scheduled context in the widget settings UI. Use `quickflo triggers insight-context-status <widget-uuid> -j` to inspect the status. Authoring, native pull/push, and portable export/import never grant context execution authority. Update context workflow IDs to the destination's IDs for a cross-organization move, then authorize in the UI. A change to the analysis or selected workflow invalidates the prior authorization; review and reauthorize deliberately.

`triggers pull` and `push` preserve authored policies and workflow names, but Insight files never contain the server authorization receipt and are pushed disabled, even on update. `triggers update --from-file` disables a changed Confirm configuration unless `--enabled true` is explicitly supplied. Automatic configuration changes always save disabled and cannot be combined with activation. Re-enable deliberately after reviewing any changes. Insight source UUIDs are specific to the installed dashboard: when moving to a new organization, import the dashboard first, discover its new IDs, and replace both UUIDs in the trigger JSON before push. The CLI verifies the selected widget belongs to the requested dashboard. Never map a source by widget title or layout position.


### Focused evaluation and recovery

Use `quickflo triggers insight-settings <widget-uuid> -j` to check cost and availability. Default to briefing. An explicitly enrolled existing widget with `operationalAvailable` can use `mode: "operational"`, `intervalMinutes: 15`, `dateRange: "last 15 minutes"` and up to three findings. For 30 minutes change both the interval and window. Omit cron and auxiliary workflows. Show the owner the per-report price multiplied by 96 or 48 daily evaluations before any change. A rolling window alone leaves the briefing cadence unchanged.

For a briefing, add `investigationWorkflows` alongside `contextWorkflows` to offer optional research. Use the same workflowId, inputs and maxAgeSeconds shape. Limit both lists together to two distinct workflows. For investigation allow only fixed strings or suggested strings with finite choices. The workflow can read approved stat cards on this dashboard through analytics.metric and return aggregate facts with core.return. Review and authorize it in the widget. No arbitrary code, nested calls, credentials or writes.

For automatic responses with verified recovery use `onceUntilResolved: {"workflowId":"<context-workflow-uuid>"}` in place of cooldownMinutes. Bind a selected context workflow that reports fresh subjectType, subjectId, detectionKey, status and coverage facts. Only complete, verified clearance rearms a subject. Missing observations or AI judgment cannot clear it. Keep group selections in confirmed responses. Report applied or no_change explicitly with a short summary in Return. A completed execution alone says nothing about the effect. Recheck state before acting and let the workflow restore temporary changes even if evaluations stop.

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

- Occupancy: `(SUM([LOGIN TIME]) - SUM([NOT READY TIME]) - SUM([WAIT TIME])) / (SUM([LOGIN TIME]) - SUM([NOT READY TIME]))`
- Not Ready share: `SUM([NOT READY TIME]) / SUM([LOGIN TIME])`
- Average handle time: `SUM([HANDLE TIME]) / COUNT()`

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
