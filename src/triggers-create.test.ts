/**
 * Where `triggers create` posts. An MCP server is attached to no workflow;
 * every other trigger starts one.
 */

import { assertEquals, assertThrows } from '@std/assert';
import { triggerCreatePath } from './triggers-create.ts';

Deno.test('an MCP server is created at /triggers, with no workflow', () => {
  assertEquals(triggerCreatePath('mcp', undefined), '/triggers');
});

Deno.test('an MCP server given a workflow is refused before any request', () => {
  assertThrows(
    () => triggerCreatePath('mcp', 'wf-1'),
    Error,
    'Drop --workflow',
  );
});

Deno.test('every other trigger is created under its workflow', () => {
  assertEquals(triggerCreatePath('webhook', 'wf-1'), '/workflows/wf-1/triggers');
  assertEquals(triggerCreatePath('schedule', 'wf-1'), '/workflows/wf-1/triggers');
});

Deno.test('every other trigger without a workflow is refused', () => {
  assertThrows(
    () => triggerCreatePath('webhook', undefined),
    Error,
    'Pass --workflow',
  );
});
