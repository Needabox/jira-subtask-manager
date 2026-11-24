import { addDays, format, isValid, parse } from 'date-fns';
import { JiraHttpClient } from './client';
import { JiraIssue, JiraIssueTransition, JiraStatus, JiraTransitionsResponse } from '@/types/jira';

export interface CreateSubtaskParams {
  projectKey: string;
  parentKey: string;
  subtaskTypeId: string;
  summary: string;
  assigneeAccountId: string;
  reporterAccountId?: string;
  priorityId?: string;
  dueDate: string; // YYYY-MM-DD
  startDate?: string; // YYYY-MM-DD
  startDateFieldId?: string;
  componentIds?: string[];
  description?: string;
}

export interface MyAssignedTasksFilter {
  nextPageToken?: string;
  maxResults?: number;
  projectKey?: string;
  statusCategory?: string; // 'new' | 'indeterminate' | 'done'
  priorityName?: string;
  startDate?: string; // YYYY-MM-DD (inclusive lower bound for duedate)
  endDate?: string;   // YYYY-MM-DD (inclusive upper bound for duedate)
  issueStartDate?: string; // YYYY-MM-DD (matches Jira issue Start Date field for that day)
  startDateJqlField?: string; // Validated JQL clause e.g. cf[10015] or startDate
  extraFields?: string[]; // Additional issue fields to retrieve (e.g. customfield_10015)
  searchQuery?: string;
  includeCount?: boolean;
}

export type BulkTargetStatus = 'in_progress' | 'done';

export interface BulkTransitionItemResult {
  issueKey: string;
  summary: string;
  fromStatus: string;
  toStatus?: string;
  outcome: 'UPDATED' | 'SKIPPED' | 'FAILED';
  message: string;
}

export interface BulkTransitionProgress {
  total: number;
  completed: number;
  updated: number;
  skipped: number;
  failed: number;
  currentIssueKey?: string;
}

const TARGET_STATUS_CONFIG: Record<
  BulkTargetStatus,
  {
    label: string;
    categoryKey: 'indeterminate' | 'done';
    preferredStatusNames: string[];
    preferredTransitionNames: string[];
  }
> = {
  in_progress: {
    label: 'In Progress',
    categoryKey: 'indeterminate',
    preferredStatusNames: ['in progress', 'in-progress', 'doing', 'sedang berjalan', 'dikerjakan'],
    preferredTransitionNames: ['in progress', 'start progress', 'resume', 'reopen', 'begin', 'mulai'],
  },
  done: {
    label: 'Done',
    categoryKey: 'done',
    preferredStatusNames: ['done', 'completed', 'complete', 'closed', 'resolved', 'selesai'],
    preferredTransitionNames: ['done', 'complete', 'resolve', 'close', 'finish', 'selesai'],
  },
};

/**
 * Selects the best Jira workflow transition matching the requested target status.
 */
export function findTargetTransition(
  transitions: JiraIssueTransition[],
  target: BulkTargetStatus,
  currentStatus?: JiraStatus
): JiraIssueTransition | null {
  const config = TARGET_STATUS_CONFIG[target];
  const candidates = transitions.filter(
    (t) => t.isAvailable !== false && (!currentStatus?.id || t.to?.id !== currentStatus.id)
  );
  if (candidates.length === 0) return null;

  const targetLower = config.label.toLowerCase();

  // 1. Exact destination status name match (e.g. "In Progress" / "Done")
  const exactTo = candidates.find((t) => t.to?.name?.trim().toLowerCase() === targetLower);
  if (exactTo) return exactTo;

  // 2. Exact transition name match
  const exactName = candidates.find((t) => t.name?.trim().toLowerCase() === targetLower);
  if (exactName) return exactName;

  // 3. Preferred status names within target statusCategory
  const inCategory = candidates.filter((t) => t.to?.statusCategory?.key === config.categoryKey);
  const preferredTo = inCategory.find((t) =>
    config.preferredStatusNames.includes(t.to?.name?.trim().toLowerCase() || '')
  );
  if (preferredTo) return preferredTo;

  // 4. Preferred transition names within target statusCategory
  const preferredName = inCategory.find((t) =>
    config.preferredTransitionNames.includes(t.name?.trim().toLowerCase() || '')
  );
  if (preferredName) return preferredName;

  // 5. Fallback to any transition in target statusCategory (skip if already in that category to avoid lateral hops)
  if (currentStatus?.statusCategory?.key !== config.categoryKey && inCategory.length > 0) {
    return inCategory[0];
  }

  return null;
}

export interface JiraSearchJqlResponse {
  issues: JiraIssue[];
  nextPageToken?: string;
  isLast?: boolean;
}

export interface MyAssignedTasksResult {
  issues: JiraIssue[];
  nextPageToken?: string;
  isLast: boolean;
  totalCount?: number;
}

const ASSIGNED_TASK_FIELDS = [
  'summary',
  'status',
  'priority',
  'duedate',
  'created',
  'updated',
  'assignee',
  'reporter',
  'parent',
  'project',
  'components',
];

const VALID_JQL_FIELD_REGEX = /^(cf\[\d+\]|[A-Za-z_][A-Za-z0-9_]*|"[^"\\\r\n]+")$/;

function buildAssignedSubtasksJql(filter: MyAssignedTasksFilter): {
  jqlWhere: string;
  jqlWithOrder: string;
} {
  const {
    projectKey,
    statusCategory,
    priorityName,
    startDate,
    endDate,
    issueStartDate,
    startDateJqlField,
    searchQuery,
  } = filter;

  const jqlParts: string[] = [
    'assignee = currentUser()',
    'issuetype in subTaskIssueTypes()',
  ];

  if (projectKey && projectKey.trim()) {
    jqlParts.push(`project = "${projectKey.trim().toUpperCase()}"`);
  }

  if (statusCategory && statusCategory !== 'all') {
    if (statusCategory === 'done') {
      jqlParts.push('statusCategory = Done');
    } else if (statusCategory === 'indeterminate') {
      jqlParts.push('statusCategory = "In Progress"');
    } else if (statusCategory === 'new') {
      jqlParts.push('statusCategory = "To Do"');
    }
  }

  if (priorityName && priorityName !== 'all') {
    jqlParts.push(`priority = "${priorityName.trim()}"`);
  }

  const isoDateRegex = /^\d{4}-\d{2}-\d{2}$/;
  const cleanStart = startDate?.trim() || '';
  const cleanEnd = endDate?.trim() || '';

  if (isoDateRegex.test(cleanStart)) {
    jqlParts.push(`duedate >= "${cleanStart}"`);
  }

  if (isoDateRegex.test(cleanEnd)) {
    jqlParts.push(`duedate <= "${cleanEnd}"`);
  }

  const cleanIssueStart = issueStartDate?.trim() || '';
  const cleanStartField = startDateJqlField?.trim() || '';
  if (isoDateRegex.test(cleanIssueStart) && VALID_JQL_FIELD_REGEX.test(cleanStartField)) {
    const parsed = parse(cleanIssueStart, 'yyyy-MM-dd', new Date());
    if (isValid(parsed)) {
      const nextDay = format(addDays(parsed, 1), 'yyyy-MM-dd');
      jqlParts.push(`(${cleanStartField} >= "${cleanIssueStart}" AND ${cleanStartField} < "${nextDay}")`);
    }
  }

  if (searchQuery && searchQuery.trim()) {
    const clean = searchQuery.trim().replace(/["\\]/g, '');
    jqlParts.push(`(summary ~ "${clean}*" OR key = "${clean.toUpperCase()}")`);
  }

  const jqlWhere = jqlParts.join(' AND ');
  return {
    jqlWhere,
    jqlWithOrder: `${jqlWhere} ORDER BY duedate ASC, created DESC`,
  };
}

export const jiraIssues = {
  async getIssue(issueKey: string): Promise<JiraIssue> {
    const key = issueKey.trim().toUpperCase();
    return JiraHttpClient.get<JiraIssue>(
      `/issue/${key}?fields=summary,issuetype,subtasks,project,status,priority,duedate,assignee,reporter,components,created`
    );
  },

  async verifyParentStory(storyKey: string): Promise<{
    isValid: boolean;
    issue?: JiraIssue;
    errorMessage?: string;
  }> {
    try {
      const issue = await this.getIssue(storyKey);

      // Check if parent is itself a subtask (Subtask cannot be parent of another Subtask)
      if (issue.fields.issuetype?.subtask) {
        return {
          isValid: false,
          issue,
          errorMessage: `Parent issue "${storyKey}" is already a Subtask. A Subtask cannot be a parent of another Subtask.`,
        };
      }

      return { isValid: true, issue };
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Unknown error';
      return {
        isValid: false,
        errorMessage: `Story "${storyKey}" not found or inaccessible: ${msg}`,
      };
    }
  },

  async createSubtask(params: CreateSubtaskParams): Promise<{ id: string; key: string; self: string }> {
    const fieldsPayload: Record<string, unknown> = {
      project: { key: params.projectKey.toUpperCase() },
      parent: { key: params.parentKey.toUpperCase() },
      issuetype: { id: params.subtaskTypeId },
      summary: params.summary.trim(),
      assignee: { accountId: params.assigneeAccountId },
      duedate: params.dueDate,
    };

    if (params.reporterAccountId) {
      fieldsPayload.reporter = { accountId: params.reporterAccountId };
    }

    if (params.priorityId) {
      fieldsPayload.priority = { id: params.priorityId };
    }

    if (params.componentIds && params.componentIds.length > 0) {
      fieldsPayload.components = params.componentIds.map((id) => ({ id }));
    }

    // Start Date custom field mapping
    if (params.startDate && params.startDateFieldId) {
      fieldsPayload[params.startDateFieldId] = params.startDate;
    }

    // Convert plain text description to Atlassian Document Format (ADF) for Jira Cloud API v3
    if (params.description && params.description.trim()) {
      fieldsPayload.description = {
        type: 'doc',
        version: 1,
        content: [
          {
            type: 'paragraph',
            content: [
              {
                type: 'text',
                text: params.description.trim(),
              },
            ],
          },
        ],
      };
    }

    // IMPORTANT: Estimasi (jam) is intentionally omitted from fieldsPayload

    return JiraHttpClient.post<{ id: string; key: string; self: string }>('/issue', {
      fields: fieldsPayload,
    });
  },

  /**
   * Strictly READ-ONLY retrieval of assigned subtasks via Jira Cloud /rest/api/3/search/jql (CHANGE-2046)
   */
  async getMyAssignedSubtasks(filter: MyAssignedTasksFilter = {}): Promise<MyAssignedTasksResult> {
    const { nextPageToken, maxResults = 25, includeCount = false, extraFields } = filter;
    const { jqlWhere, jqlWithOrder } = buildAssignedSubtasksJql(filter);
    const fields =
      extraFields && extraFields.length > 0
        ? Array.from(new Set([...ASSIGNED_TASK_FIELDS, ...extraFields.filter(Boolean)]))
        : ASSIGNED_TASK_FIELDS;

    const body: {
      jql: string;
      maxResults: number;
      fields: string[];
      nextPageToken?: string;
    } = {
      jql: jqlWithOrder,
      maxResults,
      fields,
    };

    if (nextPageToken) {
      body.nextPageToken = nextPageToken;
    }

    const searchPromise = JiraHttpClient.post<JiraSearchJqlResponse>('/search/jql', body);

    const countPromise =
      includeCount && !nextPageToken
        ? JiraHttpClient.post<{ count: number }>('/search/approximate-count', {
            jql: jqlWhere,
          }).catch(() => null)
        : Promise.resolve(null);

    const [searchRes, countRes] = await Promise.all([searchPromise, countPromise]);

    const issues = searchRes.issues || [];
    const hasNext = Boolean(searchRes.nextPageToken) && searchRes.isLast !== true;

    return {
      issues,
      nextPageToken: hasNext ? searchRes.nextPageToken : undefined,
      isLast: searchRes.isLast ?? !hasNext,
      totalCount: typeof countRes?.count === 'number' ? countRes.count : undefined,
    };
  },

  /**
   * Fetches all assigned subtasks across pages using nextPageToken for Dashboard summaries.
   */
  async getAllMyAssignedSubtasks(maxTotal = 500): Promise<JiraIssue[]> {
    const allIssues: JiraIssue[] = [];
    let nextPageToken: string | undefined = undefined;
    const pageLimit = 100;

    while (allIssues.length < maxTotal) {
      const page = await this.getMyAssignedSubtasks({
        maxResults: Math.min(pageLimit, maxTotal - allIssues.length),
        nextPageToken,
      });

      allIssues.push(...page.issues);

      if (page.isLast || !page.nextPageToken || page.issues.length === 0) {
        break;
      }

      nextPageToken = page.nextPageToken;
    }

    return allIssues;
  },

  async getIssueTransitions(issueKey: string): Promise<JiraIssueTransition[]> {
    const key = issueKey.trim().toUpperCase();
    const res = await JiraHttpClient.get<JiraTransitionsResponse>(`/issue/${key}/transitions`);
    return res.transitions || [];
  },

  async transitionIssue(issueKey: string, transitionId: string): Promise<void> {
    const key = issueKey.trim().toUpperCase();
    await JiraHttpClient.post<void>(`/issue/${key}/transitions`, {
      transition: { id: transitionId },
    });
  },

  /**
   * Transitions multiple Jira issues to "In Progress" or "Done" with controlled concurrency.
   */
  async bulkTransitionIssues(
    issues: JiraIssue[],
    target: BulkTargetStatus,
    options: {
      concurrency?: number;
      onProgress?: (progress: BulkTransitionProgress) => void;
    } = {}
  ): Promise<BulkTransitionItemResult[]> {
    const concurrency = Math.max(1, Math.min(options.concurrency || 3, 5));
    const config = TARGET_STATUS_CONFIG[target];
    const results: BulkTransitionItemResult[] = new Array(issues.length);

    let nextIndex = 0;
    let completed = 0;
    let updated = 0;
    let skipped = 0;
    let failed = 0;

    const emitProgress = (currentIssueKey?: string) => {
      options.onProgress?.({
        total: issues.length,
        completed,
        updated,
        skipped,
        failed,
        currentIssueKey,
      });
    };

    const processOne = async (issue: JiraIssue): Promise<BulkTransitionItemResult> => {
      const currentStatus = issue.fields.status;
      const fromStatus = currentStatus?.name || 'Unknown';

      if (isIssueAtTargetStatus(issue, target)) {
        return {
          issueKey: issue.key,
          summary: issue.fields.summary,
          fromStatus,
          outcome: 'SKIPPED',
          message: `Already in "${fromStatus}"`,
        };
      }

      try {
        const transitions = await this.getIssueTransitions(issue.key);
        const match = findTargetTransition(transitions, target, currentStatus);

        if (!match) {
          if (currentStatus?.statusCategory?.key === config.categoryKey) {
            return {
              issueKey: issue.key,
              summary: issue.fields.summary,
              fromStatus,
              outcome: 'SKIPPED',
              message: `Already in "${fromStatus}"`,
            };
          }

          const availableNames = transitions.map((t) => t.to?.name || t.name).filter(Boolean);
          return {
            issueKey: issue.key,
            summary: issue.fields.summary,
            fromStatus,
            outcome: 'FAILED',
            message: availableNames.length
              ? `No transition to "${config.label}" from "${fromStatus}" (available: ${availableNames.join(', ')})`
              : `No transitions available from "${fromStatus}"`,
          };
        }

        await this.transitionIssue(issue.key, match.id);
        const toStatus = match.to?.name || config.label;
        return {
          issueKey: issue.key,
          summary: issue.fields.summary,
          fromStatus,
          toStatus,
          outcome: 'UPDATED',
          message: `${fromStatus} -> ${toStatus}`,
        };
      } catch (err: unknown) {
        return {
          issueKey: issue.key,
          summary: issue.fields.summary,
          fromStatus,
          outcome: 'FAILED',
          message: err instanceof Error ? err.message : 'Failed to transition issue',
        };
      }
    };

    const worker = async () => {
      while (nextIndex < issues.length) {
        const idx = nextIndex++;
        const issue = issues[idx];
        emitProgress(issue.key);

        const itemResult = await processOne(issue);
        results[idx] = itemResult;

        completed++;
        if (itemResult.outcome === 'UPDATED') updated++;
        else if (itemResult.outcome === 'SKIPPED') skipped++;
        else failed++;

        emitProgress(issue.key);
      }
    };

    const workerCount = Math.min(concurrency, issues.length);
    await Promise.all(Array.from({ length: workerCount }, () => worker()));
    return results;
  },
};

export function isIssueAtTargetStatus(issue: JiraIssue, target: BulkTargetStatus): boolean {
  const statusName = issue.fields.status?.name?.trim().toLowerCase() || '';
  const categoryKey = issue.fields.status?.statusCategory?.key;
  if (target === 'done') {
    return categoryKey === 'done' || statusName === 'done';
  }
  return statusName === 'in progress' || statusName === 'in-progress';
}
