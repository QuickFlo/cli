import { assertEquals } from '@std/assert';
import { dashboardMetaBody, widgetPayload } from './dashboards-push.ts';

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
