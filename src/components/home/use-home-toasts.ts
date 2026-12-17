'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import type { ToastItem } from './home-message-utils';

export function useHomeToasts(autoDismissMs = 5_000) {
  const [toasts, setToasts] = useState<ToastItem[]>([]);
  const timersRef = useRef<Set<ReturnType<typeof setTimeout>>>(new Set());

  useEffect(() => {
    const timers = timersRef.current;
    return () => {
      for (const timer of timers) {
        if (typeof clearTimeout === 'function') clearTimeout(timer);
      }
      timers.clear();
    };
  }, []);

  const dismissToast = useCallback((id: string) => {
    setToasts(prev => prev.filter(item => item.id !== id));
  }, []);

  const showToast = useCallback((message: string, type: ToastItem['type'] = 'info') => {
    const id = `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    setToasts(prev => [...prev, { id, message, type }]);
    const timer = setTimeout(() => {
      timersRef.current.delete(timer);
      setToasts(prev => prev.filter(item => item.id !== id));
    }, autoDismissMs);
    timersRef.current.add(timer);
  }, [autoDismissMs]);

  return { toasts, showToast, dismissToast };
}
