import { assertEquals, assertRejects, assertThrows } from '@std/assert';
import { ApiError, UserError } from './errors.ts';
import {
  checkInsightActivation,
  fetchInsightInputs,
  fetchWidgetInsightTriggers,
  prepareInsightUpdate,
  validateInsightSource,
  withInsightUserSession,
} from './trigger-insight.ts';

const client = { apiUrl: 'https://fixture.invalid', accessToken: 'fixture', orgId: 'org' };
const dashboardId = 'aaaaaaaa-0000-4000-8000-000000000001';
const widgetId = 'aaaaaaaa-0000-4000-8000-000000000002';
const config = { insight: { dashboardId, widgetId, mode: 'confirm' } };

Deno.test('Insight source validation and discovery use exact target ids without live calls', async () => {
  const originalFetch = globalThis.fetch;
  const urls: string[] = [];
  let chartType = 'agent-insights';
  let organizationId = 'org';
  try {
    globalThis.fetch = (input) => {
      urls.push(String(input));
      const body = String(input).includes('/dashboards/')
        ? { id: dashboardId, organizationId, widgets: [{ id: widgetId, chartType }] }
        : [{ id: 'response' }];
      return Promise.resolve(Response.json(body));
    };
    await validateInsightSource(client, config);
    assertEquals(await fetchWidgetInsightTriggers(client, widgetId), [{ id: 'response' }]);
    assertEquals(urls, [
      `${client.apiUrl}/dashboards/${dashboardId}`,
      `${client.apiUrl}/triggers/insight/widget/${widgetId}`,
    ]);
    const repeat = {
      ...config.insight,
      mode: 'automatic',
      onceUntilResolved: { workflowId: dashboardId },
    };
    await assertRejects(
      () => validateInsightSource(client, { insight: { ...repeat, cooldownMinutes: 30 } }),
      UserError,
      'without cooldown',
    );
    await assertRejects(
      () => validateInsightSource(client, { insight: repeat }),
      UserError,
      'context workflow',
    );
    chartType = 'bar';
    await assertRejects(() => validateInsightSource(client, config), Error, 'not found');
    organizationId = 'another-org';
    await assertRejects(
      () => validateInsightSource(client, config),
      Error,
      'different organization',
    );
    await assertRejects(() => fetchWidgetInsightTriggers(client, 'widget name'), Error, 'UUID');
    organizationId = 'org';
    chartType = 'agent-insights';
    await validateInsightSource(client, {
      insight: { ...config.insight, mode: 'automatic', cooldownMinutes: 60 },
    });
    await assertRejects(
      () => validateInsightSource(client, { insight: { ...config.insight, cooldownMinutes: 60 } }),
      UserError,
      'Cooldown',
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

Deno.test('Automatic Insight activation requires separate human approval', () => {
  checkInsightActivation(config);
  checkInsightActivation({ insight: {} });
  assertThrows(
    () => checkInsightActivation({ insight: { mode: 'automatic' } }),
    Error,
    'explicitly human-approved',
  );
  checkInsightActivation({ insight: { mode: 'automatic' } }, true);
  assertThrows(() => checkInsightActivation(undefined), UserError, 'mode');
});

Deno.test('Insight input discovery resolves a workflow name uniquely', async () => {
  const originalFetch = globalThis.fetch;
  const urls: URL[] = [];
  let ambiguous = false;
  try {
    globalThis.fetch = (input) => {
      const url = new URL(String(input));
      urls.push(url);
      return Promise.resolve(Response.json(
        url.pathname === '/workflows'
          ? {
            data: ambiguous ? [{ id: 'one' }, { id: 'two' }] : [{ id: 'one' }],
          }
          : { fields: [{ path: ['queueId'] }] },
      ));
    };
    assertEquals(await fetchInsightInputs(client, 'Request backup'), {
      fields: [{ path: ['queueId'] }],
    });
    assertEquals(urls[0].searchParams.get('where[name][$eq]'), 'Request backup');
    assertEquals(urls[0].searchParams.get('where[organizationId][$eq]'), client.orgId);
    assertEquals(urls[1].pathname, '/triggers/insight/inputs/one');
    ambiguous = true;
    await assertRejects(() => fetchInsightInputs(client, 'Request backup'), Error, 'ambiguous');
    assertEquals(urls.length, 3);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

Deno.test('Automatic create/edit files cannot activate responses or retain receipts', () => {
  const automatic = {
    insight: {
      ...config.insight,
      mode: 'automatic',
      cooldownMinutes: 60,
      authorization: { actorId: 'actor' },
    },
  };
  const saved = prepareInsightUpdate({ config: automatic, enabled: true }, config, false);
  assertEquals(saved, {
    config: { insight: { ...config.insight, mode: 'automatic', cooldownMinutes: 60 } },
    enabled: false,
  });
  assertEquals(prepareInsightUpdate({ config: automatic }, config, false)['enabled'], false);
  assertThrows(
    () => prepareInsightUpdate({ config: automatic, enabled: true }, config, true),
    UserError,
    'activate separately',
  );
  assertThrows(
    () => prepareInsightUpdate({ enabled: true }, automatic, true),
    UserError,
    'explicitly human-approved',
  );
  assertEquals(prepareInsightUpdate({ enabled: true }, config, true), { enabled: true });
});

Deno.test('User-only automation authorization preserves the API status and explains user session requirements', async () => {
  await assertRejects(
    () =>
      withInsightUserSession(() => Promise.reject(new ApiError(403, '/triggers/1', 'Forbidden'))),
    ApiError,
    'signed-in dashboard and workflow administrator',
  );
  assertEquals(await withInsightUserSession(() => Promise.resolve({ enabled: true })), {
    enabled: true,
  });
});
