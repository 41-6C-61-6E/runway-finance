'use client';

import { Suspense, useState, useEffect, useCallback, useRef } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { invalidateAfterTransactionChange } from '@/lib/query-invalidation';
import { useSearchParams, useRouter } from 'next/navigation';
import Link from 'next/link';
import { Sparkles, Receipt, LayoutList, X, Repeat } from 'lucide-react';
import type { VisibilityState } from '@tanstack/react-table';
import TransactionTable from '@/components/features/transactions/transaction-table';
import FilterBar from '@/components/features/transactions/filter-bar';
import BulkActionsToolbar from '@/components/features/transactions/bulk-actions-toolbar';
import TransactionDetailDrawer from '@/components/features/transactions/transaction-detail-drawer';
import AiSuggestionsModal from '@/components/features/ai/ai-suggestions-modal';
import RecurringView from '@/components/features/transactions/recurring-view';
import { UpcomingBills } from '@/components/cash-flow/upcoming-bills';
import { LoadingSpinner } from '@/components/ui/loading-spinner';
import { AppTabs } from '@/components/ui/app-tabs';
import { MobileTabSwipeContainer } from '@/components/ui/mobile-view-switcher';
import PageContent from '@/components/page-content';
import { PageHeader } from '@/components/page-header';
import { usePersistentState } from '@/lib/hooks/use-persistent-state';
import { useUserSettingsQuery } from '@/lib/hooks/use-settings';
import { logger } from '@/lib/logger';

export type FilterState = {
  accountId: string | null;
  accountIds: string | null;
  accountTypes: string | null;
  categoryId: string | null;
  categoryIds: string | null;
  excludeCategoryIds: string | null;
  excludeTagIds: string | null;
  tagId: string | null;
  tagIds: string | null;
  accountTagIds: string | null;
  search: string | null;
  type: string | null;
  startDate: string | null;
  endDate: string | null;
  dateBasis: string | null;
  pending: string | null;
  ignored: string | null;
  reviewed: string | null;
  minAmount: string | null;
  maxAmount: string | null;
  categorizedByAi: string | null;
  sort: string;
  order: string;
};

export interface TransactionPreset {
  id: string;
  name: string;
  filters: Partial<FilterState>;
  isCustom?: boolean;
}

import { TransactionListSkeleton } from '@/components/ui/skeleton-loaders';

function TransactionsContent() {
  const searchParams = useSearchParams();
  const router = useRouter();
  const queryClient = useQueryClient();
  const searchParamsRef = useRef(searchParams);
  searchParamsRef.current = searchParams;

  const [filters, setFilters] = useState<FilterState>({
    accountId: searchParams.get('accountId') ?? null,
    accountIds: searchParams.get('accountIds') ?? null,
    accountTypes: searchParams.get('accountTypes') ?? null,
    categoryId: searchParams.get('categoryId') ?? null,
    categoryIds: searchParams.get('categoryIds') ?? null,
    excludeCategoryIds: searchParams.get('excludeCategoryIds') ?? null,
    excludeTagIds: searchParams.get('excludeTagIds') ?? null,
    tagId: searchParams.get('tagId') ?? null,
    tagIds: searchParams.get('tagIds') ?? null,
    accountTagIds: searchParams.get('accountTagIds') ?? null,
    search: searchParams.get('search') ?? null,
    type: searchParams.get('type') ?? null,
    startDate: searchParams.get('startDate') ?? null,
    endDate: searchParams.get('endDate') ?? null,
    dateBasis: searchParams.get('dateBasis') ?? null,
    pending: searchParams.get('pending') ?? null,
    ignored: searchParams.get('ignored') ?? null,
    reviewed: searchParams.get('reviewed') ?? null,
    minAmount: searchParams.get('minAmount') ?? null,
    maxAmount: searchParams.get('maxAmount') ?? null,
    categorizedByAi: searchParams.get('categorizedByAi') ?? null,
    sort: searchParams.get('sort') ?? 'date',
    order: searchParams.get('order') ?? 'desc',
  });

  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [selectAllMatching, setSelectAllMatching] = useState(false);
  const [totalCount, setTotalCount] = useState(0);
  const [selectedTransaction, setSelectedTransaction] = useState<any>(null);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [drawerMode, setDrawerMode] = useState<'create' | 'edit'>('edit');
  const [refreshKey, setRefreshKey] = useState(0);
  const [aiModalOpen, setAiModalOpen] = useState(searchParams.get('aiSuggestions') === 'true');
  const [pendingAiCount, setPendingAiCount] = useState<number>(0);
  const [pendingAiIds, setPendingAiIds] = useState<string[]>([]);
  const [aiSuggestionsDismissed, setAiSuggestionsDismissed] = useState(false);
  const [analysisRunning, setAnalysisRunning] = useState(false);
  const [analysisProcessed, setAnalysisProcessed] = useState(0);
  const [analysisTotal, setAnalysisTotal] = useState(0);
  const [dismissedSuggestionIds, setDismissedSuggestionIds] = usePersistentState<string[]>('finance:transactions:dismissedSuggestionIds', []);
  // Ref mirror so the pending-fetch callback (stable deps) sees fresh values.
  const dismissedIdsRef = useRef<string[]>([]);
  dismissedIdsRef.current = dismissedSuggestionIds ?? [];
  const { data: userSettings } = useUserSettingsQuery();
  const aiSuggestionsActive = userSettings?.aiEnabled !== false && userSettings?.aiSuggestionsEnabled !== false;

  const [customPresets, setCustomPresets] = usePersistentState<TransactionPreset[]>('finance:transactions:customPresets', []);
  const [compactView, setCompactView] = usePersistentState<boolean>('finance:transactions:compactView', false);
  const [columnVisibility, setColumnVisibility] = usePersistentState<VisibilityState>(
    'finance:transactions:columnVisibility',
    {
      select: true,
      account: true,
      accountType: true,
      category: true,
      postedDate: false,
      ai: false,
      tags: true,
    }
  );

  const hasUrlView = Boolean(searchParams.get('view'));
  const urlView = searchParams.get('view');
  const initialView = urlView === 'recurring' ? 'recurring' : urlView === 'calendar' ? 'calendar' : 'all';
  const [activeView, setActiveView] = usePersistentState<'all' | 'recurring' | 'calendar'>(
    'finance:transactions:activeView',
    initialView,
    { skipRestore: hasUrlView }
  );
  const [recurringCount, setRecurringCount] = useState<number | undefined>(undefined);
  const [upcomingWeekCount, setUpcomingWeekCount] = useState<number | undefined>(undefined);

  const fetchRecurringCount = useCallback(() => {
    fetch('/api/recurring?status=active&countOnly=true')
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => {
        if (d?.counts?.total != null) {
          setRecurringCount(d.counts.total);
        } else if (d?.items) {
          setRecurringCount(d.items.length);
        }
      })
      .catch(() => {});
  }, []);

  useEffect(() => {
    fetchRecurringCount();
  }, [fetchRecurringCount, refreshKey]);

  // Fetch upcoming bills count for next 7 days for the tab badge
  const fetchUpcomingBadge = useCallback(() => {
    fetch('/api/recurring/upcoming?days=7&flowType=expense&countOnly=true')
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => {
        if (d?.count != null) {
          setUpcomingWeekCount(d.count);
        } else if (d?.bills) {
          setUpcomingWeekCount(d.bills.length);
        }
      })
      .catch(() => {});
  }, []);

  useEffect(() => {
    fetchUpcomingBadge();
  }, [fetchUpcomingBadge]);

  const handleViewChange = (v: string) => {
    const nextView = (v === 'recurring' || v === 'calendar' ? v : 'all') as
      | 'all'
      | 'recurring'
      | 'calendar';
    setActiveView(nextView);
    const params = new URLSearchParams(searchParams.toString());
    if (nextView === 'all') {
      params.delete('view');
    } else {
      params.set('view', nextView);
    }
    router.replace(`/transactions${params.toString() ? '?' + params.toString() : ''}`);
  };

  useEffect(() => {
    const v = searchParams.get('view');
    const fromUrl = (v === 'recurring' ? 'recurring' : v === 'calendar' ? 'calendar' : 'all') as
      | 'all'
      | 'recurring'
      | 'calendar';
    setActiveView((prev) => (prev === fromUrl ? prev : fromUrl));
  }, [searchParams]);

  const fetchPendingAi = useCallback(() => {
    if (!aiSuggestionsActive) {
      setPendingAiCount(0);
      setPendingAiIds([]);
      return;
    }
    fetch(`/api/ai/proposals?status=pending&_t=${Date.now()}`, { credentials: 'include', cache: 'no-store' })
      .then(r => r.json())
      .then(data => {
        if (Array.isArray(data)) {
          const ids = data.map((p: any) => p.id);
          const activeIds = ids.filter((id: string) => !dismissedIdsRef.current.includes(id));
          setPendingAiCount(activeIds.length);
          setPendingAiIds(ids);
          // A fresh run's proposals must reappear even if an older pill was
          // dismissed earlier in the session.
          if (activeIds.length > 0) {
            setAiSuggestionsDismissed(false);
          }
        } else {
          setPendingAiCount(0);
          setPendingAiIds([]);
        }
      })
      .catch(() => {});
  }, [aiSuggestionsActive]);

  // Auto-trigger AI suggestions when new uncategorized proposals appear after sync
  useEffect(() => {
    if (!aiSuggestionsActive) {
      setPendingAiCount(0);
      setPendingAiIds([]);
      return;
    }
    if (pendingAiIds.length > 0 && pendingAiIds.some(id => !dismissedIdsRef.current.includes(id))) {
      setAiSuggestionsDismissed(false);
    }
  }, [aiSuggestionsActive, pendingAiIds, dismissedIdsRef, setAiSuggestionsDismissed]);


  const handleProposalsUpdated = useCallback(() => {
    setRefreshKey((k) => k + 1);
    invalidateAfterTransactionChange(queryClient);
    fetchPendingAi();
    fetchRecurringCount();
  }, [queryClient, fetchPendingAi, fetchRecurringCount]);

  // Single AI provider configured? Gates the per-transaction "Ask AI" buttons.
  const [aiConfigured, setAiConfigured] = useState(false);
useEffect(() => {
    async function fetchProvider() {
      try {
        const res = await fetch('/api/ai/provider', { credentials: 'include' });
        const data = await res.json();
        const single = Array.isArray(data)
          ? (data.find((p: any) => p.isActive) ?? data[0] ?? null)
          : data;
        setAiConfigured(!!single?.endpoint);
      } catch (err) {
        logger.error('[ai] Failed to fetch AI provider config', { error: err instanceof Error ? err.message : String(err) });
        setAiConfigured(false);
      }
    }
    fetchProvider();
}, []);

  // A per-transaction AI suggestion was created: refresh counts and open the
  // suggestions modal so the user can review it immediately.
  const handleAiProposalCreated = useCallback(() => {
    fetchPendingAi();
    setAiModalOpen(true);
  }, [fetchPendingAi]);

  // Poll analysis status so the toolbar slot shows "in progress" with a
  // click-through to the live progress in the suggestions modal. When a run
  // finishes while the modal is closed, refresh counts/table so the
  // suggestions pill appears (and auto-approved rows update).
  const wasRunningRef = useRef(false);
  useEffect(() => {
    let cancelled = false;
    const checkStatus = () => {
      fetch('/api/ai/status', { credentials: 'include' })
        .then((r) => (r.ok ? r.json() : null))
        .then((data) => {
          if (cancelled || !data) return;
          const running = data.status === 'running';
          if (wasRunningRef.current && !running) {
            fetchPendingAi();
            invalidateAfterTransactionChange(queryClient);
          }
          wasRunningRef.current = running;
          setAnalysisRunning(running);
          if (running) {
            setAnalysisProcessed(data.processedCount ?? 0);
            setAnalysisTotal(data.totalCount ?? 0);
          }
        })
        .catch(() => {});
    };
    checkStatus();
    const timer = setInterval(checkStatus, 4000);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [aiModalOpen, fetchPendingAi, queryClient]);

  const handleApplyPreset = useCallback((preset: TransactionPreset) => {
    setFilters({
      accountId: preset.filters.accountId ?? null,
      accountIds: preset.filters.accountIds ?? null,
      accountTypes: preset.filters.accountTypes ?? null,
      categoryId: preset.filters.categoryId ?? null,
      categoryIds: preset.filters.categoryIds ?? null,
      excludeCategoryIds: preset.filters.excludeCategoryIds ?? null,
      excludeTagIds: preset.filters.excludeTagIds ?? null,
      tagId: preset.filters.tagId ?? null,
      tagIds: preset.filters.tagIds ?? null,
      accountTagIds: preset.filters.accountTagIds ?? null,
      search: preset.filters.search ?? null,
      type: preset.filters.type ?? null,
      startDate: preset.filters.startDate ?? null,
      endDate: preset.filters.endDate ?? null,
      dateBasis: preset.filters.dateBasis ?? null,
      pending: preset.filters.pending ?? null,
      ignored: preset.filters.ignored ?? null,
      reviewed: preset.filters.reviewed ?? null,
      minAmount: preset.filters.minAmount ?? null,
      maxAmount: preset.filters.maxAmount ?? null,
      categorizedByAi: preset.filters.categorizedByAi ?? null,
      sort: preset.filters.sort ?? 'date',
      order: preset.filters.order ?? 'desc',
    });
  }, []);

  const handleSavePreset = useCallback((name: string) => {
    const filtersToSave = { ...filters };
    delete filtersToSave.sort;
    delete filtersToSave.order;
    
    // Clean up null/empty values
    Object.keys(filtersToSave).forEach(k => {
      const key = k as keyof FilterState;
      if (filtersToSave[key] === null || filtersToSave[key] === '') {
        delete filtersToSave[key];
      }
    });

    const newPreset: TransactionPreset = {
      id: Math.random().toString(36).substring(2, 9),
      name,
      filters: filtersToSave,
      isCustom: true,
    };
    setCustomPresets((prev) => [...(prev || []), newPreset]);
  }, [filters, setCustomPresets]);

  const handleDeletePreset = useCallback((id: string) => {
    setCustomPresets((prev) => (prev || []).filter((p) => p.id !== id));
  }, [setCustomPresets]);

  const handleAiSuggestionsDismiss = useCallback((dismissed: boolean) => {
    if (dismissed) {
      setAiSuggestionsDismissed(true);
      setDismissedSuggestionIds((prev) => Array.from(new Set([...(prev || []), ...pendingAiIds])));
      setPendingAiCount(0);
    }
  }, [pendingAiIds, setDismissedSuggestionIds]);

  const handleAiModalOpenChange = useCallback((open: boolean) => {
    setAiModalOpen(open);
    if (!open) {
      fetchPendingAi();
    }
    if (!open && searchParams.get('aiSuggestions') === 'true') {
      const params = new URLSearchParams(searchParams.toString());
      params.delete('aiSuggestions');
      router.replace(`/transactions${params.toString() ? '?' + params.toString() : ''}`, { scroll: false });
    }
  }, [router, searchParams, fetchPendingAi]);

  const hasNewSuggestions = pendingAiIds.length > 0 && pendingAiIds.some(id => !dismissedSuggestionIds.includes(id));
  const isSuggestionsDismissed = aiSuggestionsDismissed || !hasNewSuggestions;

  useEffect(() => {
    fetchPendingAi();
  }, [fetchPendingAi]);

  useEffect(() => {
    const params = new URLSearchParams();
    const existingView = searchParamsRef.current.get('view');
    const existingAi = searchParamsRef.current.get('aiSuggestions');
    if (existingView) params.set('view', existingView);
    if (existingAi) params.set('aiSuggestions', existingAi);
    if (filters.accountId) params.set('accountId', filters.accountId);
    if (filters.accountIds) params.set('accountIds', filters.accountIds);
    if (filters.accountTypes) params.set('accountTypes', filters.accountTypes);
    if (filters.categoryId) params.set('categoryId', filters.categoryId);
    if (filters.categoryIds) params.set('categoryIds', filters.categoryIds);
    if (filters.excludeCategoryIds) params.set('excludeCategoryIds', filters.excludeCategoryIds);
    if (filters.excludeTagIds) params.set('excludeTagIds', filters.excludeTagIds);
    if (filters.tagId) params.set('tagId', filters.tagId);
    if (filters.tagIds) params.set('tagIds', filters.tagIds);
    if (filters.accountTagIds) params.set('accountTagIds', filters.accountTagIds);
    if (filters.search) params.set('search', filters.search);
    if (filters.type) params.set('type', filters.type);
    if (filters.startDate) params.set('startDate', filters.startDate);
    if (filters.endDate) params.set('endDate', filters.endDate);
    if (filters.dateBasis) params.set('dateBasis', filters.dateBasis);
    if (filters.pending) params.set('pending', filters.pending);
    if (filters.ignored) params.set('ignored', filters.ignored);
    if (filters.reviewed) params.set('reviewed', filters.reviewed);
    if (filters.minAmount) params.set('minAmount', filters.minAmount);
    if (filters.maxAmount) params.set('maxAmount', filters.maxAmount);
    if (filters.categorizedByAi) params.set('categorizedByAi', filters.categorizedByAi);
    if (filters.sort !== 'date') params.set('sort', filters.sort);
    if (filters.order !== 'desc') params.set('order', filters.order);

    const newUrl = `?${params.toString()}`;
    const currentUrl = `?${searchParamsRef.current.toString()}`;
    if (newUrl !== currentUrl) {
      router.replace(newUrl, { scroll: false });
    }
  }, [filters, router]);

  useEffect(() => {
    setSelectAllMatching(false);
    setSelectedIds(new Set());
  }, [filters]);

  // Fetch categories hidden from transactions and auto-apply exclude filter
  useEffect(() => {
    // Only auto-apply if no explicit category filter is set
    if (filters.categoryId || filters.categoryIds) return;

    fetch('/api/categories', { credentials: 'include' })
      .then((r) => r.json())
      .then((cats: any[]) => {
        const hiddenIds = cats
          .filter((c) => c.hideFromTransactions)
          .map((c) => c.id);
        if (hiddenIds.length > 0) {
          setFilters((prev) => {
            const existing = prev.excludeCategoryIds
              ? prev.excludeCategoryIds.split(',').map((id) => id.trim()).filter(Boolean)
              : [];
            const merged = Array.from(new Set([...existing, ...hiddenIds])).join(',');
            if (prev.excludeCategoryIds === merged) return prev;
            return { ...prev, excludeCategoryIds: merged };
          });
        }
      })
      .catch(() => {});
  }, []); // only on mount

  const spAccountId = searchParams.get('accountId');
  const spAccountIds = searchParams.get('accountIds');
  const spAccountTypes = searchParams.get('accountTypes');
  const spCategoryId = searchParams.get('categoryId');
  const spCategoryIds = searchParams.get('categoryIds');
  const spExcludeCategoryIds = searchParams.get('excludeCategoryIds');
  const spExcludeTagIds = searchParams.get('excludeTagIds');
  const spTagId = searchParams.get('tagId');
  const spTagIds = searchParams.get('tagIds');
  const spAccountTagIds = searchParams.get('accountTagIds');
  const spSearch = searchParams.get('search');
  const spType = searchParams.get('type');
  const spStartDate = searchParams.get('startDate');
  const spEndDate = searchParams.get('endDate');
  const spDateBasis = searchParams.get('dateBasis');
  const spPending = searchParams.get('pending');
  const spIgnored = searchParams.get('ignored');
  const spReviewed = searchParams.get('reviewed');
  const spMinAmount = searchParams.get('minAmount');
  const spMaxAmount = searchParams.get('maxAmount');
  const spCategorizedByAi = searchParams.get('categorizedByAi');
  const spSort = searchParams.get('sort');
  const spOrder = searchParams.get('order');

  useEffect(() => {
    setFilters((prev) => {
      const accountId = spAccountId ?? null;
      const accountIds = spAccountIds ?? null;
      const accountTypes = spAccountTypes ?? null;
      const categoryId = spCategoryId ?? null;
      const categoryIds = spCategoryIds ?? null;
      const excludeCategoryIds = spExcludeCategoryIds ?? null;
      const excludeTagIds = spExcludeTagIds ?? null;
      const tagId = spTagId ?? null;
      const tagIds = spTagIds ?? null;
      const accountTagIds = spAccountTagIds ?? null;
      const search = spSearch ?? null;
      const type = spType ?? null;
      const startDate = spStartDate ?? null;
      const endDate = spEndDate ?? null;
      const dateBasis = spDateBasis ?? null;
      const pending = spPending ?? null;
      const ignored = spIgnored ?? null;
      const reviewed = spReviewed ?? null;
      const minAmount = spMinAmount ?? null;
      const maxAmount = spMaxAmount ?? null;
      const categorizedByAi = spCategorizedByAi ?? null;
      const sort = spSort ?? 'date';
      const order = spOrder ?? 'desc';
      if (
        prev.accountId === accountId &&
        prev.accountIds === accountIds &&
        prev.accountTypes === accountTypes &&
        prev.categoryId === categoryId &&
        prev.categoryIds === categoryIds &&
        prev.excludeCategoryIds === excludeCategoryIds &&
        prev.excludeTagIds === excludeTagIds &&
        prev.tagId === tagId &&
        prev.tagIds === tagIds &&
        prev.accountTagIds === accountTagIds &&
        prev.search === search &&
        prev.type === type &&
        prev.startDate === startDate &&
        prev.endDate === endDate &&
        prev.dateBasis === dateBasis &&
        prev.pending === pending &&
        prev.ignored === ignored &&
        prev.reviewed === reviewed &&
        prev.minAmount === minAmount &&
        prev.maxAmount === maxAmount &&
        prev.categorizedByAi === categorizedByAi &&
        prev.sort === sort &&
        prev.order === order
      ) {
        return prev;
      }
      return { ...prev, accountId, accountIds, accountTypes, categoryId, categoryIds, excludeCategoryIds, excludeTagIds, tagId, tagIds, accountTagIds, search, type, startDate, endDate, dateBasis, pending, ignored, reviewed, minAmount, maxAmount, categorizedByAi, sort, order };
    });
    }, [spAccountId, spAccountIds, spAccountTypes, spCategoryId, spCategoryIds, spExcludeCategoryIds, spExcludeTagIds, spTagId, spTagIds, spAccountTagIds, spSearch, spType, spStartDate, spEndDate, spDateBasis, spPending, spIgnored, spReviewed, spMinAmount, spMaxAmount, spCategorizedByAi, spSort, spOrder]);

  const updateFilter = useCallback((key: keyof FilterState, value: string | null) => {
    setFilters((prev) => ({ ...prev, [key]: value }));
  }, []);

  const clearAllFilters = useCallback(() => {
    setFilters({
      accountId: null,
      accountIds: null,
      accountTypes: null,
      categoryId: null,
      categoryIds: null,
      excludeCategoryIds: null,
      tagId: null,
      tagIds: null,
      excludeTagIds: null,
      accountTagIds: null,
      search: null,
      type: null,
      startDate: null,
      endDate: null,
      dateBasis: null,
      pending: null,
      ignored: null,
      reviewed: null,
      minAmount: null,
      maxAmount: null,
      categorizedByAi: null,
      sort: 'date',
      order: 'desc',
    });
  }, []);

  const handleSelectAll = useCallback((ids: string[]) => {
    if (ids.length > 0) {
      setSelectedIds(new Set(ids));
    } else {
      setSelectedIds(new Set());
    }
  }, []);

  const handleSelectAllMatching = useCallback(() => {
    setSelectAllMatching(true);
  }, []);

  const handleTotalChange = useCallback((total: number) => {
    setTotalCount(total);
  }, []);

  const handleBulkActionComplete = useCallback(() => {
    setSelectedIds(new Set());
    setSelectAllMatching(false);
    setRefreshKey((k) => k + 1);
    invalidateAfterTransactionChange(queryClient);
  }, [queryClient]);

  const handleTransactionClick = useCallback((tx: any) => {
    setSelectedTransaction(tx);
    setDrawerMode('edit');
    setDrawerOpen(true);
  }, []);

  const handleAddTransaction = useCallback(() => {
    setSelectedTransaction(null);
    setDrawerMode('create');
    setDrawerOpen(true);
  }, []);

  const handleDrawerClose = useCallback(() => {
    setDrawerOpen(false);
    setSelectedTransaction(null);
  }, []);

  const handleDrawerSuccess = useCallback(() => {
    setRefreshKey((k) => k + 1);
    invalidateAfterTransactionChange(queryClient);
  }, [queryClient]);

  const availableTabs = [
    { id: 'all', label: 'Transactions' },
    { id: 'recurring', label: 'Recurring', count: recurringCount },
    { id: 'calendar', label: 'Calendar', count: upcomingWeekCount },
  ];

  return (
    <div className="min-h-screen w-full overflow-visible page-transition-enter">
      <PageHeader
        title="Transactions"
        icon={Receipt}
      />
      <PageContent maxWidth="max-w-[1920px]">
        <MobileTabSwipeContainer
          tabs={availableTabs}
          activeTabId={activeView}
          onTabChange={(tabId) => handleViewChange(tabId)}
          header={
            <div className="mb-3 sm:mb-3.5">
              <AppTabs
                tabs={availableTabs}
                activeTab={activeView}
                onChange={(tabId) => handleViewChange(tabId)}
                variant="underline"
              />
            </div>
          }
        >

          {activeView === 'recurring' ? (
            <RecurringView
              onSelectTransaction={(txId) => {
                // Can open transaction detail drawer if clicked from recurring
              }}
            />
          ) : activeView === 'calendar' ? (
            <Suspense fallback={<LoadingSpinner category="chart" />}>
              <UpcomingBills />
            </Suspense>
          ) : (
            <div className="bg-card border border-border rounded-xl shadow-xs">
              <FilterBar 
                filters={filters} 
                onChange={updateFilter} 
                onClearAll={clearAllFilters}
                customPresets={customPresets}
                onApplyPreset={handleApplyPreset}
                onSavePreset={handleSavePreset}
                onDeletePreset={handleDeletePreset}
                compactView={compactView}
                onCompactViewChange={setCompactView}
                columnVisibility={columnVisibility}
                onColumnVisibilityChange={setColumnVisibility}
                onAddTransaction={handleAddTransaction}
                pendingAiCount={aiSuggestionsActive ? pendingAiCount : 0}
                aiSuggestionsDismissed={isSuggestionsDismissed}
                onAiSuggestionsDismissed={handleAiSuggestionsDismiss}
                onOpenAiSuggestions={() => setAiModalOpen(true)}
                analysisRunning={aiSuggestionsActive && analysisRunning}
                analysisProcessed={analysisProcessed}
                analysisTotal={analysisTotal}
              />

              <div className="min-w-0">
                {(selectedIds.size > 0 || selectAllMatching) && (
                  <BulkActionsToolbar
                    selectedIds={Array.from(selectedIds)}
                    onClear={handleBulkActionComplete}
                    totalCount={totalCount}
                    selectAllMatching={selectAllMatching}
                    onSelectAllMatching={handleSelectAllMatching}
                    filters={filters}
                  />
                )}
                <TransactionTable
                  key={refreshKey}
                  filters={filters}
                  onSelectAll={handleSelectAll}
                  onTransactionClick={handleTransactionClick}
                  onTotalChange={handleTotalChange}
                  onAddTransaction={handleAddTransaction}
                  compactView={compactView}
                  onCompactViewChange={setCompactView}
                  columnVisibility={columnVisibility}
                  onColumnVisibilityChange={setColumnVisibility}
                  pendingAiCount={aiSuggestionsActive ? pendingAiCount : 0}
                  aiSuggestionsDismissed={isSuggestionsDismissed}
                  onAiSuggestionsDismissed={handleAiSuggestionsDismiss}
                  onOpenAiSuggestions={() => setAiModalOpen(true)}
                  onAiProposalCreated={handleAiProposalCreated}
                  aiConfigured={aiSuggestionsActive && aiConfigured}
                  analysisRunning={aiSuggestionsActive && analysisRunning}
                  analysisProcessed={analysisProcessed}
                  analysisTotal={analysisTotal}
                />
                {(selectedTransaction || drawerMode === 'create') && (
                  <TransactionDetailDrawer
                    transaction={selectedTransaction || undefined}
                    open={drawerOpen}
                    onClose={handleDrawerClose}
                    onSuccess={handleDrawerSuccess}
                    mode={drawerMode}
                    aiConfigured={aiConfigured}
                    onAiProposalCreated={handleAiProposalCreated}
                  />
                )}
                <AiSuggestionsModal
                  open={aiModalOpen}
                  onOpenChange={handleAiModalOpenChange}
                  onProposalsUpdated={handleProposalsUpdated}
                />
              </div>
            </div>
          )}
        </MobileTabSwipeContainer>
      </PageContent>
    </div>
  );
}

export default function TransactionsPage() {
  return (
    <Suspense fallback={<div className="min-h-screen"><TransactionListSkeleton count={12} className="pt-20" /></div>}>
      <TransactionsContent />
    </Suspense>
  );
}
