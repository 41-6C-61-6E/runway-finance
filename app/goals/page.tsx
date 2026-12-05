'use client';

import { Suspense, useEffect, useMemo, useState } from 'react';
import { useSearchParams, useRouter } from 'next/navigation';
import { GoalsSidePanel } from '@/components/goals/goals-side-panel';
import { GoalsList } from '@/components/goals/goals-list';
import { MilestonesProjections } from '@/components/goals/milestones-projections';
import { GoalInflowProvider } from '@/components/goals/goal-inflow-context';
import { useChartVisibility } from '@/lib/hooks/use-chart-visibility';
import { usePersistentState } from '@/lib/hooks/use-persistent-state';
import { Target } from 'lucide-react';
import { LoadingSpinner } from '@/components/ui/loading-spinner';
import { PageHeader } from '@/components/page-header';
import PageContent from '@/components/page-content';
import { AppTabs } from '@/components/ui/app-tabs';
import { MobileTabSwipeContainer, MobileViewSwitcher } from '@/components/ui/mobile-view-switcher';

type GoalsTab = 'list' | 'timeline';

const parseTab = (value: string | null): GoalsTab =>
  value === 'timeline' ? 'timeline' : 'list';

function GoalsContent() {
  const { isVisible } = useChartVisibility();

  const showSummary = isVisible('goalsSummary');
  const showList = isVisible('goalsList');
  const showProjections = isVisible('milestonesProjections');

  const searchParams = useSearchParams();
  const router = useRouter();
  const [targetGoalId, setTargetGoalId] = useState<string | null>(null);

  const hasUrlTab = searchParams?.has('tab') ?? false;
  const hasGoalId = Boolean(searchParams?.get('goalId'));
  const initialTab: GoalsTab = hasGoalId
    ? 'list'
    : hasUrlTab
      ? parseTab(searchParams?.get('tab') ?? null)
      : showList
        ? 'list'
        : 'timeline';

  const [activeTab, setActiveTab] = usePersistentState<GoalsTab>(
    'finance:goals:activeTab',
    initialTab,
    { skipRestore: hasUrlTab || hasGoalId }
  );

  const availableTabs = useMemo(
    () =>
      [
        showList && { id: 'list' as const, label: 'List' },
        showProjections && { id: 'timeline' as const, label: 'Timeline' },
      ].filter(Boolean) as Array<{ id: GoalsTab; label: string }>,
    [showList, showProjections]
  );

  const handleTabChange = (tabId: string) => {
    const nextTab = parseTab(tabId);
    setActiveTab(nextTab);
    const params = new URLSearchParams(searchParams?.toString() ?? '');
    if (nextTab === 'list') {
      params.delete('tab');
    } else {
      params.set('tab', nextTab);
    }
    const qs = params.toString();
    router.replace(`/goals${qs ? `?${qs}` : ''}`, { scroll: false });
  };

  // Sync URL ?tab= and ?goalId= deep links
  useEffect(() => {
    const gid = searchParams?.get('goalId');
    if (gid) {
      setTargetGoalId(gid);
      setActiveTab('list');
      const params = new URLSearchParams(searchParams?.toString() ?? '');
      params.delete('goalId');
      params.delete('tab');
      const qs = params.toString();
      router.replace(`/goals${qs ? `?${qs}` : ''}`, { scroll: false });
    } else if (searchParams?.has('tab')) {
      const fromUrl = parseTab(searchParams.get('tab'));
      setActiveTab((prev) => (prev === fromUrl ? prev : fromUrl));
    }
    return () => setTargetGoalId(null);
  }, [searchParams, router, setActiveTab]);

  // Ensure activeTab remains valid if a section is hidden in Chart Visibility settings
  useEffect(() => {
    if (availableTabs.length > 0 && !availableTabs.some((t) => t.id === activeTab)) {
      setActiveTab(availableTabs[0].id);
    }
  }, [availableTabs, activeTab, setActiveTab]);

  const mainContent = (
    <div className="space-y-6">
      {activeTab === 'list' && showList && (
        <Suspense fallback={<LoadingSpinner category="summary" />}>
          <GoalsList targetGoalId={targetGoalId} />
        </Suspense>
      )}

      {activeTab === 'timeline' && showProjections && (
        <Suspense fallback={<LoadingSpinner category="summary" />}>
          <MilestonesProjections />
        </Suspense>
      )}

      {availableTabs.length === 0 && (
        <div className="py-12 text-center text-muted-foreground text-sm">
          Goals panels are currently hidden in Settings &gt; Analytics &gt; Chart Visibility.
        </div>
      )}
    </div>
  );

  const summaryContent = (
    <Suspense fallback={<LoadingSpinner category="summary" />}>
      <GoalsSidePanel />
    </Suspense>
  );

  return (
    <GoalInflowProvider>
      <div className="min-h-screen w-full page-transition-enter">
        <PageHeader title="Goals" icon={Target} />
        <PageContent>
          {showSummary ? (
            <MobileViewSwitcher
              main={mainContent}
              summary={summaryContent}
              mainLabel="Goals"
              summaryLabel="Overview"
              summaryCardId="goalsSidePanel"
              mainTabs={availableTabs.length > 0 ? availableTabs : undefined}
              activeMainTab={activeTab}
              onMainTabChange={handleTabChange}
            />
          ) : availableTabs.length > 1 ? (
            <MobileTabSwipeContainer
              tabs={availableTabs}
              activeTabId={activeTab}
              onTabChange={handleTabChange}
              header={
                <div className="mb-3 sm:mb-3.5">
                  <AppTabs
                    tabs={availableTabs}
                    activeTab={activeTab}
                    onChange={handleTabChange}
                    variant="underline"
                  />
                </div>
              }
            >
              {mainContent}
            </MobileTabSwipeContainer>
          ) : (
            mainContent
          )}
        </PageContent>
      </div>
    </GoalInflowProvider>
  );
}

export default function GoalsPage() {
  return (
    <Suspense fallback={<LoadingSpinner category="default" className="min-h-screen" />}>
      <GoalsContent />
    </Suspense>
  );
}
