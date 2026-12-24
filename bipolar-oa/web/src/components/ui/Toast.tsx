import React, { createContext, useCallback, useContext, useState } from 'react';

interface ToastItem {
  id: number;
  message: string;
  undoLabel?: string;
  onUndo?: () => void | Promise<void>;
}

interface ToastContextValue {
  showToast: (message: string, opts?: { undoLabel?: string; onUndo?: () => void | Promise<void> }) => void;
}

const ToastContext = createContext<ToastContextValue>({ showToast: () => {} });

export function useToast() {
  return useContext(ToastContext);
}

export function ToastProvider({ children }: { children: React.ReactNode }) {
  const [items, setItems] = useState<ToastItem[]>([]);

  const showToast = useCallback(
    (message: string, opts?: { undoLabel?: string; onUndo?: () => void | Promise<void> }) => {
      const id = Date.now() + Math.random();
      setItems((prev) => [...prev.slice(-2), { id, message, undoLabel: opts?.undoLabel, onUndo: opts?.onUndo }]);
      setTimeout(() => {
        setItems((prev) => prev.filter((x) => x.id !== id));
      }, opts?.onUndo ? 5200 : 3200);
    },
    [],
  );

  return (
    <ToastContext.Provider value={{ showToast }}>
      {children}
      <div className="oa-toast-wrap" aria-live="polite">
        {items.map((t) => (
          <div key={t.id} className="oa-toast">
            <span>{t.message}</span>
            {t.onUndo ? (
              <button
                type="button"
                className="border-none bg-white/15 text-white rounded-full px-2.5 py-0.5 text-[12px] font-semibold cursor-pointer"
                onClick={async () => {
                  setItems((prev) => prev.filter((x) => x.id !== t.id));
                  await t.onUndo?.();
                }}
              >
                {t.undoLabel ?? '撤销'}
              </button>
            ) : null}
          </div>
        ))}
      </div>
    </ToastContext.Provider>
  );
}
