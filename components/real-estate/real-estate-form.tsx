'use client';

import React from 'react';
import { Input } from '@/components/ui/input';
import { Select } from '@/components/ui/select';
import { extractRedfinPropertyId } from './estimate-helpers';

export interface RealEstateFormMeta {
  redfinPropertyId?: string;
  /** Legacy: previously used for address-based lookup; kept for display only. */
  address?: string;
  valuationMethod?: string;
  redfinEstimateTier?: 'conservative' | 'normal' | 'optimistic';
  bedrooms?: string | number;
  bathrooms?: string | number;
  squareFootage?: string | number;
  purchasePrice?: string | number;
  purchaseDate?: string;
  zipCode?: string;
  linkedMortgageId?: string;
  mortgageAccountIds?: string[];
  syncFrequency?: string;
  [key: string]: any;
}

interface RealEstateFormFieldsProps {
  meta: RealEstateFormMeta;
  onChange: (updated: RealEstateFormMeta) => void;
  validatingAddress?: boolean;
  onValidateAddress?: () => void;
  validationResult?: { status: 'success' | 'error'; message: string } | null;
  availableMortgages?: Array<{ id: string; name: string }>;
  showSyncFrequency?: boolean;
}

export function extractZipCodeFromAddress(address?: string): string | null {
  if (!address) return null;
  const match = address.match(/\b(\d{5})(?:-\d{4})?\b/);
  return match ? match[1] : null;
}

export function RealEstateFormFields({
  meta,
  onChange,
  validatingAddress,
  onValidateAddress,
  validationResult,
  availableMortgages = [],
  showSyncFrequency = true,
}: RealEstateFormFieldsProps) {

  // Existing accounts may still carry the ID inside the legacy address
  // field (pasted link or bare ID) — surface it so nothing has to be retyped.
  const legacyIdFromAddress = extractRedfinPropertyId(meta.address);
  const propertyIdValue = meta.redfinPropertyId || legacyIdFromAddress || '';

  const handlePropertyIdChange = (raw: string) => {
    onChange({ ...meta, redfinPropertyId: extractRedfinPropertyId(raw) || raw.trim() });
  };

  return (
    <div className="space-y-4">
      {/* Redfin Property ID */}
      <div>
        <label className="block text-sm font-medium text-foreground mb-1">Redfin Property ID</label>
        <div className="flex gap-2">
          <div className="relative flex-grow">
            <Input
              value={propertyIdValue}
              onChange={(e) => handlePropertyIdChange(e.target.value)}
              placeholder="e.g., 446533"
            />
          </div>
          {onValidateAddress && (
            <button
              type="button"
              onClick={onValidateAddress}
              disabled={validatingAddress}
              className="px-3 py-2 text-xs font-semibold bg-primary hover:opacity-90 disabled:opacity-50 text-primary-foreground rounded-lg transition-all"
            >
              {validatingAddress ? 'Checking...' : 'Validate'}
            </button>
          )}
        </div>
        <p className="text-[11px] mt-1 text-muted-foreground">
          Find it on redfin.com — it&apos;s the number after /home/ in the property URL. Pasting the full link works too.
        </p>
        {validationResult && (
          <p className={`text-xs mt-1 font-medium ${validationResult.status === 'success' ? 'text-chart-1' : 'text-destructive'}`}>
            {validationResult.message}
          </p>
        )}
      </div>

      {/* Valuation Method */}
      <div>
        <label className="block text-sm font-medium text-foreground mb-1">Valuation Method</label>
        <Select
          className="rounded-md"
          value={meta.valuationMethod || 'manual'}
          onChange={(e) => onChange({ ...meta, valuationMethod: e.target.value })}
        >
          <option value="manual">Manual (Use balance/snapshot entries)</option>
          <option value="redfin">Automated Redfin Estimates</option>
          <option value="hpi">FHFA Housing Price Index (HPI) Growth</option>
        </Select>
      </div>

      {(meta.valuationMethod === 'redfin' || propertyIdValue) && (
        <div>
          <label className="block text-sm font-medium text-foreground mb-1">Redfin Estimate Tier</label>
          <Select
            className="rounded-md"
            value={meta.redfinEstimateTier || 'normal'}
            onChange={(e) => onChange({ ...meta, redfinEstimateTier: e.target.value as 'conservative' | 'normal' | 'optimistic' })}
          >
            <option value="conservative">Conservative</option>
            <option value="normal">Normal (Midpoint)</option>
            <option value="optimistic">Optimistic</option>
          </Select>
        </div>
      )}

      {/* Beds, Baths, Sq Ft */}
      <div className="grid grid-cols-3 gap-3">
        <div>
          <label className="block text-sm font-medium text-foreground mb-1">Beds</label>
          <Input
            type="number"
            step="0.5"
            value={meta.bedrooms || ''}
            onChange={(e) => onChange({ ...meta, bedrooms: e.target.value })}
            placeholder="e.g., 3"
          />
        </div>
        <div>
          <label className="block text-sm font-medium text-foreground mb-1">Baths</label>
          <Input
            type="number"
            step="0.5"
            value={meta.bathrooms || ''}
            onChange={(e) => onChange({ ...meta, bathrooms: e.target.value })}
            placeholder="e.g., 2"
          />
        </div>
        <div>
          <label className="block text-sm font-medium text-foreground mb-1">Sq Ft</label>
          <Input
            type="number"
            value={meta.squareFootage || ''}
            onChange={(e) => onChange({ ...meta, squareFootage: e.target.value })}
            placeholder="e.g., 1500"
          />
        </div>
      </div>

      {/* Purchase Price & Purchase Date */}
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
        <div>
          <label className="block text-sm font-medium text-foreground mb-1">Purchase Price</label>
          <Input
            type="number"
            step="0.01"
            value={meta.purchasePrice || ''}
            onChange={(e) => onChange({ ...meta, purchasePrice: e.target.value })}
            placeholder="e.g., 350000"
          />
        </div>
        <div>
          <label className="block text-sm font-medium text-foreground mb-1">Purchase Date</label>
          <Input
            type="date"
            value={meta.purchaseDate || ''}
            onChange={(e) => onChange({ ...meta, purchaseDate: e.target.value })}
          />
        </div>
      </div>

      {/* ZIP Code */}
      <div>
        <div className="flex items-center justify-between mb-1">
          <label className="block text-sm font-medium text-foreground">ZIP Code (for HPI estimation)</label>
          {extractZipCodeFromAddress(meta.address) && (
            <span className="text-[10px] px-1.5 py-0.5 rounded bg-muted text-muted-foreground font-mono">
              Auto-detected
            </span>
          )}
        </div>
        <Input
          value={meta.zipCode || ''}
          onChange={(e) => onChange({ ...meta, zipCode: e.target.value })}
          placeholder="e.g., 94105"
        />
      </div>

      {/* Linked Mortgage */}
      {availableMortgages.length > 0 && (
        <div>
          <label className="block text-sm font-medium text-foreground mb-1">Linked Mortgage</label>
          <Select
            className="rounded-md"
            value={meta.linkedMortgageId || ''}
            onChange={(e) => onChange({ ...meta, linkedMortgageId: e.target.value })}
          >
            <option value="">None / Unlinked</option>
            {availableMortgages.map((m) => (
              <option key={m.id} value={m.id}>
                {m.name}
              </option>
            ))}
          </Select>
        </div>
      )}

      {/* Sync Frequency */}
      {showSyncFrequency && (
        <div>
          <label className="block text-sm font-medium text-foreground mb-1">Sync Frequency</label>
          <Select
            className="rounded-md"
            value={meta.syncFrequency || 'monthly'}
            onChange={(e) => onChange({ ...meta, syncFrequency: e.target.value })}
          >
            <option value="daily">Daily</option>
            <option value="weekly">Weekly</option>
            <option value="monthly">Monthly</option>
            <option value="manual">Manual Only</option>
          </Select>
        </div>
      )}
    </div>
  );
}
