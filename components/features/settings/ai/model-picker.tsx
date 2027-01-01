'use client';

import { useState, useMemo, useRef, useEffect } from 'react';
import { ChevronDown, Check, Sparkles, X } from 'lucide-react';
import { isFreeModelId } from '@/lib/ai/optimization';
import { cn } from '@/lib/utils';

export interface ModelPickerProps {
  value: string;
  onChange: (value: string) => void;
  onBlur?: (value: string) => void;
  models: string[];
  isOpenRouter: boolean;
  defaultFreeOnly?: boolean;
  placeholder?: string;
  disabled?: boolean;
  allowEmpty?: boolean;
  emptyLabel?: string;
  ariaLabel?: string;
}

const MAX_VISIBLE_OPTIONS = 80;

export function ModelPicker({
  value,
  onChange,
  onBlur,
  models,
  isOpenRouter,
  defaultFreeOnly = false,
  placeholder = 'e.g. openrouter/free or gpt-4o-mini',
  disabled = false,
  allowEmpty = false,
  emptyLabel = 'Use primary provider model',
  ariaLabel = 'Select AI model',
}: ModelPickerProps) {
  const [open, setOpen] = useState(false);
  const [freeOnly, setFreeOnly] = useState(defaultFreeOnly);
  const [filterText, setFilterText] = useState('');
  const containerRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    setFreeOnly(defaultFreeOnly);
  }, [defaultFreeOnly]);

  useEffect(() => {
    if (!open) return undefined;
    const handlePointerDown = (e: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(e.target as Node)) {
        setOpen(false);
        setFilterText('');
      }
    };
    document.addEventListener('mousedown', handlePointerDown);
    return () => document.removeEventListener('mousedown', handlePointerDown);
  }, [open]);

  const filtered = useMemo(() => {
    const query = filterText.trim().toLowerCase();
    return models.filter((m) => {
      if (isOpenRouter && freeOnly && !isFreeModelId(m)) return false;
      if (query && !m.toLowerCase().includes(query)) return false;
      return true;
    });
  }, [models, isOpenRouter, freeOnly, filterText]);

  const visible = filtered.slice(0, MAX_VISIBLE_OPTIONS);
  const hasDropdown = models.length > 0;

  const commitValue = (next: string) => {
    onChange(next);
    onBlur?.(next);
    setOpen(false);
    setFilterText('');
  };

  return (
    <div ref={containerRef} className="relative space-y-1.5">
      {isOpenRouter && (
        <div className="flex flex-wrap items-center gap-1.5">
          <button
            type="button"
            disabled={disabled}
            onClick={() => commitValue('openrouter/free')}
            className={cn(
              'inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-micro font-medium border transition-colors cursor-pointer disabled:opacity-50',
              value.trim().toLowerCase() === 'openrouter/free'
                ? 'bg-primary/15 text-primary border-primary/40'
                : 'bg-muted/60 text-muted-foreground border-border hover:text-foreground hover:bg-muted'
            )}
          >
            <Sparkles className="w-3 h-3" />
            <span>openrouter/free</span>
          </button>

          {hasDropdown && (
            <button
              type="button"
              disabled={disabled}
              onClick={() => setFreeOnly((prev) => !prev)}
              aria-pressed={freeOnly}
              className={cn(
                'inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-micro font-medium border transition-colors cursor-pointer disabled:opacity-50',
                freeOnly
                  ? 'bg-status-positive/15 text-status-positive border-status-positive/40'
                  : 'bg-muted/60 text-muted-foreground border-border hover:text-foreground hover:bg-muted'
              )}
            >
              <span>Free only</span>
            </button>
          )}
        </div>
      )}

      <div className="relative flex items-center">
        <input
          type="text"
          value={open ? filterText : value}
          disabled={disabled}
          aria-label={ariaLabel}
          onFocus={() => {
            if (hasDropdown) {
              setFilterText('');
              setOpen(true);
            }
          }}
          onChange={(e) => {
            const next = e.target.value;
            if (hasDropdown && open) {
              setFilterText(next);
              onChange(next);
            } else {
              onChange(next);
            }
          }}
          onBlur={() => {
            if (!open) {
              onBlur?.(value);
            }
          }}
          onKeyDown={(e) => {
            if (e.key === 'Escape') {
              setOpen(false);
              setFilterText('');
            } else if (e.key === 'Enter' && open) {
              e.preventDefault();
              if (visible.length > 0 && filterText.trim()) {
                commitValue(visible[0]);
              } else {
                commitValue(value.trim());
              }
            }
          }}
          placeholder={open ? 'Search models or type a custom ID…' : placeholder}
          className="w-full px-3 py-2 pr-14 bg-background border border-input rounded-lg text-foreground text-sm font-mono focus:outline-none focus:ring-2 focus:ring-ring disabled:opacity-50"
        />

        <div className="absolute right-1.5 flex items-center gap-0.5">
          {allowEmpty && value && !disabled && (
            <button
              type="button"
              aria-label="Clear model override"
              onClick={() => commitValue('')}
              className="p-1 text-muted-foreground hover:text-foreground rounded-md hover:bg-muted transition-colors cursor-pointer"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          )}
          {hasDropdown && (
            <button
              type="button"
              disabled={disabled}
              aria-label="Toggle model list"
              onClick={() => {
                setOpen((prev) => {
                  if (!prev) setFilterText('');
                  return !prev;
                });
              }}
              className="p-1 text-muted-foreground hover:text-foreground rounded-md hover:bg-muted transition-colors cursor-pointer disabled:opacity-50"
            >
              <ChevronDown className={cn('w-4 h-4 transition-transform', open && 'rotate-180')} />
            </button>
          )}
        </div>
      </div>

      {open && hasDropdown && (
        <div
          role="listbox"
          aria-label={ariaLabel}
          className="absolute z-50 w-full mt-1 max-h-60 overflow-y-auto rounded-lg border border-border bg-card shadow-lg py-1"
        >
          {allowEmpty && (
            <button
              type="button"
              role="option"
              aria-selected={!value}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => commitValue('')}
              className={cn(
                'w-full px-3 py-1.5 text-left text-xs flex items-center justify-between gap-2 hover:bg-muted transition-colors cursor-pointer',
                !value && 'text-primary font-medium'
              )}
            >
              <span className="truncate">{emptyLabel}</span>
              {!value && <Check className="w-3.5 h-3.5 shrink-0" />}
            </button>
          )}

          {visible.length === 0 ? (
            <div className="px-3 py-2 text-xs text-muted-foreground">
              No matching models{freeOnly ? ' with Free filter enabled' : ''}. Press Enter to use &quot;{filterText}&quot;.
            </div>
          ) : (
            visible.map((modelId) => {
              const selected = modelId === value;
              const isFree = isFreeModelId(modelId);
              return (
                <button
                  key={modelId}
                  type="button"
                  role="option"
                  aria-selected={selected}
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => commitValue(modelId)}
                  className={cn(
                    'w-full px-3 py-1.5 text-left text-xs font-mono flex items-center justify-between gap-2 hover:bg-muted transition-colors cursor-pointer',
                    selected ? 'bg-primary/10 text-primary font-medium' : 'text-foreground'
                  )}
                >
                  <span className="truncate">{modelId}</span>
                  <span className="flex items-center gap-1.5 shrink-0">
                    {isOpenRouter && isFree && (
                      <span className="px-1.5 py-0.5 rounded bg-status-positive/15 text-status-positive text-micro font-sans font-medium">
                        free
                      </span>
                    )}
                    {selected && <Check className="w-3.5 h-3.5" />}
                  </span>
                </button>
              );
            })
          )}

          {filtered.length > MAX_VISIBLE_OPTIONS && (
            <div className="px-3 py-1.5 text-micro text-muted-foreground border-t border-border/50">
              Showing {MAX_VISIBLE_OPTIONS} of {filtered.length} models — type to narrow results.
            </div>
          )}
        </div>
      )}
    </div>
  );
}
