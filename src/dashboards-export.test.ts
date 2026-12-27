/**
 * Tests for the portable export payload. The schema snapshot that travels
 * with each data source is what `dashboards import` reconciles onto the
 * target org's sources — if a computed-field family is missing here, import
 * cannot carry it and widgets referencing it break cross-org.
 */

import { assertEquals } from '@std/assert';
import { buildExportPayload } from './dashboards-export.ts';
import type { DashboardDataSource, DashboardWithWidgets } from './dashboards-refs.ts';

const SRC_ID = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';

const source: DashboardDataSource = {
  id: SRC_ID,
  name: 'Five9 Call Log',
  type: 'data-store',
  dataStoreTableName: 'five9_call_log',
  recordSchema: {
    name: 'five9-call-log',
    fields: {
      DISPOSITION: { type: 'string', label: 'Disposition' },
      TIMESTAMP: { type: 'date', label: 'Timestamp', timeDimension: true },
    },
    calculatedFields: [{
      id: 'cf-1',
      name: 'contacted',
      label: 'Contacted',
      type: 'number',
      expression: { type: 'Literal', value: 1 },
      formula: 'IF(1, 1, 0)',
      measure: true,
    }],
    windowDimensions: [{
      id: 'wd-1',
      name: 'attempt',
      label: 'Attempt',
      function: 'row_number',
      partitionBy: ['DNIS'],
      orderBy: 'TIMESTAMP',
      direction: 'asc',
      semantic: 'lifetime',
    }],
  },
};

const dash: DashboardWithWidgets = {
  id: 'dash-1',
  name: 'Pack',
  layout: [],
  widgets: [{
    id: 'w1',
    title: 'By Attempt',
    chartType: 'bar',
    dataSourceId: SRC_ID,
    queryConfig: { measures: [`ds_${SRC_ID.replace(/-/g, '_')}.contactedSum`] },
    displayConfig: {
      pivotConfig: {
        measureFormats: {
          [`ds_${SRC_ID.replace(/-/g, '_')}.contactedSum`]: 'percentValue',
          contactedSum: 'percentValue',
        },
        heatmapTones: {
          [`ds_${SRC_ID.replace(/-/g, '_')}.contactedSum`]: 'positive',
          contactedSum: 'positive',
        },
        heatmapScale: { mode: 'fixed', lower: 5, midpoint: 10, upper: 15 },
        heatmapScales: {
          [`ds_${SRC_ID.replace(/-/g, '_')}.contactedSum`]: {
            mode: 'fixed',
            lower: 5,
            midpoint: 10,
            upper: 15,
          },
          contactedSum: { mode: 'peers', lower: null, midpoint: null, upper: null },
        },
      },
    },
  }],
};

Deno.test('schema snapshot carries both computed-field families, without server ids', () => {
  const payload = buildExportPayload(dash, [source]);
  const sources = payload['dataSources'] as Array<
    { schema: { calculatedFields?: unknown[]; windowDimensions?: unknown[] } }
  >;
  assertEquals(sources.length, 1);
  assertEquals(sources[0].schema.calculatedFields, [{
    name: 'contacted',
    label: 'Contacted',
    type: 'number',
    expression: { type: 'Literal', value: 1 },
    formula: 'IF(1, 1, 0)',
    measure: true,
  }]);
  assertEquals(sources[0].schema.windowDimensions, [{
    name: 'attempt',
    label: 'Attempt',
    function: 'row_number',
    partitionBy: ['DNIS'],
    orderBy: 'TIMESTAMP',
    direction: 'asc',
    semantic: 'lifetime',
  }]);
});

Deno.test('export carries a calculated field format, so a percent survives the move', () => {
  const withFormat = {
    ...source,
    recordSchema: {
      ...source.recordSchema,
      calculatedFields: [{
        id: 'cf-2',
        name: 'occupancy',
        label: 'Occupancy',
        type: 'number',
        expression: { type: 'Literal', value: 1 },
        formula: 'SUM([a]) / SUM([b])',
        format: 'percent',
      }],
    },
  } as typeof source;
  const payload = buildExportPayload(dash, [withFormat]);
  const sources = payload['dataSources'] as Array<
    { schema: { calculatedFields?: Array<Record<string, unknown>> } }
  >;
  assertEquals(sources[0].schema.calculatedFields?.[0]?.['format'], 'percent');
});

Deno.test('portable export preserves measure display metadata and rewrites qualified keys', () => {
  const payload = buildExportPayload(dash, [source]);
  const widgets = payload['widgets'] as Array<{ displayConfig?: Record<string, unknown> }>;
  const displayConfig = widgets[0].displayConfig;
  const pivotConfig = displayConfig?.['pivotConfig'] as Record<string, unknown>;

  assertEquals(pivotConfig['measureFormats'], {
    'ds-0.contactedSum': 'percentValue',
    contactedSum: 'percentValue',
  });
  assertEquals(pivotConfig['heatmapTones'], {
    'ds-0.contactedSum': 'positive',
    contactedSum: 'positive',
  });
  assertEquals(pivotConfig['heatmapScale'], { mode: 'fixed', lower: 5, midpoint: 10, upper: 15 });
  assertEquals(pivotConfig['heatmapScales'], {
    'ds-0.contactedSum': { mode: 'fixed', lower: 5, midpoint: 10, upper: 15 },
    contactedSum: { mode: 'peers', lower: null, midpoint: null, upper: null },
  });
  assertEquals(dash.widgets[0].displayConfig?.['pivotConfig'], {
    ...pivotConfig,
    measureFormats: {
      [`ds_${SRC_ID.replace(/-/g, '_')}.contactedSum`]: 'percentValue',
      contactedSum: 'percentValue',
    },
    heatmapTones: {
      [`ds_${SRC_ID.replace(/-/g, '_')}.contactedSum`]: 'positive',
      contactedSum: 'positive',
    },
    heatmapScales: {
      [`ds_${SRC_ID.replace(/-/g, '_')}.contactedSum`]: {
        mode: 'fixed',
        lower: 5,
        midpoint: 10,
        upper: 15,
      },
      contactedSum: { mode: 'peers', lower: null, midpoint: null, upper: null },
    },
  });
});

Deno.test('portable export preserves Insight widgets and the rolling date range without a source', () => {
  const authored = {
    insights: {
      goal: 'Review staffing',
      dateRange: 'last 30 minutes',
      refresh: 'daily',
      schemaVersion: 1,
    },
  };
  const payload = buildExportPayload({
    ...dash,
    defaultDateRange: 'last 30 minutes',
    widgets: [{
      id: 'insight',
      title: 'Staffing',
      chartType: 'agent-insights',
      dataSourceId: null,
      queryConfig: {},
      displayConfig: authored,
    }],
  }, []);
  assertEquals(payload['dataSources'], []);
  assertEquals(payload['widgets'], [{
    exportWidgetId: 'w-0',
    title: 'Staffing',
    chartType: 'agent-insights',
    displayConfig: authored,
  }]);
  assertEquals(
    (payload['dashboard'] as Record<string, unknown>)['defaultDateRange'],
    'last 30 minutes',
  );
});

Deno.test('portable export remaps a joined data source named by its query alias', () => {
  const joinedId = '11111111-2222-3333-4444-555555555555';
  const alias = (id: string) => `ds_${id.replace(/-/g, '_')}`;
  const payload = buildExportPayload({
    ...dash,
    widgets: [{
      id: 'joined',
      title: 'Joined',
      chartType: 'table',
      dataSourceId: SRC_ID,
      queryConfig: {
        dimensions: [`${alias(joinedId)}.name`],
        joins: [{
          type: 'left',
          source: alias(joinedId),
          leftField: `${alias(SRC_ID)}.call_id`,
          rightField: `${alias(joinedId)}.call_id`,
        }],
      },
    }],
  }, [source, { ...source, id: joinedId, name: 'Agents' }]);

  assertEquals(
    (payload['dataSources'] as Record<string, unknown>[]).map((d) => [d['exportId'], d['name']]),
    [['ds-0', 'Five9 Call Log'], ['ds-1', 'Agents']],
  );
  assertEquals((payload['widgets'] as Record<string, unknown>[])[0]?.['queryConfig'], {
    dimensions: ['ds-1.name'],
    joins: [{
      type: 'left',
      source: 'ds-1',
      leftField: 'ds-0.call_id',
      rightField: 'ds-1.call_id',
    }],
  });
});
