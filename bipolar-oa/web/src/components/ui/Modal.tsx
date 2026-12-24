import React, { useEffect, useId, useRef } from 'react';
import { X } from 'lucide-react';
import { Button } from './Button.js';

export function Modal({
  open,
  onClose,
  title,
  subtitle,
  wide = false,
  danger = false,
  footer,
  children,
}: {
  open: boolean;
  onClose: () => void;
  title: string;
  subtitle?: string;
  wide?: boolean;
  danger?: boolean;
  footer?: React.ReactNode;
  children: React.ReactNode;
}) {
  const titleId = useId();
  const cardRef = useRef<HTMLDivElement>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  // Codex #18：仅在 open 切换时管理初始焦点与恢复焦点，绝不因内联 onClose 引用变化在输入时抢焦点
  useEffect(() => {
    if (!open) return;
    const prevFocus = document.activeElement as HTMLElement | null;
    const focusFirst = () => {
      const editable = bodyRef.current?.querySelector<HTMLElement>(
        'input:not([disabled]), textarea:not([disabled]), select:not([disabled])',
      );
      const fallback = bodyRef.current?.querySelector<HTMLElement>('button:not([disabled])');
      (editable ?? fallback ?? cardRef.current)?.focus();
    };
    const raf = requestAnimationFrame(focusFirst);
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        onCloseRef.current();
        return;
      }
      if (e.key === 'Tab' && cardRef.current) {
        const focusables = Array.from(
          cardRef.current.querySelectorAll<HTMLElement>(
            'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
          ),
        ).filter((el) => el.offsetParent !== null);
        if (focusables.length === 0) {
          e.preventDefault();
          cardRef.current.focus();
          return;
        }
        const first = focusables[0];
        const last = focusables[focusables.length - 1];
        if (e.shiftKey && (document.activeElement === first || !cardRef.current.contains(document.activeElement))) {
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
      className="oa-modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-labelledby={titleId}
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div ref={cardRef} tabIndex={-1} className={`oa-modal-card ${wide ? 'wide' : ''}`}>
        <div
          className="flex items-start justify-between gap-3 px-5 py-4"
          style={{ borderBottom: '1px solid var(--oa-hairline)' }}
        >
          <div className="flex items-start gap-3 min-w-0">
            {danger ? (
              <span
                className="w-8 h-8 rounded-full grid place-items-center shrink-0 text-sm font-bold"
                style={{ background: 'var(--oa-danger-soft)', color: 'var(--oa-danger)' }}
              >
                !
              </span>
            ) : null}
            <div className="min-w-0">
              <h2 id={titleId} className="m-0 text-[15.5px] font-bold" style={{ color: 'var(--oa-text)' }}>
                {title}
              </h2>
              {subtitle ? (
                <p className="m-0 mt-0.5 text-[12.5px]" style={{ color: 'var(--oa-text-3)' }}>
                  {subtitle}
                </p>
              ) : null}
            </div>
          </div>
          <button type="button" className="oa-icon-btn shrink-0" onClick={onClose} aria-label="关闭">
            <X size={15} strokeWidth={1.9} />
          </button>
        </div>
        <div ref={bodyRef} className="px-5 py-4 overflow-y-auto flex-1">{children}</div>
        {footer ? (
          <div
            className="flex items-center justify-end gap-2 px-5 py-3.5"
            style={{ borderTop: '1px solid var(--oa-hairline)' }}
          >
            {footer}
          </div>
        ) : null}
      </div>
    </div>
  );
}

/** 高风险具名动词确认弹框（绝不使用浏览器原生 confirm，绝不用含糊的“确定”） */
export function ConfirmModal({
  open,
  onClose,
  onConfirm,
  title,
  impact,
  confirmLabel,
  danger = true,
  busy = false,
}: {
  open: boolean;
  onClose: () => void;
  onConfirm: () => void | Promise<void>;
  title: string;
  impact: string;
  confirmLabel: string;
  danger?: boolean;
  busy?: boolean;
}) {
  return (
    <Modal
      open={open}
      onClose={onClose}
      title={title}
      danger={danger}
      footer={
        <>
          <Button variant="glass" onClick={onClose} disabled={busy}>
            取消
          </Button>
          <Button variant={danger ? 'danger-fill' : 'primary'} onClick={onConfirm} disabled={busy}>
            {busy ? '处理中…' : confirmLabel}
          </Button>
        </>
      }
    >
      <p className="m-0 text-[13.5px] leading-relaxed" style={{ color: 'var(--oa-text-2)' }}>
        {impact}
      </p>
    </Modal>
  );
}
