'use client';

import React, { useState, useEffect, useRef } from 'react';
import { usePathname } from 'next/navigation';
import Link from 'next/link';
import { ClickOutsideBackdrop } from '@/components/ui/modal-overlay';
import {
  Landmark,
  Receipt,
  CreditCard,
  Menu,
  X,
  ChartSpline,
  ChartBar,
  Home,
  Target,
  Calculator,
  Database,
  Sparkles,
  LayoutDashboard,
  CandlestickChart,
  Minus,
  ArrowLeftRight,
  Flame,
  Settings,
  Bug,
  ChevronLeft,
  ChevronRight,
  WifiOff,
} from 'lucide-react';
import { useHiddenPages, type HiddenPageKey, DEV_MODE_PAGE_KEYS } from '@/lib/hooks/use-hidden-pages';
import { haptic } from '@/lib/haptics';
import { useQuery } from '@tanstack/react-query';

export type NavCategory = 'finances' | 'planning' | 'tools';

export const NAV_CATEGORIES = [
  { id: 'finances' as const, label: 'Daily Finances' },
  { id: 'planning' as const, label: 'Planning & Wealth' },
  { id: 'tools' as const, label: 'Tools & Settings' },
];

interface NavItem {
  id: string;
  href: string;
  label: string;
  icon: React.ComponentType<any>;
  pageKey?: string;
  category: NavCategory;
}

const ALL_NAV_ITEMS: NavItem[] = [
  // Daily Finances
  { id: 'net-worth', href: '/', label: 'Net Worth', icon: ChartSpline, pageKey: 'netWorth', category: 'finances' },
  { id: 'accounts', href: '/accounts', label: 'Accounts', icon: Landmark, pageKey: 'accounts', category: 'finances' },
  { id: 'transactions', href: '/transactions', label: 'Transactions', icon: Receipt, pageKey: 'transactions', category: 'finances' },
  { id: 'flows', href: '/flows', label: 'Flows', icon: ArrowLeftRight, pageKey: 'flows', category: 'finances' },
  { id: 'spending', href: '/spending', label: 'Spending', icon: CreditCard, pageKey: 'spending', category: 'finances' },
  { id: 'budgets', href: '/budgets', label: 'Budgets', icon: ChartBar, pageKey: 'budgets', category: 'finances' },

  // Planning & Wealth
  { id: 'investments', href: '/investments', label: 'Investments', icon: CandlestickChart, pageKey: 'investments', category: 'planning' },
  { id: 'real-estate', href: '/real-estate', label: 'Real Estate', icon: Home, pageKey: 'realEstate', category: 'planning' },
  { id: 'goals', href: '/goals', label: 'Goals', icon: Target, pageKey: 'goals', category: 'planning' },
  { id: 'plans', href: '/plans', label: 'FIRE', icon: Flame, pageKey: 'plans', category: 'planning' },

  // Tools & Settings
  { id: 'data-explorer', href: '/data', label: 'Data Explorer', icon: Database, pageKey: 'dataExplorer', category: 'tools' },
  { id: 'financial-logic', href: '/financial-logic', label: 'Financial Logic Explorer', icon: Calculator, pageKey: 'financialLogic', category: 'tools' },
  { id: 'offline', href: '/offline', label: 'Offline mode (preview)', icon: WifiOff, category: 'tools' },
  { id: 'settings', href: '/settings', label: 'Settings', icon: Settings, pageKey: 'settings', category: 'tools' },
];

const MD_BREAKPOINT_PX = 768;

export function MobileNav() {
  const pathname = usePathname();
  const [isOpen, setIsOpen] = useState(false);
  const [mounted, setMounted] = useState(false);
  const navRef = useRef<HTMLElement | null>(null);
  const { data: devModeData } = useQuery<{ devMode: boolean }>({
    queryKey: ['dev-mode'],
    queryFn: async () => {
      const res = await fetch('/api/dev-mode', { credentials: 'include' });
      if (!res.ok) return { devMode: false };
      return res.json();
    },
    staleTime: 10 * 60 * 1000,
  });
  const devMode = devModeData?.devMode ?? null;
  const [pendingHref, setPendingHref] = useState<string | null>(null);
  const { isHidden } = useHiddenPages();

  // Auto-close the drawer when crossing to desktop breakpoint where
  // the left sidebar takes over navigation.
  useEffect(() => {
    const handleResize = () => {
      if (window.innerWidth >= MD_BREAKPOINT_PX && isOpen) {
        setIsOpen(false);
      }
    };
    window.addEventListener('resize', handleResize);
    return () => window.removeEventListener('resize', handleResize);
  }, [isOpen]);

  // Track virtual keyboard visibility and Radix body scroll-lock transitions so WebKit
  // tears down and re-pins fixed bottom layers whenever sheets/keyboards dismiss.
  useEffect(() => {
    if (typeof window === 'undefined') return undefined;

    const vv = window.visualViewport;
    const getEffectiveVvHeight = () => {
      if (!vv) return window.innerHeight;
      const scale = vv.scale > 0 ? vv.scale : 1;
      return vv.height * scale;
    };
    const hasOpenModalDialog = () =>
      Boolean(
        document.querySelector(
          '[role="dialog"][data-state="open"], [role="alertdialog"][data-state="open"], [role="dialog"]:not([data-state])',
        ),
      );

    let baselineHeight = Math.max(window.innerHeight, getEffectiveVvHeight());
    let lastInnerWidth = window.innerWidth;
    let wasKeyboardOpen = false;
    let wasScrollLocked = document.body.hasAttribute('data-scroll-locked');
    let wasSheetHidden = document.documentElement.dataset.sheetOpen === 'true';
    let userTouched = false;
    let settleRafId: number | null = null;
    let nudgeRestoreRafId: number | null = null;
    let keyboardWatchdogTimer: number | null = null;
    let settleTimers: number[] = [];
    let focusOutTimers: number[] = [];

    const clearWatchdogTimer = () => {
      if (keyboardWatchdogTimer !== null) {
        window.clearTimeout(keyboardWatchdogTimer);
        keyboardWatchdogTimer = null;
      }
    };

    const clearSettleTimers = () => {
      if (settleRafId !== null) {
        window.cancelAnimationFrame(settleRafId);
        settleRafId = null;
      }
      if (nudgeRestoreRafId !== null) {
        window.cancelAnimationFrame(nudgeRestoreRafId);
        nudgeRestoreRafId = null;
      }
      for (const timerId of settleTimers) {
        window.clearTimeout(timerId);
      }
      settleTimers = [];
    };

    const clearFocusOutTimers = () => {
      for (const timerId of focusOutTimers) {
        window.clearTimeout(timerId);
      }
      focusOutTimers = [];
    };

    const isEditableFocused = () => {
      const el = document.activeElement;
      return (
        el instanceof HTMLInputElement ||
        el instanceof HTMLTextAreaElement ||
        (el instanceof HTMLElement && el.isContentEditable)
      );
    };

    const repinFixedNav = (allowScrollNudge: boolean) => {
      if (window.innerWidth >= MD_BREAKPOINT_PX) return;
      if (document.documentElement.dataset.keyboardOpen === 'true') return;
      if (document.documentElement.dataset.sheetOpen === 'true') return;

      const nav = navRef.current;
      if (nav) {
        // Synchronously detach and reattach the fixed compositor layer in WebKit
        try {
          nav.style.position = 'absolute';
          void nav.offsetHeight;
        } finally {
          nav.style.position = '';
        }
      }

      const hasVvOffset = Boolean(vv && vv.offsetTop > 0);
      if (
        (allowScrollNudge || hasVvOffset) &&
        !userTouched &&
        document.documentElement.scrollHeight > window.innerHeight
      ) {
        const startY = window.scrollY;
        const nudgeY = startY > 0 ? startY - 1 : 1;
        window.scrollTo(window.scrollX, nudgeY);
        if (nudgeRestoreRafId !== null) {
          window.cancelAnimationFrame(nudgeRestoreRafId);
        }
        nudgeRestoreRafId = window.requestAnimationFrame(() => {
          nudgeRestoreRafId = null;
          if (!userTouched) {
            window.scrollTo(window.scrollX, startY);
          }
        });
      }
    };

    const updateKeyboardState = () => {
      if (window.innerWidth >= MD_BREAKPOINT_PX) {
        clearWatchdogTimer();
        if (wasKeyboardOpen) {
          wasKeyboardOpen = false;
          delete document.documentElement.dataset.keyboardOpen;
        }
        return;
      }

      const currentVvHeight = getEffectiveVvHeight();
      if (window.innerWidth !== lastInnerWidth) {
        lastInnerWidth = window.innerWidth;
        baselineHeight = Math.max(window.innerHeight, currentVvHeight);
      } else {
        baselineHeight = Math.max(baselineHeight, window.innerHeight, currentVvHeight);
      }

      const layoutGap = Math.max(0, window.innerHeight - currentVvHeight);
      const shrinkGap = Math.max(0, baselineHeight - currentVvHeight);
      const editableFocused = isEditableFocused();
      const isOpenNow = editableFocused
        ? (wasKeyboardOpen
            ? layoutGap > 50 || shrinkGap > 50
            : layoutGap > 100 || shrinkGap > 100)
        : layoutGap > 150;

      if (isOpenNow) {
        document.documentElement.dataset.keyboardOpen = 'true';
        wasKeyboardOpen = true;
        if (editableFocused) {
          clearWatchdogTimer();
        } else if (keyboardWatchdogTimer === null) {
          keyboardWatchdogTimer = window.setTimeout(() => {
            keyboardWatchdogTimer = null;
            if (!isEditableFocused()) {
              wasKeyboardOpen = false;
              delete document.documentElement.dataset.keyboardOpen;
              scheduleFixedNavSettle(true);
            }
          }, 600);
        }
      } else if (wasKeyboardOpen) {
        clearWatchdogTimer();
        wasKeyboardOpen = false;
        delete document.documentElement.dataset.keyboardOpen;
        scheduleFixedNavSettle(true);
      }
    };

    const syncSheetOpenState = () => {
      const isScrollLocked = document.body.hasAttribute('data-scroll-locked');
      const shouldHideForSheet =
        window.innerWidth < MD_BREAKPOINT_PX && isScrollLocked && hasOpenModalDialog();

      if (shouldHideForSheet) {
        document.documentElement.dataset.sheetOpen = 'true';
      } else {
        delete document.documentElement.dataset.sheetOpen;
      }

      const sheetDismissed = wasSheetHidden && !shouldHideForSheet;
      const scrollLockReleased = wasScrollLocked && !isScrollLocked;
      wasSheetHidden = shouldHideForSheet;
      wasScrollLocked = isScrollLocked;

      if (sheetDismissed || scrollLockReleased) {
        updateKeyboardState();
        scheduleFixedNavSettle(true);
      }
    };

    function scheduleFixedNavSettle(allowScrollNudge = true) {
      clearSettleTimers();
      userTouched = false;
      settleRafId = window.requestAnimationFrame(() => {
        settleRafId = null;
        repinFixedNav(allowScrollNudge);
      });
      for (const delay of [180, 420]) {
        const timerId = window.setTimeout(() => {
          updateKeyboardState();
          repinFixedNav(false);
        }, delay);
        settleTimers.push(timerId);
      }
    }

    const handleFocusOut = (e: FocusEvent) => {
      if (window.innerWidth >= MD_BREAKPOINT_PX) return;
      const target = e.target;
      if (
        !(
          target instanceof HTMLInputElement ||
          target instanceof HTMLTextAreaElement ||
          (target instanceof HTMLElement && target.isContentEditable)
        )
      ) {
        return;
      }
      clearFocusOutTimers();
      focusOutTimers = [180, 420].map((delay) =>
        window.setTimeout(() => {
          updateKeyboardState();
          if (
            document.documentElement.dataset.keyboardOpen !== 'true' &&
            document.documentElement.dataset.sheetOpen !== 'true'
          ) {
            repinFixedNav(Boolean(vv && vv.offsetTop > 0));
          }
        }, delay),
      );
    };

    const handleTouchStart = () => {
      userTouched = true;
    };

    const handleTouchEnd = () => {
      if (window.innerWidth >= MD_BREAKPOINT_PX) return;
      if (!isEditableFocused() && document.documentElement.dataset.keyboardOpen === 'true') {
        clearFocusOutTimers();
        focusOutTimers = [250, 550].map((delay) =>
          window.setTimeout(() => {
            updateKeyboardState();
            if (!isEditableFocused() && document.documentElement.dataset.keyboardOpen === 'true') {
              wasKeyboardOpen = false;
              delete document.documentElement.dataset.keyboardOpen;
              scheduleFixedNavSettle(true);
            }
          }, delay),
        );
      }
    };

    const handleRecovery = () => {
      if (document.hidden) return;
      syncSheetOpenState();
      updateKeyboardState();
      if (!isEditableFocused() && document.documentElement.dataset.keyboardOpen === 'true') {
        wasKeyboardOpen = false;
        delete document.documentElement.dataset.keyboardOpen;
      }
      repinFixedNav(false);
    };

    const scrollLockObserver = new MutationObserver(() => {
      syncSheetOpenState();
      if (wasKeyboardOpen && !isEditableFocused()) {
        updateKeyboardState();
      }
    });

    scrollLockObserver.observe(document.body, {
      attributes: true,
      attributeFilter: ['data-scroll-locked'],
      childList: true,
    });

    syncSheetOpenState();
    updateKeyboardState();
    vv?.addEventListener('resize', updateKeyboardState);
    vv?.addEventListener('scroll', updateKeyboardState);
    window.addEventListener('resize', updateKeyboardState);
    window.addEventListener('resize', syncSheetOpenState);
    window.addEventListener('touchstart', handleTouchStart, { passive: true });
    window.addEventListener('touchend', handleTouchEnd, { passive: true });
    window.addEventListener('pageshow', handleRecovery);
    document.addEventListener('visibilitychange', handleRecovery);
    document.addEventListener('focusin', updateKeyboardState);
    document.addEventListener('focusout', handleFocusOut);

    return () => {
      scrollLockObserver.disconnect();
      vv?.removeEventListener('resize', updateKeyboardState);
      vv?.removeEventListener('scroll', updateKeyboardState);
      window.removeEventListener('resize', updateKeyboardState);
      window.removeEventListener('resize', syncSheetOpenState);
      window.removeEventListener('touchstart', handleTouchStart);
      window.removeEventListener('touchend', handleTouchEnd);
      window.removeEventListener('pageshow', handleRecovery);
      document.removeEventListener('visibilitychange', handleRecovery);
      document.removeEventListener('focusin', updateKeyboardState);
      document.removeEventListener('focusout', handleFocusOut);
      clearFocusOutTimers();
      clearSettleTimers();
      clearWatchdogTimer();
      delete document.documentElement.dataset.keyboardOpen;
      delete document.documentElement.dataset.sheetOpen;
    };
  }, []);


  // Custom home items (minimized bottom nav items)
  const [homeItemIds, setHomeItemIds] = useState<string[]>(['net-worth', 'accounts', 'transactions', 'flows']);
  const [isEditing, setIsEditing] = useState(false);

  // Default pages the user explicitly removed in Edit Layout mode — the
  // auto-fill must not add them back to the home bar.
  const [excludedHomeIds, setExcludedHomeIds] = useState<string[]>([]);

  // How many individual circular glass buttons fit in the floating bottom nav
  // (52px button width with 18px minimum spacing, 16px horizontal screen margin, capped at 512px):
  // N page buttons + 1 hamburger button <= barWidth -> 4 page buttons on regular iPhones
  // (390-430px), expanding naturally to 5+ on larger phones (440px+) with floor of 3.
  const HOME_BAR_ITEM_GAP_PX = 18;
  const HOME_BUTTON_MIN_WIDTH_PX = 52;
  const [homeNavSlotCount, setHomeNavSlotCount] = useState(4);
  useEffect(() => {
    const computeHomeNavSlots = () => {
      const barWidth = Math.max(240, Math.min(window.innerWidth - 32, 512));
      const totalButtons = Math.floor(
        (barWidth + HOME_BAR_ITEM_GAP_PX) /
        (HOME_BUTTON_MIN_WIDTH_PX + HOME_BAR_ITEM_GAP_PX)
      );
      setHomeNavSlotCount(Math.max(3, totalButtons - 1));
    };
    computeHomeNavSlots();
    window.addEventListener('resize', computeHomeNavSlots);
    return () => window.removeEventListener('resize', computeHomeNavSlots);
  }, []);

  // Custom Drag and Drop states
  const [draggedItem, setDraggedItem] = useState<NavItem | null>(null);
  const [dragCurrentPos, setDragCurrentPos] = useState({ x: 0, y: 0 });
  const [hoveredSlotIndex, setHoveredSlotIndex] = useState<number | null>(null);

  const longPressTimerRef = useRef<NodeJS.Timeout | null>(null);
  const pointerStartPosRef = useRef({ x: 0, y: 0 });
  const dragOffsetRef = useRef({ x: 0, y: 0 });

  // Drawer drag-to-dismiss states
  const [dragOffset, setDragOffset] = useState(0);
  const [isDragging, setIsDragging] = useState(false);
  const startYRef = useRef(0);
  const currentYRef = useRef(0);

  useEffect(() => {
    if (!isOpen) {
      setDragOffset(0);
      setIsDragging(false);
      setIsEditing(false); // Reset edit mode when drawer closes
    }
  }, [isOpen]);

  const handlePointerDown = (e: React.PointerEvent) => {
    if (e.button !== 0) return;
    if (draggedItem) return; // Prevent drawer dragging when item is being dragged
    const target = e.target as HTMLElement;
    // Don't initiate drag if clicking interactive targets
    if (target.closest('a') || target.closest('button') || target.closest('[data-slot-index]')) {
      return;
    }
    setIsDragging(true);
    startYRef.current = e.clientY;
    currentYRef.current = e.clientY;
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      // Ignore if pointer capture fails
    }
  };

  const handlePointerMove = (e: React.PointerEvent) => {
    if (!isDragging) return;
    currentYRef.current = e.clientY;
    const deltaY = currentYRef.current - startYRef.current;
    if (deltaY > 0) {
      setDragOffset(deltaY);
    } else {
      setDragOffset(0);
    }
  };

  const handlePointerUp = (e: React.PointerEvent) => {
    if (!isDragging) return;
    setIsDragging(false);
    try {
      if (e.currentTarget.hasPointerCapture(e.pointerId)) {
        e.currentTarget.releasePointerCapture(e.pointerId);
      }
    } catch {
      // Ignore if releasePointerCapture fails
    }
    if (dragOffset > 100) {
      setIsOpen(false);
    } else {
      setDragOffset(0);
    }
  };

  useEffect(() => {
    setPendingHref(null);
    if (typeof window === 'undefined' || window.innerWidth >= MD_BREAKPOINT_PX) return;

    const el = document.activeElement;
    const editableFocused =
      el instanceof HTMLInputElement ||
      el instanceof HTMLTextAreaElement ||
      (el instanceof HTMLElement && el.isContentEditable);

    if (!editableFocused) {
      delete document.documentElement.dataset.keyboardOpen;
    }

    const hasOpenDialog = Boolean(
      document.querySelector(
        '[role="dialog"][data-state="open"], [role="alertdialog"][data-state="open"], [role="dialog"]:not([data-state])',
      ),
    );
    if (!hasOpenDialog) {
      delete document.documentElement.dataset.sheetOpen;
    }

    const nav = navRef.current;
    if (nav) {
      try {
        nav.style.position = 'absolute';
        void nav.offsetHeight;
      } finally {
        nav.style.position = '';
      }
    }
  }, [pathname]);

  useEffect(() => {
    setMounted(true);

    // Load custom bottom nav items
    const saved = localStorage.getItem('mobile-home-nav-items');
    if (saved) {
      try {
        const parsed = JSON.parse(saved);
        if (Array.isArray(parsed) && parsed.length >= 1 && parsed.length <= 12) {
          setHomeItemIds(parsed);
        }
      } catch (e) {
        console.error('Failed to parse mobile nav items', e);
      }
    }

    // Load pages excluded from the home bar auto-fill
    const excluded = localStorage.getItem('mobile-home-nav-excluded');
    if (excluded) {
      try {
        const parsed = JSON.parse(excluded);
        if (Array.isArray(parsed)) {
          setExcludedHomeIds(parsed.filter((id): id is string => typeof id === 'string'));
        }
      } catch (e) {
        console.error('Failed to parse mobile nav exclusions', e);
      }
    }
  }, []);


  const persistNavIdList = (key: string, ids: string[]) => {
    localStorage.setItem(key, JSON.stringify(ids));
  };

  const updateHomeItems = (newIds: string[]) => {
    setHomeItemIds(newIds);
    persistNavIdList('mobile-home-nav-items', newIds);
  };

  const updateExcludedItems = (nextExcluded: string[]) => {
    setExcludedHomeIds(nextExcluded);
    persistNavIdList('mobile-home-nav-excluded', nextExcluded);
  };

  const isActive = (href: string) => {
    if (href === '/') {
      return pathname === '/';
    }
    return pathname.startsWith(href);
  };

  const isItemVisible = (item: NavItem) => {
    if (!item.pageKey) return true;
    const isDevModePage = (DEV_MODE_PAGE_KEYS as readonly string[]).includes(item.pageKey);
    if (isDevModePage && devMode !== true) return false;
    if (item.pageKey === 'settings') return true;
    return !isHidden(item.pageKey as HiddenPageKey);
  };

  // Resolve customized home nav items (ensuring they are visible, fallback if not)
  let activeHomeNavItems = homeItemIds
    .map(id => ALL_NAV_ITEMS.find(item => item.id === id))
    .filter((item): item is NavItem => !!item && isItemVisible(item));

  // Limit the bar to the number of slots that fit at the current width
  // (extra saved items stay in localStorage and reappear at wider sizes).
  const effectiveSlots = Math.max(3, homeNavSlotCount);
  activeHomeNavItems = activeHomeNavItems.slice(0, effectiveSlots);

  // Pages used to auto-fill the bar (dev-mode and preview pages are
  // never added to the home bar automatically).
  const defaultHomeFill: NavItem[] = ALL_NAV_ITEMS.filter(
    (item) =>
      item.id !== 'offline' &&
      item.id !== 'settings' &&
      !(item.pageKey && (DEV_MODE_PAGE_KEYS as readonly string[]).includes(item.pageKey))
  );

  // Show saved items first (user's order/choice), then fill any remaining
  // capacity with the default pages so the bar grows with the viewport.
  const shownHomeNavItems =
    activeHomeNavItems.length >= homeNavSlotCount
      ? activeHomeNavItems
      : [
        ...activeHomeNavItems,
        ...defaultHomeFill
          .filter((item) => !activeHomeNavItems.some((a) => a.id === item.id))
          .filter((item) => !excludedHomeIds.includes(item.id))
          .filter((item) => isItemVisible(item)),
      ].slice(0, homeNavSlotCount);

  // Keep "Edit Layout" 1:1 with the items currently rendered on the bottom bar.
  const homeNavEditItems = shownHomeNavItems;
  // Pointer event handlers for custom drag and drop
  const handleItemPointerMove = (e: React.PointerEvent) => {
    if (!isEditing) {
      const dx = e.clientX - pointerStartPosRef.current.x;
      const dy = e.clientY - pointerStartPosRef.current.y;
      if (Math.sqrt(dx * dx + dy * dy) > 10) {
        if (longPressTimerRef.current) {
          clearTimeout(longPressTimerRef.current);
          longPressTimerRef.current = null;
        }
      }
    }
  };

  const handleItemPointerUp = () => {
    if (longPressTimerRef.current) {
      clearTimeout(longPressTimerRef.current);
      longPressTimerRef.current = null;
    }
  };

  const handleItemPointerCancel = () => {
    if (longPressTimerRef.current) {
      clearTimeout(longPressTimerRef.current);
      longPressTimerRef.current = null;
    }
  };

  const handleItemPointerDown = (item: NavItem) => (e: React.PointerEvent) => {
    if (e.button !== 0) return;

    if (isEditing) {
      e.preventDefault();

      const x = e.clientX;
      const y = e.clientY;
      pointerStartPosRef.current = { x, y };

      const rect = e.currentTarget.getBoundingClientRect();
      dragOffsetRef.current = {
        x: x - rect.left,
        y: y - rect.top,
      };

      setDraggedItem(item);
      setDragCurrentPos({ x, y });
    } else {
      const x = e.clientX;
      const y = e.clientY;
      pointerStartPosRef.current = { x, y };

      const rect = e.currentTarget.getBoundingClientRect();
      dragOffsetRef.current = {
        x: x - rect.left,
        y: y - rect.top,
      };

      longPressTimerRef.current = setTimeout(() => {
        if (navigator.vibrate) {
          try {
            haptic.heavy();
          } catch (_) { }
        }
        setIsEditing(true);
        setDraggedItem(item);
        setDragCurrentPos({ x, y });
      }, 500);
    }
  };

  // Global window pointer/touch move and up handlers when dragging an item
  useEffect(() => {
    if (!draggedItem) return undefined;

    const handleMove = (clientX: number, clientY: number) => {
      setDragCurrentPos({ x: clientX, y: clientY });

      const element = document.elementFromPoint(clientX, clientY);
      const slotElement = element?.closest('[data-slot-index]');
      if (slotElement) {
        const index = parseInt(slotElement.getAttribute('data-slot-index') || '', 10);
        setHoveredSlotIndex(index);
      } else {
        setHoveredSlotIndex(null);
      }
    };

    const handleGlobalPointerMove = (e: PointerEvent) => {
      if (e.pointerType === 'touch') return;
      handleMove(e.clientX, e.clientY);
    };

    const handleGlobalTouchMove = (e: TouchEvent) => {
      const touch = e.touches[0] || e.changedTouches[0];
      if (touch) {
        handleMove(touch.clientX, touch.clientY);
      }
    };

    const handleDrop = () => {
      if (longPressTimerRef.current) {
        clearTimeout(longPressTimerRef.current);
        longPressTimerRef.current = null;
      }

      if (hoveredSlotIndex !== null) {
        const currentHomeIds = homeNavEditItems.map(item => item.id);
        const oldIndex = currentHomeIds.indexOf(draggedItem.id);

        let newIds = [...currentHomeIds];

        if (oldIndex !== -1) {
          if (hoveredSlotIndex < newIds.length) {
            const temp = newIds[hoveredSlotIndex];
            newIds[hoveredSlotIndex] = draggedItem.id;
            newIds[oldIndex] = temp;
          } else {
            newIds = newIds.filter(id => id !== draggedItem.id);
            newIds.push(draggedItem.id);
          }
        } else {
          if (hoveredSlotIndex < newIds.length) {
            newIds[hoveredSlotIndex] = draggedItem.id;
          } else {
            newIds.push(draggedItem.id);
          }
        }

        const uniqueIds = Array.from(new Set(newIds)).slice(0, homeNavSlotCount);
        updateHomeItems(uniqueIds);
        updateExcludedItems(excludedHomeIds.filter((id) => id !== draggedItem.id));
        haptic.success();
      }

      setDraggedItem(null);
      setHoveredSlotIndex(null);
    };

    window.addEventListener('pointermove', handleGlobalPointerMove);
    window.addEventListener('pointerup', handleDrop);
    window.addEventListener('pointercancel', handleDrop);

    window.addEventListener('touchmove', handleGlobalTouchMove, { passive: true });
    window.addEventListener('touchend', handleDrop);
    window.addEventListener('touchcancel', handleDrop);

    return () => {
      window.removeEventListener('pointermove', handleGlobalPointerMove);
      window.removeEventListener('pointerup', handleDrop);
      window.removeEventListener('pointercancel', handleDrop);

      window.removeEventListener('touchmove', handleGlobalTouchMove);
      window.removeEventListener('touchend', handleDrop);
      window.removeEventListener('touchcancel', handleDrop);
    };
  }, [draggedItem, hoveredSlotIndex, homeItemIds, shownHomeNavItems, excludedHomeIds, homeNavSlotCount]);

  const handleItemClick = (e: React.MouseEvent) => {
    if (isEditing) {
      e.preventDefault();
      e.stopPropagation();
    }
  };

  const handleRemoveSlot = (indexToRemove: number) => {
    const item = homeNavEditItems[indexToRemove];
    if (!item || homeNavEditItems.length <= 1) return; // Keep at least 1 item
    const newIds = homeNavEditItems
      .filter((_, idx) => idx !== indexToRemove)
      .map(navItem => navItem.id);
    updateHomeItems(newIds);
    updateExcludedItems(
      excludedHomeIds.includes(item.id)
        ? excludedHomeIds
        : [...excludedHomeIds, item.id],
    );
  };

  const getWiggleClass = (index: number) => {
    if (!isEditing) return '';
    return index % 2 === 0 ? 'animate-wiggle-even' : 'animate-wiggle-odd';
  };

  const backdropClasses = `z-30 bg-black/50 backdrop-blur-xs transition-opacity duration-300 md:hidden ${isOpen ? 'opacity-100 pointer-events-auto visible' : 'opacity-0 pointer-events-none invisible'
    }`;

  const drawerClasses = `fixed bottom-0 left-0 right-0 z-50 bg-sidebar/45 backdrop-blur-xl border-t border-sidebar-border/30 rounded-t-[2rem] px-6 py-4 transition-transform duration-300 ease-out shadow-[0_-8px_32px_rgba(0,0,0,0.15)] md:hidden ${isOpen ? 'translate-y-0 pointer-events-auto visible' : 'translate-y-full pointer-events-none invisible'
    }`;

  if (!mounted) return null;

  return (
    <>
      <style dangerouslySetInnerHTML={{
        __html: `
        @keyframes wiggle {
          0% { transform: rotate(-1deg); }
          50% { transform: rotate(1deg); }
          100% { transform: rotate(-1deg); }
        }
        .animate-wiggle-even {
          animation: wiggle 0.28s ease-in-out infinite;
        }
        .animate-wiggle-odd {
          animation: wiggle 0.28s ease-in-out infinite;
          animation-delay: -0.14s;
        }
      ` }} />

      {/* Floating Individual Glass Bottom Navigation Buttons */}
      <nav
        ref={navRef}
        aria-label="Mobile navigation"
        className="fixed bottom-0 left-0 right-0 z-40 md:hidden pointer-events-none px-4 pb-[max(1rem,calc(env(safe-area-inset-bottom,0px)*0.65))]"
      >
        <div className="max-w-lg mx-auto flex items-center justify-evenly gap-4">
          {shownHomeNavItems.map((item) => {
            const Icon = item.icon;
            const active = pendingHref ? pendingHref === item.href : (isActive(item.href) && !isOpen);

            return (
              <Link
                key={item.href}
                href={item.href}
                aria-label={item.label}
                aria-current={active ? 'page' : undefined}
                onClick={() => setPendingHref(item.href)}
                className={`pointer-events-auto inline-flex items-center justify-center h-13 w-13 min-w-11 min-h-11 rounded-full transition-all duration-200 active:scale-95 select-none group ${active
                  ? 'glass-nav-button-active text-primary'
                  : 'glass-nav-button text-sidebar-foreground/75 hover:text-sidebar-foreground'
                  }`}
              >
                <Icon className="h-5.5 w-5.5 flex-shrink-0" />
              </Link>
            );
          })}

          {/* Hamburger Menu Toggle Button */}
          <button
            type="button"
            aria-label={isOpen ? 'Close navigation menu' : 'Open navigation menu'}
            aria-expanded={isOpen}
            onClick={() => setIsOpen(!isOpen)}
            className={`pointer-events-auto inline-flex items-center justify-center h-13 w-13 min-w-11 min-h-11 rounded-full transition-all duration-200 active:scale-95 select-none group ${isOpen
              ? 'glass-nav-button-active text-primary'
              : 'glass-nav-button text-sidebar-foreground/75 hover:text-sidebar-foreground'
              }`}
          >
            {isOpen ? <X className="h-5.5 w-5.5 flex-shrink-0" /> : <Menu className="h-5.5 w-5.5 flex-shrink-0" />}
          </button>
        </div>
      </nav>

      {/* Slide-up Menu Drawer Backdrop */}
      <ClickOutsideBackdrop className={backdropClasses} onClose={() => setIsOpen(false)} />

      {/* Slide-up Menu Drawer */}
      <div
        className={`${drawerClasses} max-h-[85vh] overflow-y-auto overscroll-contain`}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerUp}
        onPointerCancel={handlePointerUp}
        style={{
          paddingBottom: 'calc(env(safe-area-inset-bottom) + 16px)',
          transform: isOpen
            ? `translateY(${dragOffset}px)`
            : 'translateY(100%)',
          transition: isDragging ? 'none' : 'transform 300ms cubic-bezier(0.2, 0.8, 0.2, 1)',
          touchAction: isDragging ? 'none' : 'pan-y'
        }}
      >

        {/* Drag handle pill */}
        <div className="w-12 h-1 bg-muted-foreground/20 rounded-full mx-auto mb-4" />

        {/* Header */}
        <div className="flex items-center justify-between mb-4">
          <button
            onClick={() => setIsEditing(!isEditing)}
            className="text-xs font-semibold px-2.5 py-0.5 rounded-full transition-all bg-primary/15 hover:bg-primary/25 text-primary border border-primary/20 active:scale-95 flex items-center gap-1 shadow-sm"
          >
            {isEditing ? 'Done' : 'Edit Layout'}
          </button>
          <button
            onClick={() => setIsOpen(false)}
            className="p-1.5 rounded-lg hover:bg-muted text-muted-foreground hover:text-foreground transition-colors"
          >
            <X className="h-5 w-5" />
          </button>
        </div>

        {/* HOME Section at the top (Only shown when Edit Layout is active) */}
        {isEditing && (
          <>
            <div className="flex items-center justify-between mb-3 px-1">
              <div className="text-[10px] font-semibold uppercase tracking-wider text-muted-foreground/50">
                Home (Bottom Nav)
              </div>
            </div>
            <div className="flex items-start justify-around gap-2 mb-4 border border-sidebar-border/20 bg-sidebar-foreground/3 rounded-3xl p-3">
              {homeNavEditItems.map((item, index) => {
                const isHoveredSlot = hoveredSlotIndex === index;
                const Icon = item.icon;
                const active = pendingHref ? pendingHref === item.href : (isActive(item.href) && !isOpen);
                const isCurrentlyDragged = draggedItem?.id === item.id;

                return (
                  <div
                    key={`home-slot-${index}`}
                    data-slot-index={index}
                    className={`relative flex flex-col items-center gap-1.5 p-2 min-w-11 rounded-xl transition-all duration-200 ${isHoveredSlot
                      ? 'bg-primary/10 border border-primary/30 scale-105 shadow-[0_0_8px_rgba(var(--primary-rgb),0.15)]'
                      : 'border border-transparent'
                      } ${getWiggleClass(index)}`}
                    style={{
                      opacity: isCurrentlyDragged ? 0.3 : 1,
                    }}
                  >
                    <div
                      onPointerDown={handleItemPointerDown(item)}
                      onPointerMove={handleItemPointerMove}
                      onPointerUp={handleItemPointerUp}
                      onPointerCancel={handleItemPointerCancel}
                      onClick={handleItemClick}
                      className={`p-2.5 min-w-11 min-h-11 rounded-full flex items-center justify-center relative transition-all duration-200 cursor-grab active:cursor-grabbing select-none touch-none ${active
                        ? 'bg-primary/20 text-primary'
                        : 'bg-sidebar-foreground/8 text-sidebar-foreground/65'
                        }`}
                    >
                      <Icon className="h-5 w-5 flex-shrink-0" />
                    </div>

                    {isEditing && (
                      <button
                        type="button"
                        onPointerDown={(e) => e.stopPropagation()}
                        onMouseDown={(e) => e.stopPropagation()}
                        onClick={(e) => {
                          e.stopPropagation();
                          e.preventDefault();
                          haptic.medium();
                          handleRemoveSlot(index);
                        }}
                        className="absolute -top-1 -right-1 bg-destructive text-destructive-foreground rounded-full p-1.5 shadow-md active:scale-90 z-20 cursor-pointer min-touch-target-inline"
                      >
                        <Minus className="h-3 w-3" />
                      </button>
                    )}

                    <span className={`text-[10px] tracking-wide text-center truncate w-full transition-colors select-none ${active ? 'text-primary font-semibold' : 'text-sidebar-foreground/65'
                      }`}>{item.label}</span>
                  </div>
                );
              })}
            </div>

            {/* Separator */}
            <div className="my-3 border-t border-border/60" />
          </>
        )}

        {/* Main Section grouped into clear categories */}
        <div className="space-y-4">
          {NAV_CATEGORIES.map((cat) => {
            const categoryItems = ALL_NAV_ITEMS.filter(
              (item) => item.category === cat.id && isItemVisible(item)
            );
            if (categoryItems.length === 0) return null;

            return (
              <div key={cat.id} className="space-y-1.5">
                <div className="text-[10px] font-semibold uppercase tracking-wider text-muted-foreground/60 px-1 select-none">
                  {cat.label}
                </div>
                <div className="grid grid-cols-4 gap-y-2.5 gap-x-2">
                  {categoryItems.map((item) => {
                    const Icon = item.icon;
                    const active = pendingHref ? pendingHref === item.href : isActive(item.href);
                    const globalIndex = ALL_NAV_ITEMS.findIndex((i) => i.id === item.id);
                    const isCurrentlyDragged = draggedItem?.id === item.id;

                    return (
                      <Link
                        key={item.href}
                        href={item.href}
                        draggable="false"
                        onClick={(e) => {
                          if (isEditing) {
                            e.preventDefault();
                            e.stopPropagation();
                            return;
                          }
                          setPendingHref(item.href);
                          setIsOpen(false);
                        }}
                        onPointerDown={handleItemPointerDown(item)}
                        onPointerMove={handleItemPointerMove}
                        onPointerUp={handleItemPointerUp}
                        onPointerCancel={handleItemPointerCancel}
                        className={`flex flex-col items-center gap-1.5 p-2 rounded-xl transition-all duration-150 active:scale-95 group select-none cursor-grab ${isEditing ? 'cursor-grab active:cursor-grabbing' : ''
                          } ${getWiggleClass(globalIndex)}`}
                        style={{
                          opacity: isCurrentlyDragged ? 0.3 : 1,
                          touchAction: isEditing ? 'none' : 'pan-y',
                        }}
                      >
                        <div
                          className={`p-3 rounded-2xl transition-colors ${active
                            ? 'bg-primary/20 text-primary'
                            : 'bg-sidebar-foreground/8 group-hover:bg-sidebar-foreground/15 text-sidebar-foreground/65 group-hover:text-sidebar-foreground'
                            }`}
                        >
                          <Icon className="h-5 w-5 flex-shrink-0" />
                        </div>
                        <span
                          className={`text-[10px] tracking-wide text-center truncate w-full transition-colors ${active
                            ? 'text-primary font-semibold'
                            : 'text-sidebar-foreground/65 group-hover:text-sidebar-foreground'
                            }`}
                        >
                          {item.label}
                        </span>
                      </Link>
                    );
                  })}
                </div>
              </div>
            );
          })}
        </div>
      </div>

      {/* Floating Dragged Item Preview */}
      {draggedItem && (
        <div
          className="fixed pointer-events-none z-overlay select-none scale-110 opacity-80 flex flex-col items-center gap-1.5 p-2 bg-sidebar border border-primary/30 rounded-2xl shadow-2xl"
          style={{
            left: dragCurrentPos.x - dragOffsetRef.current.x,
            top: dragCurrentPos.y - dragOffsetRef.current.y,
            width: 72,
            height: 72,
          }}
        >
          <div className="p-3 rounded-2xl bg-primary/20 text-primary">
            <draggedItem.icon className="h-5 w-5 flex-shrink-0" />
          </div>
        </div>
      )}
    </>
  );
}


