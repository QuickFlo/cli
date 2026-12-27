import { assertEquals, assertRejects, assertThrows } from '@std/assert';
import {
  checkFrequentSchedule,
  dashboardMetaBody,
  ensureSources,
  reconcileWidgets,
  widgetPayload,
} from './dashboards-push.ts';
import { buildFileShape } from './dashboards-pull.ts';
import type { DashboardDataSource, DashboardWithWidgets } from './dashboards-refs.ts';
import { UserError } from './errors.ts';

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

Deno.test('Insight prerun and agent tools survive native pull/push without the server approval', () => {
  const displayConfig = {
    insights: {
      contextWorkflows: [{
        workflowId: 'aaaaaaaa-0000-4000-8000-000000000003',
        inputs: [],
        maxAgeSeconds: 300,
      }],
      agentTools: [
        { kind: 'inline', templateId: 'aaaaaaaa-0000-4000-8000-000000000004' },
        {
          kind: 'pack',
          packageInstallId: 'aaaaaaaa-0000-4000-8000-000000000005',
          filters: { onlyTags: ['read'] },
        },
      ],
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

Deno.test('a 15 or 30 minute schedule is checked before the push, with no request: only how the schedule is written', () => {
  const insights: Record<string, unknown> = { intervalMinutes: 15, dateRange: 'last 7 days' };
  const data = { title: 'Calls', chartType: 'bar', dataSourceId: 'source', queryConfig: {} };
  // A new widget, with no id the server knows, can start on this schedule.
  const widget = { id: 'new-widget', chartType: 'agent-insights', displayConfig: { insights } };
  const withConfig = (config: Record<string, unknown>) => [
    data,
    { ...widget, displayConfig: { insights: config } },
  ];
  const fetch = globalThis.fetch;
  try {
    globalThis.fetch = () => Promise.reject(new Error('no request expected'));
    // It is a full report: any window, findings, tools and number of data widgets.
    checkFrequentSchedule([widget]);
    checkFrequentSchedule([data, data, data, widget]);
    checkFrequentSchedule(withConfig({
      ...insights,
      refresh: 'daily',
      maxFindings: 10,
      agentTools: [{ kind: 'inline', templateId: 'aaaaaaaa-0000-4000-8000-000000000004' }],
      contextWorkflows: [{ workflowId: 'aaaaaaaa-0000-4000-8000-000000000003', inputs: [] }],
    }));
    checkFrequentSchedule(withConfig({ ...insights, intervalMinutes: 30 }));
    for (const wrong of [{ refresh: 'weekly' }, { refresh: 'custom' }, { intervalMinutes: 5 }]) {
      assertThrows(
        () => checkFrequentSchedule(withConfig({ ...insights, ...wrong })),
        Error,
        'intervalMinutes 15 or 30',
      );
    }
    // A cron names the hours and days: its minute field is the interval.
    checkFrequentSchedule(withConfig({ ...insights, cron: '*/15 9-16 * * 1-5' }));
    for (const cron of ['0 9-16 * * 1-5', '*/30 9-16 * * 1-5', '*/15 9-16 * *', 15]) {
      assertThrows(
        () => checkFrequentSchedule(withConfig({ ...insights, cron })),
        Error,
        'starting with */15',
      );
    }
    // Any other schedule is not checked.
    checkFrequentSchedule(
      withConfig({ dateRange: 'last 7 days', refresh: 'custom', cron: '0 * * * *' }),
    );
    // An older file that names the mode and leaves the interval out is refused.
    assertThrows(
      () =>
        checkFrequentSchedule(withConfig({ mode: 'operational', dateRange: 'last 15 minutes' })),
      Error,
      'intervalMinutes 15 or 30',
    );
  } finally {
    globalThis.fetch = fetch;
  }
});

Deno.test('widgets are saved in the order the file lists them, whatever their schedule, then dropped ones are deleted', async () => {
  const client = { apiUrl: 'https://fixture.invalid', accessToken: 'test', orgId: 'org' };
  const kept = 'aaaaaaaa-0000-4000-8000-000000000001';
  const watch = 'aaaaaaaa-0000-4000-8000-000000000002';
  const dropped = 'aaaaaaaa-0000-4000-8000-000000000003';
  const calls: string[] = [];
  const fetch = globalThis.fetch;
  try {
    globalThis.fetch = (url, init) => {
      const path = String(url).slice(client.apiUrl.length);
      calls.push(`${init?.method} ${path}`);
      return Promise.resolve(Response.json({ id: 'created', deleted: true }));
    };
    const idMap = await reconcileWidgets(
      client,
      'dash',
      [
        {
          id: watch,
          title: 'Queue watch',
          chartType: 'agent-insights',
          displayConfig: { insights: { intervalMinutes: 15, dateRange: 'last 7 days' } },
        },
        { id: 'new', title: 'Brief', chartType: 'agent-insights', displayConfig: { insights: {} } },
        { id: kept, title: 'Calls', chartType: 'bar', dataSourceId: 'source', queryConfig: {} },
        { id: 'w-new', title: 'Waits', chartType: 'bar', dataSourceId: 'source', queryConfig: {} },
      ],
      [
        { id: kept, title: 'Calls' },
        { id: watch, title: 'Queue watch' },
        { id: dropped, title: 'Old' },
      ] as DashboardWithWidgets['widgets'],
      false,
    );
    assertEquals(calls, [
      `PATCH /dashboards/widgets/${watch}`,
      'POST /dashboards/dash/widgets',
      `PATCH /dashboards/widgets/${kept}`,
      'POST /dashboards/dash/widgets',
      `DELETE /dashboards/widgets/${dropped}`,
    ]);
    assertEquals([...idMap], [[watch, watch], ['new', 'created'], [kept, kept], [
      'w-new',
      'created',
    ]]);
  } finally {
    globalThis.fetch = fetch;
  }
});

Deno.test('a file that still names insights.mode is sent without it', () => {
  const insights = { intervalMinutes: 15, dateRange: 'last 15 minutes', goal: 'Watch the queue' };
  const widget = (config: Record<string, unknown>) => ({
    title: 'Queue watch',
    chartType: 'agent-insights',
    displayConfig: { showLegend: false, insights: config },
  });
  const sent = {
    title: 'Queue watch',
    chartType: 'agent-insights',
    displayConfig: { showLegend: false, insights },
  };
  assertEquals(widgetPayload(widget({ ...insights, mode: 'operational' })), sent);
  assertEquals(widgetPayload(widget(insights)), sent);
  // Another widget's own `mode` is not this one's to drop.
  const table = {
    title: 'Calls',
    chartType: 'table',
    dataSourceId: 'ds',
    queryConfig: {},
    displayConfig: { insights: { mode: 'operational' } },
  };
  assertEquals(widgetPayload(table)['displayConfig'], table.displayConfig);
});

// A saved join names its source by query alias (`ds_<uuid>`), never by uuid.
const CALLS_ID = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
const VOICEMAILS_ID = '11111111-2222-3333-4444-555555555555';
const CALLS = 'ds_aaaaaaaa_bbbb_cccc_dddd_eeeeeeeeeeee';
const VOICEMAILS = 'ds_11111111_2222_3333_4444_555555555555';
const joinedDashboard: DashboardWithWidgets = {
  id: 'dash-1',
  name: 'Voicemails',
  layout: [],
  widgets: [{
    id: 'w1',
    title: 'Voicemails and the call behind them',
    chartType: 'table',
    dataSourceId: VOICEMAILS_ID,
    queryConfig: {
      dimensions: [`${VOICEMAILS}.transcript`, `${CALLS}.customer_name`],
      joins: [{
        type: 'left',
        source: CALLS,
        leftField: `${VOICEMAILS}.call_id`,
        rightField: `${CALLS}.call_id`,
      }],
    },
  }],
};
const noRequests = { apiUrl: 'http://localhost:1', accessToken: 'unused', orgId: 'unused' };

Deno.test('push finds a joined data source by its query alias', async () => {
  await ensureSources(
    noRequests,
    joinedDashboard,
    new Set([CALLS_ID, VOICEMAILS_ID]),
    false,
    'voicemails.json',
  );
});

Deno.test('push still refuses a joined data source the org does not have', async () => {
  const error = await assertRejects(
    () =>
      ensureSources(
        noRequests,
        joinedDashboard,
        new Set([VOICEMAILS_ID]),
        false,
        'voicemails.json',
      ),
    UserError,
  );
  assertEquals(error.message.includes(`\n  ${CALLS_ID}\n`), true);
});

Deno.test('pull embeds the definition of a joined data source', () => {
  const sources = [CALLS_ID, VOICEMAILS_ID].map((id): [string, DashboardDataSource] => [id, {
    id,
    name: id,
    type: 'datastore',
    dataStoreTableName: id,
    recordSchema: { name: id, fields: {} },
  }]);

  const file = buildFileShape(joinedDashboard, new Map(sources));

  assertEquals(
    (file['dataSources'] as DashboardDataSource[]).map((d) => d.id),
    [VOICEMAILS_ID, CALLS_ID],
  );
});
