import React from 'react';

export function Field({
  label,
  hint,
  error,
  children,
}: {
  label: string;
  hint?: string;
  error?: string;
  children: React.ReactNode;
}) {
  return (
    <label className="block space-y-1.5">
      <div className="flex items-center justify-between gap-2">
        <span className="text-[12.5px] font-semibold" style={{ color: 'var(--oa-text)' }}>
          {label}
        </span>
        {hint ? (
          <span className="text-[11.5px]" style={{ color: 'var(--oa-text-3)' }}>
            {hint}
          </span>
        ) : null}
      </div>
      {children}
      {error ? (
        <div className="text-[12px]" style={{ color: 'var(--oa-danger)' }}>
          {error}
        </div>
      ) : null}
    </label>
  );
}

export function Switch({
  checked,
  onChange,
  disabled,
  label,
}: {
  checked: boolean;
  onChange: (next: boolean) => void;
  disabled?: boolean;
  label?: string;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      disabled={disabled}
      className={`oa-switch ${checked ? 'on' : ''}`}
      onClick={() => onChange(!checked)}
    />
  );
}

export function EmptyState({
  title,
  description,
  action,
}: {
  title: string;
  description?: string;
  action?: React.ReactNode;
}) {
  return (
    <div className="flex flex-col items-center justify-center text-center py-12 px-4">
      <div className="text-[14.5px] font-semibold" style={{ color: 'var(--oa-text)' }}>
        {title}
      </div>
      {description ? (
        <div className="text-[12.5px] mt-1 max-w-[360px]" style={{ color: 'var(--oa-text-3)' }}>
          {description}
        </div>
      ) : null}
      {action ? <div className="mt-4">{action}</div> : null}
    </div>
  );
}

export function ErrorBanner({ message, onRetry }: { message: string; onRetry?: () => void }) {
  return (
    <div
      className="flex items-center justify-between gap-3 rounded-[12px] px-3.5 py-2.5 text-[13px]"
      style={{ background: 'var(--oa-danger-soft)', color: 'var(--oa-danger)' }}
    >
      <span>{message}</span>
      {onRetry ? (
        <button
          type="button"
          className="border-none bg-transparent underline cursor-pointer text-inherit font-semibold shrink-0"
          onClick={onRetry}
        >
          重试
        </button>
      ) : null}
    </div>
  );
}

/**
 * 严格纯文本 React 节点消息正文渲染（零 dangerouslySetInnerHTML，彻底杜绝 AI 内容 XSS）。
 * 仅对安全的 `行内代码` 与换行做纯文本节点拆分渲染。
 */
export function MessageBody({ text }: { text: string }) {
  const lines = (text ?? '').split('\n');
  return (
    <div className="text-[13.5px] leading-relaxed break-words space-y-1">
      {lines.map((line, i) => {
        const parts = line.split(/(`[^`]+`)/g);
        return (
          <p key={i} className="m-0 min-h-[1em]">
            {parts.map((part, j) =>
              part.startsWith('`') && part.endsWith('`') && part.length > 2 ? (
                <code
                  key={j}
                  className="oa-mono text-[12px] px-1.5 py-0.5 rounded-[6px]"
                  style={{ background: 'var(--oa-surface-soft)' }}
                >
                  {part.slice(1, -1)}
                </code>
              ) : (
                <React.Fragment key={j}>{part}</React.Fragment>
              ),
            )}
          </p>
        );
      })}
    </div>
  );
}
