'use client';

import React from 'react';
import { formatCurrency } from '@/lib/utils/format';

export interface PlanAccountItem {
  id: string;
  name?: string;
  type?: string;
  balance?: string | number;
  isIncluded?: boolean;
  isNewLiveAccount?: boolean;
}

interface StepAccountsProps {
  accountsToDisplay: PlanAccountItem[];
  accountInclusions: Record<string, boolean>;
  toggleAccountInclusion: (accId: string) => void;
  handleSelectAllAccounts: (include: boolean) => void;
}

export function StepAccounts({
  accountsToDisplay,
  accountInclusions,
  toggleAccountInclusion,
  handleSelectAllAccounts,
}: StepAccountsProps) {
  const newLiveAccounts = accountsToDisplay.filter((acc) => acc.isNewLiveAccount);
  const existingPlanAccounts = accountsToDisplay.filter((acc) => !acc.isNewLiveAccount);
  const hasUncheckedNew = newLiveAccounts.some((acc) => accountInclusions[acc.id] !== true);

  const includeAllNew = () => {
    newLiveAccounts.forEach((acc) => {
      if (accountInclusions[acc.id] !== true) {
        toggleAccountInclusion(acc.id);
      }
    });
  };

  const renderAccountRow = (acc: PlanAccountItem) => {
    const isInc =
      accountInclusions[acc.id] !== undefined
        ? Boolean(accountInclusions[acc.id])
        : !acc.isNewLiveAccount;
    return (
      <div
        key={acc.id}
        onClick={() => toggleAccountInclusion(acc.id)}
        className={`flex items-center justify-between p-3 rounded-xl border transition-all cursor-pointer ${
          isInc
            ? 'bg-muted/30 border-primary/40 shadow-xs'
            : 'bg-muted/10 border-border opacity-60'
        }`}
      >
        <div className="flex items-center gap-3 min-w-0">
          <input
            type="checkbox"
            checked={isInc}
            onClick={(e) => e.stopPropagation()}
            onChange={() => toggleAccountInclusion(acc.id)}
            className="w-4 h-4 accent-primary rounded cursor-pointer shrink-0"
          />
          <div className="min-w-0">
            <div className="flex items-center gap-1.5 flex-wrap">
              <span className="text-xs font-bold text-foreground truncate">
                {acc.name || 'Account'}
              </span>
              {acc.isNewLiveAccount && (
                <span className="text-micro font-bold uppercase px-1.5 py-0.5 rounded bg-emerald-500/15 text-emerald-600 dark:text-emerald-400 border border-emerald-500/25">
                  New
                </span>
              )}
            </div>
            <span className="text-micro uppercase font-semibold text-muted-foreground">
              {(acc.type || 'account').replace(/_/g, ' ')}
            </span>
          </div>
        </div>
        <span className="font-mono text-xs font-bold text-foreground shrink-0 ml-2">
          {formatCurrency(parseFloat(String(acc.balance)) || 0)}
        </span>
      </div>
    );
  };

  return (
    <div className="space-y-4 animate-in fade-in duration-200">
      <div className="flex items-center justify-between gap-2 flex-wrap">
        <div>
          <h4 className="text-xs font-bold text-foreground">Select Portfolio Accounts to Include</h4>
          <p className="text-caption text-muted-foreground">
            Checked accounts are included in accumulation savings and drawdown calculations
          </p>
        </div>
        <div className="flex items-center gap-2 text-xs">
          {hasUncheckedNew && (
            <>
              <button
                type="button"
                onClick={includeAllNew}
                className="text-emerald-600 dark:text-emerald-400 hover:underline font-semibold cursor-pointer"
              >
                Include All New
              </button>
              <span className="text-muted-foreground">•</span>
            </>
          )}
          <button
            type="button"
            onClick={() => handleSelectAllAccounts(true)}
            className="text-primary hover:underline font-semibold cursor-pointer"
          >
            Select All
          </button>
          <span className="text-muted-foreground">•</span>
          <button
            type="button"
            onClick={() => handleSelectAllAccounts(false)}
            className="text-muted-foreground hover:underline cursor-pointer"
          >
            Deselect All
          </button>
        </div>
      </div>

      <div className="space-y-3 max-h-72 overflow-y-auto pr-1">
        {accountsToDisplay.length === 0 ? (
          <div className="p-4 text-center border border-dashed border-border rounded-xl text-xs text-muted-foreground">
            No accounts found. Default starter accounts will be created for this plan.
          </div>
        ) : (
          <>
            {newLiveAccounts.length > 0 && (
              <div className="space-y-2">
                <div className="text-micro font-bold uppercase tracking-wider text-emerald-600 dark:text-emerald-400 px-1">
                  New from your accounts — check to add to this plan
                </div>
                {newLiveAccounts.map(renderAccountRow)}
              </div>
            )}
            {existingPlanAccounts.length > 0 && (
              <div className="space-y-2">
                {newLiveAccounts.length > 0 && (
                  <div className="text-micro font-bold uppercase tracking-wider text-muted-foreground px-1 pt-1">
                    Current Plan Accounts
                  </div>
                )}
                {existingPlanAccounts.map(renderAccountRow)}
              </div>
            )}
          </>
        )}
      </div>
    </div>
  );
}

