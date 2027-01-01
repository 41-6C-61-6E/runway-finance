'use client';

import { useState, useEffect, useCallback } from 'react';
import dynamic from 'next/dynamic';
import { ChartSkeleton } from '@/components/ui/skeleton';
import { usePersistentState } from '@/lib/hooks/use-persistent-state';
import { Flame, TrendingUp, BarChart3, Settings, Plus } from 'lucide-react';
import { PageHeader } from '@/components/page-header';
import PageContent from '@/components/page-content';
import { AppTabs } from '@/components/ui/app-tabs';
import { SegPill } from '@/components/ui/seg-pill';

const ProjectionTab = dynamic(
  () => import('@/components/plans/projection-tab').then((m) => m.ProjectionTab),
  { loading: () => <ChartSkeleton className="h-[500px] w-full" />, ssr: false }
);
const ScenariosTab = dynamic(
  () => import('@/components/plans/scenarios-tab').then((m) => m.ScenariosTab),
  { loading: () => <ChartSkeleton className="h-[500px] w-full" />, ssr: false }
);
import { SettingsTab } from '@/components/plans/settings-tab';
import { PlanWizardModal } from '@/components/plans/plan-wizard-modal';
import { ConfirmDeleteDialog } from '@/components/ui/confirm-delete-dialog';
import { PlanManagementMenu } from '@/components/plans/plan-management-menu';
import { FirePlanExportModal } from '@/components/plans/fire-plan-export-modal';
import { MobileTabSwipeContainer } from '@/components/ui/mobile-view-switcher';

import { isFireEligibleAccount } from '@/lib/utils/account-scope';
import type { BuildEnginePlanOptions } from '@/lib/utils/build-engine-plan';

export default function PlansPage() {
  const [activeTab, setActiveTab] = usePersistentState<'projection' | 'scenarios' | 'settings'>(
    'finance:plans:activeTab',
    'projection'
  );
  const [plansList, setPlansList] = useState<any[]>([]);
  const [accountsList, setAccountsList] = useState<any[]>([]);
  const [selectedPlanId, setSelectedPlanId] = usePersistentState<string | null>(
    'finance:plans:selectedPlanId',
    null
  );
  const [loading, setLoading] = useState(true);
  const [updating, setUpdating] = useState(false);
  const [planError, setPlanError] = useState<string | null>(null);

  const [dollarMode, setDollarMode] = usePersistentState<'real' | 'nominal'>(
    'finance:plans:dollarMode',
    'real'
  );
  const [viewMode, setViewMode] = usePersistentState<'deterministic' | 'monte_carlo'>(
    'finance:plans:viewMode',
    'deterministic'
  );

  // Plan Wizard Modal State
  const [wizardOpen, setWizardOpen] = useState(false);
  const [wizardMode, setWizardMode] = useState<'create' | 'edit'>('create');
  const [editingPlanTarget, setEditingPlanTarget] = useState<any>(null);

  // Export Plan Modal State
  const [exportModalOpen, setExportModalOpen] = useState(false);

  // Active What-If slider overrides synced from ProjectionTab for exports
  const [whatIfOptions, setWhatIfOptions] = useState<BuildEnginePlanOptions>({});

  useEffect(() => {
    if (activeTab !== 'projection') {
      setWhatIfOptions({});
    }
  }, [activeTab, selectedPlanId]);

  // Delete Plan Dialog State
  const [deleteDialogOpen, setDeleteDialogOpen] = useState(false);
  const [planToDelete, setPlanToDelete] = useState<any>(null);

  // Fetch accounts and plans on initial load
  const fetchPlansAndAccounts = useCallback(async () => {
    try {
      const [accRes, planRes] = await Promise.all([
        fetch('/api/accounts'),
        fetch('/api/retirement/plans'),
      ]);

      if (accRes.ok) {
        const accs = await accRes.json();
        setAccountsList(Array.isArray(accs) ? accs.filter(isFireEligibleAccount) : []);
      }

      if (planRes.ok) {
        setPlanError(null);
        const pList = await planRes.json();
        setPlansList(pList);
        if (pList.length > 0) {
          // Default to the plan marked isDefault, or the first plan
          const defaultP = pList.find((p: any) => p.isDefault) || pList[0];
          setSelectedPlanId((prev) => (prev && pList.some((p: any) => p.id === prev) ? prev : defaultP.id));
        }
      } else {
        const errPayload = await planRes.json().catch(() => null);
        setPlanError(
          errPayload?.error ||
            'Unable to load your retirement plans. Your existing plans were not deleted — please retry or check server logs.'
        );
      }
    } catch (err) {
      console.error('Failed to load plans data', err);
      setPlanError(
        'Unable to load your retirement plans. Your existing plans were not deleted — please retry or check server logs.'
      );
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    fetchPlansAndAccounts();
  }, [fetchPlansAndAccounts]);

  const defaultPlan = plansList.find((p) => p.isDefault) || plansList[0];
  const selectedPlan = plansList.find((p) => p.id === selectedPlanId) || defaultPlan;

  // Open Wizard for new plan (pre-populated with Default Plan settings)
  const openNewPlanWizard = () => {
    setWizardMode('create');
    setEditingPlanTarget(null);
    setWizardOpen(true);
  };

  // Open Wizard to edit / re-run existing plan
  const openEditPlanWizard = (planToEdit: any) => {
    setWizardMode('edit');
    setEditingPlanTarget(planToEdit);
    setWizardOpen(true);
  };

  // Save Wizard Callback (handles both create and edit modes)
  const handleSaveWizard = async (wizardData: any) => {
    setUpdating(true);
    try {
      if (wizardMode === 'create') {
        const res = await fetch('/api/retirement/plans', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(wizardData),
        });
        if (!res.ok) {
          const errData = await res.json().catch(() => ({}));
          throw new Error(errData.error || `Server returned status ${res.status}`);
        }
        const newPlan = await res.json();
        setPlansList((prev) => {
          // If new plan is default, update previous plans isDefault = false
          const nextPlans = wizardData.isDefault ? prev.map((p) => ({ ...p, isDefault: false })) : [...prev];
          return [...nextPlans, newPlan];
        });
        setSelectedPlanId(newPlan.id);
        setActiveTab('projection');
      } else if (wizardMode === 'edit' && editingPlanTarget) {
        const res = await fetch('/api/retirement/plans', {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            planId: editingPlanTarget.id,
            ...wizardData,
          }),
        });
        if (!res.ok) {
          const errData = await res.json().catch(() => ({}));
          throw new Error(errData.error || `Server returned status ${res.status}`);
        }
        const updatedPlan = await res.json();
        setPlansList((prev) =>
          prev.map((p) => {
            if (p.id === updatedPlan.id) return updatedPlan;
            if (wizardData.isDefault) return { ...p, isDefault: false };
            return p;
          })
        );
      }
    } finally {
      setUpdating(false);
    }
  };

  // Handle setting a plan as default
  const handleSetDefaultPlan = async (planId: string) => {
    setUpdating(true);
    try {
      const res = await fetch('/api/retirement/plans', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ planId, isDefault: true }),
      });
      if (res.ok) {
        const updatedPlan = await res.json();
        setPlansList((prev) =>
          prev.map((p) => (p.id === planId ? updatedPlan : { ...p, isDefault: false }))
        );
      }
    } catch (err) {
      console.error('Failed to set default plan', err);
    } finally {
      setUpdating(false);
    }
  };

  // Handle resetting default plan / plan live finances
  const handleResetDefaultPlan = async (planId: string) => {
    setUpdating(true);
    setPlanError(null);
    try {
      const res = await fetch('/api/retirement/plans', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ planId, resetPlanFinances: true }),
      });
      if (!res.ok) {
        const errData = await res.json().catch(() => ({}));
        throw new Error(errData.error || `Failed to sync finances (${res.status})`);
      }
      const resetPlan = await res.json();
      setPlansList((prev) => prev.map((p) => (p.id === planId ? resetPlan : p)));
      await fetchPlansAndAccounts();
      // Re-open wizard pre-populated with synced plan settings so user can review
      openEditPlanWizard(resetPlan);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Failed to sync finances';
      setPlanError(msg);
    } finally {
      setUpdating(false);
    }
  };

  // Generic Update Plan callback for child tabs
  const handleUpdatePlan = useCallback(
    async (updates: any) => {
      if (!selectedPlanId) return;
      setPlanError(null);

      // Optimistically update local plan state in plansList immediately
      setPlansList((prev) =>
        prev.map((p) => {
          if (p.id !== selectedPlanId) return p;
          return {
            ...p,
            ...updates,
            settings: updates.settings ? { ...p.settings, ...updates.settings } : p.settings,
          };
        })
      );

      setUpdating(true);
      try {
        const res = await fetch('/api/retirement/plans', {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ planId: selectedPlanId, ...updates }),
        });
        if (!res.ok) {
          const errData = await res.json().catch(() => ({}));
          setPlanError(errData.error || `Failed to update plan (${res.status})`);
          await fetchPlansAndAccounts();
          return;
        }
        const updatedPlan = await res.json();
        setPlansList((prev) => prev.map((p) => (p.id === selectedPlanId ? updatedPlan : p)));
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : 'Failed to update plan';
        setPlanError(msg);
        await fetchPlansAndAccounts();
      } finally {
        setUpdating(false);
      }
    },
    [selectedPlanId, fetchPlansAndAccounts]
  );

  // Handle plan deletion after user confirms in dialog
  const handleConfirmDeletePlan = async () => {
    if (!planToDelete) return;
    try {
      const res = await fetch(`/api/retirement/plans?planId=${planToDelete.id}`, { method: 'DELETE' });
      if (res.ok) {
        const remaining = plansList.filter((p) => p.id !== planToDelete.id);
        if (remaining.length > 0) {
          setPlansList(remaining);
          if (selectedPlanId === planToDelete.id) {
            const nextDefault = remaining.find((p) => p.isDefault) || remaining[0];
            setSelectedPlanId(nextDefault.id);
          }
        } else {
          // If deleting the last plan (default plan), clear state and open setup wizard
          setPlansList([]);
          setSelectedPlanId(null);
          openNewPlanWizard();
        }
      }
    } catch (err) {
      console.error('Failed to delete plan', err);
    } finally {
      setPlanToDelete(null);
    }
  };

  const tabs = [
    { id: 'projection' as const, label: 'Projection', icon: TrendingUp },
    { id: 'scenarios' as const, label: 'Scenarios', icon: BarChart3 },
    { id: 'settings' as const, label: 'Settings', icon: Settings },
  ];

  if (loading) {
    return (
      <div className="min-h-screen w-full pb-12">
        <PageHeader title="FIRE" icon={Flame} />
        <PageContent>
          <div className="flex items-center justify-center py-24">
            <div className="flex flex-col items-center gap-3">
              <div className="w-8 h-8 border-2 border-primary border-t-transparent rounded-full animate-spin" />
              <p className="text-sm text-muted-foreground font-medium">Loading retirement plans...</p>
            </div>
          </div>
        </PageContent>
      </div>
    );
  }

  // API failure while loading plans — show retry state instead of empty wizard CTA
  if (plansList.length === 0 && planError) {
    return (
      <div className="min-h-screen w-full pb-12">
        <PageHeader title="FIRE" icon={Flame} />
        <PageContent>
          <div className="flex items-center justify-center py-24">
            <div className="flex flex-col items-center gap-4 max-w-md text-center">
              <div className="w-16 h-16 rounded-2xl bg-rose-500/10 text-rose-600 dark:text-rose-400 flex items-center justify-center">
                <Flame className="w-8 h-8" />
              </div>
              <h2 className="text-lg font-bold text-foreground">Could Not Load Retirement Plans</h2>
              <p className="text-sm text-muted-foreground">{planError}</p>
              <button
                type="button"
                onClick={() => {
                  setLoading(true);
                  setPlanError(null);
                  fetchPlansAndAccounts();
                }}
                className="flex items-center gap-2 bg-primary text-primary-foreground hover:bg-primary/90 px-6 py-3 rounded-xl text-sm font-bold shadow-lg transition-all hover:shadow-xl hover:scale-[1.02] active:scale-[0.98] cursor-pointer"
              >
                Retry
              </button>
            </div>
          </div>
        </PageContent>
      </div>
    );
  }

  // No plans exist — launch wizard setup CTA
  if (plansList.length === 0) {
    return (
      <div className="min-h-screen w-full pb-12">
        <PageHeader title="FIRE" icon={Flame} />
        <PageContent>
          <div className="flex items-center justify-center py-24">
            <div className="flex flex-col items-center gap-4 max-w-md text-center">
              <div className="w-16 h-16 rounded-2xl bg-primary/10 text-primary flex items-center justify-center">
                <Flame className="w-8 h-8" />
              </div>
              <h2 className="text-lg font-bold text-foreground">Start Planning Your Retirement</h2>
              <p className="text-sm text-muted-foreground">
                Run the Retirement Setup Wizard to create your default plan based on your actual accounts, tax status, and retirement goals.
              </p>
              <button
                onClick={openNewPlanWizard}
                className="flex items-center gap-2 bg-primary text-primary-foreground hover:bg-primary/90 px-6 py-3 rounded-xl text-sm font-bold shadow-lg transition-all hover:shadow-xl hover:scale-[1.02] active:scale-[0.98] cursor-pointer"
              >
                <Plus className="w-4 h-4" />
                Launch Setup Wizard
              </button>
            </div>
          </div>
        </PageContent>

        <PlanWizardModal
          isOpen={wizardOpen}
          onClose={() => setWizardOpen(false)}
          onSave={handleSaveWizard}
          mode="create"
          availableAccounts={accountsList}
        />
      </div>
    );
  }

  return (
    <div className="min-h-screen w-full pb-12">
      <PageHeader title="FIRE" icon={Flame} />

      <PageContent>
        {(() => {
          const planSubNav = (
            <div className="flex flex-col sm:flex-row sm:items-center justify-between border-b border-border pb-1 mb-3 sm:mb-3.5 gap-3 min-w-0">
              <div className="min-w-0 flex-1 overflow-x-auto no-scrollbar">
                <AppTabs
                  tabs={tabs}
                  activeTab={activeTab}
                  onChange={(tabId) => setActiveTab(tabId as any)}
                  variant="underline"
                  className="border-b-0 -mb-1 w-auto"
                />
              </div>

              <div className="flex items-center gap-2 shrink-0">
                {(activeTab === 'projection' || activeTab === 'scenarios') && (
                  <SegPill<'real' | 'nominal'>
                    aria-label="Dollar valuation mode"
                    options={[
                      { id: 'real', label: 'Real' },
                      { id: 'nominal', label: 'Nominal' },
                    ]}
                    value={dollarMode}
                    onChange={setDollarMode}
                  />
                )}
                {/* Plan Selector & Management Controls */}
                <PlanManagementMenu
                  plans={plansList}
                  selectedPlan={selectedPlan}
                  onSelectPlan={(id) => setSelectedPlanId(id)}
                  onOpenWizardNew={openNewPlanWizard}
                  onOpenWizardEdit={(plan) => openEditPlanWizard(plan)}
                  onSetDefaultPlan={handleSetDefaultPlan}
                  onResetDefaultPlan={handleResetDefaultPlan}
                  onOpenExport={() => setExportModalOpen(true)}
                  onOpenDeleteConfirm={(plan) => {
                    setPlanToDelete(plan);
                    setDeleteDialogOpen(true);
                  }}
                  updating={updating}
                />
              </div>
            </div>
          );

          return (
            <MobileTabSwipeContainer
              tabs={tabs}
              activeTabId={activeTab}
              onTabChange={(tabId) => setActiveTab(tabId as 'projection' | 'scenarios' | 'settings')}
              header={planSubNav}
            >
              <div className="space-y-6">
                {planError && (
                  <div className="bg-rose-500/10 border border-rose-500/20 text-rose-600 dark:text-rose-400 px-4 py-2.5 rounded-xl text-xs font-semibold flex items-center justify-between">
                    <span>{planError}</span>
                    <button
                      type="button"
                      onClick={() => setPlanError(null)}
                      className="text-rose-500 hover:text-rose-700 dark:hover:text-rose-300 font-bold ml-4 cursor-pointer"
                    >
                      Dismiss
                    </button>
                  </div>
                )}
                {/* Tab Content */}
                {activeTab === 'projection' && selectedPlan && (
                  <ProjectionTab
                    plan={selectedPlan}
                    accounts={accountsList}
                    onUpdatePlan={handleUpdatePlan}
                    dollarMode={dollarMode}
                    onToggleDollarMode={setDollarMode}
                    viewMode={viewMode}
                    onToggleViewMode={setViewMode}
                    onWhatIfOptionsChange={setWhatIfOptions}
                  />
                )}

                {activeTab === 'scenarios' && selectedPlan && (
                  <ScenariosTab
                    plan={selectedPlan}
                    allPlans={plansList}
                    onUpdatePlan={handleUpdatePlan}
                    dollarMode={dollarMode}
                  />
                )}

                {activeTab === 'settings' && selectedPlan && (
                  <SettingsTab
                    plan={selectedPlan}
                    availableAccounts={accountsList}
                    onUpdatePlan={handleUpdatePlan}
                  />
                )}

                {!selectedPlan && (
                  <div className="bg-card border border-border rounded-xl p-8 text-center">
                    <p className="text-sm text-muted-foreground font-medium">
                      No plan selected. Create a plan to get started.
                    </p>
                  </div>
                )}
              </div>
            </MobileTabSwipeContainer>
          );
        })()}
      </PageContent>

      {/* Interactive Plan Setup Wizard */}
      <PlanWizardModal
        isOpen={wizardOpen}
        onClose={() => setWizardOpen(false)}
        onSave={handleSaveWizard}
        mode={wizardMode}
        initialPlan={editingPlanTarget || selectedPlan}
        defaultPlan={defaultPlan}
        availableAccounts={accountsList}
      />

      {/* Delete Plan Confirmation Dialog */}
      <ConfirmDeleteDialog
        open={deleteDialogOpen}
        onOpenChange={(open) => {
          setDeleteDialogOpen(open);
          if (!open) setPlanToDelete(null);
        }}
        title="Confirm Plan Deletion"
        description={
          <div className="space-y-2">
            <p>
              Are you sure you want to permanently delete{' '}
              <strong className="text-foreground">{planToDelete?.name}</strong>? This action cannot be undone.
            </p>
            {planToDelete?.isDefault && (
              <p className="text-amber-500 font-semibold pt-1">
                Note: This is currently your Default Plan. If deleted, another plan will be designated as default, or a fresh default plan will be initialized.
              </p>
            )}
          </div>
        }
        confirmText="Delete Plan"
        onConfirm={handleConfirmDeletePlan}
      />

      {/* FIRE Plan Export Modal */}
      {selectedPlan && (
        <FirePlanExportModal
          open={exportModalOpen}
          onOpenChange={setExportModalOpen}
          plan={selectedPlan}
          accounts={accountsList}
          engineOptions={whatIfOptions}
        />
      )}
    </div>
  );
}
