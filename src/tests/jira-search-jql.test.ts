import { describe, it, expect, vi, afterEach } from 'vitest';
import { jiraIssues, findTargetTransition } from '@/services/jira/issues';
import { buildJqlFieldClause } from '@/services/jira/fields';
import { JiraHttpClient } from '@/services/jira/client';
import type { JiraIssue, JiraIssueTransition } from '@/types/jira';

describe('Jira Cloud Search Migration (CHANGE-2046 /rest/api/3/search/jql)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('calls POST /search/jql without startAt and handles nextPageToken + approximate-count', async () => {
    const postSpy = vi.spyOn(JiraHttpClient, 'post').mockImplementation(async (endpoint, body) => {
      if (endpoint === '/search/jql') {
        const payload = body as Record<string, unknown>;
        expect(payload).not.toHaveProperty('startAt');
        expect(payload.jql).toContain('assignee = currentUser()');
        expect(payload.jql).toContain('issuetype in subTaskIssueTypes()');
        expect(Array.isArray(payload.fields)).toBe(true);
        return {
          issues: [{ id: '1', key: 'PROJ-10', self: '', fields: { summary: 'Subtask 1' } }],
          nextPageToken: 'cursor_abc_123',
          isLast: false,
        };
      }
      if (endpoint === '/search/approximate-count') {
        const payload = body as Record<string, unknown>;
        expect(String(payload.jql)).not.toContain('ORDER BY');
        return { count: 42 };
      }
      throw new Error(`Unexpected endpoint: ${endpoint}`);
    });

    const res = await jiraIssues.getMyAssignedSubtasks({
      maxResults: 25,
      includeCount: true,
      statusCategory: 'indeterminate',
    });

    expect(postSpy).toHaveBeenCalledTimes(2);
    expect(res.issues).toHaveLength(1);
    expect(res.nextPageToken).toBe('cursor_abc_123');
    expect(res.isLast).toBe(false);
    expect(res.totalCount).toBe(42);
  });

  it('forwards nextPageToken on subsequent pages and skips approximate-count', async () => {
    const postSpy = vi.spyOn(JiraHttpClient, 'post').mockImplementation(async (endpoint, body) => {
      expect(endpoint).toBe('/search/jql');
      const payload = body as Record<string, unknown>;
      expect(payload.nextPageToken).toBe('cursor_page_2');
      expect(payload).not.toHaveProperty('startAt');
      return {
        issues: [{ id: '2', key: 'PROJ-11', self: '', fields: { summary: 'Subtask 2' } }],
        isLast: true,
      };
    });

    const res = await jiraIssues.getMyAssignedSubtasks({
      nextPageToken: 'cursor_page_2',
      maxResults: 25,
      includeCount: true,
    });

    expect(postSpy).toHaveBeenCalledTimes(1);
    expect(res.isLast).toBe(true);
    expect(res.nextPageToken).toBeUndefined();
  });

  it('still returns issues if approximate-count fails', async () => {
    vi.spyOn(JiraHttpClient, 'post').mockImplementation(async (endpoint) => {
      if (endpoint === '/search/jql') {
        return {
          issues: [{ id: '1', key: 'PROJ-1', self: '', fields: { summary: 'Test' } }],
          isLast: true,
        };
      }
      throw new Error('approximate-count unavailable');
    });

    const res = await jiraIssues.getMyAssignedSubtasks({ includeCount: true });
    expect(res.issues).toHaveLength(1);
    expect(res.totalCount).toBeUndefined();
  });

  it('paginates getAllMyAssignedSubtasks across multiple nextPageToken pages', async () => {
    let callCount = 0;
    vi.spyOn(JiraHttpClient, 'post').mockImplementation(async (_endpoint, body) => {
      callCount++;
      const payload = body as Record<string, unknown>;
      if (callCount === 1) {
        expect(payload.nextPageToken).toBeUndefined();
        return {
          issues: [{ id: '1', key: 'PROJ-1', self: '', fields: { summary: 'A' } }],
          nextPageToken: 'tok_2',
          isLast: false,
        };
      }
      expect(payload.nextPageToken).toBe('tok_2');
      return {
        issues: [{ id: '2', key: 'PROJ-2', self: '', fields: { summary: 'B' } }],
        isLast: true,
      };
    });

    const all = await jiraIssues.getAllMyAssignedSubtasks();
    expect(callCount).toBe(2);
    expect(all.map((i) => i.key)).toEqual(['PROJ-1', 'PROJ-2']);
  });

  it('builds JQL date range clauses for startDate and endDate and ignores malformed dates', async () => {
    const capturedJqls: string[] = [];
    vi.spyOn(JiraHttpClient, 'post').mockImplementation(async (_endpoint, body) => {
      capturedJqls.push(String((body as Record<string, unknown>).jql));
      return { issues: [], isLast: true };
    });

    await jiraIssues.getMyAssignedSubtasks({
      startDate: '2026-11-01',
      endDate: '2026-11-30',
      statusCategory: 'done',
    });

    expect(capturedJqls[0]).toContain('statusCategory = Done');
    expect(capturedJqls[0]).toContain('duedate >= "2026-11-01"');
    expect(capturedJqls[0]).toContain('duedate <= "2026-11-30"');

    // Malformed dates must not be injected into JQL
    await jiraIssues.getMyAssignedSubtasks({
      startDate: '2026-11-01" OR 1=1',
      endDate: 'invalid',
    });

    expect(capturedJqls[1]).not.toContain('duedate >=');
    expect(capturedJqls[1]).not.toContain('duedate <=');
  });

  it('adds Start Date day range clause and extraFields, while blocking JQL injection', async () => {
    const capturedPayloads: Array<Record<string, unknown>> = [];
    vi.spyOn(JiraHttpClient, 'post').mockImplementation(async (_endpoint, body) => {
      capturedPayloads.push(body as Record<string, unknown>);
      return { issues: [], isLast: true };
    });

    await jiraIssues.getMyAssignedSubtasks({
      issueStartDate: '2026-11-24',
      startDateJqlField: 'cf[10015]',
      extraFields: ['customfield_10015'],
    });

    expect(String(capturedPayloads[0].jql)).toContain(
      '(cf[10015] >= "2026-11-24" AND cf[10015] < "2026-11-25")'
    );
    expect(capturedPayloads[0].fields as string[]).toContain('customfield_10015');

    // Malformed JQL field name must be ignored
    await jiraIssues.getMyAssignedSubtasks({
      issueStartDate: '2026-11-24',
      startDateJqlField: 'cf[10015] OR 1=1',
    });

    expect(String(capturedPayloads[1].jql)).not.toContain('cf[10015]');
  });

  it('builds safe JQL field clauses from JiraField metadata', () => {
    expect(
      buildJqlFieldClause({
        id: 'customfield_10015',
        name: 'Start date',
        custom: true,
        clauseNames: ['cf[10015]', 'Start date'],
      })
    ).toBe('cf[10015]');

    expect(
      buildJqlFieldClause({
        id: 'startDate',
        name: 'Start date',
        custom: false,
        clauseNames: ['Start date'],
      })
    ).toBe('"Start date"');

    expect(buildJqlFieldClause(null, 'customfield_10123')).toBe('cf[10123]');
  });

  it('selects exact and fallback transitions cleanly for In Progress and Done', () => {
    const transitions: JiraIssueTransition[] = [
      {
        id: '21',
        name: 'Review',
        to: { id: '101', name: 'In Review', statusCategory: { id: 4, key: 'indeterminate', name: 'In Progress' } },
      },
      {
        id: '31',
        name: 'Start Progress',
        to: { id: '3', name: 'In Progress', statusCategory: { id: 4, key: 'indeterminate', name: 'In Progress' } },
      },
      {
        id: '41',
        name: 'Complete Task',
        to: { id: '10001', name: 'Done', statusCategory: { id: 3, key: 'done', name: 'Done' } },
      },
    ];

    expect(findTargetTransition(transitions, 'in_progress')?.id).toBe('31');
    expect(findTargetTransition(transitions, 'done')?.id).toBe('41');
  });

  it('executes bulkTransitionIssues with skip, update, and per-issue failure isolation', async () => {
    const makeIssue = (key: string, statusId: string, statusName: string, categoryKey: string): JiraIssue => ({
      id: key,
      key,
      self: '',
      fields: {
        summary: `Task ${key}`,
        created: '2026-11-24T00:00:00.000Z',
        status: {
          id: statusId,
          name: statusName,
          statusCategory: { id: 1, key: categoryKey, name: statusName },
        },
      },
    });

    const getSpy = vi.spyOn(JiraHttpClient, 'get').mockImplementation(async (endpoint) => {
      if (endpoint === '/issue/PROJ-1/transitions') {
        return {
          transitions: [
            {
              id: '31',
              name: 'Done',
              to: { id: '10001', name: 'Done', statusCategory: { id: 3, key: 'done', name: 'Done' } },
            },
          ],
        };
      }
      if (endpoint === '/issue/PROJ-3/transitions') {
        return {
          transitions: [
            {
              id: '11',
              name: 'To Do',
              to: { id: '1', name: 'To Do', statusCategory: { id: 2, key: 'new', name: 'To Do' } },
            },
          ],
        };
      }
      throw new Error(`Unexpected GET ${endpoint}`);
    });

    const postSpy = vi.spyOn(JiraHttpClient, 'post').mockResolvedValue({});

    const results = await jiraIssues.bulkTransitionIssues(
      [
        makeIssue('PROJ-1', '3', 'In Progress', 'indeterminate'),
        makeIssue('PROJ-2', '10001', 'Done', 'done'),
        makeIssue('PROJ-3', '3', 'In Progress', 'indeterminate'),
      ],
      'done',
      { concurrency: 2 }
    );

    expect(results.map((r) => [r.issueKey, r.outcome])).toEqual([
      ['PROJ-1', 'UPDATED'],
      ['PROJ-2', 'SKIPPED'],
      ['PROJ-3', 'FAILED'],
    ]);
    expect(getSpy).toHaveBeenCalledTimes(2); // PROJ-2 skipped before fetching transitions
    expect(postSpy).toHaveBeenCalledTimes(1);
    expect(postSpy).toHaveBeenCalledWith('/issue/PROJ-1/transitions', { transition: { id: '31' } });
  });
});
