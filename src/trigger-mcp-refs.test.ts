/**
 * Tests for the MCP-server tool reference rewrite (pure, no network): ids to
 * names on pull, names back to ids on push, and the token never surviving
 * either direction.
 */

import { assertEquals } from '@std/assert';
import {
  collectMcpToolIds,
  collectMcpToolNames,
  mcpToolsToIds,
  mcpToolsToNames,
  type RefResolution,
  workflowRefKey,
} from './trigger-mcp-refs.ts';

const WF_OWN = 'aaaaaaaa-0000-0000-0000-000000000001';
const WF_PACKAGED = 'aaaaaaaa-0000-0000-0000-000000000002';
const WF_GONE = 'aaaaaaaa-0000-0000-0000-000000000003';
const INSTALL = 'bbbbbbbb-0000-0000-0000-000000000001';
const INSTALL_GONE = 'bbbbbbbb-0000-0000-0000-000000000002';

function serverConfig(): Record<string, unknown> {
  return {
    mcp: {
      authType: 'token',
      secret: 'mcp_supersecretplaintext',
      instructions: 'Use these for order lookups.',
      tools: [
        {
          kind: 'inline',
          templateId: WF_OWN,
          requiresApproval: true,
          fixedInputs: { connectionName: 'orders-db' },
        },
        // No `kind`: inline is the schema default.
        { templateId: WF_PACKAGED },
        { kind: 'pack', packageInstallId: INSTALL, filters: { only: ['get_*'] } },
      ],
    },
  };
}

const nameMaps = {
  workflowById: new Map([
    [WF_OWN, { name: 'Look up order' }],
    [WF_PACKAGED, { name: 'get-agent-state', packageSlug: '@quickflo/five9' }],
  ]),
  packageSlugByInstallId: new Map([[INSTALL, '@quickflo/five9']]),
};

Deno.test('collects the ids a server points at, by kind', () => {
  assertEquals(collectMcpToolIds(serverConfig()), {
    workflowIds: [WF_OWN, WF_PACKAGED],
    installIds: [INSTALL],
  });
  assertEquals(collectMcpToolIds({ webhook: { method: 'POST' } }), {
    workflowIds: [],
    installIds: [],
  });
});

Deno.test('pull writes names in place of ids, keeps order and settings, drops the token', () => {
  const { config, warnings } = mcpToolsToNames(serverConfig(), nameMaps);
  assertEquals(warnings, []);
  assertEquals(config, {
    mcp: {
      authType: 'token',
      instructions: 'Use these for order lookups.',
      tools: [
        {
          kind: 'inline',
          workflowName: 'Look up order',
          requiresApproval: true,
          fixedInputs: { connectionName: 'orders-db' },
        },
        { workflowName: 'get-agent-state', packageSlug: '@quickflo/five9' },
        { kind: 'pack', packageSlug: '@quickflo/five9', filters: { only: ['get_*'] } },
      ],
    },
  });
  assertEquals(JSON.stringify(config).includes('supersecret'), false);
});

Deno.test('pull leaves out a tool whose workflow or install is gone, and says so', () => {
  const source = {
    mcp: {
      tools: [
        { kind: 'inline', templateId: WF_GONE },
        { kind: 'inline', templateId: WF_OWN },
        { kind: 'pack', packageInstallId: INSTALL_GONE },
      ],
    },
  };
  const { config, warnings } = mcpToolsToNames(source, nameMaps);
  assertEquals(config, {
    mcp: { tools: [{ kind: 'inline', workflowName: 'Look up order' }] },
  });
  assertEquals(warnings.length, 2);
  assertEquals(warnings[0].startsWith(`tool 1: workflow ${WF_GONE} was not found`), true);
  assertEquals(
    warnings[1].startsWith(`tool 3: package install ${INSTALL_GONE} was not found`),
    true,
  );
});

Deno.test('pull does not touch the config of another trigger type', () => {
  const webhook = { webhook: { method: 'POST' } };
  assertEquals(mcpToolsToNames(webhook, nameMaps), { config: webhook, warnings: [] });
  assertEquals(mcpToolsToNames(undefined, nameMaps), { config: undefined, warnings: [] });
});

Deno.test('collects the names a server file points at, skipping entries that carry an id', () => {
  const { config } = mcpToolsToNames(serverConfig(), nameMaps);
  assertEquals(collectMcpToolNames(config), {
    workflows: [
      { name: 'Look up order' },
      { name: 'get-agent-state', packageSlug: '@quickflo/five9' },
    ],
    packageSlugs: ['@quickflo/five9'],
  });
  assertEquals(collectMcpToolNames(serverConfig()), { workflows: [], packageSlugs: [] });
});

Deno.test('push resolves names back to the same ids: a full round trip', () => {
  const { config: file } = mcpToolsToNames(serverConfig(), nameMaps);
  const { config, problems } = mcpToolsToIds(file, {
    workflowByKey: new Map<string, RefResolution>([
      [workflowRefKey({ name: 'Look up order' }), { id: WF_OWN }],
      [
        workflowRefKey({ name: 'get-agent-state', packageSlug: '@quickflo/five9' }),
        { id: WF_PACKAGED },
      ],
    ]),
    installBySlug: new Map<string, RefResolution>([['@quickflo/five9', { id: INSTALL }]]),
  });
  assertEquals(problems, []);
  const expected = serverConfig();
  delete (expected['mcp'] as Record<string, unknown>)['secret'];
  assertEquals(config, expected);
});

Deno.test('a package workflow and an own workflow with the same name stay distinct', () => {
  const file = {
    mcp: {
      tools: [
        { kind: 'inline', workflowName: 'lookup' },
        { kind: 'inline', workflowName: 'lookup', packageSlug: '@acme/crm' },
      ],
    },
  };
  const { config, problems } = mcpToolsToIds(file, {
    workflowByKey: new Map<string, RefResolution>([
      [workflowRefKey({ name: 'lookup' }), { id: 'own-id' }],
      [workflowRefKey({ name: 'lookup', packageSlug: '@acme/crm' }), { id: 'packaged-id' }],
    ]),
    installBySlug: new Map(),
  });
  assertEquals(problems, []);
  assertEquals(config, {
    mcp: {
      tools: [
        { kind: 'inline', templateId: 'own-id' },
        { kind: 'inline', templateId: 'packaged-id' },
      ],
    },
  });
});

Deno.test('push reports every name that does not resolve, with the reason', () => {
  const file = {
    mcp: {
      tools: [
        { kind: 'inline', workflowName: 'Missing' },
        { kind: 'pack', packageSlug: '@acme/twice' },
        { kind: 'pack' },
        { kind: 'inline' },
        { kind: 'pack', packageSlug: '@acme/never-looked-up' },
      ],
    },
  };
  const { problems } = mcpToolsToIds(file, {
    workflowByKey: new Map<string, RefResolution>([
      [workflowRefKey({ name: 'Missing' }), { error: 'no workflow named "Missing"' }],
    ]),
    installBySlug: new Map<string, RefResolution>([
      ['@acme/twice', { error: 'package "@acme/twice" is installed 2 times' }],
    ]),
  });
  assertEquals(problems, [
    'tool 1: no workflow named "Missing"',
    'tool 2: package "@acme/twice" is installed 2 times',
    "tool 3: a tool pack needs 'packageSlug'",
    "tool 4: a workflow tool needs 'workflowName'",
    'tool 5: package "@acme/never-looked-up" was not looked up',
  ]);
});

Deno.test('push sends a hand-written id as written and never sends a token', () => {
  const file = {
    mcp: {
      secret: 'pasted-by-hand',
      tools: [
        { kind: 'inline', templateId: WF_OWN },
        { kind: 'pack', packageInstallId: INSTALL },
      ],
    },
  };
  const { config, problems } = mcpToolsToIds(file, {
    workflowByKey: new Map(),
    installBySlug: new Map(),
  });
  assertEquals(problems, []);
  assertEquals(config, {
    mcp: {
      tools: [
        { kind: 'inline', templateId: WF_OWN },
        { kind: 'pack', packageInstallId: INSTALL },
      ],
    },
  });
});
