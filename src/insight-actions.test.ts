import { assertEquals, assertRejects, assertThrows } from '@std/assert';
import { UserError } from './errors.ts';
import {
  buildInsightConfirmationInputs,
  confirmInsightProposal,
  fetchInsightActivity,
  fetchInsightAutomationStatus,
  fetchInsightContextStatus,
  fetchInsightProposals,
  fetchInsightReview,
  type InsightReview,
  readInsightInputs,
  setInsightAutomationPause,
} from './insight-actions.ts';

const client = { apiUrl: 'https://fixture.invalid', accessToken: 'fixture', orgId: 'org' };
const ref = {
  widgetId: 'aaaaaaaa-0000-4000-8000-000000000001',
  reportId: 'aaaaaaaa-0000-4000-8000-000000000002',
  proposalId: 'aaaaaaaa-0000-4000-8000-000000000003',
};
const expiresAt = '2026-12-20T13:00:00Z';
const before = Date.parse('2026-12-20T12:00:00Z');
const report = {
  id: ref.reportId,
  findings: [{
    id: 'finding',
    headline: 'Answer rate decline',
    proposals: [{
      id: ref.proposalId,
      label: 'Request backup',
      expiresAt,
      observation: { subject: { type: 'queue', id: 'support' } },
      rationale: 'Shortfall detected',
    }],
  }],
};
const review: InsightReview = {
  proposalId: ref.proposalId,
  schema: {
    type: 'object',
    properties: {
      staffing: {
        type: 'object',
        properties: { count: { type: 'integer' }, duration: { type: 'integer' } },
      },
      coveringTeam: { type: 'string' },
    },
  },
  suggestions: { staffing: { count: 2, duration: 15 } },
  fixed: { queue: 'support' },
  expiresAt,
};

type Call = { path: string; method: string; search?: string; body?: unknown };

async function withApi(
  fn: (calls: Call[]) => Promise<void>,
  opts: { unavailable?: boolean; review?: InsightReview; automatic?: boolean } = {},
): Promise<void> {
  const original = globalThis.fetch;
  const calls: Call[] = [];
  try {
    globalThis.fetch = (input, init) => {
      const { pathname: path, search } = new URL(String(input));
      const method = init?.method ?? 'GET';
      calls.push({
        path,
        method,
        ...(search ? { search } : {}),
        ...(typeof init?.body === 'string' ? { body: JSON.parse(init.body) } : {}),
      });
      if (path.endsWith('/automations')) {
        return Promise.resolve(Response.json({
          paused: method === 'POST'
            ? (JSON.parse(String(init?.body)) as { paused: boolean }).paused
            : false,
          changedAt: null,
          actorId: null,
        }));
      }
      if (method === 'POST') {
        return Promise.resolve(Response.json({ status: 'pending', id: 'dispatch' }));
      }
      if (path.endsWith('/activity')) {
        return Promise.resolve(Response.json([{ status: 'pending' }]));
      }
      if (path.endsWith('/context-authorization')) {
        return Promise.resolve(Response.json({ enabled: false }));
      }
      if (path.includes('/proposals/')) {
        return Promise.resolve(Response.json(opts.review ?? review));
      }
      return Promise.resolve(
        Response.json(
          opts.unavailable ? { reportUnavailable: 'source_access_revoked' } : {
            widgetId: ref.widgetId,
            status: 'ready',
            report: opts.automatic
              ? {
                ...report,
                findings: report.findings.map((finding) => ({
                  ...finding,
                  proposals: finding.proposals.map((proposal) => ({
                    ...proposal,
                    mode: 'automatic',
                  })),
                })),
              }
              : report,
          },
        ),
      );
    };
    await fn(calls);
  } finally {
    globalThis.fetch = original;
  }
}

Deno.test('proposal list, review and activity are read-only and use widget/report/proposal IDs', async () => {
  await withApi(async (calls) => {
    const proposals = await fetchInsightProposals(client, ref.widgetId);
    assertEquals(proposals.reportId, ref.reportId);
    assertEquals(proposals.proposals[0].id, ref.proposalId);
    assertEquals(proposals.proposals[0].findingId, 'finding');
    const reviewed = await fetchInsightReview(client, ref, () => before);
    assertEquals(reviewed.proposal.label, 'Request backup');
    assertEquals(reviewed.review.fixed, { queue: 'support' });
    assertEquals(await fetchInsightActivity(client, ref.widgetId), [{ status: 'pending' }]);
    assertEquals(await fetchInsightContextStatus(client, ref.widgetId), { enabled: false });
    assertEquals(calls.map((call) => call.method), ['GET', 'GET', 'GET', 'GET', 'GET']);
    assertEquals(
      calls[2].path,
      `/triggers/insight/widget/${ref.widgetId}/proposals/${ref.reportId}/${ref.proposalId}`,
    );
  });
});

Deno.test('explicit confirmation merges partial nested suggestions but never sends fixed values', async () => {
  await withApi(async (calls) => {
    const result = await confirmInsightProposal(client, ref, {
      staffing: { count: 3 },
      coveringTeam: 'sales',
    }, {
      yes: true,
      isTerminal: false,
      approve: () => {
        throw new Error('unexpected prompt');
      },
      now: () => before,
    });
    assertEquals(result, { status: 'pending', id: 'dispatch' });
    assertEquals(calls.at(-1), {
      path:
        `/triggers/insight/widget/${ref.widgetId}/proposals/${ref.reportId}/${ref.proposalId}/confirm`,
      method: 'POST',
      body: { inputs: { staffing: { count: 3, duration: 15 }, coveringTeam: 'sales' } },
    });
    assertEquals(calls.filter((call) => call.method === 'POST').length, 1);
  });
  assertThrows(
    () => buildInsightConfirmationInputs(review, { queue: 'other' }),
    UserError,
    'not offered',
  );
  assertThrows(
    () => buildInsightConfirmationInputs(review, { staffing: { protected: 1 } }),
    UserError,
    'not offered',
  );
});

Deno.test('run again names the failed run on review and confirm, and starts from what it was sent', async () => {
  const retryOf = 'aaaaaaaa-0000-4000-8000-000000000009';
  const proposal =
    `/triggers/insight/widget/${ref.widgetId}/proposals/${ref.reportId}/${ref.proposalId}`;
  const sent = { staffing: { count: 4, duration: 30 }, coveringTeam: 'service' };
  await withApi(async (calls) => {
    const reviewed = await fetchInsightReview(client, ref, () => before, retryOf);
    assertEquals(reviewed.review.values, sent);
    assertEquals(calls.at(-1), { path: proposal, method: 'GET', search: `?retryOf=${retryOf}` });
    await confirmInsightProposal(client, ref, { staffing: { count: 5 } }, {
      yes: true,
      isTerminal: false,
      retryOf,
      approve: () => {
        throw new Error('unexpected prompt');
      },
      now: () => before,
    });
    assertEquals(calls.at(-2), { path: proposal, method: 'GET', search: `?retryOf=${retryOf}` });
    assertEquals(calls.at(-1), {
      path: `${proposal}/confirm`,
      method: 'POST',
      body: {
        inputs: { staffing: { count: 5, duration: 30 }, coveringTeam: 'service' },
        retryOf,
      },
    });
  }, { review: { ...review, values: sent } });
  // The server omits `values` when nothing can be restored: suggestions are the start.
  assertEquals(buildInsightConfirmationInputs(review, {}), review.suggestions);
  await withApi(async (calls) => {
    await assertRejects(
      () => fetchInsightReview(client, ref, () => before, 'latest'),
      UserError,
      '--retry-of requires a UUID',
    );
    await assertRejects(
      () =>
        confirmInsightProposal(client, ref, {}, {
          yes: true,
          isTerminal: false,
          retryOf: '../activity',
          approve: () => Promise.resolve(true),
          now: () => before,
        }),
      UserError,
      '--retry-of requires a UUID',
    );
    assertEquals(calls, []);
  });
});

Deno.test('noninteractive implicit confirmation, decline, expired review and revoked report never submit', async () => {
  const approve = () => Promise.resolve(false);
  await withApi(async (calls) => {
    await assertRejects(
      () =>
        confirmInsightProposal(client, ref, {}, {
          yes: false,
          isTerminal: false,
          approve,
          now: () => before,
        }),
      UserError,
      'requires explicit --yes',
    );
    assertEquals(calls, []);
    await assertRejects(
      () =>
        confirmInsightProposal(client, ref, {}, { isTerminal: true, approve, now: () => before }),
      UserError,
      'declined',
    );
    await assertRejects(
      () =>
        confirmInsightProposal(client, ref, {}, {
          yes: true,
          isTerminal: false,
          approve,
          now: () => Date.parse(expiresAt),
        }),
      UserError,
      'expired',
    );
    let current = before;
    await assertRejects(
      () =>
        confirmInsightProposal(client, ref, {}, {
          isTerminal: true,
          now: () => current,
          approve: () => {
            current = Date.parse(expiresAt);
            return Promise.resolve(true);
          },
        }),
      UserError,
      'expired',
    );
    assertEquals(calls.some((call) => call.method === 'POST'), false);
  });
  await withApi(async (calls) => {
    await assertRejects(
      () =>
        confirmInsightProposal(client, ref, {}, {
          yes: true,
          isTerminal: false,
          approve,
          now: () => before,
        }),
      UserError,
      'unavailable',
    );
    assertEquals(calls.length, 1);
  }, { unavailable: true });
});

Deno.test('mismatched review and malformed IDs fail closed', async () => {
  await withApi(async (calls) => {
    await assertRejects(
      () => fetchInsightReview(client, { ...ref, reportId: '../other' }, () => before),
      UserError,
      'UUID',
    );
    assertEquals(calls.length, 0);
    await assertRejects(
      () => fetchInsightReview(client, ref, () => before),
      UserError,
      'no longer matches',
    );
  }, { review: { ...review, proposalId: 'different' } });
});

Deno.test('input source options require one JSON object', async () => {
  assertEquals(await readInsightInputs({ input: '{"staffing":{"count":3}}' }), {
    staffing: { count: 3 },
  });
  await assertRejects(
    () => readInsightInputs({ input: '{}', inputStdin: true }),
    UserError,
    'mutually exclusive',
  );
  await assertRejects(() => readInsightInputs({ input: '[]' }), UserError, 'JSON object');
  await assertRejects(() => readInsightInputs({ input: 'malformed' }), UserError, 'valid JSON');
});

Deno.test('Widget-level pause and resume use only the widget automations route after explicit approval', async () => {
  await withApi(async (calls) => {
    assertEquals(await fetchInsightAutomationStatus(client, ref.widgetId), {
      paused: false,
      changedAt: null,
      actorId: null,
    });
    await assertRejects(
      () =>
        setInsightAutomationPause(
          client,
          ref.widgetId,
          true,
          () => Promise.reject(new UserError('declined')),
        ),
      UserError,
      'declined',
    );
    assertEquals(calls.length, 1);
    await setInsightAutomationPause(client, ref.widgetId, true, () => Promise.resolve());
    await setInsightAutomationPause(client, ref.widgetId, false, () => Promise.resolve());
    const path = `/triggers/insight/widget/${ref.widgetId}/automations`;
    assertEquals(calls, [
      { path, method: 'GET' },
      { path, method: 'POST', body: { paused: true } },
      { path, method: 'POST', body: { paused: false } },
    ]);
  });
});

Deno.test('Automatic proposals cannot be manually confirmed even with explicit yes', async () => {
  await withApi(async (calls) => {
    await assertRejects(
      () =>
        confirmInsightProposal(client, ref, {}, {
          yes: true,
          isTerminal: false,
          approve: () => Promise.resolve(true),
          now: () => before,
        }),
      UserError,
      'cannot be manually confirmed',
    );
    assertEquals(calls.length, 1);
    assertEquals(calls[0].method, 'GET');
  }, { automatic: true });
});
