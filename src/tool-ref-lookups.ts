/**
 * The lookups behind name-based tool references: a workflow or package
 * install, by name in the target org or by id in the source org.
 *
 * The rewriting itself is pure (trigger-mcp-refs.ts, trigger-insight-refs.ts,
 * insight-tool-refs.ts). The runners that need it (`triggers pull` / `push`
 * for MCP servers and Insight actions, `dashboards export` / `import` for an
 * Agent Insights widget's tools) fetch the maps here and hand them in.
 */

import { type ApiClient, apiFetch } from './api.ts';
import { listOrgInstalls, type OrgInstall, pickInstallForSlug } from './package-installs.ts';
import {
  type McpIdMaps,
  type McpNameMaps,
  nameToolWorkflows,
  type RefResolution,
  type WorkflowNameRef,
  workflowRefKey,
} from './trigger-mcp-refs.ts';
import { UUID_RE } from './refs.ts';
import { resolveWorkflowsById } from './workflow-refs.ts';

export interface ExistingWorkflow {
  id: string;
  name: string;
  packageInstallId?: string | null;
}

/** Lookups one run shares across its files. */
export interface ToolLookupContext {
  /** The org's package installs, listed once and only if something needs them. */
  installs?: Promise<OrgInstall[]>;
}

/**
 * Resolve a workflow name → org-owned workflow. Scoped to packageInstallId IS
 * NULL so a name maps to the user's own workflow, never a package's shadow
 * copy (packages can carry duplicate workflow names). Fails loudly on both
 * "not found" and ">1 match" (ambiguous: we refuse to guess which org-owned
 * workflow is meant).
 */
export async function resolveWorkflowByName(
  client: ApiClient,
  name: string,
): Promise<ExistingWorkflow> {
  const params = new URLSearchParams();
  params.set('where[name][$eq]', name);
  params.set('where[organizationId][$eq]', client.orgId);
  params.set('where[packageInstallId]', 'null');
  params.set('options[limit]', '2'); // 2 so we can detect ambiguity
  const res = await apiFetch<{ data: ExistingWorkflow[]; total: number }>(
    client,
    `/workflows?${params.toString()}`,
  );
  const matches = res.data ?? [];
  if (matches.length === 0) {
    throw new Error(
      `no org-owned workflow named "${name}": push the workflow first`,
    );
  }
  if (matches.length > 1) {
    throw new Error(
      `workflow name "${name}" is ambiguous: ${matches.length}+ org-owned workflows share it (ids: ${
        matches.map((m) => m.id).join(', ')
      }); rename one first`,
    );
  }
  return matches[0];
}

/** A workflow from an installed package, by name within that install. */
async function resolvePackagedWorkflow(
  client: ApiClient,
  name: string,
  packageSlug: string,
  installId: string,
): Promise<RefResolution> {
  const params = new URLSearchParams();
  params.set('where[name][$eq]', name);
  params.set('where[organizationId][$eq]', client.orgId);
  params.set('where[packageInstallId][$eq]', installId);
  params.set('options[limit]', '2');
  const res = await apiFetch<{ data: ExistingWorkflow[] }>(
    client,
    `/workflows?${params.toString()}`,
  );
  const matches = res.data ?? [];
  if (matches.length === 1) return { id: matches[0].id };
  return {
    error: matches.length === 0
      ? `package "${packageSlug}" has no workflow named "${name}" in this organization`
      : `package "${packageSlug}" has more than one workflow named "${name}"`,
  };
}

/**
 * Target side: what each workflow name and package slug resolves to in this
 * org, an id or the reason there is not exactly one.
 */
export async function fetchToolIdMaps(
  client: ApiClient,
  names: { workflows: WorkflowNameRef[]; packageSlugs: string[] },
  ctx: ToolLookupContext,
): Promise<McpIdMaps> {
  const slugs = new Set([
    ...names.packageSlugs,
    ...names.workflows.flatMap((ref) => (ref.packageSlug ? [ref.packageSlug] : [])),
  ]);
  const installBySlug = new Map<string, RefResolution>();
  if (slugs.size > 0) {
    ctx.installs ??= listOrgInstalls(client);
    const installs = await ctx.installs;
    for (const slug of slugs) installBySlug.set(slug, pickInstallForSlug(installs, slug));
  }

  const workflowByKey = new Map<string, RefResolution>();
  await Promise.all(
    [...new Map(names.workflows.map((ref) => [workflowRefKey(ref), ref]))].map(
      async ([key, ref]) => {
        if (!ref.packageSlug) {
          try {
            workflowByKey.set(key, { id: (await resolveWorkflowByName(client, ref.name)).id });
          } catch (e) {
            workflowByKey.set(key, { error: (e as Error).message });
          }
          return;
        }
        const install = installBySlug.get(ref.packageSlug);
        if (!install || 'error' in install) {
          workflowByKey.set(key, install ?? { error: `package "${ref.packageSlug}" not found` });
          return;
        }
        workflowByKey.set(
          key,
          await resolvePackagedWorkflow(client, ref.name, ref.packageSlug, install.id),
        );
      },
    ),
  );
  return { workflowByKey, installBySlug };
}

/**
 * Target side: which of these workflow and package install ids this org has.
 * An id that is not a UUID is not asked about: no org has it.
 */
export async function fetchKnownToolIds(
  client: ApiClient,
  ids: { workflowIds: Iterable<string>; installIds: Iterable<string> },
  ctx: ToolLookupContext,
): Promise<{ workflowIds: Set<string>; installIds: Set<string> }> {
  const workflowIds = [...new Set(ids.workflowIds)].filter((id) => UUID_RE.test(id));
  const installIds = new Set(ids.installIds);
  if (installIds.size > 0) ctx.installs ??= listOrgInstalls(client);
  const [workflows, installs] = await Promise.all([
    resolveWorkflowsById(client, workflowIds),
    ctx.installs ?? Promise.resolve([]),
  ]);
  return {
    workflowIds: new Set(workflows.keys()),
    installIds: new Set(installs.map((install) => install.id).filter((id) => installIds.has(id))),
  };
}

/**
 * Source side: the name of each workflow and the slug of each package install
 * in this org. An id that is not found is absent from the maps.
 */
export async function fetchToolNameMaps(
  client: ApiClient,
  ids: { workflowIds: Iterable<string>; installIds: Iterable<string> },
): Promise<McpNameMaps> {
  const workflowIds = [...new Set(ids.workflowIds)];
  const installIds = [...new Set(ids.installIds)];
  if (workflowIds.length === 0 && installIds.length === 0) {
    return { workflowById: new Map(), packageSlugByInstallId: new Map() };
  }
  // The installs also name the package a tool workflow was installed from.
  const [workflows, installs] = await Promise.all([
    resolveWorkflowsById(client, workflowIds),
    listOrgInstalls(client),
  ]);
  const packageSlugByInstallId = new Map(installs.map((install) => [install.id, install.slug]));
  return {
    workflowById: nameToolWorkflows(workflows, packageSlugByInstallId),
    packageSlugByInstallId,
  };
}
