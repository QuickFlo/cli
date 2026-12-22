/**
 * Tests for the Insight action reference rewrite (pure, no network): the
 * widget and the once-until-resolved workflow go to names on pull and back to
 * the target organization's ids on push.
 */

import { assertEquals } from '@std/assert';
import { type Dashboard, type DashboardWithWidgets } from './dashboards-refs.ts';
import {
  collectInsightRefIds,
  collectInsightRefNames,
  insightDashboardNames,
  type InsightNameMaps,
  insightRefsToIds,
  insightRefsToNames,
  pickDashboardByName,
  pickInsightWidgetByTitle,
} from './trigger-insight-refs.ts';

// Organization A (the source).
const A_DASHBOARD = 'aaaaaaaa-0000-0000-0000-000000000001';
const A_WIDGET = 'aaaaaaaa-0000-0000-0000-000000000002';
const A_CHART = 'aaaaaaaa-0000-0000-0000-000000000003';
const A_PRERUN = 'aaaaaaaa-0000-0000-0000-000000000004';
// Organization B (the target).
const B_DASHBOARD = 'cccccccc-0000-0000-0000-000000000001';
const B_WIDGET = 'cccccccc-0000-0000-0000-000000000002';
const B_PRERUN = 'cccccccc-0000-0000-0000-000000000004';

function dashboard(
  id: string,
  name: string,
  widgets: Array<{ id: string; title: string; chartType: string }>,
): DashboardWithWidgets {
  return { id, name, widgets } as unknown as DashboardWithWidgets;
}

const A_BOARD = dashboard(A_DASHBOARD, 'Contact center', [
  { id: A_CHART, title: 'Queue watch', chartType: 'bar' },
  { id: A_WIDGET, title: 'Queue watch', chartType: 'agent-insights' },
]);
const B_BOARD = dashboard(B_DASHBOARD, 'Contact center', [
  { id: B_WIDGET, title: 'Queue watch', chartType: 'agent-insights' },
]);

function action(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    insight: {
      dashboardId: A_DASHBOARD,
      widgetId: A_WIDGET,
      label: 'Request backup',
      detectionKey: 'queue_backlog',
      criteria: 'A queue has more than 20 calls waiting.',
      subjectType: 'queue',
      mode: 'automatic',
      inputs: [{ path: ['queue'], source: 'suggested', choices: ['Billing', 'Sales'] }],
      ...extra,
    },
  };
}

function sourceMaps(overrides: Partial<InsightNameMaps> = {}): InsightNameMaps {
  return {
    dashboardById: new Map([[A_DASHBOARD, insightDashboardNames(A_BOARD, [A_BOARD])]]),
    workflowById: new Map([[A_PRERUN, { name: 'Queue snapshot' }]]),
    ...overrides,
  };
}

Deno.test('pull collects the dashboard and once-until-resolved workflow to look up', () => {
  assertEquals(collectInsightRefIds(action()), { dashboardId: A_DASHBOARD });
  assertEquals(
    collectInsightRefIds(action({ onceUntilResolved: { workflowId: A_PRERUN } })),
    { dashboardId: A_DASHBOARD, workflowId: A_PRERUN },
  );
  assertEquals(collectInsightRefIds({ webhook: {} }), {});
});

Deno.test('pull names the widget by dashboard name and widget title, in place of the ids', () => {
  const { config, warnings } = insightRefsToNames(
    action({ onceUntilResolved: { workflowId: A_PRERUN } }),
    sourceMaps(),
  );
  assertEquals(warnings, []);
  // A chart with the same title does not make the Insights widget ambiguous.
  assertEquals(config, {
    insight: {
      dashboardName: 'Contact center',
      widgetTitle: 'Queue watch',
      label: 'Request backup',
      detectionKey: 'queue_backlog',
      criteria: 'A queue has more than 20 calls waiting.',
      subjectType: 'queue',
      mode: 'automatic',
      inputs: [{ path: ['queue'], source: 'suggested', choices: ['Billing', 'Sales'] }],
      onceUntilResolved: { workflowName: 'Queue snapshot' },
    },
  });
  assertEquals(Object.keys(config?.['insight'] as object).slice(0, 2), [
    'dashboardName',
    'widgetTitle',
  ]);
});

Deno.test('pull names a once-until-resolved workflow from a package with its slug', () => {
  const { config } = insightRefsToNames(
    action({ onceUntilResolved: { workflowId: A_PRERUN } }),
    sourceMaps({
      workflowById: new Map([[A_PRERUN, { name: 'Queue snapshot', packageSlug: '@acme/ops' }]]),
    }),
  );
  assertEquals(
    (config?.['insight'] as Record<string, unknown>)['onceUntilResolved'],
    { workflowName: 'Queue snapshot', packageSlug: '@acme/ops' },
  );
});

Deno.test('pull keeps the ids, with a warning, when a name cannot identify the widget', () => {
  const twin = dashboard('aaaaaaaa-0000-0000-0000-000000000009', 'Contact center', []);
  const cases: Array<[InsightNameMaps, string]> = [
    [
      sourceMaps({ dashboardById: new Map() }),
      'kept dashboardId and widgetId: its dashboard was not found in this organization. This file fits only this organization',
    ],
    [
      sourceMaps({
        dashboardById: new Map([[A_DASHBOARD, insightDashboardNames(A_BOARD, [A_BOARD, twin])]]),
      }),
      'kept dashboardId and widgetId: 2 dashboards are named "Contact center". This file fits only this organization',
    ],
    [
      sourceMaps({
        dashboardById: new Map([[
          A_DASHBOARD,
          insightDashboardNames(
            dashboard(A_DASHBOARD, 'Contact center', [
              { id: A_WIDGET, title: 'Queue watch', chartType: 'agent-insights' },
              { id: A_CHART, title: 'Queue watch', chartType: 'agent-insights' },
            ]),
            [A_BOARD],
          ),
        ]]),
      }),
      'kept dashboardId and widgetId: 2 Agent Insights widgets on "Contact center" are titled "Queue watch". This file fits only this organization',
    ],
    [
      sourceMaps({
        dashboardById: new Map([[
          A_DASHBOARD,
          insightDashboardNames(dashboard(A_DASHBOARD, 'Contact center', []), [A_BOARD]),
        ]]),
      }),
      'kept dashboardId and widgetId: its widget is not an Agent Insights widget on "Contact center". This file fits only this organization',
    ],
  ];
  for (const [maps, warning] of cases) {
    const { config, warnings } = insightRefsToNames(action(), maps);
    assertEquals(warnings, [warning]);
    assertEquals(config, action());
  }

  const unknownWorkflow = insightRefsToNames(
    action({ onceUntilResolved: { workflowId: A_PRERUN } }),
    sourceMaps({ workflowById: new Map() }),
  );
  assertEquals(unknownWorkflow.warnings, [
    `kept onceUntilResolved.workflowId: workflow ${A_PRERUN} was not found in this organization`,
  ]);
  assertEquals(
    (unknownWorkflow.config?.['insight'] as Record<string, unknown>)['onceUntilResolved'],
    { workflowId: A_PRERUN },
  );
});

Deno.test('an action moves from organization A to B: names resolve to B ids', () => {
  const pulled = insightRefsToNames(
    action({ onceUntilResolved: { workflowId: A_PRERUN } }),
    sourceMaps(),
  ).config;
  assertEquals(collectInsightRefNames(pulled), {
    dashboardName: 'Contact center',
    widgetTitle: 'Queue watch',
    workflow: { name: 'Queue snapshot' },
  });

  const picked = pickDashboardByName([B_BOARD as Dashboard], 'Contact center');
  assertEquals(picked, { id: B_DASHBOARD });
  const source = pickInsightWidgetByTitle(B_BOARD, 'Queue watch');
  assertEquals(source, { dashboardId: B_DASHBOARD, widgetId: B_WIDGET });

  const { config, problems } = insightRefsToIds(pulled, {
    source,
    workflow: { id: B_PRERUN },
  });
  assertEquals(problems, []);
  // The same action, pointed at B's widget and workflow, with no name left
  // for the server's strict schema to refuse.
  assertEquals(config, {
    insight: {
      ...(action()['insight'] as Record<string, unknown>),
      dashboardId: B_DASHBOARD,
      widgetId: B_WIDGET,
      onceUntilResolved: { workflowId: B_PRERUN },
    },
  });
});

Deno.test('push says why a dashboard or widget name does not resolve', () => {
  const other = dashboard('cccccccc-0000-0000-0000-000000000009', 'Contact center', []);
  assertEquals(pickDashboardByName([], 'Contact center'), {
    error:
      'no dashboard named "Contact center" in this organization: import or push the dashboard first',
  });
  assertEquals(pickDashboardByName([B_BOARD, other], 'Contact center'), {
    error:
      `2 dashboards are named "Contact center" (ids: ${B_DASHBOARD}, ${other.id}): write 'dashboardId' and 'widgetId' in place of the names to choose one`,
  });
  assertEquals(pickInsightWidgetByTitle(B_BOARD, 'Floor check'), {
    error:
      'dashboard "Contact center" has no Agent Insights widget titled "Floor check" (it has: "Queue watch")',
  });
  const twins = dashboard(B_DASHBOARD, 'Contact center', [
    { id: B_WIDGET, title: 'Queue watch', chartType: 'agent-insights' },
    { id: B_PRERUN, title: 'Queue watch', chartType: 'agent-insights' },
  ]);
  assertEquals(pickInsightWidgetByTitle(twins, 'Queue watch'), {
    error:
      `dashboard "Contact center" has 2 Agent Insights widgets titled "Queue watch" (ids: ${B_WIDGET}, ${B_PRERUN}): write 'dashboardId' and 'widgetId' in place of the names to choose one`,
  });
});

Deno.test('push reports every unresolved name and never guesses', () => {
  const named = {
    insight: {
      dashboardName: 'Contact center',
      widgetTitle: 'Queue watch',
      label: 'Request backup',
      onceUntilResolved: { workflowName: 'Queue snapshot' },
    },
  };
  assertEquals(
    insightRefsToIds(named, {
      source: { error: 'no dashboard named "Contact center" in this organization' },
      workflow: { error: 'no org-owned workflow named "Queue snapshot": push the workflow first' },
    }).problems,
    [
      'no dashboard named "Contact center" in this organization',
      'onceUntilResolved: no org-owned workflow named "Queue snapshot": push the workflow first',
    ],
  );
  assertEquals(insightRefsToIds(named, {}).problems, [
    'dashboard "Contact center" was not looked up',
    'onceUntilResolved: workflow "Queue snapshot" was not looked up',
  ]);
  assertEquals(
    insightRefsToIds({ insight: { dashboardName: 'Contact center' } }, {}).problems,
    [`'dashboardName' and 'widgetTitle' go together`],
  );
  assertEquals(
    insightRefsToIds(
      {
        insight: {
          dashboardName: 'Contact center',
          widgetTitle: 'Queue watch',
          widgetId: B_WIDGET,
        },
      },
      {},
    ).problems,
    [
      `write the widget as 'dashboardName' and 'widgetTitle', or as 'dashboardId' and 'widgetId', not both`,
    ],
  );
});

Deno.test('push sends a file that carries ids as written, with nothing to look up', () => {
  const file = action({ onceUntilResolved: { workflowId: A_PRERUN } });
  assertEquals(collectInsightRefNames(file), {});
  assertEquals(insightRefsToIds(file, {}), { config: file, problems: [] });
  // Not an Insight action: untouched.
  const webhook = { webhook: { secret: 's' } };
  assertEquals(insightRefsToIds(webhook, {}), { config: webhook, problems: [] });
  assertEquals(insightRefsToNames(webhook, sourceMaps()), { config: webhook, warnings: [] });
});
