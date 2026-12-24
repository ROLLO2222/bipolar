import React from 'react';

export type ChipTone = 'neutral' | 'brand' | 'brain' | 'agent' | 'warn' | 'danger' | 'ok';

export function Chip({
  tone = 'neutral',
  children,
  className = '',
}: {
  tone?: ChipTone;
  children: React.ReactNode;
  className?: string;
}) {
  return <span className={`oa-chip oa-chip-${tone} ${className}`}>{children}</span>;
}
