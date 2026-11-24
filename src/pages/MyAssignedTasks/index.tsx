import React, { useState, useMemo, useEffect } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useJiraAuth } from '@/hooks/useJiraAuth';
import {
  jiraIssues,
  isIssueAtTargetStatus,
  type BulkTargetStatus,
  type BulkTransitionItemResult,
  type BulkTransitionProgress,
} from '@/services/jira/issues';
import { jiraFields } from '@/services/jira/fields';
import { settingsRepo } from '@/services/storage/settingsRepo';
import type { JiraIssue } from '@/types/jira';
import { Card, CardContent } from '@/components/ui/card';
import { Table, TableHeader, TableRow, TableHead, TableBody, TableCell } from '@/components/ui/table';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Checkbox } from '@/components/ui/checkbox';
import { Progress } from '@/components/ui/progress';
import { Alert, AlertTitle, AlertDescription } from '@/components/ui/alert';
import { CustomSelect, type SelectOption } from '@/components/ui/radix-select';
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogFooter,
} from '@/components/ui/dialog';
import { isTaskOverdue } from '@/utils/dates';
import {
  CheckSquare,
  Search,
  RefreshCw,
  ExternalLink,
  AlertTriangle,
  Loader2,
  Calendar,
  CalendarCheck,
  PlayCircle,
  CheckCircle2,
  XCircle,
  MinusCircle,
  X,
} from 'lucide-react';
import { Link } from 'react-router-dom';
import { format, parseISO } from 'date-fns';

const STATUS_FILTER_OPTIONS: SelectOption[] = [
  { value: 'all', label: 'All Statuses', dotClassName: 'bg-muted-foreground/40' },
  { value: 'new', label: 'To Do', dotClassName: 'bg-slate-400 dark:bg-slate-500' },
  { value: 'indeterminate', label: 'In Progress', dotClassName: 'bg-amber-500' },
  { value: 'done', label: 'Done', dotClassName: 'bg-emerald-500' },
];

type BulkModalState =
  | { phase: 'CONFIRM'; target: BulkTargetStatus; issues: JiraIssue[] }
  | { phase: 'RUNNING'; target: BulkTargetStatus; issues: JiraIssue[]; progress: BulkTransitionProgress }
  | { phase: 'DONE'; target: BulkTargetStatus; issues: JiraIssue[]; results: BulkTransitionItemResult[] };

function getStatusBadgeVariant(categoryKey?: string): 'success' | 'warning' | 'secondary' {
  if (categoryKey === 'done') return 'success';
  if (categoryKey === 'indeterminate') return 'warning';
  return 'secondary';
}

function getIssueStartDate(issue: JiraIssue, startDateFieldId?: string | null): string | null {
  const raw =
    (startDateFieldId ? issue.fields[startDateFieldId] : undefined) ?? issue.fields.startDate;
  if (typeof raw !== 'string') return null;
  const match = raw.trim().match(/^\d{4}-\d{2}-\d{2}/);
  return match ? match[0] : null;
}

export const MyAssignedTasksPage: React.FC = () => {
  const { isConnected, user, siteUrl, cloudId } = useJiraAuth();
  const queryClient = useQueryClient();

  // Filters
  const [searchQuery, setSearchQuery] = useState('');
  const [selectedStatusCategory, setSelectedStatusCategory] = useState<string>('all');
  const [startDateFilter, setStartDateFilter] = useState<string>('');
  const [endDateFilter, setEndDateFilter] = useState<string>('');
  const [startDateTodayOnly, setStartDateTodayOnly] = useState<boolean>(false);
  const [overdueOnly, setOverdueOnly] = useState<boolean>(false);
  const pageSize = 25;
  const [pageIndex, setPageIndex] = useState<number>(0);
  const [pageTokens, setPageTokens] = useState<Array<string | undefined>>([undefined]);
  const [approxTotal, setApproxTotal] = useState<number | undefined>(undefined);

  // Bulk selection & update modal state
  const [selectedKeys, setSelectedKeys] = useState<Set<string>>(new Set());
  const [bulkModal, setBulkModal] = useState<BulkModalState | null>(null);

  const todayIso = format(new Date(), 'yyyy-MM-dd');
  const currentCursor = pageTokens[pageIndex];

  const resetPagination = () => {
    setPageIndex(0);
    setPageTokens([undefined]);
    setApproxTotal(undefined);
  };

  const hasActiveFilters = Boolean(
    searchQuery.trim() ||
      selectedStatusCategory !== 'all' ||
      startDateFilter ||
      endDateFilter ||
      startDateTodayOnly ||
      overdueOnly
  );

  const handleResetAllFilters = () => {
    setSearchQuery('');
    setSelectedStatusCategory('all');
    setStartDateFilter('');
    setEndDateFilter('');
    setStartDateTodayOnly(false);
    setOverdueOnly(false);
    resetPagination();
  };

  // Sorting
  const [sortField, setSortField] = useState<'duedate' | 'created' | 'key'>('duedate');
  const [sortOrder, setSortOrder] = useState<'asc' | 'desc'>('asc');

  // Resolve Jira Start Date custom field (from Settings or auto-discovery)
  const {
    data: startDateFieldInfo,
    isFetched: isStartDateFieldFetched,
  } = useQuery({
    queryKey: ['startDateField', user?.accountId, siteUrl, cloudId],
    queryFn: () => jiraFields.resolveStartDateField(),
    enabled: isConnected,
    staleTime: 0,
  });

  const startDateFieldId = startDateFieldInfo?.fieldId ?? null;
  const startDateJqlClause = startDateFieldInfo?.jqlClause ?? null;
  const missingStartDateField = startDateTodayOnly && isStartDateFieldFetched && !startDateJqlClause;

  // Query Jira Tasks via /rest/api/3/search/jql
  const {
    data,
    isLoading,
    isFetching,
    error,
    refetch,
  } = useQuery({
    queryKey: [
      'myAssignedSubtasks',
      user?.accountId,
      siteUrl,
      cloudId,
      pageIndex,
      currentCursor ?? 'first',
      pageSize,
      selectedStatusCategory,
      startDateFilter,
      endDateFilter,
      startDateTodayOnly,
      startDateTodayOnly ? todayIso : '',
      startDateFieldId ?? '',
      startDateJqlClause ?? '',
      searchQuery,
    ],
    queryFn: () =>
      jiraIssues.getMyAssignedSubtasks({
        nextPageToken: currentCursor,
        maxResults: pageSize,
        statusCategory: selectedStatusCategory,
        startDate: startDateFilter || undefined,
        endDate: endDateFilter || undefined,
        issueStartDate: startDateTodayOnly ? todayIso : undefined,
        startDateJqlField: startDateTodayOnly ? startDateJqlClause || undefined : undefined,
        extraFields: startDateFieldId ? [startDateFieldId] : undefined,
        searchQuery,
        includeCount: pageIndex === 0,
      }),
    enabled:
      isConnected &&
      isStartDateFieldFetched &&
      (!startDateTodayOnly || Boolean(startDateJqlClause)),
  });

  useEffect(() => {
    if (typeof data?.totalCount === 'number') {
      setApproxTotal(data.totalCount);
    }
  }, [data?.totalCount]);

  // Clear selection whenever filters, page, or connection context change
  useEffect(() => {
    setSelectedKeys(new Set());
  }, [
    pageIndex,
    selectedStatusCategory,
    startDateFilter,
    endDateFilter,
    startDateTodayOnly,
    overdueOnly,
    searchQuery,
    siteUrl,
    cloudId,
  ]);

  const rawIssues = data?.issues || [];
  const isLastPage = data ? data.isLast : true;
  const hasNextPage = Boolean(data?.nextPageToken) && !isLastPage;
  const approxTotalPages =
    typeof approxTotal === 'number' && approxTotal > 0
      ? Math.ceil(approxTotal / pageSize)
      : undefined;

  // Client-side filtering & sorting on current page data
  const displayedIssues = useMemo(() => {
    let result = [...rawIssues];

    if (overdueOnly) {
      result = result.filter((issue) =>
        isTaskOverdue(issue.fields.duedate, issue.fields.status.statusCategory.key)
      );
    }

    result.sort((a, b) => {
      if (sortField === 'duedate') {
        const d1 = a.fields.duedate || '9999-99-99';
        const d2 = b.fields.duedate || '9999-99-99';
        return sortOrder === 'asc' ? d1.localeCompare(d2) : d2.localeCompare(d1);
      }
      if (sortField === 'created') {
        const c1 = a.fields.created;
        const c2 = b.fields.created;
        return sortOrder === 'asc' ? c1.localeCompare(c2) : c2.localeCompare(c1);
      }
      return sortOrder === 'asc' ? a.key.localeCompare(b.key) : b.key.localeCompare(a.key);
    });

    return result;
  }, [rawIssues, overdueOnly, sortField, sortOrder]);

  const selectedVisibleIssues = useMemo(
    () => displayedIssues.filter((issue) => selectedKeys.has(issue.key)),
    [displayedIssues, selectedKeys]
  );
  const selectedCount = selectedVisibleIssues.length;
  const allVisibleSelected =
    displayedIssues.length > 0 && selectedCount === displayedIssues.length;
  const someVisibleSelected = selectedCount > 0 && !allVisibleSelected;
  const isBulkRunning = bulkModal?.phase === 'RUNNING';

  const toggleSelectAll = () => {
    if (allVisibleSelected) {
      setSelectedKeys(new Set());
    } else {
      setSelectedKeys(new Set(displayedIssues.map((issue) => issue.key)));
    }
  };

  const toggleSelectIssue = (issueKey: string) => {
    setSelectedKeys((prev) => {
      const next = new Set(prev);
      if (next.has(issueKey)) next.delete(issueKey);
      else next.add(issueKey);
      return next;
    });
  };

  const openBulkModal = (target: BulkTargetStatus) => {
    if (selectedVisibleIssues.length === 0) return;
    setBulkModal({
      phase: 'CONFIRM',
      target,
      issues: selectedVisibleIssues,
    });
  };

  const handleConfirmBulkUpdate = async () => {
    if (!bulkModal || bulkModal.phase !== 'CONFIRM') return;
    const { target, issues } = bulkModal;

    setBulkModal({
      phase: 'RUNNING',
      target,
      issues,
      progress: {
        total: issues.length,
        completed: 0,
        updated: 0,
        skipped: 0,
        failed: 0,
      },
    });

    const settings = await settingsRepo.getSettings().catch(() => null);
    const results = await jiraIssues.bulkTransitionIssues(issues, target, {
      concurrency: settings?.defaultConcurrency || 3,
      onProgress: (progress) => {
        setBulkModal((prev) =>
          prev && prev.phase === 'RUNNING' ? { ...prev, progress } : prev
        );
      },
    });

    setBulkModal({
      phase: 'DONE',
      target,
      issues,
      results,
    });

    const failedKeys = results
      .filter((r) => r.outcome === 'FAILED')
      .map((r) => r.issueKey);
    setSelectedKeys(new Set(failedKeys));

    void queryClient.invalidateQueries({ queryKey: ['myAssignedSubtasks'] });
    void queryClient.invalidateQueries({ queryKey: ['assignedSubtasksSummary'] });
  };

  const toggleSort = (field: 'duedate' | 'created' | 'key') => {
    if (sortField === field) {
      setSortOrder(sortOrder === 'asc' ? 'desc' : 'asc');
    } else {
      setSortField(field);
      setSortOrder('asc');
    }
  };

  const targetLabel = (target: BulkTargetStatus) =>
    target === 'in_progress' ? 'In Progress' : 'Done';

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="flex flex-col md:flex-row md:items-center md:justify-between gap-4">
        <div>
          <h1 className="text-2xl md:text-3xl font-bold tracking-tight">My Assigned Tasks</h1>
          <p className="text-sm text-muted-foreground mt-1">
            Subtasks assigned to {user?.displayName || 'you'} in Jira. Filter tasks and bulk update statuses.
          </p>
        </div>

        <div className="flex items-center gap-2">
          <Button
            variant="outline"
            size="sm"
            onClick={() => {
              resetPagination();
              void refetch();
            }}
            disabled={!isConnected || isFetching}
            className="gap-2 text-xs"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${isFetching ? 'animate-spin' : ''}`} />
            <span>Refresh</span>
          </Button>

          {siteUrl && (
            <a
              href={`${siteUrl}/jira/your-work`}
              target="_blank"
              rel="noreferrer"
            >
              <Button variant="jira" size="sm" className="gap-1.5 text-xs">
                <span>Open Jira Work</span>
                <ExternalLink className="h-3.5 w-3.5" />
              </Button>
            </a>
          )}
        </div>
      </div>

      {!isConnected && (
        <Card className="border-amber-400/40 bg-amber-500/10">
          <CardContent className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 p-4">
            <div className="flex items-start sm:items-center space-x-3">
              <AlertTriangle className="h-5 w-5 text-amber-600 dark:text-amber-400 shrink-0 mt-0.5 sm:mt-0" />
              <div className="text-sm">
                <span className="font-semibold text-foreground">Jira is not connected. </span>
                <span className="text-muted-foreground">
                  Connect your Jira account in Settings to view and update your assigned Subtasks.
                </span>
              </div>
            </div>
            <Link to="/settings" className="shrink-0 w-full sm:w-auto">
              <Button size="sm" variant="jira" className="w-full sm:w-auto">
                Connect Settings
              </Button>
            </Link>
          </CardContent>
        </Card>
      )}

      {/* Filter and Search Bar */}
      <Card>
        <CardContent className="p-4 space-y-3">
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-12 gap-3">
            {/* Search */}
            <div className="sm:col-span-2 lg:col-span-4 relative">
              <Search className="absolute left-3 top-2.5 h-4 w-4 text-muted-foreground" />
              <Input
                placeholder="Search Summary or Key..."
                className="pl-9 pr-8 text-xs h-9 rounded-lg"
                value={searchQuery}
                onChange={(e) => {
                  setSearchQuery(e.target.value);
                  resetPagination();
                }}
              />
              {searchQuery && (
                <button
                  type="button"
                  onClick={() => {
                    setSearchQuery('');
                    resetPagination();
                  }}
                  aria-label="Clear search"
                  className="absolute right-2.5 top-2.5 text-muted-foreground hover:text-foreground"
                >
                  <X className="h-4 w-4" />
                </button>
              )}
            </div>

            {/* Status Category (Custom Radix Dropdown) */}
            <div className="sm:col-span-2 lg:col-span-3">
              <CustomSelect
                ariaLabel="Filter by Status"
                value={selectedStatusCategory}
                onValueChange={(value) => {
                  setSelectedStatusCategory(value);
                  resetPagination();
                }}
                options={STATUS_FILTER_OPTIONS}
                placeholder="All Statuses"
              />
            </div>

            {/* 1-Button Filter: Start Date = Today */}
            <div className="sm:col-span-1 lg:col-span-3 flex items-center">
              <Button
                type="button"
                variant={startDateTodayOnly ? 'jira' : 'outline'}
                size="sm"
                className="w-full h-9 rounded-lg text-xs gap-1.5"
                title={`Filter tasks with Start Date today (${todayIso})`}
                aria-pressed={startDateTodayOnly}
                onClick={() => {
                  setStartDateTodayOnly((prev) => !prev);
                  resetPagination();
                }}
              >
                <CalendarCheck className="h-3.5 w-3.5 shrink-0" />
                <span>Start Date: Today</span>
              </Button>
            </div>

            {/* Overdue filter */}
            <div className="sm:col-span-1 lg:col-span-2 flex items-center">
              <Button
                type="button"
                variant={overdueOnly ? 'destructive' : 'outline'}
                size="sm"
                className="w-full h-9 rounded-lg text-xs gap-1.5"
                aria-pressed={overdueOnly}
                onClick={() => setOverdueOnly(!overdueOnly)}
              >
                <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
                <span>{overdueOnly ? 'Show All' : 'Overdue Only'}</span>
              </Button>
            </div>
          </div>

          {/* Due Date Range Filter Row */}
          <div className="pt-3 border-t flex flex-col lg:flex-row lg:items-center justify-between gap-3">
            <div className="flex flex-col sm:flex-row sm:items-center gap-2.5 flex-1">
              <div className="flex items-center gap-1.5 text-xs font-medium text-muted-foreground shrink-0">
                <Calendar className="h-3.5 w-3.5 text-primary" />
                <span>Due Date Range</span>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 lg:flex lg:items-center gap-2 flex-1">
                <label className="flex items-center h-9 rounded-lg border border-input bg-background px-2.5 text-xs shadow-sm focus-within:ring-2 focus-within:ring-ring/30 focus-within:border-primary">
                  <span className="text-[11px] font-medium text-muted-foreground mr-2 shrink-0 select-none">
                    From
                  </span>
                  <input
                    type="date"
                    aria-label="Due Date From"
                    value={startDateFilter}
                    max={endDateFilter || undefined}
                    onChange={(e) => {
                      const nextStart = e.target.value;
                      setStartDateFilter(nextStart);
                      if (nextStart && endDateFilter && nextStart > endDateFilter) {
                        setEndDateFilter(nextStart);
                      }
                      resetPagination();
                    }}
                    className="w-full bg-transparent text-xs font-mono focus:outline-none [color-scheme:light] dark:[color-scheme:dark]"
                  />
                </label>

                <span className="hidden lg:inline text-muted-foreground text-xs select-none">—</span>

                <label className="flex items-center h-9 rounded-lg border border-input bg-background px-2.5 text-xs shadow-sm focus-within:ring-2 focus-within:ring-ring/30 focus-within:border-primary">
                  <span className="text-[11px] font-medium text-muted-foreground mr-2 shrink-0 select-none">
                    To
                  </span>
                  <input
                    type="date"
                    aria-label="Due Date To"
                    value={endDateFilter}
                    min={startDateFilter || undefined}
                    onChange={(e) => {
                      const nextEnd = e.target.value;
                      setEndDateFilter(nextEnd);
                      if (nextEnd && startDateFilter && nextEnd < startDateFilter) {
                        setStartDateFilter(nextEnd);
                      }
                      resetPagination();
                    }}
                    className="w-full bg-transparent text-xs font-mono focus:outline-none [color-scheme:light] dark:[color-scheme:dark]"
                  />
                </label>

                {(startDateFilter || endDateFilter) && (
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    onClick={() => {
                      setStartDateFilter('');
                      setEndDateFilter('');
                      resetPagination();
                    }}
                    className="h-9 px-2.5 text-xs text-muted-foreground hover:text-foreground gap-1 sm:col-span-2 lg:col-span-1 justify-center"
                  >
                    <X className="h-3.5 w-3.5" />
                    <span>Clear Dates</span>
                  </Button>
                )}
              </div>
            </div>

            {hasActiveFilters && (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                onClick={handleResetAllFilters}
                className="h-8 px-2.5 text-xs text-muted-foreground hover:text-destructive gap-1 self-start lg:self-auto shrink-0"
              >
                <X className="h-3.5 w-3.5" />
                <span>Reset All Filters</span>
              </Button>
            )}
          </div>
        </CardContent>
      </Card>

      {missingStartDateField && (
        <Alert variant="warning">
          <AlertTriangle className="h-4 w-4" />
          <AlertTitle>Start Date Field Not Configured</AlertTitle>
          <AlertDescription className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 text-xs mt-1">
            <span>
              Could not auto-detect your Jira Start Date custom field. Please select it in Settings to filter by Start Date today.
            </span>
            <Link to="/settings" className="underline font-semibold shrink-0">
              Configure in Settings
            </Link>
          </AlertDescription>
        </Alert>
      )}

      {/* Bulk Action Bar */}
      {isConnected && !isLoading && !error && displayedIssues.length > 0 && (
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 px-4 py-3 border rounded-xl bg-card">
          <div className="flex items-center gap-3 text-xs">
            <label className="flex items-center gap-2 cursor-pointer select-none font-medium">
              <Checkbox
                aria-label="Select all visible tasks"
                checked={allVisibleSelected ? true : someVisibleSelected ? 'indeterminate' : false}
                onCheckedChange={toggleSelectAll}
                disabled={isBulkRunning}
              />
              <span>Select all ({displayedIssues.length})</span>
            </label>

            {selectedCount > 0 ? (
              <div className="flex items-center gap-2">
                <Badge variant="info" className="text-[11px]">
                  {selectedCount} selected
                </Badge>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="h-7 px-2 text-xs text-muted-foreground hover:text-foreground"
                  onClick={() => setSelectedKeys(new Set())}
                  disabled={isBulkRunning}
                >
                  Clear
                </Button>
              </div>
            ) : (
              <span className="text-muted-foreground hidden sm:inline">
                Select tasks to bulk update status
              </span>
            )}
          </div>

          <div className="flex items-center gap-2">
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={selectedCount === 0 || isBulkRunning}
              onClick={() => openBulkModal('in_progress')}
              className="flex-1 sm:flex-initial h-8 text-xs gap-1.5 border-amber-500/40 text-amber-700 dark:text-amber-300 hover:bg-amber-500/10"
            >
              <PlayCircle className="h-3.5 w-3.5" />
              <span>Set In Progress</span>
            </Button>

            <Button
              type="button"
              size="sm"
              disabled={selectedCount === 0 || isBulkRunning}
              onClick={() => openBulkModal('done')}
              className="flex-1 sm:flex-initial h-8 text-xs gap-1.5 bg-emerald-600 text-white hover:bg-emerald-700 shadow-sm"
            >
              <CheckCircle2 className="h-3.5 w-3.5" />
              <span>Set Done</span>
            </Button>
          </div>
        </div>
      )}

      {/* Mobile Sort Controls (< md) */}
      <div className="md:hidden flex items-center justify-between gap-2 text-xs">
        <span className="text-muted-foreground font-medium">Sort by:</span>
        <div className="flex items-center gap-1.5">
          {(['duedate', 'created', 'key'] as const).map((field) => (
            <Button
              key={field}
              variant={sortField === field ? 'secondary' : 'outline'}
              size="sm"
              className="h-7 px-2.5 text-[11px]"
              onClick={() => toggleSort(field)}
            >
              {field === 'duedate' ? 'Due Date' : field === 'created' ? 'Created' : 'Key'}
              {sortField === field ? (sortOrder === 'asc' ? ' ↑' : ' ↓') : ''}
            </Button>
          ))}
        </div>
      </div>

      {/* Mobile Task Cards (< md) */}
      <div className="md:hidden space-y-3">
        {isLoading ? (
          <div className="border rounded-xl bg-card p-8 flex items-center justify-center gap-2 text-xs text-muted-foreground">
            <Loader2 className="h-4 w-4 animate-spin text-primary" />
            <span>Loading assigned subtasks from Jira...</span>
          </div>
        ) : error ? (
          <div className="border rounded-xl bg-card p-6 text-center text-destructive text-xs">
            Error loading Jira tasks: {error instanceof Error ? error.message : 'Unknown'}
          </div>
        ) : displayedIssues.length === 0 ? (
          <div className="border rounded-xl bg-card p-8 text-center text-muted-foreground text-xs space-y-2">
            <CheckSquare className="h-6 w-6 mx-auto text-muted-foreground/50" />
            <p>No assigned subtasks match your criteria.</p>
          </div>
        ) : (
          displayedIssues.map((issue) => {
            const isOverdue = isTaskOverdue(
              issue.fields.duedate,
              issue.fields.status.statusCategory.key
            );
            const isSelected = selectedKeys.has(issue.key);
            const parentKey = issue.fields.parent?.key;
            const issueStartDate = getIssueStartDate(issue, startDateFieldId);

            return (
              <Card
                key={issue.id}
                className={`${isOverdue ? 'border-destructive/40 bg-destructive/5' : ''} ${
                  isSelected ? 'ring-1 ring-primary border-primary/60' : ''
                }`}
              >
                <CardContent className="p-3.5 space-y-2.5">
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-2.5 min-w-0 font-mono text-xs">
                      <Checkbox
                        aria-label={`Select ${issue.key}`}
                        checked={isSelected}
                        onCheckedChange={() => toggleSelectIssue(issue.key)}
                        disabled={isBulkRunning}
                      />
                      {siteUrl ? (
                        <a
                          href={`${siteUrl}/browse/${issue.key}`}
                          target="_blank"
                          rel="noreferrer"
                          className="font-semibold text-primary hover:underline truncate"
                        >
                          {issue.key}
                        </a>
                      ) : (
                        <span className="font-semibold text-primary truncate">{issue.key}</span>
                      )}
                      {parentKey && (
                        <span className="text-[11px] text-muted-foreground truncate">
                          ({parentKey})
                        </span>
                      )}
                    </div>

                    <Badge
                      variant={getStatusBadgeVariant(issue.fields.status.statusCategory.key)}
                      className="text-[10px] shrink-0"
                    >
                      {issue.fields.status.name}
                    </Badge>
                  </div>

                  <p className="text-xs font-medium text-foreground break-words">
                    {issue.fields.summary}
                  </p>

                  <div className="grid grid-cols-2 gap-x-3 gap-y-1 text-[11px] text-muted-foreground">
                    <div className="font-mono">
                      <span className="opacity-75 font-sans">Start: </span>
                      <span
                        className={
                          issueStartDate === todayIso
                            ? 'text-primary font-semibold'
                            : 'text-foreground'
                        }
                      >
                        {issueStartDate || '—'}
                      </span>
                    </div>
                    <div className="font-mono">
                      <span className="opacity-75 font-sans">Due: </span>
                      {issue.fields.duedate ? (
                        <span
                          className={
                            isOverdue
                              ? 'text-destructive font-semibold inline-flex items-center gap-1'
                              : 'text-foreground'
                          }
                        >
                          {isOverdue && <AlertTriangle className="h-3 w-3 shrink-0" />}
                          {issue.fields.duedate}
                        </span>
                      ) : (
                        <span>No due date</span>
                      )}
                    </div>
                    <div>
                      <span className="opacity-75">Priority: </span>
                      <span className="text-foreground">{issue.fields.priority?.name || '—'}</span>
                    </div>
                    <div className="truncate">
                      <span className="opacity-75">Comp: </span>
                      <span className="text-foreground">
                        {issue.fields.components && issue.fields.components.length > 0
                          ? issue.fields.components.map((c) => c.name).join(', ')
                          : '—'}
                      </span>
                    </div>
                    <div className="truncate col-span-2">
                      <span className="opacity-75">Assignee: </span>
                      <span className="text-foreground">{issue.fields.assignee?.displayName || 'Unassigned'}</span>
                    </div>
                  </div>

                  {siteUrl && (
                    <div className="flex items-center justify-between pt-1.5 border-t text-[11px] text-muted-foreground">
                      <span className="font-mono">
                        Created {format(parseISO(issue.fields.created), 'yyyy-MM-dd')}
                      </span>
                      <a
                        href={`${siteUrl}/browse/${issue.key}`}
                        target="_blank"
                        rel="noreferrer"
                        className="text-primary hover:underline inline-flex items-center gap-1 font-medium"
                      >
                        <span>Open in Jira</span>
                        <ExternalLink className="h-3 w-3" />
                      </a>
                    </div>
                  )}
                </CardContent>
              </Card>
            );
          })
        )}
      </div>

      {/* Desktop Tasks Table (>= md) */}
      <div className="hidden md:block border rounded-xl bg-card overflow-hidden">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead className="w-10">
                <Checkbox
                  aria-label="Select all tasks on page"
                  checked={allVisibleSelected ? true : someVisibleSelected ? 'indeterminate' : false}
                  onCheckedChange={toggleSelectAll}
                  disabled={isLoading || displayedIssues.length === 0 || isBulkRunning}
                />
              </TableHead>
              <TableHead
                className="w-28 cursor-pointer select-none hover:text-foreground"
                onClick={() => toggleSort('key')}
              >
                <div className="flex items-center gap-1">
                  <span>Issue Key</span>
                  {sortField === 'key' && <span>{sortOrder === 'asc' ? '↑' : '↓'}</span>}
                </div>
              </TableHead>
              <TableHead className="w-28">Parent Story</TableHead>
              <TableHead className="min-w-[220px]">Subtask Summary</TableHead>
              <TableHead className="w-28">Status</TableHead>
              <TableHead className="w-24">Priority</TableHead>
              <TableHead className="w-28">Start Date</TableHead>
              <TableHead
                className="w-28 cursor-pointer select-none hover:text-foreground"
                onClick={() => toggleSort('duedate')}
              >
                <div className="flex items-center gap-1">
                  <span>Due Date</span>
                  {sortField === 'duedate' && <span>{sortOrder === 'asc' ? '↑' : '↓'}</span>}
                </div>
              </TableHead>
              <TableHead className="w-32">Components</TableHead>
              <TableHead className="w-28">Assignee</TableHead>
              <TableHead
                className="w-28 cursor-pointer select-none hover:text-foreground"
                onClick={() => toggleSort('created')}
              >
                <div className="flex items-center gap-1">
                  <span>Created</span>
                  {sortField === 'created' && <span>{sortOrder === 'asc' ? '↑' : '↓'}</span>}
                </div>
              </TableHead>
              <TableHead className="w-16 text-center">Jira</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {isLoading ? (
              <TableRow>
                <TableCell colSpan={12} className="h-36 text-center">
                  <div className="flex items-center justify-center gap-2 text-xs text-muted-foreground">
                    <Loader2 className="h-4 w-4 animate-spin text-primary" />
                    <span>Loading assigned subtasks from Jira...</span>
                  </div>
                </TableCell>
              </TableRow>
            ) : error ? (
              <TableRow>
                <TableCell colSpan={12} className="h-36 text-center text-destructive text-xs">
                  Error loading Jira tasks: {error instanceof Error ? error.message : 'Unknown'}
                </TableCell>
              </TableRow>
            ) : displayedIssues.length === 0 ? (
              <TableRow>
                <TableCell colSpan={12} className="h-36 text-center text-muted-foreground text-xs space-y-2">
                  <CheckSquare className="h-6 w-6 mx-auto text-muted-foreground/50" />
                  <p>No assigned subtasks match your criteria.</p>
                </TableCell>
              </TableRow>
            ) : (
              displayedIssues.map((issue) => {
                const isOverdue = isTaskOverdue(
                  issue.fields.duedate,
                  issue.fields.status.statusCategory.key
                );
                const isSelected = selectedKeys.has(issue.key);
                const parentKey = issue.fields.parent?.key;
                const issueStartDate = getIssueStartDate(issue, startDateFieldId);

                return (
                  <TableRow
                    key={issue.id}
                    data-state={isSelected ? 'selected' : undefined}
                    className={isOverdue ? 'bg-destructive/5 hover:bg-destructive/10' : ''}
                  >
                    <TableCell>
                      <Checkbox
                        aria-label={`Select ${issue.key}`}
                        checked={isSelected}
                        onCheckedChange={() => toggleSelectIssue(issue.key)}
                        disabled={isBulkRunning}
                      />
                    </TableCell>

                    <TableCell className="font-mono text-xs font-semibold text-primary">
                      {siteUrl ? (
                        <a
                          href={`${siteUrl}/browse/${issue.key}`}
                          target="_blank"
                          rel="noreferrer"
                          className="hover:underline flex items-center gap-1"
                        >
                          <span>{issue.key}</span>
                        </a>
                      ) : (
                        <span>{issue.key}</span>
                      )}
                    </TableCell>

                    <TableCell className="font-mono text-xs text-muted-foreground">
                      {parentKey ? (
                        siteUrl ? (
                          <a
                            href={`${siteUrl}/browse/${parentKey}`}
                            target="_blank"
                            rel="noreferrer"
                            className="hover:underline"
                          >
                            {parentKey}
                          </a>
                        ) : (
                          parentKey
                        )
                      ) : (
                        '—'
                      )}
                    </TableCell>

                    <TableCell className="text-xs font-medium max-w-[260px] truncate" title={issue.fields.summary}>
                      {issue.fields.summary}
                    </TableCell>

                    <TableCell>
                      <Badge
                        variant={getStatusBadgeVariant(issue.fields.status.statusCategory.key)}
                        className="text-[10px]"
                      >
                        {issue.fields.status.name}
                      </Badge>
                    </TableCell>

                    <TableCell className="text-xs">{issue.fields.priority?.name || '—'}</TableCell>

                    <TableCell className="text-xs font-mono whitespace-nowrap">
                      {issueStartDate ? (
                        <span
                          className={
                            issueStartDate === todayIso
                              ? 'text-primary font-semibold'
                              : 'text-muted-foreground'
                          }
                        >
                          {issueStartDate}
                        </span>
                      ) : (
                        <span className="text-muted-foreground/60">—</span>
                      )}
                    </TableCell>

                    <TableCell className="text-xs font-mono whitespace-nowrap">
                      {issue.fields.duedate ? (
                        <span
                          className={
                            isOverdue
                              ? 'text-destructive font-semibold flex items-center gap-1'
                              : 'text-muted-foreground'
                          }
                        >
                          {isOverdue && <AlertTriangle className="h-3 w-3" />}
                          {issue.fields.duedate}
                        </span>
                      ) : (
                        <span className="text-muted-foreground/60">No due date</span>
                      )}
                    </TableCell>

                    <TableCell className="text-xs truncate max-w-[120px]">
                      {issue.fields.components && issue.fields.components.length > 0
                        ? issue.fields.components.map((c) => c.name).join(', ')
                        : '—'}
                    </TableCell>

                    <TableCell className="text-xs truncate max-w-[120px]" title={issue.fields.assignee?.displayName}>
                      {issue.fields.assignee?.displayName || 'Unassigned'}
                    </TableCell>

                    <TableCell className="text-xs font-mono text-muted-foreground whitespace-nowrap">
                      {format(parseISO(issue.fields.created), 'yyyy-MM-dd')}
                    </TableCell>

                    <TableCell className="text-center">
                      {siteUrl && (
                        <a
                          href={`${siteUrl}/browse/${issue.key}`}
                          target="_blank"
                          rel="noreferrer"
                          className="p-1 text-muted-foreground hover:text-primary inline-block"
                          title="Open Subtask in Jira"
                        >
                          <ExternalLink className="h-3.5 w-3.5" />
                        </a>
                      )}
                    </TableCell>
                  </TableRow>
                );
              })
            )}
          </TableBody>
        </Table>
      </div>

      {/* Pagination Toolbar */}
      {(pageIndex > 0 || hasNextPage || (approxTotal !== undefined && approxTotal > 0)) && (
        <div className="flex flex-col sm:flex-row items-center justify-between gap-2 px-4 py-3 border rounded-xl bg-card text-xs">
          <span className="text-muted-foreground">
            Page {pageIndex + 1}
            {approxTotalPages ? ` of ~${approxTotalPages}` : ''}
            {typeof approxTotal === 'number' ? ` (~${approxTotal} total tasks)` : ''}
          </span>
          <div className="flex items-center space-x-2">
            <Button
              variant="outline"
              size="sm"
              className="h-8 sm:h-7 text-xs"
              disabled={pageIndex === 0 || isFetching}
              onClick={() => setPageIndex((p) => Math.max(0, p - 1))}
            >
              Previous
            </Button>
            <Button
              variant="outline"
              size="sm"
              className="h-8 sm:h-7 text-xs"
              disabled={!hasNextPage || isFetching}
              onClick={() => {
                if (!data?.nextPageToken) return;
                const nextToken = data.nextPageToken;
                setPageTokens((prev) => {
                  const next = prev.slice(0, pageIndex + 1);
                  next.push(nextToken);
                  return next;
                });
                setPageIndex((p) => p + 1);
              }}
            >
              Next
            </Button>
          </div>
        </div>
      )}

      {/* Bulk Status Update Dialog */}
      {bulkModal && (
        <Dialog
          open={Boolean(bulkModal)}
          onOpenChange={(open) => {
            if (!open && bulkModal.phase !== 'RUNNING') {
              setBulkModal(null);
            }
          }}
        >
          <DialogContent className="max-w-xl">
            {bulkModal.phase === 'CONFIRM' && (() => {
              const label = targetLabel(bulkModal.target);
              const actionableCount = bulkModal.issues.filter(
                (i) => !isIssueAtTargetStatus(i, bulkModal.target)
              ).length;

              return (
                <>
                  <DialogHeader>
                    <DialogTitle className="text-base font-bold flex items-center gap-2">
                      <span>Bulk Update Status to</span>
                      <Badge variant={bulkModal.target === 'done' ? 'success' : 'warning'}>
                        {label}
                      </Badge>
                    </DialogTitle>
                    <DialogDescription className="text-xs">
                      {bulkModal.issues.length} task{bulkModal.issues.length > 1 ? 's' : ''} selected.
                      {actionableCount < bulkModal.issues.length &&
                        ` ${bulkModal.issues.length - actionableCount} already in "${label}" will be skipped.`}
                    </DialogDescription>
                  </DialogHeader>

                  <div className="max-h-60 overflow-y-auto divide-y border rounded-lg text-xs">
                    {bulkModal.issues.map((issue) => {
                      const alreadyThere = isIssueAtTargetStatus(issue, bulkModal.target);
                      return (
                        <div
                          key={issue.id}
                          className="p-2.5 flex items-center justify-between gap-2"
                        >
                          <div className="min-w-0 flex-1">
                            <div className="flex items-center gap-2">
                              <span className="font-mono font-semibold text-primary">
                                {issue.key}
                              </span>
                              {alreadyThere && (
                                <span className="text-[10px] text-muted-foreground">
                                  (will skip)
                                </span>
                              )}
                            </div>
                            <p className="truncate text-muted-foreground mt-0.5">
                              {issue.fields.summary}
                            </p>
                          </div>
                          <Badge
                            variant={getStatusBadgeVariant(issue.fields.status.statusCategory.key)}
                            className="text-[10px] shrink-0"
                          >
                            {issue.fields.status.name}
                          </Badge>
                        </div>
                      );
                    })}
                  </div>

                  <DialogFooter className="pt-2">
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      onClick={() => setBulkModal(null)}
                    >
                      Cancel
                    </Button>
                    <Button
                      type="button"
                      variant={bulkModal.target === 'done' ? 'default' : 'jira'}
                      size="sm"
                      disabled={actionableCount === 0}
                      onClick={() => void handleConfirmBulkUpdate()}
                      className={
                        bulkModal.target === 'done'
                          ? 'bg-emerald-600 text-white hover:bg-emerald-700'
                          : ''
                      }
                    >
                      {actionableCount === 0
                        ? `Already ${label}`
                        : `Update ${actionableCount} Task${actionableCount > 1 ? 's' : ''}`}
                    </Button>
                  </DialogFooter>
                </>
              );
            })()}

            {bulkModal.phase === 'RUNNING' && (
              <>
                <DialogHeader>
                  <DialogTitle className="text-base font-bold flex items-center gap-2">
                    <Loader2 className="h-4 w-4 animate-spin text-primary" />
                    <span>Updating Tasks to &quot;{targetLabel(bulkModal.target)}&quot;...</span>
                  </DialogTitle>
                  <DialogDescription className="text-xs font-mono">
                    {bulkModal.progress.currentIssueKey
                      ? `Processing ${bulkModal.progress.currentIssueKey}...`
                      : 'Preparing transitions...'}
                  </DialogDescription>
                </DialogHeader>

                <div className="space-y-3 py-2">
                  <div className="flex items-center justify-between text-xs font-mono">
                    <span>
                      {bulkModal.progress.completed} / {bulkModal.progress.total}
                    </span>
                    <span>
                      {Math.round(
                        (bulkModal.progress.completed / Math.max(1, bulkModal.progress.total)) * 100
                      )}
                      %
                    </span>
                  </div>
                  <Progress
                    value={
                      (bulkModal.progress.completed / Math.max(1, bulkModal.progress.total)) * 100
                    }
                    className="h-2"
                  />
                  <div className="grid grid-cols-3 gap-2 text-center text-xs pt-1">
                    <div className="p-2 rounded bg-emerald-500/10 text-emerald-700 dark:text-emerald-400 font-semibold">
                      Updated: {bulkModal.progress.updated}
                    </div>
                    <div className="p-2 rounded bg-muted text-muted-foreground font-semibold">
                      Skipped: {bulkModal.progress.skipped}
                    </div>
                    <div className="p-2 rounded bg-destructive/10 text-destructive font-semibold">
                      Failed: {bulkModal.progress.failed}
                    </div>
                  </div>
                </div>
              </>
            )}

            {bulkModal.phase === 'DONE' && (() => {
              const updatedCount = bulkModal.results.filter((r) => r.outcome === 'UPDATED').length;
              const skippedCount = bulkModal.results.filter((r) => r.outcome === 'SKIPPED').length;
              const failedCount = bulkModal.results.filter((r) => r.outcome === 'FAILED').length;

              return (
                <>
                  <DialogHeader>
                    <DialogTitle className="text-base font-bold flex items-center gap-2">
                      {failedCount === 0 ? (
                        <CheckCircle2 className="h-5 w-5 text-emerald-600 dark:text-emerald-400" />
                      ) : (
                        <AlertTriangle className="h-5 w-5 text-amber-600 dark:text-amber-400" />
                      )}
                      <span>Bulk Status Update Complete</span>
                    </DialogTitle>
                    <DialogDescription className="text-xs">
                      Target status: {targetLabel(bulkModal.target)}
                    </DialogDescription>
                  </DialogHeader>

                  <div className="grid grid-cols-3 gap-2 text-center text-xs">
                    <div className="p-2.5 rounded-lg bg-emerald-500/10 text-emerald-700 dark:text-emerald-400 font-semibold">
                      Updated: {updatedCount}
                    </div>
                    <div className="p-2.5 rounded-lg bg-muted/60 text-muted-foreground font-semibold">
                      Skipped: {skippedCount}
                    </div>
                    <div className="p-2.5 rounded-lg bg-destructive/10 text-destructive font-semibold">
                      Failed: {failedCount}
                    </div>
                  </div>

                  <div className="max-h-64 overflow-y-auto divide-y border rounded-lg text-xs">
                    {bulkModal.results.map((r) => (
                      <div key={r.issueKey} className="p-2.5 space-y-1">
                        <div className="flex items-center justify-between gap-2">
                          <span className="font-mono font-semibold text-primary">{r.issueKey}</span>
                          <Badge
                            variant={
                              r.outcome === 'UPDATED'
                                ? 'success'
                                : r.outcome === 'SKIPPED'
                                ? 'secondary'
                                : 'destructive'
                            }
                            className="text-[10px] gap-1"
                          >
                            {r.outcome === 'UPDATED' && <CheckCircle2 className="h-2.5 w-2.5" />}
                            {r.outcome === 'SKIPPED' && <MinusCircle className="h-2.5 w-2.5" />}
                            {r.outcome === 'FAILED' && <XCircle className="h-2.5 w-2.5" />}
                            <span>{r.outcome}</span>
                          </Badge>
                        </div>
                        <p className="text-muted-foreground truncate">{r.summary}</p>
                        <p
                          className={`text-[11px] break-words ${
                            r.outcome === 'FAILED' ? 'text-destructive' : 'text-muted-foreground'
                          }`}
                        >
                          {r.message}
                        </p>
                      </div>
                    ))}
                  </div>

                  <DialogFooter className="pt-2">
                    <Button size="sm" variant="outline" onClick={() => setBulkModal(null)}>
                      Close
                    </Button>
                  </DialogFooter>
                </>
              );
            })()}
          </DialogContent>
        </Dialog>
      )}
    </div>
  );
};
