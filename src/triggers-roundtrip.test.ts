/**
 * Roundtrip tests for the trigger pull → push serialization. These exercise
 * the pure helpers (no network): the pull-side `buildFileShape` and the
 * push-side `buildPayload`, asserting that server-managed fields are stripped,
 * the workflow link is name-based, and secrets / runtime state never leak.
 */

import { assertEquals } from '@std/assert';
import { buildFileShape, type RemoteTrigger } from './triggers-pull.ts';
import { buildPayload, type TriggerFile } from './triggers-push.ts';
import { insightRefsToIds } from './trigger-insight-refs.ts';

function webhookTrigger(): RemoteTrigger {
  return {
    id: 'b1c2d3e4-0000-0000-0000-000000000001',
    workflowId: 'aaaaaaaa-0000-0000-0000-000000000001',
    organizationId: 'org-1',
    packageInstallId: null,
    orgSuid: 'acme',
    type: 'webhook',
    name: 'order-received',
    enabled: true,
    createdAt: '2026-01-01T00:00:00Z',
    updatedAt: '2026-01-02T00:00:00Z',
    lastTriggeredAt: '2026-01-03T00:00:00Z',
    lastTriggerExecutionId: 'exec-9',
    triggerCount: 42,
    // Computed-in-DTO fields the API echoes back:
    webhookUrl: 'https://w.example.com/w/@acme/order-received',
    config: {
      webhook: {
        method: 'POST',
        authType: 'token',
        timeout: 30000,
        exposeErrors: true,
        // Server-owned, must not land on disk:
        path: 'w_abc123def456',
        secret: 'whs_supersecretplaintext',
      },
    },
  };
}

Deno.test('pull: webhook file shape is name-keyed and secret-free', () => {
  const { shape: file } = buildFileShape(webhookTrigger(), 'Order Handler');

  // Association is by workflow NAME, not the server UUID.
  assertEquals(file['workflow'], 'Order Handler');
  assertEquals('workflowId' in file, false);

  // id is preserved for same-org rename-stable matching.
  assertEquals(file['id'], 'b1c2d3e4-0000-0000-0000-000000000001');

  // User-authored fields survive.
  assertEquals(file['type'], 'webhook');
  assertEquals(file['name'], 'order-received');
  assertEquals(file['enabled'], true);

  // Server-managed top-level fields are gone.
  for (
    const k of [
      'organizationId',
      'packageInstallId',
      'orgSuid',
      'createdAt',
      'updatedAt',
      'lastTriggeredAt',
      'lastTriggerExecutionId',
      'triggerCount',
      'webhookUrl',
    ]
  ) {
    assertEquals(k in file, false, `expected ${k} to be stripped`);
  }

  // Secret + auto-generated path never touch disk; the rest of webhook config does.
  const webhook = (file['config'] as Record<string, Record<string, unknown>>)['webhook'];
  assertEquals('secret' in webhook, false);
  assertEquals('path' in webhook, false);
  assertEquals(webhook['method'], 'POST');
  assertEquals(webhook['authType'], 'token');
  assertEquals(webhook['timeout'], 30000);
});

Deno.test('pull: does not mutate the source trigger', () => {
  const src = webhookTrigger();
  buildFileShape(src, 'Order Handler');
  // The original (and its nested config) is untouched — structuredClone guard.
  assertEquals(
    (src.config as Record<string, Record<string, unknown>>)['webhook']['secret'],
    'whs_supersecretplaintext',
  );
});

Deno.test('pull: schedule trigger drops QStash runtime state', () => {
  const trigger: RemoteTrigger = {
    id: 'sched-1',
    workflowId: 'wf-1',
    type: 'schedule',
    name: 'nightly-sync',
    config: {
      schedule: {
        cron: '0 9 * * *',
        timezone: 'America/New_York',
        initialData: { reportType: 'daily' },
        qstashScheduleId: 'scd_xyz',
        nextRun: '2026-06-01T09:00:00Z',
      },
    },
  };
  const { shape: file } = buildFileShape(trigger, 'Nightly Report');
  const schedule = (file['config'] as Record<string, Record<string, unknown>>)['schedule'];
  assertEquals(schedule['cron'], '0 9 * * *');
  assertEquals(schedule['timezone'], 'America/New_York');
  assertEquals(schedule['initialData'], { reportType: 'daily' });
  assertEquals('qstashScheduleId' in schedule, false);
  assertEquals('nextRun' in schedule, false);
});

Deno.test('push: payload omits id/workflow and re-strips secret', () => {
  // Simulate a file that still carries a secret (e.g. hand-edited) — push must
  // never forward it, so create autogenerates and update leaves it untouched.
  const file: TriggerFile = {
    id: 'trig-1',
    workflow: 'Order Handler',
    type: 'webhook',
    name: 'order-received',
    enabled: false,
    config: {
      webhook: {
        method: 'POST',
        authType: 'token',
        path: 'leftover-path',
        secret: 'should-not-be-sent',
      },
    },
  };
  const payload = buildPayload(file);

  // Association keys are resolved via the request path, not the body.
  assertEquals('id' in payload, false);
  assertEquals('workflow' in payload, false);
  assertEquals('workflowId' in payload, false);

  // Type + user fields are sent.
  assertEquals(payload['type'], 'webhook');
  assertEquals(payload['name'], 'order-received');
  assertEquals(payload['enabled'], false);

  const webhook = (payload['config'] as Record<string, Record<string, unknown>>)['webhook'];
  assertEquals('secret' in webhook, false);
  assertEquals('path' in webhook, false);
  assertEquals(webhook['method'], 'POST');
});

Deno.test('roundtrip: pull output feeds straight into push payload', () => {
  const { shape } = buildFileShape(webhookTrigger(), 'Order Handler');
  const payload = buildPayload(shape as unknown as TriggerFile);

  // The workflow name carried through the file is dropped from the wire body
  // (it's resolved to an id in the request path instead).
  assertEquals('workflow' in payload, false);
  assertEquals(payload['type'], 'webhook');
  assertEquals(payload['name'], 'order-received');
  assertEquals(payload['enabled'], true);
  const webhook = (payload['config'] as Record<string, Record<string, unknown>>)['webhook'];
  assertEquals('secret' in webhook, false);
  assertEquals(webhook['authType'], 'token');
});

function mcpServer(): RemoteTrigger {
  return {
    id: 'b1c2d3e4-0000-0000-0000-000000000009',
    // An MCP server is attached to no workflow.
    workflowId: null,
    organizationId: 'org-1',
    packageInstallId: null,
    orgSuid: 'acme',
    type: 'mcp',
    name: 'ops-tools',
    enabled: true,
    triggerCount: 7,
    config: {
      mcp: {
        authType: 'token',
        secret: 'mcp_supersecretplaintext',
        tools: [
          { kind: 'inline', templateId: 'wf-own', requiresApproval: true },
          { kind: 'pack', packageInstallId: 'install-1' },
        ],
      },
    },
  };
}

const mcpMaps = {
  workflowIdToName: new Map<string, string>(),
  connectionIdToName: new Map<string, string>(),
  mcp: {
    workflowById: new Map([['wf-own', { name: 'Look up order' }]]),
    packageSlugByInstallId: new Map([['install-1', '@quickflo/five9']]),
  },
};

Deno.test('pull: an MCP server file has no workflow, names its tools, and holds no token', () => {
  const { shape: file, warnings } = buildFileShape(mcpServer(), undefined, mcpMaps);
  assertEquals(warnings, []);
  assertEquals(file, {
    id: 'b1c2d3e4-0000-0000-0000-000000000009',
    type: 'mcp',
    name: 'ops-tools',
    enabled: true,
    config: {
      mcp: {
        authType: 'token',
        tools: [
          { kind: 'inline', workflowName: 'Look up order', requiresApproval: true },
          { kind: 'pack', packageSlug: '@quickflo/five9' },
        ],
      },
    },
  });
});

Deno.test('push: an MCP server payload carries no workflow, id or token', () => {
  const file: TriggerFile = {
    id: 'b1c2d3e4-0000-0000-0000-000000000009',
    type: 'mcp',
    name: 'ops-tools',
    enabled: false,
    config: { mcp: { authType: 'token', secret: 'pasted-by-hand', tools: [] } },
  };
  assertEquals(buildPayload(file), {
    type: 'mcp',
    name: 'ops-tools',
    enabled: false,
    config: { mcp: { authType: 'token', tools: [] } },
  });
});

Deno.test('Insight pull and push preserve authored policies but never grant activation', () => {
  const insight = {
    dashboardId: 'aaaaaaaa-0000-4000-8000-000000000001',
    widgetId: 'aaaaaaaa-0000-4000-8000-000000000002',
    label: 'Request backup',
    detectionKey: 'staffing_gap',
    criteria: 'Queue has a staffing shortfall',
    subjectType: 'queue',
    mode: 'confirm',
    inputs: [{ path: ['queueId'], source: 'user', choices: ['sales'] }],
    authorization: {
      actorId: 'user',
      authorizedAt: '2026-12-01T00:00:00.000Z',
      fingerprint: 'receipt',
    },
  };
  const trigger: RemoteTrigger = {
    id: 'trigger',
    name: 'request-backup',
    type: 'insight',
    enabled: true,
    config: { insight },
  };
  const { shape } = buildFileShape(trigger, 'Request Backup');
  const { authorization: _receipt, ...authored } = insight;
  assertEquals(shape['config'], { insight: authored });
  assertEquals(shape['enabled'], false);
  assertEquals(shape['workflow'], 'Request Backup');
  assertEquals(trigger.config, { insight });
  const payload = buildPayload({
    ...shape,
    type: 'insight',
    name: 'request-backup',
    enabled: true,
    config: { insight },
  });
  assertEquals(payload['enabled'], false);
  assertEquals(payload['config'], { insight: authored });
  assertEquals('workflow' in payload, false);
});

Deno.test('Insight pull names the widget and push sends the target ids, still off and unapproved', () => {
  const sourceDashboard = 'aaaaaaaa-0000-4000-8000-000000000001';
  const sourceWidget = 'aaaaaaaa-0000-4000-8000-000000000002';
  const sourcePrerun = 'aaaaaaaa-0000-4000-8000-000000000003';
  const authored = {
    label: 'Request backup',
    detectionKey: 'staffing_gap',
    criteria: 'Queue has a staffing shortfall',
    subjectType: 'queue',
    mode: 'automatic',
    inputs: [{ path: ['queueId'], source: 'suggested', choices: ['sales'] }],
  };
  const trigger: RemoteTrigger = {
    id: 'trigger',
    name: 'request-backup',
    type: 'insight',
    enabled: true,
    config: {
      insight: {
        dashboardId: sourceDashboard,
        widgetId: sourceWidget,
        ...authored,
        onceUntilResolved: { workflowId: sourcePrerun },
        authorization: { actorId: 'user', authorizedAt: '2026-12-01T00:00:00.000Z' },
      },
    },
  };
  const { shape, warnings } = buildFileShape(trigger, 'Request Backup', {
    workflowIdToName: new Map(),
    connectionIdToName: new Map(),
    insight: {
      dashboardById: new Map([[sourceDashboard, {
        name: 'Contact center',
        sameName: 1,
        insightWidgets: new Map([[sourceWidget, 'Queue watch']]),
      }]]),
      workflowById: new Map([[sourcePrerun, { name: 'Queue snapshot' }]]),
    },
  });
  assertEquals(warnings, []);
  assertEquals(shape['enabled'], false);
  // No id of the source organization is left in the file.
  assertEquals(shape['config'], {
    insight: {
      dashboardName: 'Contact center',
      widgetTitle: 'Queue watch',
      ...authored,
      onceUntilResolved: { workflowName: 'Queue snapshot' },
    },
  });

  // Push resolves the names in the target organization, then builds the body.
  const targetDashboard = 'cccccccc-0000-4000-8000-000000000001';
  const targetWidget = 'cccccccc-0000-4000-8000-000000000002';
  const targetPrerun = 'cccccccc-0000-4000-8000-000000000003';
  const resolved = insightRefsToIds(shape['config'] as Record<string, unknown>, {
    source: { dashboardId: targetDashboard, widgetId: targetWidget },
    workflow: { id: targetPrerun },
  });
  assertEquals(resolved.problems, []);
  const payload = buildPayload({
    ...shape,
    type: 'insight',
    name: 'request-backup',
    enabled: true,
    config: resolved.config,
  } as TriggerFile);
  assertEquals(payload['enabled'], false);
  assertEquals(payload['config'], {
    insight: {
      dashboardId: targetDashboard,
      widgetId: targetWidget,
      ...authored,
      onceUntilResolved: { workflowId: targetPrerun },
    },
  });
});
