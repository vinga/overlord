import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../globalSettingsStore.js', () => ({
  globalSettingsStore: {
    get: () => ({
      jiraBaseUrl: 'https://example.atlassian.net',
      jiraEmail: 'me@example.com',
      jiraApiToken: 'token',
    }),
  },
}));

const { getCachedJiraMeta, invalidateJiraKeys, clearJiraTitleCache } =
  await import('../jiraTitleCache.js');

const jira = { summary: 'first summary', calls: 0 };

/** One issue payload, shaped like the /rest/api/3/issue response. */
function stubFetch() {
  vi.stubGlobal('fetch', async () => {
    jira.calls++;
    return {
      ok: true,
      status: 200,
      json: async () => ({
        fields: {
          summary: jira.summary,
          issuetype: { name: 'Bug' },
          status: { name: 'In Progress', statusCategory: { key: 'indeterminate' } },
        },
      }),
    } as unknown as Response;
  });
}

/** The fetch runs through a queue — let it drain. */
const settle = () => new Promise((r) => setTimeout(r, 0));

describe('invalidateJiraKeys', () => {
  beforeEach(() => {
    clearJiraTitleCache();
    jira.summary = 'first summary';
    jira.calls = 0;
    stubFetch();
  });

  it('forces a refetch of the named key instead of serving the 1h TTL', async () => {
    expect(getCachedJiraMeta('CORE-1')).toBeNull();  // miss → queues
    await settle();
    expect(getCachedJiraMeta('CORE-1')?.title).toBe('first summary');
    expect(jira.calls).toBe(1);

    jira.summary = 'second summary';
    // Fresh entry — the TTL keeps the old title, no second call.
    expect(getCachedJiraMeta('CORE-1')?.title).toBe('first summary');
    expect(jira.calls).toBe(1);

    invalidateJiraKeys(['CORE-1']);
    expect(getCachedJiraMeta('CORE-1')).toBeNull();
    await settle();
    expect(getCachedJiraMeta('CORE-1')?.title).toBe('second summary');
    expect(jira.calls).toBe(2);
  });

  it('leaves keys it was not given alone', async () => {
    getCachedJiraMeta('CORE-1');
    getCachedJiraMeta('CORE-2');
    await settle();
    expect(jira.calls).toBe(2);

    invalidateJiraKeys(['CORE-2']);
    expect(getCachedJiraMeta('CORE-1')?.title).toBe('first summary');
    await settle();
    expect(jira.calls).toBe(2);
  });
});

describe('a fetch that never settles', () => {
  beforeEach(() => {
    clearJiraTitleCache();
    jira.summary = 'first summary';
    jira.calls = 0;
  });

  it('frees its slot so the queue keeps draining', async () => {
    vi.useFakeTimers();
    try {
      // Pending forever, deaf to abort — what wedged the queue live.
      vi.stubGlobal('fetch', () => new Promise(() => {}));
      for (const k of ['CORE-11', 'CORE-12', 'CORE-13']) getCachedJiraMeta(k);
      stubFetch();
      expect(getCachedJiraMeta('CORE-14')).toBeNull();  // queued behind the three
      expect(jira.calls).toBe(0);

      await vi.advanceTimersByTimeAsync(10_000);
      expect(jira.calls).toBe(1);
      expect(getCachedJiraMeta('CORE-14')?.title).toBe('first summary');
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('failed fetches', () => {
  let now = 1_000_000;
  let reply: () => Promise<Response>;
  beforeEach(() => {
    clearJiraTitleCache();
    now = 1_000_000;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    jira.calls = 0;
    vi.stubGlobal('fetch', async () => { jira.calls++; return reply(); });
  });
  const ok = (summary: string) => async () => ({
    ok: true, status: 200,
    json: async () => ({ fields: { summary, issuetype: { name: 'Bug' }, status: { name: 'Done' } } }),
  }) as unknown as Response;
  const down = async (): Promise<Response> => { throw new TypeError('fetch failed'); };
  const minutes = (m: number) => { now += m * 60_000; };

  it('keeps the last good title through a network error', async () => {
    reply = ok('kept title');
    getCachedJiraMeta('CORE-7'); await settle();
    expect(jira.calls).toBe(1);
    minutes(61);  // stale: the next read refreshes
    reply = down;
    getCachedJiraMeta('CORE-7'); await settle();
    expect(jira.calls).toBe(2);
    expect(getCachedJiraMeta('CORE-7')?.title).toBe('kept title');
  });

  it('backs off after repeated errors: 5m, then 10m', async () => {
    reply = down;
    getCachedJiraMeta('CORE-8'); await settle();
    expect(jira.calls).toBe(1);
    minutes(5); getCachedJiraMeta('CORE-8'); await settle();
    expect(jira.calls).toBe(2);
    minutes(5); getCachedJiraMeta('CORE-8'); await settle();
    expect(jira.calls).toBe(2);  // second failure waits 10m
    minutes(5); getCachedJiraMeta('CORE-8'); await settle();
    expect(jira.calls).toBe(3);
  });

  it('asks about a missing ticket (404) once a day, not every 5 minutes', async () => {
    reply = async () => ({ ok: false, status: 404, json: async () => ({}) }) as unknown as Response;
    getCachedJiraMeta('GONE-1'); await settle();
    minutes(60); getCachedJiraMeta('GONE-1'); await settle();
    expect(jira.calls).toBe(1);
    minutes(24 * 60); getCachedJiraMeta('GONE-1'); await settle();
    expect(jira.calls).toBe(2);
  });
});
