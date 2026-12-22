/**
 * The lookups against a fake organization B (a stubbed `fetch`, no network):
 * a widget's tools (ids, with names beside them) and an action's widget
 * (names), both from organization A, resolve to B's ids, and a missing or
 * shared name does not.
 */

import { assertEquals, assertRejects } from '@std/assert';
import {
  collectInsightToolIds,
  collectUnknownToolNames,
  insightToolsToTargetIds,
  readInsightToolNames,
} from './insight-tool-refs.ts';
import { fetchKnownToolIds, fetchToolIdMaps } from './tool-ref-lookups.ts';
import { resolveInsightRefs } from './trigger-insight.ts';

const client = { apiUrl: 'https://fixture.invalid', accessToken: 'fixture', orgId: 'org-b' };

const B_PRERUN = 'cccccccc-0000-4000-8000-000000000001';
const B_LOOKUP = 'cccccccc-0000-4000-8000-000000000002';
const B_PACKAGED = 'cccccccc-0000-4000-8000-000000000003';
const B_TWIN_1 = 'cccccccc-0000-4000-8000-000000000004';
const B_TWIN_2 = 'cccccccc-0000-4000-8000-000000000005';
const B_INSTALL = 'dddddddd-0000-4000-8000-000000000001';
const B_PACKAGE = 'dddddddd-0000-4000-8000-000000000002';
const B_DASHBOARD = 'eeeeeeee-0000-4000-8000-000000000001';
const B_WIDGET = 'eeeeeeee-0000-4000-8000-000000000002';
const B_TWIN_DASHBOARD = 'eeeeeeee-0000-4000-8000-000000000003';

interface Workflow {
  id: string;
  name: string;
  packageInstallId: string | null;
}

const WORKFLOWS: Workflow[] = [
  { id: B_PRERUN, name: 'Queue snapshot', packageInstallId: null },
  { id: B_LOOKUP, name: 'Look up an agent', packageInstallId: null },
  { id: B_PACKAGED, name: 'Get business data', packageInstallId: B_INSTALL },
  { id: B_TWIN_1, name: 'Shared name', packageInstallId: null },
  { id: B_TWIN_2, name: 'Shared name', packageInstallId: null },
];

const DASHBOARDS = [
  {
    id: B_DASHBOARD,
    name: 'Contact center',
    widgets: [
      { id: 'chart', title: 'Queue watch', chartType: 'bar' },
      { id: B_WIDGET, title: 'Queue watch', chartType: 'agent-insights' },
    ],
  },
  {
    id: B_TWIN_DASHBOARD,
    name: 'Twins',
    widgets: [
      { id: 'one', title: 'Same', chartType: 'agent-insights' },
      { id: 'two', title: 'Same', chartType: 'agent-insights' },
    ],
  },
];

/** Organization B, as far as these lookups read it. Records every path asked for. */
async function withOrgB(fn: (paths: string[]) => Promise<void>): Promise<void> {
  const original = globalThis.fetch;
  const paths: string[] = [];
  try {
    globalThis.fetch = (input) => {
      const url = new URL(String(input));
      paths.push(url.pathname);
      if (url.pathname.endsWith('/workflows') && !url.searchParams.has('where[name][$eq]')) {
        const ids = [
          ...url.searchParams.getAll('where[id][$in][]'),
          ...url.searchParams.getAll('where[id][$eq]'),
        ];
        const data = WORKFLOWS.filter((workflow) => ids.includes(workflow.id));
        return Promise.resolve(Response.json({ data, total: data.length }));
      }
      if (url.pathname.endsWith('/workflows')) {
        const name = url.searchParams.get('where[name][$eq]');
        const install = url.searchParams.get('where[packageInstallId][$eq]');
        const data = WORKFLOWS.filter((workflow) =>
          workflow.name === name && workflow.packageInstallId === install
        );
        return Promise.resolve(Response.json({ data, total: data.length }));
      }
      if (url.pathname.endsWith('/package-installs')) {
        return Promise.resolve(Response.json({
          data: [{ id: B_INSTALL, packageId: B_PACKAGE }],
          packages: [{ id: B_PACKAGE, slug: '@acme/data' }],
        }));
      }
      if (url.pathname.endsWith('/dashboards')) {
        return Promise.resolve(
          Response.json(DASHBOARDS.map(({ id, name }) => ({ id, name }))),
        );
      }
      const dashboard = DASHBOARDS.find(({ id }) => url.pathname.endsWith(`/dashboards/${id}`));
      return Promise.resolve(
        dashboard ? Response.json(dashboard) : Response.json({ message: 'nope' }, { status: 404 }),
      );
    };
    await fn(paths);
  } finally {
    globalThis.fetch = original;
  }
}

const A_PRERUN = 'aaaaaaaa-0000-4000-8000-000000000001';
const A_LOOKUP = 'aaaaaaaa-0000-4000-8000-000000000002';
const A_PACKAGED = 'aaaaaaaa-0000-4000-8000-000000000003';
const A_SHARED = 'aaaaaaaa-0000-4000-8000-000000000004';
const A_MISSING = 'aaaaaaaa-0000-4000-8000-000000000005';
const A_UNNAMED = 'aaaaaaaa-0000-4000-8000-000000000006';
const A_INSTALL = 'bbbbbbbb-0000-4000-8000-000000000001';
const A_OTHER_INSTALL = 'bbbbbbbb-0000-4000-8000-000000000002';

/** A dashboard export from organization A: ids in the widget, names beside it. */
function exportedFile(): { widgets: Record<string, unknown>[]; insightTools: unknown[] } {
  return {
    widgets: [{
      exportWidgetId: 'w-0',
      title: 'Queue watch',
      chartType: 'agent-insights',
      displayConfig: {
        insights: {
          schemaVersion: 1,
          goal: 'Watch the queues.',
          dateRange: 'today',
          contextWorkflows: [{ workflowId: A_PRERUN, inputs: [], maxAgeSeconds: 300 }],
          agentTools: [
            { kind: 'inline', templateId: A_LOOKUP },
            { templateId: A_PACKAGED },
            { kind: 'pack', packageInstallId: A_INSTALL, filters: { onlyTags: ['read'] } },
            // An id organization B happens to have: kept, whatever its name says.
            { templateId: B_TWIN_1 },
            // Four tools organization B cannot resolve to one thing.
            { templateId: A_SHARED },
            { templateId: A_MISSING },
            { templateId: A_UNNAMED },
            { kind: 'pack', packageInstallId: A_OTHER_INSTALL },
          ],
        },
      },
    }],
    insightTools: [
      { id: A_PRERUN, name: 'Queue snapshot' },
      { id: A_LOOKUP, name: 'Look up an agent' },
      { id: A_PACKAGED, name: 'Get business data', packageSlug: '@acme/data' },
      { id: A_INSTALL, packageSlug: '@acme/data' },
      { id: B_TWIN_1, name: 'Not in B' },
      { id: A_SHARED, name: 'Shared name' },
      { id: A_MISSING, name: 'Not in B' },
      { id: A_OTHER_INSTALL, packageSlug: '@acme/not-installed' },
    ],
  };
}

Deno.test('a dashboard exported from A keeps the ids organization B has and resolves the rest by name', async () => {
  await withOrgB(async () => {
    const file = exportedFile();
    const lookups = {};
    const known = await fetchKnownToolIds(client, collectInsightToolIds(file.widgets), lookups);
    assertEquals([...known.workflowIds], [B_TWIN_1]);
    assertEquals([...known.installIds], []);

    const names = readInsightToolNames(file.insightTools);
    const maps = await fetchToolIdMaps(
      client,
      collectUnknownToolNames(file.widgets, known, names),
      lookups,
    );
    const { widgets, resolutions, left } = insightToolsToTargetIds(
      file.widgets,
      known,
      names,
      maps,
    );

    const insights = (widgets[0]['displayConfig'] as Record<string, unknown>)[
      'insights'
    ] as Record<string, unknown>;
    assertEquals(insights['contextWorkflows'], [
      { workflowId: B_PRERUN, inputs: [], maxAgeSeconds: 300 },
    ]);
    assertEquals(insights['agentTools'], [
      { kind: 'inline', templateId: B_LOOKUP },
      { templateId: B_PACKAGED },
      { kind: 'pack', packageInstallId: B_INSTALL, filters: { onlyTags: ['read'] } },
      { templateId: B_TWIN_1 },
      // Left as written, for the server to leave out and report.
      { templateId: A_SHARED },
      { templateId: A_MISSING },
      { templateId: A_UNNAMED },
      { kind: 'pack', packageInstallId: A_OTHER_INSTALL },
    ]);
    assertEquals([...left], [['Queue watch', 4]]);
    assertEquals(
      resolutions.filter((entry) => entry.error !== undefined).map((entry) => [
        entry.tool,
        entry.error,
      ]),
      [
        [
          'workflow "Shared name"',
          `workflow name "Shared name" is ambiguous: 2+ org-owned workflows share it (ids: ${B_TWIN_1}, ${B_TWIN_2}); rename one first`,
        ],
        [
          'workflow "Not in B"',
          'no org-owned workflow named "Not in B": push the workflow first',
        ],
        [
          `workflow ${A_UNNAMED}`,
          'not in this organization, and the file gives no name for it',
        ],
        [
          'tool pack "@acme/not-installed"',
          'package "@acme/not-installed" is not installed in this organization',
        ],
      ],
    );
  });
});

Deno.test('an action pulled from A resolves its widget and workflow names against organization B', async () => {
  await withOrgB(async () => {
    const resolved = await resolveInsightRefs(client, {
      insight: {
        dashboardName: 'Contact center',
        widgetTitle: 'Queue watch',
        label: 'Request backup',
        mode: 'automatic',
        onceUntilResolved: { workflowName: 'Queue snapshot' },
      },
    });
    assertEquals(resolved, {
      insight: {
        dashboardId: B_DASHBOARD,
        widgetId: B_WIDGET,
        label: 'Request backup',
        mode: 'automatic',
        onceUntilResolved: { workflowId: B_PRERUN },
      },
    });
  });
});

Deno.test('an action file that carries ids asks organization B nothing', async () => {
  await withOrgB(async (paths) => {
    const file = {
      insight: {
        dashboardId: B_DASHBOARD,
        widgetId: B_WIDGET,
        label: 'Request backup',
        onceUntilResolved: { workflowId: B_PRERUN },
      },
    };
    assertEquals(await resolveInsightRefs(client, file), file);
    assertEquals(paths, []);
  });
});

Deno.test('an action is refused when its dashboard, widget or workflow name does not resolve', async () => {
  await withOrgB(async () => {
    const cases: Array<[Record<string, unknown>, string]> = [
      [
        { dashboardName: 'Not in B', widgetTitle: 'Queue watch' },
        'no dashboard named "Not in B" in this organization: import or push the dashboard first',
      ],
      [
        { dashboardName: 'Contact center', widgetTitle: 'Floor check' },
        'dashboard "Contact center" has no Agent Insights widget titled "Floor check" (it has: "Queue watch")',
      ],
      [
        { dashboardName: 'Twins', widgetTitle: 'Same' },
        'dashboard "Twins" has 2 Agent Insights widgets titled "Same"',
      ],
      [
        {
          dashboardName: 'Contact center',
          widgetTitle: 'Queue watch',
          onceUntilResolved: { workflowName: 'Not in B' },
        },
        'onceUntilResolved: no org-owned workflow named "Not in B": push the workflow first',
      ],
    ];
    for (const [insight, message] of cases) {
      await assertRejects(() => resolveInsightRefs(client, { insight }), Error, message);
    }
  });
});
