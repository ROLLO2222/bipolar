import React, { useEffect, useId, useRef } from 'react';
import { X } from 'lucide-react';

/** 右侧悬浮玻璃检查器抽屉（用于详情预览、表单、手机端菜单与窄屏流转节点追踪） */
export function Drawer({
  open,
  onClose,
  title,
  subtitle,
  footer,
  children,
}: {
  open: boolean;
  onClose: () => void;
  title: string;
  subtitle?: string;
  footer?: React.ReactNode;
  children: React.ReactNode;
}) {
  const titleId = useId();
  const panelRef = useRef<HTMLDivElement>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  // Codex #18：仅在 open 切换时管理焦点与 Escape 监听，避免父组件重渲染时打断抽屉内输入
  useEffect(() => {
    if (!open) return;
    const prevFocus = document.activeElement as HTMLElement | null;
    const raf = requestAnimationFrame(() => panelRef.current?.focus());
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        onCloseRef.current();
        return;
      }
      if (e.key === 'Tab' && panelRef.current) {
        const focusables = Array.from(
          panelRef.current.querySelectorAll<HTMLElement>(
            'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
          ),
        ).filter((el) => el.offsetParent !== null);
        if (focusables.length === 0) {
          e.preventDefault();
          panelRef.current.focus();
          return;
        }
        const first = focusables[0];
        const last = focusables[focusables.length - 1];
        if (e.shiftKey && (document.activeElement === first || !panelRef.current.contains(document.activeElement))) {
          e.preventDefault();
          last.focus();
        } else if (!e.shiftKey && document.activeElement === last) {
          e.preventDefault();
          first.focus();
        }
      }
    };
    window.addEventListener('keydown', onKey);
    return () => {
      cancelAnimationFrame(raf);
      window.removeEventListener('keydown', onKey);
      prevFocus?.focus?.();
    };
  }, [open]);

  if (!open) return null;

  return (
    <div
      className="fixed inset-0 z-55 flex justify-end"
      role="dialog"
      aria-modal="true"
      aria-labelledby={titleId}
      style={{ background: 'rgba(15, 23, 42, 0.22)' }}
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        ref={panelRef}
        tabIndex={-1}
        className="w-full max-w-[400px] h-full flex flex-col m-0 sm:m-3 sm:h-[calc(100%-24px)] sm:rounded-[20px] overflow-hidden"
        style={{
          background: 'var(--oa-glass-modal)',
          backdropFilter: 'blur(18px) saturate(165%)',
          WebkitBackdropFilter: 'blur(18px) saturate(165%)',
          border: '1px solid var(--oa-rim)',
          boxShadow: 'var(--oa-shadow-modal)',
        }}
      >
        <div
          className="flex items-start justify-between gap-2 px-5 py-4 shrink-0"
          style={{ borderBottom: '1px solid var(--oa-hairline)' }}
        >
          <div className="min-w-0">
            <h3 id={titleId} className="m-0 text-[15px] font-bold truncate">
              {title}
            </h3>
            {subtitle ? (
              <p className="m-0 mt-0.5 text-[12px] truncate" style={{ color: 'var(--oa-text-3)' }}>
                {subtitle}
              </p>
            ) : null}
          </div>
          <button type="button" className="oa-icon-btn shrink-0" onClick={onClose} aria-label="关闭抽屉">
            <X size={15} strokeWidth={1.9} />
          </button>
        </div>
        <div className="flex-1 overflow-y-auto px-5 py-4">{children}</div>
        {footer ? (
          <div
            className="flex items-center justify-end gap-2 px-5 py-3.5 shrink-0"
            style={{ borderTop: '1px solid var(--oa-hairline)' }}
          >
            {footer}
          </div>
        ) : null}
      </div>
    </div>
  );
}
