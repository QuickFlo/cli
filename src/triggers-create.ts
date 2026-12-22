/**
 * `quickflo triggers create` — create a trigger.
 *
 * A trigger that starts a workflow needs a parent workflow ref (the backend
 * mounts it at `POST /workflows/:wfId/triggers`), so `--workflow` is required
 * for those. An MCP server starts no workflow: its tools are the workflows it
 * runs, so it is created at `POST /triggers` and takes no `--workflow`.
 *
 * Mode A — minimal (no `--from-file`):
 *   `triggers create -w <wf> --type webhook [--name X]`
 *   builds a default `{ type: 'webhook', config: { webhook: { method: POST, authType: token, ... } } }`
 *   payload server-side (same defaults as `workflows push -w`).
 *   `triggers create --type mcp --name X`
 *   builds a server with access-token auth and no tools.
 *
 * Mode B — file (`--from-file <json>`):
 *   reads the JSON body verbatim and POSTs it. `--type` and `--name` override
 *   matching fields in the file when provided.
 */

import { colors } from '@cliffy/ansi/colors';
import { apiFetch } from './api.ts';
import { type Lookup } from './refs.ts';
import { resolveWorkflowRef } from './workflow-refs.ts';
import { openSession } from './session.ts';
import {
  resolveInsightRefs,
  stripInsightAuthorization,
  validateInsightSource,
} from './trigger-insight.ts';

type TriggerType = 'webhook' | 'schedule' | 'event' | 'form' | 'mcp' | 'insight';

const DEFAULT_WEBHOOK_CONFIG = {
  webhook: {
    method: 'POST',
    authType: 'token',
    timeout: 120000,
    exposeErrors: true,
  },
};

function buildMinimalPayload(
  type: TriggerType,
  name: string | undefined,
): Record<string, unknown> {
  if (type === 'mcp') {
    // The name is the last segment of the server's URL.
    if (!name) {
      throw new Error('--type mcp requires --name (it is part of the server URL)');
    }
    return {
      type: 'mcp',
      name,
      config: { mcp: { authType: 'access-token', tools: [] } },
    };
  }
  if (type !== 'webhook') {
    throw new Error(
      `--type ${type} requires --from-file (only webhook and mcp have a minimal default)`,
    );
  }
  const body: Record<string, unknown> = {
    type: 'webhook',
    config: DEFAULT_WEBHOOK_CONFIG,
  };
  if (name) body['name'] = name;
  return body;
}

/**
 * Where a trigger is created. An MCP server is attached to no workflow; every
 * other type starts one. The server enforces the same rule: this fails early
 * with the flag to fix.
 */
export function triggerCreatePath(
  type: unknown,
  workflowId: string | undefined,
): string {
  if (type === 'mcp') {
    if (workflowId) {
      throw new Error(
        'An MCP server is not attached to a workflow. Drop --workflow.',
      );
    }
    return '/triggers';
  }
  if (!workflowId) {
    throw new Error(`A ${String(type)} trigger starts a workflow. Pass --workflow.`);
  }
  return `/workflows/${workflowId}/triggers`;
}

export interface TriggersCreateOptions {
  /** Required for every type but `mcp`, which takes none. */
  workflow?: string;
  type?: TriggerType;
  name?: string;
  fromFile?: string;
  /**
   * Shared secret for token-auth webhooks. Sets `config.webhook.secret`
   * (overriding any value from --from-file). Omit to let the backend
   * auto-generate one. Reuse the same value across triggers to share a token.
   */
  secret?: string;
  by?: Lookup;
  apiUrl?: string;
  orgId?: string;
}

/**
 * Force `config.webhook.secret = secret` on the payload, creating the nested
 * `config.webhook` objects as needed. Used for the `--secret` override so it
 * works for both the minimal and --from-file paths.
 */
function applyWebhookSecret(
  body: Record<string, unknown>,
  secret: string,
): void {
  const config =
    (body['config'] && typeof body['config'] === 'object'
      ? body['config']
      : (body['config'] = {})) as Record<string, unknown>;
  const webhook =
    (config['webhook'] && typeof config['webhook'] === 'object'
      ? config['webhook']
      : (config['webhook'] = {})) as Record<string, unknown>;
  webhook['secret'] = secret;
}

export async function runTriggersCreate(
  opts: TriggersCreateOptions,
): Promise<void> {
  const { client } = await openSession(opts, 'triggers create');

  let body: Record<string, unknown>;
  if (opts.fromFile) {
    const raw = await Deno.readTextFile(opts.fromFile);
    body = JSON.parse(raw) as Record<string, unknown>;
    if (opts.type) body['type'] = opts.type;
    if (opts.name !== undefined) body['name'] = opts.name;
  } else {
    if (!opts.type) {
      throw new Error('--type is required when --from-file is not provided');
    }
    body = buildMinimalPayload(opts.type, opts.name);
  }

  if (body['type'] === 'insight') {
    if (opts.secret !== undefined) throw new Error('--secret applies only to webhook triggers.');
    body['config'] = await resolveInsightRefs(client, body['config']);
    await validateInsightSource(client, body['config']);
    body['config'] = stripInsightAuthorization(body['config'] as Record<string, unknown>);
    body['enabled'] = false;
  }

  // --secret sets the shared webhook token, overriding any --from-file value.
  if (opts.secret !== undefined) {
    applyWebhookSecret(body, opts.secret);
  }

  // Check the pairing before resolving the workflow, so a missing or extra
  // --workflow is reported as that.
  triggerCreatePath(body['type'], opts.workflow);
  const wf = opts.workflow
    ? await resolveWorkflowRef(client, opts.workflow, opts.by, body['type'] === 'insight')
    : undefined;

  const trigger = await apiFetch<Record<string, unknown>>(
    client,
    triggerCreatePath(body['type'], wf?.id),
    { method: 'POST', body: JSON.stringify(body) },
  );
  console.error(
    `${colors.green('✓')} created ${body['type']} trigger ${colors.dim(String(trigger['id']))}`,
  );
  // Stdout = payload (URLs + secrets) so the user can pipe to a file.
  console.log(JSON.stringify(trigger, null, 2));
}
