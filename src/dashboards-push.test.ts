import { assertEquals, assertRejects } from '@std/assert';
import { checkOperationalSchedule, dashboardMetaBody, widgetPayload } from './dashboards-push.ts';
import { buildFileShape } from './dashboards-pull.ts';
import type { DashboardWithWidgets } from './dashboards-refs.ts';

Deno.test('native push preserves nested pivot measure display metadata', () => {
  const displayConfig = {
    pivotConfig: {
      measureFormats: { count: 'number', serviceLevelPercentAvg: 'percentValue' },
      heatmapTones: { count: 'neutral', serviceLevelPercentAvg: 'positive' },
      heatmapScale: { mode: 'fixed', lower: 5, midpoint: 10, upper: 15 },
      heatmapScales: {
        serviceLevelPercentAvg: { mode: 'fixed', lower: 80, midpoint: 90, upper: 95 },
      },
    },
  };

  const payload = widgetPayload({
    title: 'Inbound Campaign Stats',
    chartType: 'pivot-table',
    dataSourceId: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
    queryConfig: { measures: ['count', 'serviceLevelPercentAvg'] },
    displayConfig,
  });

  assertEquals(payload['displayConfig'], displayConfig);
});

Deno.test('an Agent Insights widget is pushed without a data source or query', () => {
  const displayConfig = { insights: { goal: 'Brief the ops lead', schemaVersion: 1 } };

  // The shape `dashboards pull` writes for this widget type.
  const payload = widgetPayload({
    id: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
    title: 'Operations Efficiency Briefing',
    chartType: 'agent-insights',
    dataSourceId: null,
    queryConfig: {},
    displayConfig,
  });

  assertEquals(payload, {
    title: 'Operations Efficiency Briefing',
    chartType: 'agent-insights',
    displayConfig,
  });
});

Deno.test('a data widget still sends its data source and query', () => {
  const payload = widgetPayload({
    title: 'Dials',
    chartType: 'stat-card',
    dataSourceId: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
  });

  assertEquals(payload['dataSourceId'], 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee');
  assertEquals(payload['queryConfig'], {});
});

Deno.test('push leaves the default flag alone when the file agrees with the dashboard', () => {
  const file = { name: 'Ops', isDefault: true };

  assertEquals('isDefault' in dashboardMetaBody(file, { isDefault: true }), false);
  assertEquals(dashboardMetaBody({ name: 'Ops' }, { isDefault: true })['isDefault'], undefined);
  assertEquals(
    'isDefault' in dashboardMetaBody({ name: 'Ops', isDefault: false }, {}),
    false,
  );
});

Deno.test('push sends the default flag when the file changes it', () => {
  assertEquals(
    dashboardMetaBody({ name: 'Ops', isDefault: true }, { isDefault: false })['isDefault'],
    true,
  );
  assertEquals(
    dashboardMetaBody({ name: 'Ops', isDefault: false }, { isDefault: true })['isDefault'],
    false,
  );
});

Deno.test('push carries an explicitly authored rolling range or clear', () => {
  assertEquals(
    dashboardMetaBody({ name: 'Ops', defaultDateRange: 'last 15 minutes' }, {})['defaultDateRange'],
    'last 15 minutes',
  );
  assertEquals(
    dashboardMetaBody({ name: 'Ops', defaultDateRange: null }, {})['defaultDateRange'],
    null,
  );
  assertEquals('defaultDateRange' in dashboardMetaBody({ name: 'Ops' }, {}), false);
});

Deno.test('Insight context selection survives native pull/push without a server authorization receipt', () => {
  const displayConfig = {
    insights: {
      contextWorkflows: [{
        workflowId: 'aaaaaaaa-0000-4000-8000-000000000003',
        inputs: [],
        maxAgeSeconds: 300,
      }],
    },
  };
  const metadata = {
    insightContextAuthorization: { actorId: 'server', fingerprint: 'receipt' },
    other: 'authored',
  };
  const dashboard: DashboardWithWidgets = {
    id: 'dashboard',
    name: 'Ops',
    layout: [],
    widgets: [{
      id: 'widget',
      title: 'Brief',
      chartType: 'agent-insights',
      queryConfig: {},
      displayConfig,
      metadata,
    }],
  };
  const shape = buildFileShape(dashboard, new Map());
  const widgets = shape['widgets'] as Array<Record<string, unknown>>;
  assertEquals(widgets[0]['metadata'], { other: 'authored' });
  assertEquals(widgets[0]['displayConfig'], displayConfig);
  assertEquals(widgetPayload(widgets[0]), {
    title: 'Brief',
    chartType: 'agent-insights',
    displayConfig,
  });
  assertEquals(dashboard.widgets[0]['metadata'], metadata);
});

Deno.test('operational preflight requires matching cadence and widget enrollment', async () => {
  const client = { apiUrl: 'https://fixture.invalid', accessToken: 'test', orgId: 'org' };
  const id = 'aaaaaaaa-0000-4000-8000-000000000002';
  const widget = {
    id,
    chartType: 'agent-insights',
    displayConfig: {
      insights: { mode: 'operational', intervalMinutes: 15, dateRange: 'last 15 minutes' },
    },
  };
  const fetch = globalThis.fetch;
  try {
    let available = false;
    globalThis.fetch = (url) => {
      assertEquals(String(url), client.apiUrl + '/dashboards/insights/settings?widgetId=' + id);
      return Promise.resolve(Response.json({ operationalAvailable: available }));
    };
    await assertRejects(() => checkOperationalSchedule(client, widget), Error, 'unavailable');
    available = true;
    await checkOperationalSchedule(client, widget);
    widget.displayConfig.insights.intervalMinutes = 30;
    await assertRejects(() => checkOperationalSchedule(client, widget), Error, 'matching');
  } finally {
    globalThis.fetch = fetch;
  }
});
