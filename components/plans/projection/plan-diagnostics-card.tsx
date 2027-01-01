'use client';

import React, { useState } from 'react';
import {
  ShieldCheck,
  ShieldAlert,
  AlertTriangle,
  Sparkles,
  Info,
  CheckCircle2,
  ArrowRight,
  ChevronDown,
  ChevronUp,
} from 'lucide-react';
import { CollapsibleCardHeader } from '@/components/ui/collapsible-card-header';
import { useCardCollapsed } from '@/lib/hooks/use-card-collapsed';
import { formatCurrency } from '@/lib/utils/format';
import type { PlanAuditReport, PlanDiagnostic, DiagnosticSeverity } from '@/lib/services/retirement-engine';

export interface PlanDiagnosticsCardProps {
  auditReport: PlanAuditReport | null;
  onApplyUpdate?: (updates: Record<string, any>) => void;
}

const SEVERITY_META: Record<
  DiagnosticSeverity,
  {
    label: string;
    badgeClass: string;
    cardBorder: string;
    icon: React.ComponentType<{ className?: string }>;
  }
> = {
  critical: {
    label: 'Critical',
    badgeClass: 'bg-rose-500/15 text-rose-500 border-rose-500/30',
    cardBorder: 'border-rose-500/30 bg-rose-500/[0.04]',
    icon: ShieldAlert,
  },
  warning: {
    label: 'Warning',
    badgeClass: 'bg-amber-500/15 text-amber-500 border-amber-500/30',
    cardBorder: 'border-amber-500/30 bg-amber-500/[0.04]',
    icon: AlertTriangle,
  },
  opportunity: {
    label: 'Optimize',
    badgeClass: 'bg-emerald-500/15 text-emerald-500 border-emerald-500/30',
    cardBorder: 'border-emerald-500/30 bg-emerald-500/[0.04]',
    icon: Sparkles,
  },
  info: {
    label: 'Info',
    badgeClass: 'bg-sky-500/15 text-sky-500 border-sky-500/30',
    cardBorder: 'border-sky-500/30 bg-sky-500/[0.04]',
    icon: Info,
  },
};

export function PlanDiagnosticsCard({ auditReport, onApplyUpdate }: PlanDiagnosticsCardProps) {
  const [isCollapsed, setIsCollapsed] = useCardCollapsed('fire_plan_diagnostics', true);
  const [showAll, setShowAll] = useState(false);

  if (!auditReport) return null;

  const { diagnostics, bridgeSummary, contributionSummary } = auditReport;
  const criticalCount = diagnostics.filter((d) => d.severity === 'critical').length;
  const warningCount = diagnostics.filter((d) => d.severity === 'warning').length;
  const opportunityCount = diagnostics.filter((d) => d.severity === 'opportunity').length;

  const visibleDiagnostics: PlanDiagnostic[] = showAll ? diagnostics : diagnostics.slice(0, 4);

  return (
    <div className="bg-card border border-border rounded-xl shadow-sm overflow-hidden">
      <CollapsibleCardHeader
        isCollapsed={isCollapsed}
        onToggle={setIsCollapsed}
        icon={criticalCount > 0 ? ShieldAlert : ShieldCheck}
        title={`Fiduciary Plan Audit (${diagnostics.length} ${diagnostics.length === 1 ? 'Check' : 'Checks'})`}
        description="Automated sanity checks for tax traps, early penalties, contribution limits & data errors"
        actions={
          <div className="flex items-center gap-1.5 flex-wrap">
            <span
              className={`px-2 py-0.5 rounded-full text-[10px] font-bold font-mono border ${
                auditReport.grade === 'D' || auditReport.grade === 'F'
                  ? 'bg-rose-500/15 text-rose-500 border-rose-500/30'
                  : auditReport.grade === 'C'
                  ? 'bg-amber-500/15 text-amber-500 border-amber-500/30'
                  : 'bg-primary/10 text-primary border-primary/25'
              }`}
            >
              Grade {auditReport.grade} · {auditReport.score}/100
            </span>
            {criticalCount > 0 && (
              <span className="px-2 py-0.5 rounded-full text-[10px] font-bold bg-rose-500/15 text-rose-500 border border-rose-500/30">
                {criticalCount} Critical
              </span>
            )}
            {warningCount > 0 && (
              <span className="px-2 py-0.5 rounded-full text-[10px] font-bold bg-amber-500/15 text-amber-500 border border-amber-500/30">
                {warningCount} {warningCount === 1 ? 'Warning' : 'Warnings'}
              </span>
            )}
            {opportunityCount > 0 && (
              <span className="px-2 py-0.5 rounded-full text-[10px] font-bold bg-emerald-500/15 text-emerald-500 border border-emerald-500/30">
                {opportunityCount} Optimize
              </span>
            )}
            {criticalCount === 0 && warningCount === 0 && opportunityCount === 0 && (
              <span className="px-2 py-0.5 rounded-full text-[10px] font-bold bg-emerald-500/15 text-emerald-500 border border-emerald-500/30">
                {diagnostics.length === 0 ? 'All Passed' : `${diagnostics.length} Info`}
              </span>
            )}
          </div>
        }
      />

      {!isCollapsed && (
        <div className="p-4 sm:p-5 space-y-3">
          {/* Quick Bridge & Contribution Health Strip */}
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 text-xs">
            <div className="bg-muted/30 border border-border rounded-lg p-2.5">
              <span className="text-[10px] text-muted-foreground block">Annual Contributions</span>
              <span className="font-mono font-bold text-foreground">
                {formatCurrency(contributionSummary.annualEmployeeContrib + contributionSummary.annualEmployerMatch)}/yr
              </span>
            </div>
            <div className="bg-muted/30 border border-border rounded-lg p-2.5">
              <span className="text-[10px] text-muted-foreground block">Employer Match Captured</span>
              <span className={`font-mono font-bold ${contributionSummary.missedMatchAnnual > 100 ? 'text-rose-500' : 'text-emerald-500'}`}>
                {formatCurrency(contributionSummary.annualEmployerMatch)}/yr
              </span>
            </div>
            <div className="bg-muted/30 border border-border rounded-lg p-2.5">
              <span className="text-[10px] text-muted-foreground block">Pre-59.5 Bridge Horizon</span>
              <span className="font-mono font-bold text-foreground">
                {bridgeSummary.yearsBefore59_5 > 0
                  ? `${Math.round(Math.min(bridgeSummary.yearsBefore59_5, bridgeSummary.yearsCovered) * 10) / 10} / ${Math.round(bridgeSummary.yearsBefore59_5 * 10) / 10} yrs`
                  : 'Exempt (59.5+)'}
              </span>
            </div>
            <div className="bg-muted/30 border border-border rounded-lg p-2.5">
              <span className="text-[10px] text-muted-foreground block">Penalty-Free At Retire</span>
              <span className="font-mono font-bold text-foreground">
                {formatCurrency(bridgeSummary.penaltyFreeAtRetirementReal)}
              </span>
            </div>
          </div>

          {diagnostics.length === 0 ? (
            <div className="flex items-center gap-2.5 p-3.5 rounded-xl bg-emerald-500/10 border border-emerald-500/20 text-xs text-emerald-600 dark:text-emerald-400">
              <CheckCircle2 className="w-4 h-4 shrink-0" />
              <span className="font-semibold">
                All fiduciary checks passed — no early withdrawal penalties, double-inflation traps, or missed employer matches detected.
              </span>
            </div>
          ) : (
            <div className="space-y-2.5">
              {visibleDiagnostics.map((diag) => {
                const meta = SEVERITY_META[diag.severity];
                const IconComp = meta.icon;
                return (
                  <div
                    key={diag.id}
                    className={`rounded-xl border p-3.5 flex flex-col sm:flex-row sm:items-start justify-between gap-3 ${meta.cardBorder}`}
                  >
                    <div className="space-y-1 min-w-0">
                      <div className="flex items-center gap-2 flex-wrap">
                        <span className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-md text-[10px] font-bold border ${meta.badgeClass}`}>
                          <IconComp className="w-3 h-3 shrink-0" />
                          {meta.label}
                        </span>
                        <h4 className="text-xs font-bold text-foreground">{diag.title}</h4>
                        {diag.dollarImpact && diag.dollarImpact > 0 ? (
                          <span className="text-[10px] font-mono font-bold text-muted-foreground">
                            (~{formatCurrency(diag.dollarImpact)} impact)
                          </span>
                        ) : null}
                      </div>
                      <p className="text-xs text-muted-foreground leading-relaxed">{diag.description}</p>
                      <p className="text-[11px] font-medium text-foreground/90">
                        <span className="text-primary font-semibold">Recommendation: </span>
                        {diag.recommendation}
                      </p>
                    </div>

                    {diag.action && onApplyUpdate && (
                      <button
                        type="button"
                        onClick={() => onApplyUpdate(diag.action!.planUpdate)}
                        className="inline-flex items-center gap-1.5 px-3 py-1.5 bg-primary text-primary-foreground hover:bg-primary/90 rounded-lg text-[11px] font-bold transition-all cursor-pointer shrink-0 shadow-xs self-start"
                      >
                        <span>{diag.action.label}</span>
                        <ArrowRight className="w-3 h-3" />
                      </button>
                    )}
                  </div>
                );
              })}

              {diagnostics.length > 4 && (
                <button
                  type="button"
                  onClick={() => setShowAll((v) => !v)}
                  className="w-full py-2 flex items-center justify-center gap-1.5 text-xs font-semibold text-muted-foreground hover:text-foreground bg-muted/30 hover:bg-muted/60 rounded-lg transition-colors cursor-pointer"
                >
                  {showAll ? (
                    <>
                      <ChevronUp className="w-3.5 h-3.5" />
                      <span>Show Top 4 Findings</span>
                    </>
                  ) : (
                    <>
                      <ChevronDown className="w-3.5 h-3.5" />
                      <span>Show All {diagnostics.length} Audit Findings</span>
                    </>
                  )}
                </button>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
