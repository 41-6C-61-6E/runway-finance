'use client';

import { useState, useEffect, useMemo } from 'react';
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { AlertTriangle, Search } from 'lucide-react';
import { Select } from '@/components/ui/select';
import { ClickOutsideBackdrop } from '@/components/ui/modal-overlay';
import { api, apiFetch } from '@/lib/utils/api-client';
import { formatCurrency } from '@/lib/utils/format';
import { isLiabilityAccount } from '@/lib/utils/account-scope';
import type { Goal } from '@/lib/types/goal';

interface GoalFormData {
  name: string;
  description: string;
  type: string;
  targetAmount: string;
  currentAmount: string;
  initialAmount: string;
  targetDate: string;
  categoryId: string;
  tagIds: string[];
  status: string;
  linkedAccountId: string;
  percentage: string;
  reserve: string;
  sortOrder: number;
  spendOnCompletion: string; // '' | 'true' | 'false'
  expectedAnnualReturn: string;
  monthlyContribution: string;
}

interface Category {
  id: string;
  parentId: string | null;
  name: string;
  color: string;
  isIncome: boolean;
}

interface TagItem {
  id: string;
  name: string;
  color: string;
}

interface GoalFormDialogProps {
  open: boolean;
  onClose: () => void;
  onSuccess: () => void;
  editGoal?: Goal | null;
}

interface Account {
  id: string;
  name: string;
  type: string;
  balance: string;
}

interface AllocationCheckResponse {
  sharedAccounts?: Array<{ accountId: string; goalCount: number }>;
}

const goalTypes = [
  { value: 'savings', label: 'Savings' },
  { value: 'payoff', label: 'Payoff' },
  { value: 'investment', label: 'Investment' },
  { value: 'other', label: 'Other' },
];

const statuses = [
  { value: 'active', label: 'Active' },
  { value: 'paused', label: 'Paused' },
  { value: 'pending', label: 'Pending' },
  { value: 'completed', label: 'Completed' },
];

export function GoalFormDialog({ open, onClose, onSuccess, editGoal }: GoalFormDialogProps) {
  const [accounts, setAccounts] = useState<Account[]>([]);
  const [categories, setCategories] = useState<Category[]>([]);
  const [allTags, setAllTags] = useState<TagItem[]>([]);
  const [tagSearch, setTagSearch] = useState('');
  const [showTagDropdown, setShowTagDropdown] = useState(false);
  const [showCategoryDropdown, setShowCategoryDropdown] = useState(false);
  const [categorySearch, setCategorySearch] = useState('');

  const [form, setForm] = useState<GoalFormData>({
    name: '',
    description: '',
    type: 'savings',
    targetAmount: '',
    currentAmount: '0',
    initialAmount: '0',
    targetDate: '',
    categoryId: '',
    tagIds: [],
    status: 'active',
    linkedAccountId: '',
    percentage: '100',
    reserve: '0',
    sortOrder: 0,
    spendOnCompletion: '',
    expectedAnnualReturn: '',
    monthlyContribution: '',
  });
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [sharedAccountWarning, setSharedAccountWarning] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return undefined;

    let cancelled = false;
    const loadDropdowns = async () => {
      try {
        const [accts, cats, tags] = await Promise.all([
          apiFetch<Account[]>('/api/accounts').catch(() => []),
          apiFetch<Category[]>('/api/categories').catch(() => []),
          apiFetch<TagItem[]>('/api/tags').catch(() => []),
        ]);
        if (cancelled) return;
        setAccounts(Array.isArray(accts) ? accts : []);
        setCategories(Array.isArray(cats) ? cats : []);
        setAllTags(Array.isArray(tags) ? tags : []);
      } catch {
        // ignore dropdown loading errors
      }
    };

    void loadDropdowns();

    if (editGoal) {
      const catId = typeof editGoal.category === 'object' && editGoal.category ? editGoal.category.id : '';
      const tagIdsList = editGoal.tags ? editGoal.tags.map((t) => t.id) : [];
      setForm({
        name: editGoal.name,
        description: editGoal.description || '',
        type: editGoal.type,
        targetAmount: editGoal.targetAmount,
        currentAmount: editGoal.currentAmount,
        initialAmount: editGoal.initialAmount ?? editGoal.currentAmount ?? '0',
        targetDate: editGoal.targetDate || '',
        categoryId: catId,
        tagIds: tagIdsList,
        status: editGoal.status,
        linkedAccountId: editGoal.linkedAccountId || '',
        percentage: editGoal.percentage || '100',
        reserve: editGoal.reserve || '0',
        sortOrder: editGoal.sortOrder ?? 0,
        spendOnCompletion:
          editGoal.spendOnCompletion === true
            ? 'true'
            : editGoal.spendOnCompletion === false
              ? 'false'
              : '',
        expectedAnnualReturn: editGoal.expectedAnnualReturn ?? '',
        monthlyContribution: editGoal.monthlyContribution ?? '',
      });
    } else {
      setForm({
        name: '',
        description: '',
        type: 'savings',
        targetAmount: '',
        currentAmount: '0',
        initialAmount: '0',
        targetDate: '',
        categoryId: '',
        tagIds: [],
        status: 'active',
        linkedAccountId: '',
        percentage: '100',
        reserve: '0',
        sortOrder: 0,
        spendOnCompletion: '',
        expectedAnnualReturn: '',
        monthlyContribution: '',
      });
    }
    setError('');
    setSharedAccountWarning(null);
    setCategorySearch('');
    setTagSearch('');
    setShowCategoryDropdown(false);
    setShowTagDropdown(false);

    return () => {
      cancelled = true;
    };
  }, [open, editGoal]);

  // Filter account choices appropriately for payoff vs asset goals
  const selectableAccounts = useMemo(() => {
    if (form.type === 'payoff') {
      const liabilities = accounts.filter((a) => isLiabilityAccount(a.type));
      const others = accounts.filter((a) => !isLiabilityAccount(a.type));
      return [...liabilities, ...others];
    }
    return accounts.filter((a) => !isLiabilityAccount(a.type));
  }, [accounts, form.type]);

  // Check for shared account when linked account changes
  useEffect(() => {
    if (!form.linkedAccountId || !open) {
      setSharedAccountWarning(null);
      return undefined;
    }

    let cancelled = false;
    const checkSharedAccount = async () => {
      try {
        const data = await apiFetch<AllocationCheckResponse>('/api/goals/allocation');
        if (cancelled) return;
        const shared = data.sharedAccounts?.find((s) => s.accountId === form.linkedAccountId);
        if (shared) {
          setSharedAccountWarning(
            `This account is linked to ${shared.goalCount} active goals. Funds will be allocated by order.`
          );
        } else {
          setSharedAccountWarning(null);
        }
      } catch {
        // ignore
      }
    };

    void checkSharedAccount();
    return () => {
      cancelled = true;
    };
  }, [form.linkedAccountId, open]);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const parsedTarget = form.targetAmount === '' ? NaN : parseFloat(form.targetAmount);
    if (!form.name.trim() || !Number.isFinite(parsedTarget) || parsedTarget < 0) {
      setError('Goal name and a non-negative target amount are required');
      return;
    }

    setSaving(true);
    setError('');

    const payload = {
      id: editGoal?.id,
      name: form.name.trim(),
      description: form.description,
      type: form.type,
      targetAmount: parsedTarget,
      currentAmount: parseFloat(form.currentAmount) || 0,
      initialAmount:
        form.type === 'payoff'
          ? parseFloat(form.initialAmount) || parseFloat(form.currentAmount) || 0
          : undefined,
      targetDate: form.targetDate || null,
      categoryId: form.categoryId || null,
      tagIds: form.tagIds,
      status: form.status,
      linkedAccountId: form.linkedAccountId || null,
      percentage: form.percentage,
      reserve: form.reserve,
      sortOrder: Number(form.sortOrder),
      spendOnCompletion:
        form.spendOnCompletion === 'true'
          ? true
          : form.spendOnCompletion === 'false'
            ? false
            : null,
      expectedAnnualReturn:
        form.type === 'investment' && form.expectedAnnualReturn !== ''
          ? parseFloat(form.expectedAnnualReturn) || 0
          : null,
      monthlyContribution:
        !form.linkedAccountId && form.monthlyContribution !== ''
          ? Math.max(0, parseFloat(form.monthlyContribution) || 0)
          : null,
    };

    try {
      if (editGoal) {
        await api.patch(`/api/goals?id=${encodeURIComponent(editGoal.id)}`, payload);
      } else {
        await api.post('/api/goals', payload);
      }
      onSuccess();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to save goal');
    } finally {
      setSaving(false);
    }
  };

  const isPayoff = form.type === 'payoff';

  return (
    <Dialog open={open} onOpenChange={(o) => { if (!o) onClose(); }}>
      <DialogContent className="max-w-md max-h-[90dvh] flex flex-col p-0 overflow-hidden">
        <DialogHeader className="p-4 sm:p-6 border-b shrink-0 pr-12">
          <DialogTitle>{editGoal ? 'Edit Goal' : 'Create New Goal'}</DialogTitle>
        </DialogHeader>

        <form onSubmit={handleSubmit} className="flex-1 flex flex-col min-h-0 overflow-hidden">
          <div className="flex-1 overflow-y-auto p-4 sm:p-6 space-y-4">
            {/* Name */}
            <div className="space-y-1.5">
              <Label htmlFor="goal-name">Goal Name</Label>
              <Input
                id="goal-name"
                value={form.name}
                onChange={(e) => setForm({ ...form, name: e.target.value })}
                placeholder="e.g., Emergency Fund"
                required
              />
            </div>

            {/* Description */}
            <div className="space-y-1.5">
              <Label htmlFor="goal-desc">Description</Label>
              <Input
                id="goal-desc"
                value={form.description}
                onChange={(e) => setForm({ ...form, description: e.target.value })}
                placeholder="Why are you saving for this?"
              />
            </div>

            {/* Type */}
            <div className="space-y-1.5">
              <Label htmlFor="goal-type">Type</Label>
              <Select
                id="goal-type"
                value={form.type}
                onChange={(e) => {
                  const nextType = e.target.value;
                  setForm((prev) => {
                    if (nextType === 'payoff' && !editGoal && prev.linkedAccountId && (!prev.initialAmount || parseFloat(prev.initialAmount) <= 0)) {
                      const acct = selectableAccounts.find((a) => a.id === prev.linkedAccountId);
                      if (acct) {
                        return { ...prev, type: nextType, initialAmount: String(Math.abs(parseFloat(acct.balance) || 0)) };
                      }
                    }
                    return { ...prev, type: nextType };
                  });
                }}
              >
                {goalTypes.map((t) => (
                  <option key={t.value} value={t.value}>{t.label}</option>
                ))}
              </Select>
            </div>

            {/* Starting Balance (for payoff goals) */}
            {isPayoff && (
              <div className="space-y-1.5">
                <Label htmlFor="goal-initial">Starting Balance</Label>
                <Input
                  id="goal-initial"
                  type="number"
                  step="0.01"
                  min="0"
                  value={form.initialAmount}
                  onChange={(e) => setForm({ ...form, initialAmount: e.target.value })}
                  placeholder="0"
                />
                <p className="text-micro text-muted-foreground">
                  Original debt balance when you started paying it down
                </p>
              </div>
            )}

            {/* Target Amount */}
            <div className="space-y-1.5">
              <Label htmlFor="goal-target">
                {isPayoff ? 'Target Remaining Balance (e.g. 0)' : 'Target Amount'}
              </Label>
              <Input
                id="goal-target"
                type="number"
                step="0.01"
                min="0"
                value={form.targetAmount}
                onChange={(e) => setForm({ ...form, targetAmount: e.target.value })}
                placeholder={isPayoff ? '0' : '10000'}
                required
              />
            </div>

            {/* Current Amount (manual entry, shown when no linked account) */}
            {!form.linkedAccountId && (
              <div className="space-y-1.5">
                <Label htmlFor="goal-current">
                  {isPayoff ? 'Current Remaining Debt' : 'Current Amount'}
                </Label>
                <Input
                  id="goal-current"
                  type="number"
                  step="0.01"
                  min="0"
                  value={form.currentAmount}
                  onChange={(e) => setForm({ ...form, currentAmount: e.target.value })}
                  placeholder="0"
                />
              </div>
            )}

            {/* Monthly Contribution (for unlinked goals) */}
            {!form.linkedAccountId && (
              <div className="space-y-1.5">
                <Label htmlFor="goal-monthly-contrib">
                  {isPayoff ? 'Planned Monthly Payment (optional)' : 'Planned Monthly Contribution (optional)'}
                </Label>
                <Input
                  id="goal-monthly-contrib"
                  type="number"
                  step="0.01"
                  min="0"
                  value={form.monthlyContribution}
                  onChange={(e) => setForm({ ...form, monthlyContribution: e.target.value })}
                  placeholder="0"
                />
                <p className="text-micro text-muted-foreground">
                  Used to project completion dates on the Milestones Timeline
                </p>
              </div>
            )}

            {/* Expected Annual Return (for investment goals) */}
            {form.type === 'investment' && (
              <div className="space-y-1.5">
                <Label htmlFor="goal-return">Expected Annual Return % (optional)</Label>
                <Input
                  id="goal-return"
                  type="number"
                  step="0.1"
                  min="0"
                  max="50"
                  value={form.expectedAnnualReturn}
                  onChange={(e) => setForm({ ...form, expectedAnnualReturn: e.target.value })}
                  placeholder="7"
                />
              </div>
            )}

            {/* Target Date */}
            <div className="space-y-1.5">
              <Label htmlFor="goal-date">Target Date</Label>
              <Input
                id="goal-date"
                type="date"
                value={form.targetDate}
                onChange={(e) => setForm({ ...form, targetDate: e.target.value })}
              />
            </div>

            {/* Category Selector */}
            <div className="space-y-1.5 relative">
              <Label htmlFor="goal-category">Category</Label>
              <div className="relative">
                {(() => {
                  const selectedCat = form.categoryId ? categories.find((c) => c.id === form.categoryId) : null;
                  const parents = categories.filter((c) => !c.parentId);
                  const getChildren = (parentId: string) => categories.filter((c) => c.parentId === parentId);

                  return (
                    <>
                      <button
                        type="button"
                        onClick={() => setShowCategoryDropdown(!showCategoryDropdown)}
                        className="w-full flex items-center gap-2 px-3 py-2 bg-background border border-input rounded-lg text-sm text-foreground hover:bg-muted transition-colors text-left"
                      >
                        {selectedCat ? (
                          <>
                            <div className="w-2.5 h-2.5 rounded-full shrink-0" style={{ backgroundColor: selectedCat.color }} />
                            <span>{selectedCat.name}</span>
                          </>
                        ) : (
                          <span className="text-muted-foreground">Uncategorized</span>
                        )}
                        <span className="ml-auto text-muted-foreground">▼</span>
                      </button>

                      {showCategoryDropdown && (
                        <>
                          <ClickOutsideBackdrop onClose={() => { setShowCategoryDropdown(false); setCategorySearch(''); }} />
                          <div className="absolute z-50 top-full left-0 right-0 mt-1 bg-card border border-border rounded-lg shadow-xl max-h-80 flex flex-col overflow-hidden">
                            <div className="relative p-2 border-b border-border">
                              <Search className="absolute left-3 top-1/2 -translate-y-1/2 h-3.5 w-3.5 text-muted-foreground pointer-events-none" />
                              <input
                                value={categorySearch}
                                onChange={(e) => setCategorySearch(e.target.value)}
                                placeholder="Search categories..."
                                className="w-full pl-7 pr-2 py-1.5 text-xs bg-background border border-input rounded-md text-foreground placeholder-muted-foreground focus:outline-none focus:ring-1 focus:ring-ring"
                                autoFocus
                                onClick={(e) => e.stopPropagation()}
                              />
                            </div>
                            <div className="flex-1 overflow-y-auto max-h-56">
                              {(() => {
                                const filter = categorySearch.toLowerCase();
                                const filteredParents = filter
                                  ? parents.filter(
                                      (p) =>
                                        p.name.toLowerCase().includes(filter) ||
                                        getChildren(p.id).some((c) => c.name.toLowerCase().includes(filter))
                                    )
                                  : parents;
                                const noResults = filteredParents.length === 0;
                                return (
                                  <>
                                    <button
                                      type="button"
                                      onClick={() => {
                                        setForm({ ...form, categoryId: '' });
                                        setShowCategoryDropdown(false);
                                        setCategorySearch('');
                                      }}
                                      className="w-full flex items-center gap-2 px-3 py-2 text-sm text-muted-foreground hover:bg-muted transition-colors text-left"
                                    >
                                      None (uncategorized)
                                    </button>
                                    {filteredParents.map((parent) => {
                                      const childList = filter
                                        ? getChildren(parent.id).filter((c) => c.name.toLowerCase().includes(filter))
                                        : getChildren(parent.id);
                                      if (filter && childList.length === 0 && !parent.name.toLowerCase().includes(filter)) return null;
                                      return (
                                        <div key={parent.id}>
                                          <div className="flex items-center gap-2 px-3 py-1 text-micro font-semibold text-muted-foreground bg-muted/30">
                                            <div className="w-1.5 h-1.5 rounded-full" style={{ backgroundColor: parent.color }} />
                                            {parent.name}
                                          </div>
                                          <button
                                            type="button"
                                            onClick={() => {
                                              setForm({ ...form, categoryId: parent.id });
                                              setShowCategoryDropdown(false);
                                              setCategorySearch('');
                                            }}
                                            className={`w-full flex items-center gap-2 px-6 py-2 text-sm transition-colors text-left ${
                                              form.categoryId === parent.id
                                                ? 'text-primary bg-primary/10'
                                                : 'text-foreground/80 hover:bg-muted'
                                            }`}
                                          >
                                            <div className="w-2 h-2 rounded-full shrink-0" style={{ backgroundColor: parent.color }} />
                                            {parent.name}
                                          </button>
                                          {childList.map((child) => (
                                            <button
                                              type="button"
                                              key={child.id}
                                              onClick={() => {
                                                setForm({ ...form, categoryId: child.id });
                                                setShowCategoryDropdown(false);
                                                setCategorySearch('');
                                              }}
                                              className={`w-full flex items-center gap-2 px-6 py-2 text-sm transition-colors text-left ${
                                                form.categoryId === child.id
                                                  ? 'text-primary bg-primary/10'
                                                  : 'text-foreground/80 hover:bg-muted'
                                              }`}
                                            >
                                              <div className="w-2 h-2 rounded-full shrink-0" style={{ backgroundColor: child.color }} />
                                              {child.name}
                                            </button>
                                          ))}
                                        </div>
                                      );
                                    })}
                                    {noResults && (
                                      <div className="px-3 py-4 text-xs text-muted-foreground text-center">
                                        No categories found
                                      </div>
                                    )}
                                  </>
                                );
                              })()}
                            </div>
                          </div>
                        </>
                      )}
                    </>
                  );
                })()}
              </div>
            </div>

            {/* Tags Picker */}
            <div className="space-y-1.5 relative">
              <Label>Tags</Label>
              <div className="relative">
                <div
                  className="min-h-9 w-full flex flex-wrap gap-1 px-3 py-1.5 bg-background border border-input rounded-lg cursor-pointer"
                  onClick={() => setShowTagDropdown(!showTagDropdown)}
                >
                  {form.tagIds.length === 0 && (
                    <span className="text-sm text-muted-foreground self-center">No tags selected</span>
                  )}
                  {form.tagIds.map((tagId) => {
                    const tag = allTags.find((t) => t.id === tagId);
                    if (!tag) return null;
                    return (
                      <span
                        key={tagId}
                        className="tag-pill inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-xs font-medium"
                        style={{ '--tag-color': tag.color } as React.CSSProperties}
                      >
                        #{tag.name}
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            setForm({ ...form, tagIds: form.tagIds.filter((id) => id !== tagId) });
                          }}
                          className="ml-0.5 text-current opacity-60 hover:opacity-100 font-bold"
                        >
                          ×
                        </button>
                      </span>
                    );
                  })}
                  <span className="ml-auto self-center text-muted-foreground text-xs">▼</span>
                </div>

                {showTagDropdown && (
                  <>
                    <ClickOutsideBackdrop onClose={() => { setShowTagDropdown(false); setTagSearch(''); }} />
                    <div className="absolute z-50 top-full left-0 right-0 mt-1 bg-card border border-border rounded-lg shadow-xl max-h-56 flex flex-col overflow-hidden">
                      <div className="relative p-2 border-b border-border">
                        <input
                          value={tagSearch}
                          onChange={(e) => setTagSearch(e.target.value)}
                          placeholder="Search tags..."
                          className="w-full px-3 py-1.5 text-xs bg-background border border-input rounded-md text-foreground placeholder-muted-foreground focus:outline-none focus:ring-1 focus:ring-ring"
                          autoFocus
                          onClick={(e) => e.stopPropagation()}
                        />
                      </div>
                      <div className="flex-1 overflow-y-auto">
                        {allTags.length === 0 && (
                          <div className="px-3 py-4 text-xs text-muted-foreground text-center">
                            No tags — create them in Settings → Tags
                          </div>
                        )}
                        {allTags
                          .filter((t) => !tagSearch || t.name.toLowerCase().includes(tagSearch.toLowerCase()))
                          .map((tag) => (
                            <button
                              type="button"
                              key={tag.id}
                              onClick={(e) => {
                                e.stopPropagation();
                                if (form.tagIds.includes(tag.id)) {
                                  setForm({ ...form, tagIds: form.tagIds.filter((id) => id !== tag.id) });
                                } else {
                                  setForm({ ...form, tagIds: [...form.tagIds, tag.id] });
                                }
                              }}
                              className={`w-full flex items-center gap-2 px-3 py-2 text-sm transition-colors text-left ${
                                form.tagIds.includes(tag.id)
                                  ? 'bg-primary/10 text-primary'
                                  : 'text-foreground/80 hover:bg-muted'
                              }`}
                            >
                              <span className="w-2 h-2 rounded-full shrink-0" style={{ backgroundColor: tag.color }} />
                              {tag.name}
                              {form.tagIds.includes(tag.id) && <span className="ml-auto text-xs">✓</span>}
                            </button>
                          ))}
                      </div>
                    </div>
                  </>
                )}
              </div>
            </div>

            {/* Status */}
            <div className="space-y-1.5">
              <Label htmlFor="goal-status">Status</Label>
              <Select
                id="goal-status"
                value={form.status}
                onChange={(e) => setForm({ ...form, status: e.target.value })}
              >
                {statuses.map((s) => (
                  <option key={s.value} value={s.value}>{s.label}</option>
                ))}
              </Select>
            </div>

            {/* Linked Account */}
            <div className="space-y-1.5">
              <Label htmlFor="goal-account">Linked Account (optional)</Label>
              <Select
                id="goal-account"
                value={form.linkedAccountId}
                onChange={(e) => {
                  const nextAcctId = e.target.value;
                  setForm((prev) => {
                    if (prev.type === 'payoff' && !editGoal && nextAcctId && (!prev.initialAmount || parseFloat(prev.initialAmount) <= 0)) {
                      const acct = selectableAccounts.find((a) => a.id === nextAcctId);
                      if (acct) {
                        return { ...prev, linkedAccountId: nextAcctId, initialAmount: String(Math.abs(parseFloat(acct.balance) || 0)) };
                      }
                    }
                    return { ...prev, linkedAccountId: nextAcctId };
                  });
                }}
              >
                <option value="">None</option>
                {selectableAccounts.map((a) => (
                  <option key={a.id} value={a.id}>
                    {a.name} ({a.type}) — {formatCurrency(parseFloat(a.balance) || 0)}
                  </option>
                ))}
              </Select>
            </div>

            {/* Shared Account Warning */}
            {form.linkedAccountId && sharedAccountWarning && (
              <div className="p-3 rounded-lg bg-amber-500/10 border border-amber-500/20">
                <div className="flex items-start gap-2">
                  <AlertTriangle className="w-4 h-4 text-amber-500 mt-0.5 shrink-0" />
                  <p className="text-xs text-amber-500">{sharedAccountWarning}</p>
                </div>
              </div>
            )}

            {/* Linked non-payoff allocation controls */}
            {form.linkedAccountId && !isPayoff && (
              <>
                <div className="space-y-1.5">
                  <Label htmlFor="goal-order">Allocation Order</Label>
                  <Input
                    id="goal-order"
                    type="number"
                    step="1"
                    min="0"
                    value={form.sortOrder}
                    onChange={(e) => setForm({ ...form, sortOrder: parseInt(e.target.value, 10) || 0 })}
                    placeholder="0"
                    className="w-24"
                  />
                  <p className="text-micro text-muted-foreground">
                    Determines allocation order among goals on the same account. Lower numbers are funded first.
                  </p>
                </div>

                <div className="space-y-1.5">
                  <Label htmlFor="goal-percentage">Percentage of Account</Label>
                  <div className="relative">
                    <Input
                      id="goal-percentage"
                      type="number"
                      step="1"
                      min="0"
                      max="100"
                      value={form.percentage}
                      onChange={(e) => setForm({ ...form, percentage: e.target.value })}
                      placeholder="100"
                      className="pr-8"
                    />
                    <span className="absolute right-3 top-1/2 -translate-y-1/2 text-muted-foreground text-sm pointer-events-none">%</span>
                  </div>
                  <p className="text-micro text-muted-foreground">
                    What % of the available account balance to allocate toward this goal
                  </p>
                </div>

                <div className="space-y-1.5">
                  <Label htmlFor="goal-reserve">Account Reserve</Label>
                  <div className="relative">
                    <span className="absolute left-3 top-1/2 -translate-y-1/2 text-muted-foreground text-sm pointer-events-none">$</span>
                    <Input
                      id="goal-reserve"
                      type="number"
                      step="0.01"
                      min="0"
                      value={form.reserve}
                      onChange={(e) => setForm({ ...form, reserve: e.target.value })}
                      placeholder="0"
                      className="pl-7"
                    />
                  </div>
                  <p className="text-micro text-muted-foreground">
                    Minimum safety floor kept in the account before funding this goal.
                  </p>
                </div>

                <div className="space-y-1.5">
                  <Label htmlFor="goal-completion-mode">On Completion</Label>
                  <Select
                    id="goal-completion-mode"
                    value={form.spendOnCompletion}
                    onChange={(e) => setForm({ ...form, spendOnCompletion: e.target.value })}
                  >
                    <option value="">
                      Auto ({form.type === 'investment' ? 'Keep earmarked' : 'Spend funds'})
                    </option>
                    <option value="true">Spend funds on completion (reduces balance)</option>
                    <option value="false">Keep earmarked in account (balance stays intact)</option>
                  </Select>
                </div>
              </>
            )}

            {/* Error */}
            {error && (
              <div className="p-3 rounded-lg bg-destructive/10 border border-destructive/20">
                <p className="text-sm text-destructive">{error}</p>
              </div>
            )}
          </div>

          {/* Footer */}
          <DialogFooter className="p-4 border-t shrink-0 sticky bottom-0 bg-background/95 backdrop-blur flex justify-end gap-2 z-10">
            <button
              type="button"
              onClick={onClose}
              className="px-4 py-2 text-sm text-foreground bg-muted hover:bg-accent rounded-lg transition-colors"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={saving}
              className="px-4 py-2 text-sm font-semibold text-primary-foreground bg-primary rounded-lg hover:opacity-90 disabled:opacity-50 transition-all"
            >
              {saving ? 'Saving...' : editGoal ? 'Save Changes' : 'Create Goal'}
            </button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
