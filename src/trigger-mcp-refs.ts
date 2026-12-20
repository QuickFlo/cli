/**
 * MCP-server tool reference rewriting.
 *
 * An MCP server (`type: "mcp"`) is attached to no workflow. What it runs is
 * its tool list, `config.mcp.tools`, and each entry points at another resource
 * by id:
 *   - `{ kind: "inline", templateId }`     — one workflow offered as a tool
 *   - `{ kind: "pack", packageInstallId }` — every tool an installed package exports
 *
 * Those ids are org-specific, so pull rewrites each one to a name and push
 * resolves it back to an id in the target org:
 *   - inline: `templateId` → `workflowName`, plus `packageSlug` when the
 *     workflow comes from an installed package (a package's workflow can share
 *     a name with one of the org's own, so the slug is a separate field, not a
 *     prefix on the name)
 *   - pack: `packageInstallId` → `packageSlug` (no version: the file does not
 *     pin the target org to the source org's version)
 *
 * Everything else on an entry passes through untouched: order (it is the
 * order tools are offered in), filters, approval settings and tool inputs.
 *
 * Pull is lenient and push is strict:
 *   - on pull, an entry whose workflow or install cannot be found is left out
 *     with a warning. A deleted one is already left off the live server.
 *   - on push, a name that does not resolve fails the file. Leaving a tool out
 *     quietly would change what a client can call.
 *
 * The server token (`config.mcp.secret`) never lands on disk and is never
 * sent: the server generates it on create and keeps it on update.
 *
 * Every function here is pure (no network): the runners do the lookups and
 * hand in plain maps, so the rewrite logic is unit-tested in isolation (see
 * trigger-mcp-refs.test.ts).
 */

type Obj = Record<string, unknown>;

function asObj(v: unknown): Obj | undefined {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Obj) : undefined;
}

function mcpOf(config: Obj | undefined): Obj | undefined {
  return asObj(config?.['mcp']);
}

function toolsOf(config: Obj | undefined): Obj[] {
  const tools = mcpOf(config)?.['tools'];
  if (!Array.isArray(tools)) return [];
  return tools.map((entry) => asObj(entry)).filter((entry): entry is Obj => !!entry);
}

function str(v: unknown): string | undefined {
  return typeof v === 'string' && v.length > 0 ? v : undefined;
}

/** An entry with no `kind` is an inline one: that is the schema default. */
function isPack(entry: Obj): boolean {
  return entry['kind'] === 'pack';
}

/** A workflow named in a server file: the org's own, or one from a package. */
export interface WorkflowNameRef {
  name: string;
  packageSlug?: string;
}

/** Map key for a `WorkflowNameRef`. NUL cannot appear in a slug or a name. */
export function workflowRefKey(ref: WorkflowNameRef): string {
  return `${ref.packageSlug ?? ''}\u0000${ref.name}`;
}

/** The ids a server's tools point at, for the pull runner to look up. */
export function collectMcpToolIds(
  config: Obj | undefined,
): { workflowIds: string[]; installIds: string[] } {
  const workflowIds: string[] = [];
  const installIds: string[] = [];
  for (const entry of toolsOf(config)) {
    if (isPack(entry)) {
      const id = str(entry['packageInstallId']);
      if (id) installIds.push(id);
    } else {
      const id = str(entry['templateId']);
      if (id) workflowIds.push(id);
    }
  }
  return { workflowIds, installIds };
}

export interface McpNameMaps {
  /** Workflow id → its name, and the slug of the package it was installed from. */
  workflowById: Map<string, WorkflowNameRef>;
  /** Package install id → package slug. */
  packageSlugByInstallId: Map<string, string>;
}

/** Copy an entry without its id field, with the name fields right after `kind`. */
function renamed(entry: Obj, idField: string, names: Obj): Obj {
  const out: Obj = {};
  if (entry['kind'] !== undefined) out['kind'] = entry['kind'];
  Object.assign(out, names);
  for (const [key, value] of Object.entries(entry)) {
    if (key === 'kind' || key === idField) continue;
    out[key] = value;
  }
  return out;
}

/**
 * Pull side: rewrite tool ids to names and drop the token. Returns the config
 * unchanged when it is not an MCP server's.
 */
export function mcpToolsToNames(
  config: Obj | undefined,
  maps: McpNameMaps,
): { config: Obj | undefined; warnings: string[] } {
  const mcp = mcpOf(config);
  if (!config || !mcp) return { config, warnings: [] };

  const warnings: string[] = [];
  const out = structuredClone(config);
  const outMcp = out['mcp'] as Obj;
  delete outMcp['secret'];

  if (Array.isArray(mcp['tools'])) {
    const tools: unknown[] = [];
    (structuredClone(mcp['tools']) as unknown[]).forEach((raw, index) => {
      const entry = asObj(raw);
      if (!entry) {
        tools.push(raw);
        return;
      }
      if (isPack(entry)) {
        const id = str(entry['packageInstallId']);
        const slug = id ? maps.packageSlugByInstallId.get(id) : undefined;
        if (!slug) {
          warnings.push(
            `tool ${index + 1}: package install ${id} was not found in this organization; left out`,
          );
          return;
        }
        tools.push(renamed(entry, 'packageInstallId', { packageSlug: slug }));
        return;
      }
      const id = str(entry['templateId']);
      const ref = id ? maps.workflowById.get(id) : undefined;
      if (!ref) {
        warnings.push(
          `tool ${index + 1}: workflow ${id} was not found in this organization; left out`,
        );
        return;
      }
      tools.push(
        renamed(entry, 'templateId', {
          workflowName: ref.name,
          ...(ref.packageSlug ? { packageSlug: ref.packageSlug } : {}),
        }),
      );
    });
    outMcp['tools'] = tools;
  }
  return { config: out, warnings };
}

/** The names a server file's tools point at, for the push runner to look up. */
export function collectMcpToolNames(
  config: Obj | undefined,
): { workflows: WorkflowNameRef[]; packageSlugs: string[] } {
  const workflows: WorkflowNameRef[] = [];
  const packageSlugs: string[] = [];
  for (const entry of toolsOf(config)) {
    const slug = str(entry['packageSlug']);
    if (isPack(entry)) {
      if (slug && !str(entry['packageInstallId'])) packageSlugs.push(slug);
      continue;
    }
    const name = str(entry['workflowName']);
    if (name && !str(entry['templateId'])) {
      workflows.push({ name, ...(slug ? { packageSlug: slug } : {}) });
    }
  }
  return { workflows, packageSlugs };
}

/** What a name resolved to in the target org: an id, or why it did not. */
export type RefResolution = { id: string } | { error: string };

export interface McpIdMaps {
  /** `workflowRefKey(ref)` → the workflow's id in the target org. */
  workflowByKey: Map<string, RefResolution>;
  /** Package slug → the install's id in the target org. */
  installBySlug: Map<string, RefResolution>;
}

/**
 * Push side: rewrite tool names back to target-org ids and drop the token.
 * Every name that does not resolve is reported in `problems`; the caller must
 * not send the config when there are any. An entry that already carries an id
 * (a hand-written file) is sent as written.
 */
export function mcpToolsToIds(
  config: Obj | undefined,
  maps: McpIdMaps,
): { config: Obj | undefined; problems: string[] } {
  const mcp = mcpOf(config);
  if (!config || !mcp) return { config, problems: [] };

  const problems: string[] = [];
  const out = structuredClone(config);
  const outMcp = out['mcp'] as Obj;
  delete outMcp['secret'];

  if (Array.isArray(outMcp['tools'])) {
    outMcp['tools'] = (outMcp['tools'] as unknown[]).map((raw, index) => {
      const entry = asObj(raw);
      if (!entry) return raw;
      const label = `tool ${index + 1}`;
      const slug = str(entry['packageSlug']);

      if (isPack(entry)) {
        if (str(entry['packageInstallId'])) return entry;
        if (!slug) {
          problems.push(`${label}: a tool pack needs 'packageSlug'`);
          return entry;
        }
        const resolved = maps.installBySlug.get(slug);
        if (!resolved || 'error' in resolved) {
          problems.push(`${label}: ${resolved?.error ?? `package "${slug}" was not looked up`}`);
          return entry;
        }
        return renamedToId(entry, ['packageSlug'], 'packageInstallId', resolved.id);
      }

      if (str(entry['templateId'])) return entry;
      const name = str(entry['workflowName']);
      if (!name) {
        problems.push(`${label}: a workflow tool needs 'workflowName'`);
        return entry;
      }
      const resolved = maps.workflowByKey.get(
        workflowRefKey({ name, ...(slug ? { packageSlug: slug } : {}) }),
      );
      if (!resolved || 'error' in resolved) {
        problems.push(`${label}: ${resolved?.error ?? `workflow "${name}" was not looked up`}`);
        return entry;
      }
      return renamedToId(entry, ['workflowName', 'packageSlug'], 'templateId', resolved.id);
    });
  }
  return { config: out, problems };
}

/** Copy an entry without its name fields, with the id field right after `kind`. */
function renamedToId(entry: Obj, nameFields: string[], idField: string, id: string): Obj {
  const out: Obj = {};
  if (entry['kind'] !== undefined) out['kind'] = entry['kind'];
  out[idField] = id;
  for (const [key, value] of Object.entries(entry)) {
    if (key === 'kind' || nameFields.includes(key)) continue;
    out[key] = value;
  }
  return out;
}
