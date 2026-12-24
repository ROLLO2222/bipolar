import React, { useState } from 'react';
import { Check, Copy, KeyRound, ShieldAlert } from 'lucide-react';
import { Button } from './Button.js';
import { copyText } from '../../util.js';

/** 一次性敏感凭证保险箱卡（初始密码 / 新签发令牌）：借鉴深色保险终端条，关闭后不可再查，绝不落盘 localStorage */
export function SecretCard({
  title,
  warning = '此凭证仅在本次页面展示一次，关闭后无法再次查看，且绝不会返回给任何 AI。请立即复制并交由本人。',
  items,
  onClose,
}: {
  title: string;
  warning?: string;
  items: { label: string; secret: string; meta?: string }[];
  onClose?: () => void;
}) {
  const [copiedIdx, setCopiedIdx] = useState<number | null>(null);

  const handleCopy = async (secret: string, idx: number) => {
    await copyText(secret);
    setCopiedIdx(idx);
    setTimeout(() => setCopiedIdx(null), 2000);
  };

  return (
    <div className="oa-secret-card space-y-3">
      <div className="flex items-start justify-between gap-3">
        <div className="flex items-start gap-2.5 min-w-0">
          <span
            className="w-8 h-8 rounded-[10px] shrink-0 grid place-items-center"
            style={{ background: 'rgba(217, 119, 6, 0.16)', color: 'inherit' }}
            aria-hidden="true"
          >
            <ShieldAlert size={16} strokeWidth={2} />
          </span>
          <div className="min-w-0">
            <div className="font-bold text-[14.5px] leading-snug">{title}</div>
            <div className="text-[12px] opacity-85 mt-0.5 leading-relaxed">{warning}</div>
          </div>
        </div>
        {onClose ? (
          <Button variant="glass" size="sm" pill onClick={onClose}>
            我已妥善保存
          </Button>
        ) : null}
      </div>
      <div className="space-y-2">
        {items.map((it, idx) => (
          <div
            key={`${it.label}-${idx}`}
            className="flex flex-wrap items-center justify-between gap-3 rounded-[13px] px-3.5 py-2.5"
            style={{
              background: 'var(--oa-terminal-bg)',
              color: 'var(--oa-terminal-text)',
              border: '1px solid var(--oa-terminal-border)',
            }}
          >
            <div className="min-w-0 flex-1">
              <div className="flex items-center gap-1.5 text-[11.5px]" style={{ color: 'var(--oa-terminal-muted)' }}>
                <KeyRound size={12} strokeWidth={1.8} />
                <span className="font-semibold text-white/90">{it.label}</span>
                {it.meta ? <span className="opacity-75">· {it.meta}</span> : null}
              </div>
              <div className="oa-mono text-[13.5px] font-bold break-all select-all mt-1 tracking-wide">{it.secret}</div>
            </div>
            <button
              type="button"
              className="inline-flex items-center gap-1.5 h-[30px] px-3 rounded-full border-none cursor-pointer text-[12px] font-semibold transition-opacity hover:opacity-90"
              style={{
                background: copiedIdx === idx ? '#16A34A' : '#FFFFFF',
                color: copiedIdx === idx ? '#FFFFFF' : '#0F172A',
              }}
              onClick={() => handleCopy(it.secret, idx)}
            >
              {copiedIdx === idx ? <Check size={13} strokeWidth={2.4} /> : <Copy size={13} strokeWidth={2} />}
              <span>{copiedIdx === idx ? '已复制' : '一键复制'}</span>
            </button>
          </div>
        ))}
      </div>
    </div>
  );
}
