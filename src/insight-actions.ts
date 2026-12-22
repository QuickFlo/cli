/** Review and confirm an individual, server-issued Insight proposal. */
import { type ApiClient, apiFetch } from './api.ts';
import { UserError } from './errors.ts';
import { UUID_RE } from './refs.ts';
import { openSession } from './session.ts';
import { isStdinTTY } from './tty.ts';
import { requireInsightHumanApproval, withInsightUserSession } from './trigger-insight.ts';

type JsonObject = Record<string, unknown>;
export interface InsightProposalRef {
  widgetId: string;
  reportId: string;
  proposalId: string;
}
interface InsightProposal extends JsonObject {
  id: string;
  expiresAt: string;
  mode?: 'confirm' | 'automatic';
}
interface InsightFinding {
  id: string;
  headline: string;
  proposals?: InsightProposal[];
}
interface InsightReport {
  id: string;
  findings: InsightFinding[];
}
interface InsightView {
  widgetId?: string;
  status?: string;
  report?: InsightReport;
  reportUnavailable?: string;
}
export interface InsightReview {
  proposalId: string;
  schema: JsonObject;
  fixed: JsonObject;
  suggestions: JsonObject;
  /** Present only on a run-again review: what the failed run was sent. */
  values?: JsonObject;
  expiresAt: string;
}
interface ReviewedProposal {
  widgetId: string;
  reportId: string;
  findingId: string;
  headline: string;
  proposal: InsightProposal;
  review: InsightReview;
}

type SessionOptions = { orgId?: string; apiUrl?: string };
function uuid(value: string, label: string): string {
  if (!UUID_RE.test(value)) throw new UserError(`${label} requires a UUID.`);
  return value;
}
function widgetPath(widgetId: string): string {
  return `/triggers/insight/widget/${uuid(widgetId, 'Widget')}`;
}
function proposalPath(ref: InsightProposalRef): string {
  return `${widgetPath(ref.widgetId)}/proposals/${uuid(ref.reportId, 'Report')}/${
    uuid(ref.proposalId, 'Proposal')
  }`;
}
function reportPath(widgetId: string): string {
  return `/dashboards/widgets/${uuid(widgetId, 'Widget')}/insight`;
}
function object(value: unknown): value is JsonObject {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}
function assertObject(value: unknown, name: string): asserts value is JsonObject {
  if (!object(value)) throw new UserError(`${name} must be a JSON object.`);
}
function assertCurrentExpiry(expiresAt: string, now: number): void {
  const expiry = Date.parse(expiresAt);
  if (!Number.isFinite(expiry) || expiry <= now) {
    throw new UserError(
      'This Insight proposal is expired. Review the latest report for a new proposal.',
    );
  }
}

export async function fetchInsightProposals(client: ApiClient, widgetId: string) {
  const view = await apiFetch<InsightView>(client, reportPath(widgetId));
  return {
    widgetId,
    status: view.status,
    reportId: view.report?.id,
    reportUnavailable: view.reportUnavailable,
    proposals: (view.report?.findings ?? []).flatMap((finding) =>
      (finding.proposals ?? []).map((proposal) => ({
        reportId: view.report?.id,
        findingId: finding.id,
        headline: finding.headline,
        ...proposal,
      }))
    ),
  };
}

/**
 * The report supplies the affected subject and rationale. The review endpoint supplies the live policy.
 * `retryOf` names a failed run from Activity: the server then also returns the values that run was sent.
 */
export async function fetchInsightReview(
  client: ApiClient,
  ref: InsightProposalRef,
  now: () => number = Date.now,
  retryOf?: string,
): Promise<ReviewedProposal> {
  // Validate every identifier before reading anything.
  const path = retryOf === undefined
    ? proposalPath(ref)
    : `${proposalPath(ref)}?retryOf=${uuid(retryOf, '--retry-of')}`;
  const view = await apiFetch<InsightView>(
    client,
    `${reportPath(ref.widgetId)}/reports/${ref.reportId}`,
  );
  if (view.reportUnavailable || view.report?.id !== ref.reportId) {
    throw new UserError('The requested Insight report is unavailable. Refresh the current report.');
  }
  const finding = view.report.findings.find((entry) =>
    entry.proposals?.some((proposal) => proposal.id === ref.proposalId)
  );
  const proposal = finding?.proposals?.find((entry) => entry.id === ref.proposalId);
  if (!finding || !proposal) {
    throw new UserError('Proposal not found in this report. Refresh the current report.');
  }
  if (proposal.mode !== undefined && proposal.mode !== 'confirm') {
    throw new UserError(
      'Automatic actions are started by scheduled reports and cannot be manually confirmed.',
    );
  }
  assertCurrentExpiry(proposal.expiresAt, now());
  const review = await apiFetch<InsightReview>(client, path);
  if (review.proposalId !== proposal.id || review.expiresAt !== proposal.expiresAt) {
    throw new UserError(
      'The proposal review no longer matches the report. Refresh the current report.',
    );
  }
  assertCurrentExpiry(review.expiresAt, now());
  assertObject(review.schema, 'Review schema');
  assertObject(review.fixed, 'Fixed values');
  assertObject(review.suggestions, 'Suggestions');
  if (review.values !== undefined) assertObject(review.values, 'Sent values');
  return {
    widgetId: ref.widgetId,
    reportId: ref.reportId,
    findingId: finding.id,
    headline: finding.headline,
    proposal,
    review,
  };
}

export async function fetchInsightActivity(
  client: ApiClient,
  widgetId: string,
): Promise<unknown[]> {
  return await apiFetch<unknown[]>(client, `${widgetPath(widgetId)}/activity`);
}

export async function fetchInsightContextStatus(
  client: ApiClient,
  widgetId: string,
): Promise<unknown> {
  return await apiFetch<unknown>(client, `${reportPath(widgetId)}/context-authorization`);
}

/** The shared server policy only projects scalar leaves. Reject unoffered fields locally; the server validates values again. */
function validateInputPaths(values: JsonObject, schema: JsonObject): void {
  const properties = object(schema['properties']) ? schema['properties'] : {};
  for (const [key, value] of Object.entries(values)) {
    if (
      ['__proto__', 'constructor', 'prototype'].includes(key) || !Object.hasOwn(properties, key)
    ) {
      throw new UserError(
        `Input field '${key}' is not offered for confirmation. Fixed and protected fields are server-owned.`,
      );
    }
    const leaf = properties[key];
    if (!object(leaf)) throw new UserError(`Input field '${key}' has no review schema.`);
    if (object(value)) {
      validateInputPaths(value, leaf);
    } else if (Array.isArray(value) || (leaf['type'] === 'object' || object(leaf['properties']))) {
      throw new UserError(`Input field '${key}' does not match the reviewed scalar input paths.`);
    }
  }
}
function mergeInputs(base: JsonObject, overrides: JsonObject): JsonObject {
  const entries = new Map(Object.entries(base));
  for (const [key, value] of Object.entries(overrides)) {
    const previous = entries.get(key);
    entries.set(key, object(previous) && object(value) ? mergeInputs(previous, value) : value);
  }
  return Object.fromEntries(entries);
}

/** A run-again review starts from what the failed run was sent. Any other review starts from the suggestions. */
export function buildInsightConfirmationInputs(
  review: InsightReview,
  overrides: JsonObject,
): JsonObject {
  const base = review.values ?? review.suggestions;
  validateInputPaths(base, review.schema);
  validateInputPaths(overrides, review.schema);
  return mergeInputs(base, overrides);
}

interface ConfirmationOptions {
  yes?: boolean;
  isTerminal: boolean;
  approve: (preview: ReviewedProposal & { inputs: JsonObject }) => Promise<boolean>;
  now?: () => number;
  /** The failed run to run again, by its Activity id. */
  retryOf?: string;
}

/** Require explicit approval in all contexts. A non-terminal is never an implied yes. */
export async function confirmInsightProposal(
  client: ApiClient,
  ref: InsightProposalRef,
  overrides: JsonObject,
  options: ConfirmationOptions,
): Promise<unknown> {
  if (!options.yes && !options.isTerminal) {
    throw new UserError(
      'Non-interactive confirmation requires explicit --yes after a human has reviewed this proposal and inputs.',
    );
  }
  const now = options.now ?? Date.now;
  const reviewed = await fetchInsightReview(client, ref, now, options.retryOf);
  const inputs = buildInsightConfirmationInputs(reviewed.review, overrides);
  if (!options.yes && !await options.approve({ ...reviewed, inputs })) {
    throw new UserError('Insight proposal confirmation declined.');
  }
  assertCurrentExpiry(reviewed.review.expiresAt, now());
  return await apiFetch(client, `${proposalPath(ref)}/confirm`, {
    method: 'POST',
    body: JSON.stringify({
      inputs,
      ...(options.retryOf === undefined ? {} : { retryOf: options.retryOf }),
    }),
  });
}

export interface InsightInputOptions {
  input?: string;
  inputFile?: string;
  inputStdin?: boolean;
}
export async function readInsightInputs(opts: InsightInputOptions): Promise<JsonObject> {
  const count = Number(opts.input !== undefined) + Number(opts.inputFile !== undefined) +
    Number(!!opts.inputStdin);
  if (count > 1) {
    throw new UserError('--input, --input-file, and --input-stdin are mutually exclusive.');
  }
  let raw = opts.input;
  if (opts.inputFile !== undefined) raw = await Deno.readTextFile(opts.inputFile);
  if (opts.inputStdin) raw = await new Response(Deno.stdin.readable).text();
  if (raw === undefined) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new UserError('Input must be valid JSON.');
  }
  assertObject(parsed, 'Input');
  return parsed;
}

export async function runInsightProposals(
  opts: SessionOptions & { widgetId: string },
): Promise<void> {
  const { client } = await openSession(opts, 'triggers insight-proposals');
  console.log(JSON.stringify(await fetchInsightProposals(client, opts.widgetId), null, 2));
}
export async function runInsightReview(
  opts: SessionOptions & InsightProposalRef & { retryOf?: string },
): Promise<void> {
  const { client } = await openSession(opts, 'triggers insight-review');
  console.log(
    JSON.stringify(await fetchInsightReview(client, opts, Date.now, opts.retryOf), null, 2),
  );
}
export async function runInsightActivity(
  opts: SessionOptions & { widgetId: string },
): Promise<void> {
  const { client } = await openSession(opts, 'triggers insight-activity');
  console.log(JSON.stringify(await fetchInsightActivity(client, opts.widgetId), null, 2));
}
export async function runInsightSettings(
  opts: SessionOptions & { widgetId: string },
): Promise<void> {
  const { client } = await openSession(opts, 'triggers insight-settings');
  console.log(
    JSON.stringify(
      await apiFetch(
        client,
        `/dashboards/insights/settings?widgetId=${uuid(opts.widgetId, 'Widget')}`,
      ),
      null,
      2,
    ),
  );
}

export async function runInsightContextStatus(
  opts: SessionOptions & { widgetId: string },
): Promise<void> {
  const { client } = await openSession(opts, 'triggers insight-context-status');
  console.log(JSON.stringify(await fetchInsightContextStatus(client, opts.widgetId), null, 2));
}
export async function runInsightConfirm(
  opts: SessionOptions & InsightProposalRef & InsightInputOptions & {
    yes?: boolean;
    retryOf?: string;
  },
): Promise<void> {
  const isTerminal = isStdinTTY() && !opts.inputStdin;
  if (!opts.yes && !isTerminal) {
    throw new UserError(
      'Non-interactive confirmation requires explicit --yes after human approval.',
    );
  }
  const overrides = await readInsightInputs(opts);
  const { client, org } = await openSession(opts, 'triggers insight-confirm');
  const result = await confirmInsightProposal(client, opts, overrides, {
    yes: opts.yes,
    isTerminal,
    retryOf: opts.retryOf,
    approve: async (preview) => {
      console.error(
        JSON.stringify({ organization: { id: org.id, name: org.name }, ...preview }, null, 2),
      );
      await Deno.stderr.write(
        new TextEncoder().encode(
          opts.retryOf === undefined
            ? 'Approve this action with these inputs? [y/N] '
            : 'Run this action again with these inputs? [y/N] ',
        ),
      );
      const buffer = new Uint8Array(16);
      const n = await Deno.stdin.read(buffer);
      if (n === null) return false;
      const answer = new TextDecoder().decode(buffer.subarray(0, n)).trim().toLowerCase();
      return answer === 'y' || answer === 'yes';
    },
  });
  console.log(JSON.stringify(result, null, 2));
}

export interface InsightAutomationStatus {
  paused: boolean;
  changedAt: string | null;
  actorId: string | null;
}
export async function fetchInsightAutomationStatus(
  client: ApiClient,
  widgetId: string,
): Promise<InsightAutomationStatus> {
  return await apiFetch<InsightAutomationStatus>(client, `${widgetPath(widgetId)}/automations`);
}
export async function setInsightAutomationPause(
  client: ApiClient,
  widgetId: string,
  paused: boolean,
  approve: () => Promise<void>,
): Promise<InsightAutomationStatus> {
  const path = `${widgetPath(widgetId)}/automations`;
  await approve();
  return await withInsightUserSession(() =>
    apiFetch<InsightAutomationStatus>(client, path, {
      method: 'POST',
      body: JSON.stringify({ paused }),
    })
  );
}
export async function runInsightAutomations(
  opts: SessionOptions & { widgetId: string },
): Promise<void> {
  const { client } = await openSession(opts, 'triggers insight-automations');
  console.log(JSON.stringify(await fetchInsightAutomationStatus(client, opts.widgetId), null, 2));
}
export async function runInsightAutomationPause(
  opts: SessionOptions & { widgetId: string; paused: boolean; yes?: boolean },
): Promise<void> {
  const { client, org } = await openSession(
    opts,
    opts.paused ? 'triggers insight-pause-automations' : 'triggers insight-resume-automations',
  );
  const status = await fetchInsightAutomationStatus(client, opts.widgetId);
  if (status.paused === opts.paused) {
    console.log(JSON.stringify(status, null, 2));
    return;
  }
  const result = await setInsightAutomationPause(
    client,
    opts.widgetId,
    opts.paused,
    () =>
      requireInsightHumanApproval(
        `${
          opts.paused ? 'Pause' : 'Resume'
        } automatic responses for widget ${opts.widgetId} in ${org.name} (${org.id})? ${
          opts.paused
            ? 'Already-running workflows may finish.'
            : 'Future eligible scheduled evaluations may run automatic workflows.'
        } Signed-in administrator authorization is required.`,
        opts.yes,
      ),
  );
  console.log(JSON.stringify(result, null, 2));
}
