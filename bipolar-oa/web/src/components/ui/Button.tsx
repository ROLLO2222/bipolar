import React from 'react';

export type ButtonVariant = 'primary' | 'glass' | 'tonal' | 'danger-glass' | 'danger-fill' | 'ghost';

export interface ButtonProps extends React.ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: ButtonVariant;
  size?: 'md' | 'sm';
  pill?: boolean;
}

export function Button({
  variant = 'glass',
  size = 'md',
  pill = false,
  className = '',
  type = 'button',
  ...rest
}: ButtonProps) {
  const cls = [
    'oa-btn',
    `oa-btn-${variant}`,
    size === 'sm' ? 'oa-btn-sm' : '',
    pill ? 'oa-btn-pill' : '',
    className,
  ]
    .filter(Boolean)
    .join(' ');
  return <button type={type} className={cls} {...rest} />;
}
