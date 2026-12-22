/**
 * Tests for the tools of an Agent Insights widget in a dashboard export (pure,
 * no network): the file keeps tool ids and names them in `insightTools`, and
 * import keeps an id the target has and resolves the rest by name.
 */

import { assertEquals } from '@std/assert';
import {
  collectInsightToolIds,
  collectUnknownToolNames,
  insightToolsToTargetIds,
  type KnownToolIds,
  nameInsightTools,
  readInsightToolNames,
} from './insight-tool-refs.ts';
import { type McpIdMaps, type RefResolution, workflowRefKey } from './trigger-mcp-refs.ts';

// Organization A (the source).
const A_PRERUN = 'aaaaaaaa-0000-4000-8000-000000000001';
const A_LOOKUP = 'aaaaaaaa-0000-4000-8000-000000000002';
const A_PACKAGED = 'aaaaaaaa-0000-4000-8000-000000000003';
const A_GONE = 'aaaaaaaa-0000-4000-8000-000000000004';
const A_INSTALL = 'bbbbbbbb-0000-4000-8000-000000000001';
// Organization B (the target).
const B_PRERUN = 'cccccccc-0000-4000-8000-000000000001';
const B_LOOKUP = 'cccccccc-0000-4000-8000-000000000002';
const B_PACKAGED = 'cccccccc-0000-4000-8000-000000000003';
const B_INSTALL = 'dddddddd-0000-4000-8000-000000000001';

function insightsWidget(
  insights: Record<string, unknown>,
  title = 'Queue watch',
): Record<string, unknown> {
  return {
    exportWidgetId: 'w-1',
    title,
    chartType: 'agent-insights',
    displayConfig: {
      insights: { schemaVersion: 1, goal: 'Watch the queues.', dateRange: 'today', ...insights },
    },
  };
}

const CHART = {
  exportWidgetId: 'w-0',
  title: 'Calls by queue',
  chartType: 'bar',
  dataSourceExportId: 'ds-0',
  queryConfig: { measures: ['ds_0.count'] },
};

function sourceWidgets(): Record<string, unknown>[] {
  return [
    CHART,
    insightsWidget({
      contextWorkflows: [
        { workflowId: A_PRERUN, inputs: [], maxAgeSeconds: 300 },
      ],
      agentTools: [
        { kind: 'inline', templateId: A_LOOKUP, fixedInputs: { region: 'west' } },
        // No `kind`: inline is the schema default. Also the prerun tool again.
        { templateId: A_PACKAGED },
        { templateId: A_PRERUN },
        { kind: 'pack', packageInstallId: A_INSTALL, filters: { onlyTags: ['read'] } },
      ],
    }),
  ];
}

const A_NAMES = {
  workflowById: new Map([
    [A_PRERUN, { name: 'Queue snapshot' }],
    [A_LOOKUP, { name: 'Look up an agent' }],
    [A_PACKAGED, { name: 'Get business data', packageSlug: '@acme/data' }],
  ]),
  packageSlugByInstallId: new Map([[A_INSTALL, '@acme/tools']]),
};

const FILE_NAMES = [
  { id: A_PRERUN, name: 'Queue snapshot' },
  { id: A_LOOKUP, name: 'Look up an agent' },
  { id: A_PACKAGED, name: 'Get business data', packageSlug: '@acme/data' },
  { id: A_INSTALL, packageSlug: '@acme/tools' },
];

const NOTHING_KNOWN: KnownToolIds = { workflowIds: new Set(), installIds: new Set() };

function targetMaps(overrides: {
  workflows?: Array<[{ name: string; packageSlug?: string }, RefResolution]>;
  installs?: Array<[string, RefResolution]>;
} = {}): McpIdMaps {
  const workflows: Array<[{ name: string; packageSlug?: string }, RefResolution]> = [
    [{ name: 'Queue snapshot' }, { id: B_PRERUN }],
    [{ name: 'Look up an agent' }, { id: B_LOOKUP }],
    [{ name: 'Get business data', packageSlug: '@acme/data' }, { id: B_PACKAGED }],
    ...(overrides.workflows ?? []),
  ];
  return {
    workflowByKey: new Map(workflows.map(([ref, resolution]) => [workflowRefKey(ref), resolution])),
    installBySlug: new Map<string, RefResolution>([
      ['@acme/tools', { id: B_INSTALL }],
      ...(overrides.installs ?? []),
    ]),
  };
}

function insightsOf(widget: Record<string, unknown>): Record<string, unknown> {
  return (widget['displayConfig'] as Record<string, unknown>)['insights'] as Record<
    string,
    unknown
  >;
}

Deno.test('export collects the workflow and install ids of Insights widgets only', () => {
  assertEquals(collectInsightToolIds(sourceWidgets()), {
    workflowIds: [A_PRERUN, A_LOOKUP, A_PACKAGED, A_PRERUN],
    installIds: [A_INSTALL],
  });
  assertEquals(collectInsightToolIds([CHART]), { workflowIds: [], installIds: [] });
});

Deno.test('export names each distinct tool id once: own workflow, packaged workflow, tool pack', () => {
  assertEquals(nameInsightTools(sourceWidgets(), A_NAMES), {
    insightTools: FILE_NAMES,
    warnings: [],
  });
  assertEquals(nameInsightTools([CHART, insightsWidget({})], A_NAMES), {
    insightTools: [],
    warnings: [],
  });
});

Deno.test('export leaves an id that resolves to nothing out of insightTools, and warns once', () => {
  const widgets = [
    insightsWidget({
      contextWorkflows: [{ workflowId: A_GONE, inputs: [], maxAgeSeconds: 300 }],
      agentTools: [
        { templateId: A_LOOKUP },
        { templateId: A_GONE },
        { kind: 'pack', packageInstallId: A_GONE },
      ],
    }),
  ];
  const { insightTools, warnings } = nameInsightTools(widgets, A_NAMES);
  assertEquals(insightTools, [{ id: A_LOOKUP, name: 'Look up an agent' }]);
  assertEquals(warnings, [
    `"Queue watch" prerun tool 1: workflow ${A_GONE} was not found in this organization; left out of insightTools`,
  ]);
});

Deno.test('import reads insightTools and ignores what is not an entry', () => {
  assertEquals(
    [...readInsightToolNames([...FILE_NAMES, null, 'x', { name: 'No id' }]).values()],
    FILE_NAMES,
  );
  assertEquals(readInsightToolNames(undefined).size, 0);
});

Deno.test('a widget moves from organization A to B: unknown ids are replaced by name', () => {
  const widgets = sourceWidgets();
  const names = readInsightToolNames(nameInsightTools(widgets, A_NAMES).insightTools);
  assertEquals(collectUnknownToolNames(widgets, NOTHING_KNOWN, names), {
    workflows: [
      { name: 'Queue snapshot' },
      { name: 'Look up an agent' },
      { name: 'Get business data', packageSlug: '@acme/data' },
      { name: 'Queue snapshot' },
    ],
    packageSlugs: ['@acme/tools'],
  });

  const result = insightToolsToTargetIds(widgets, NOTHING_KNOWN, names, targetMaps());
  assertEquals(result.left.size, 0);
  assertEquals(result.widgets[0], CHART);
  // The same entries, with only the ids changed: nothing the server's strict
  // schema does not know is added to an entry.
  assertEquals(insightsOf(result.widgets[1]), {
    schemaVersion: 1,
    goal: 'Watch the queues.',
    dateRange: 'today',
    contextWorkflows: [
      { workflowId: B_PRERUN, inputs: [], maxAgeSeconds: 300 },
    ],
    agentTools: [
      { kind: 'inline', templateId: B_LOOKUP, fixedInputs: { region: 'west' } },
      { templateId: B_PACKAGED },
      { templateId: B_PRERUN },
      { kind: 'pack', packageInstallId: B_INSTALL, filters: { onlyTags: ['read'] } },
    ],
  });
  assertEquals(result.resolutions, [
    { widget: 'Queue watch', kind: 'prerun tool', tool: 'workflow "Queue snapshot"', id: B_PRERUN },
    {
      widget: 'Queue watch',
      kind: 'agent tool',
      tool: 'workflow "Look up an agent"',
      id: B_LOOKUP,
    },
    {
      widget: 'Queue watch',
      kind: 'agent tool',
      tool: 'workflow "Get business data" from package "@acme/data"',
      id: B_PACKAGED,
    },
    { widget: 'Queue watch', kind: 'agent tool', tool: 'workflow "Queue snapshot"', id: B_PRERUN },
    { widget: 'Queue watch', kind: 'agent tool', tool: 'tool pack "@acme/tools"', id: B_INSTALL },
  ]);
  // The file's own widgets are not changed in place.
  assertEquals(widgets, sourceWidgets());
});

Deno.test('import keeps an id the target has, even when the file also names it', () => {
  const widgets = sourceWidgets();
  const names = readInsightToolNames(FILE_NAMES);
  const known = {
    workflowIds: new Set([A_PRERUN, A_LOOKUP, A_PACKAGED]),
    installIds: new Set([A_INSTALL]),
  };
  assertEquals(collectUnknownToolNames(widgets, known, names), { workflows: [], packageSlugs: [] });
  const result = insightToolsToTargetIds(widgets, known, names, {
    workflowByKey: new Map(),
    installBySlug: new Map(),
  });
  assertEquals(result.widgets, widgets);
  assertEquals(result.resolutions, []);
  assertEquals(result.left.size, 0);

  // Known and unknown ids in one widget: only the unknown ones change.
  const mixed = insightToolsToTargetIds(
    widgets,
    { workflowIds: new Set([A_LOOKUP]), installIds: new Set() },
    names,
    targetMaps(),
  );
  assertEquals(insightsOf(mixed.widgets[1])['agentTools'], [
    { kind: 'inline', templateId: A_LOOKUP, fixedInputs: { region: 'west' } },
    { templateId: B_PACKAGED },
    { templateId: B_PRERUN },
    { kind: 'pack', packageInstallId: B_INSTALL, filters: { onlyTags: ['read'] } },
  ]);
});

Deno.test('import leaves a tool as written when neither its id nor its name resolves, and counts it', () => {
  const widgets = sourceWidgets();
  const names = readInsightToolNames([
    { id: A_PRERUN, name: 'Queue snapshot' },
    // A_LOOKUP has no name in the file.
    { id: A_PACKAGED, name: 'Get business data', packageSlug: '@acme/data' },
    { id: A_INSTALL, packageSlug: '@acme/tools' },
  ]);
  const { widgets: sent, resolutions, left } = insightToolsToTargetIds(
    widgets,
    NOTHING_KNOWN,
    names,
    targetMaps({
      workflows: [
        [{ name: 'Queue snapshot' }, { error: 'workflow name "Queue snapshot" is ambiguous' }],
      ],
      installs: [['@acme/tools', { error: 'package "@acme/tools" is not installed' }]],
    }),
  );
  // Only the packaged workflow resolved. The rest keep organization A's ids,
  // which the server leaves out and reports.
  assertEquals(insightsOf(sent[1]), {
    ...insightsOf(widgets[1]),
    agentTools: [
      { kind: 'inline', templateId: A_LOOKUP, fixedInputs: { region: 'west' } },
      { templateId: B_PACKAGED },
      { templateId: A_PRERUN },
      { kind: 'pack', packageInstallId: A_INSTALL, filters: { onlyTags: ['read'] } },
    ],
  });
  assertEquals([...left], [['Queue watch', 4]]);
  assertEquals(
    resolutions.filter((entry) => entry.error !== undefined).map((entry) => [
      entry.kind,
      entry.tool,
      entry.error,
    ]),
    [
      ['prerun tool', 'workflow "Queue snapshot"', 'workflow name "Queue snapshot" is ambiguous'],
      [
        'agent tool',
        `workflow ${A_LOOKUP}`,
        'not in this organization, and the file gives no name for it',
      ],
      ['agent tool', 'workflow "Queue snapshot"', 'workflow name "Queue snapshot" is ambiguous'],
      ['agent tool', 'tool pack "@acme/tools"', 'package "@acme/tools" is not installed'],
    ],
  );
});

Deno.test('a file with no insightTools, or names only, imports by the same rule', () => {
  const widgets = sourceWidgets();
  // No list at all: every unknown id is left for the server.
  const bare = insightToolsToTargetIds(widgets, NOTHING_KNOWN, readInsightToolNames(undefined), {
    workflowByKey: new Map(),
    installBySlug: new Map(),
  });
  assertEquals(bare.widgets, widgets);
  assertEquals([...bare.left], [['Queue watch', 5]]);

  // Names only (no packageSlug): workflows resolve as the org's own, and a
  // tool pack has nothing to resolve by.
  const names = readInsightToolNames([
    { id: A_PRERUN, name: 'Queue snapshot' },
    { id: A_PACKAGED, name: 'Get business data' },
    { id: A_INSTALL, name: 'Tools' },
  ]);
  assertEquals(collectUnknownToolNames(widgets, NOTHING_KNOWN, names), {
    workflows: [
      { name: 'Queue snapshot' },
      { name: 'Get business data' },
      { name: 'Queue snapshot' },
    ],
    packageSlugs: [],
  });
});
