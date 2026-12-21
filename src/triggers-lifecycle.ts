/**
 * Trigger lifecycle verbs:
 *   - `enable <ref>`         → POST /:wfId/triggers/:id/resume (schedule) or PATCH /triggers/:id
 *   - `disable <ref>`        → POST /:wfId/triggers/:id/pause   (schedule) or PATCH /triggers/:id
 *   - `rotate-secret <ref>`  → POST /:wfId/triggers/:id/regenerate-secret (secret shown ONCE)
 *   - `duplicate <ref> --to <wf-ref> [--name X]`
 *
 * `<ref>` is a UUID or a name; use `-w <workflow>` to disambiguate
 * collisions. The pause/resume/regenerate-secret/duplicate endpoints are
 * only mounted under `/workflows/:wfId/triggers/:id/...`, so for those we
 * fetch the trigger by ID first to discover its workflowId and then
 * dispatch to the nested verb. Callers never have to know the workflow ref.
 *
 * For non-schedule triggers, `enable`/`disable` fall through to a top-level
 * `PATCH /triggers/:id` with `{ enabled }` — no workflow lookup at all.
 */

import { colors } from '@cliffy/ansi/colors';
import { apiFetch } from './api.ts';
import { type Lookup } from './refs.ts';
import { resolveWorkflowRef } from './workflow-refs.ts';
import { openSession } from './session.ts';
import { fetchTrigger } from './triggers-get.ts';
import { resolveTriggerRef } from './trigger-refs.ts';
import {
  checkInsightActivation,
  insightConfig,
  isAutomaticInsight,
  requireInsightHumanApproval,
  withInsightUserSession,
} from './trigger-insight.ts';

interface TriggerWithSecret extends Record<string, unknown> {
  id: string;
  config?: {
    webhook?: { secret?: string };
  };
}

async function toggleTrigger(
  args: { ref: string; enable: boolean } & {
    workflow?: string;
    by?: Lookup;
    apiUrl?: string;
    orgId?: string;
    yes?: boolean;
  },
  label: string,
): Promise<void> {
  const { client, org } = await openSession(args, `triggers ${label}`);
  const resolved = await resolveTriggerRef(client, args.ref, args.workflow, args.by);
  const existing = await fetchTrigger(client, resolved.id);
  const action = args.enable ? 'resume' : 'pause';

  const automatic = existing.type === 'insight' && isAutomaticInsight(existing['config']);
  if (existing.type === 'insight' && args.enable) {
    if (automatic) {
      const config = insightConfig(existing['config']);
      await requireInsightHumanApproval(
        `Enable automatic Insight response ${
          JSON.stringify(config?.['label'] ?? args.ref)
        } for ${org.name} (${org.id})? Future eligible scheduled evaluations may run the configured workflow. Signed-in user authorization is required.`,
        args.yes,
      );
    }
    checkInsightActivation(existing['config'], automatic);
  }

  if (existing.type === 'schedule') {
    const workflowId = (existing['workflowId'] as string | undefined) ?? resolved.workflowId;
    if (!workflowId) {
      throw new Error(
        `Trigger ${resolved.id} has no workflowId — cannot ${action} schedule.`,
      );
    }
    await apiFetch(
      client,
      `/workflows/${workflowId}/triggers/${resolved.id}/${action}`,
      { method: 'POST' },
    );
  } else {
    const toggle = () =>
      apiFetch(client, `/triggers/${resolved.id}`, {
        method: 'PATCH',
        body: JSON.stringify({ enabled: args.enable }),
      });
    if (automatic && args.enable) await withInsightUserSession(toggle);
    else await toggle();
  }
  console.error(
    `${colors.green('✓')} ${args.enable ? 'enabled' : 'disabled'} trigger ${
      colors.dim(resolved.id)
    }`,
  );
}

export interface TriggersEnableOptions {
  ref: string;
  workflow?: string;
  by?: Lookup;
  apiUrl?: string;
  orgId?: string;
  yes?: boolean;
}

export function runTriggersEnable(opts: TriggersEnableOptions): Promise<void> {
  return toggleTrigger({ ...opts, enable: true }, 'enable');
}

export function runTriggersDisable(opts: TriggersEnableOptions): Promise<void> {
  return toggleTrigger({ ...opts, enable: false }, 'disable');
}

export interface TriggersRotateSecretOptions {
  ref: string;
  workflow?: string;
  by?: Lookup;
  apiUrl?: string;
  orgId?: string;
}

export async function runTriggersRotateSecret(
  opts: TriggersRotateSecretOptions,
): Promise<void> {
  const { client } = await openSession(opts, 'triggers rotate-secret');
  const resolved = await resolveTriggerRef(client, opts.ref, opts.workflow, opts.by);
  const existing = await fetchTrigger(client, resolved.id);
  const workflowId = (existing['workflowId'] as string | null | undefined) ??
    resolved.workflowId;
  // An MCP server is attached to no workflow: its token rotates by id alone.
  const trigger = await apiFetch<TriggerWithSecret>(
    client,
    workflowId
      ? `/workflows/${workflowId}/triggers/${resolved.id}/regenerate-secret`
      : `/triggers/${resolved.id}/regenerate-secret`,
    { method: 'POST' },
  );
  console.error(
    `${colors.green('✓')} rotated secret for trigger ${colors.dim(resolved.id)}`,
  );
  console.error(
    colors.yellow(
      '  ! secret shown once — capture it now (server encrypts after this response)',
    ),
  );
  console.log(JSON.stringify(trigger, null, 2));
}

export interface TriggersDuplicateOptions {
  ref: string;
  workflow?: string;
  /** Target workflow. Required for every trigger but an MCP server. */
  to?: string;
  name?: string;
  by?: Lookup;
  apiUrl?: string;
  orgId?: string;
}

export async function runTriggersDuplicate(
  opts: TriggersDuplicateOptions,
): Promise<void> {
  const { client } = await openSession(opts, 'triggers duplicate');
  const resolved = await resolveTriggerRef(client, opts.ref, opts.workflow, opts.by);
  const existing = await fetchTrigger(client, resolved.id);
  const sourceWorkflowId = (existing['workflowId'] as string | null | undefined) ??
    resolved.workflowId;
  if (!sourceWorkflowId) {
    // An MCP server is attached to no workflow: the copy is a server too.
    if (opts.to) {
      throw new Error('An MCP server is not attached to a workflow. Drop --to.');
    }
    const copy = await apiFetch<Record<string, unknown>>(
      client,
      `/triggers/${resolved.id}/duplicate`,
      {
        method: 'POST',
        body: JSON.stringify(opts.name === undefined ? {} : { name: opts.name }),
      },
    );
    console.error(
      `${colors.green('✓')} duplicated MCP server ${colors.dim(resolved.id)} → ${
        colors.dim(String(copy['id']))
      }`,
    );
    console.log(JSON.stringify(copy, null, 2));
    return;
  }
  if (!opts.to) {
    throw new Error('--to <workflow> is required to duplicate this trigger.');
  }
  const targetWf = await resolveWorkflowRef(client, opts.to);
  const body: Record<string, unknown> = { targetWorkflowId: targetWf.id };
  if (opts.name !== undefined) body['name'] = opts.name;
  const trigger = await apiFetch<Record<string, unknown>>(
    client,
    `/workflows/${sourceWorkflowId}/triggers/${resolved.id}/duplicate`,
    { method: 'POST', body: JSON.stringify(body) },
  );
  console.error(
    `${colors.green('✓')} duplicated trigger ${colors.dim(resolved.id)} → ${
      colors.dim(String(trigger['id']))
    } on ${targetWf.name}`,
  );
  console.log(JSON.stringify(trigger, null, 2));
}
