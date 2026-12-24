/**
 * P01 登录页 & 首次/重置后强制改密页。
 * 严格遵循浅色 Apple 液态玻璃规范，绝不在前端存储口令。
 */
import React, { useState } from 'react';
import { ArrowRight, Lock, ShieldCheck } from 'lucide-react';
import type { BrandConfigDto, UserDto } from '../../../src/shared/api.js';
import { api, ApiError } from '../api.js';
import { Button, ErrorBanner, Field } from '../components/ui/index.js';

export function LoginPage({
  brand,
  mustChangeUser,
  onSuccess,
  onLogout,
}: {
  brand: BrandConfigDto;
  mustChangeUser: UserDto | null;
  onSuccess: () => Promise<void>;
  onLogout: () => Promise<void>;
}) {
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [oldPassword, setOldPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const handleLogin = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');
    setBusy(true);
    try {
      await api.login(username.trim(), password);
      await onSuccess();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : '登录失败，请稍后重试。');
    } finally {
      setBusy(false);
    }
  };

  const handleChangePassword = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');
    if (newPassword.length < 8) {
      setError('新密码至少需要 8 个字符。');
      return;
    }
    if (newPassword !== confirmPassword) {
      setError('两次输入的新密码不一致。');
      return;
    }
    setBusy(true);
    try {
      await api.changePassword(oldPassword, newPassword);
      setOldPassword('');
      setNewPassword('');
      setConfirmPassword('');
      await onSuccess();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : '修改密码失败。');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="min-h-screen w-full grid place-items-center p-4">
      <div className="oa-modal-card !max-w-[432px] p-7 space-y-5">
        <div className="flex items-center gap-3.5">
          <div className="oa-brand-logo !w-12 !h-12 !rounded-[13px]">
            <img src="/brand-logo.png" alt="BIPOLAR" className="w-full h-full object-cover select-none" draggable={false} />
          </div>
          <div className="min-w-0">
            <h1 className="m-0 text-[18px] font-bold truncate tracking-tight">{brand.name}</h1>
            <p className="m-0 text-[12.5px] truncate" style={{ color: 'var(--oa-text-3)' }}>
              {brand.subtitle}
            </p>
          </div>
        </div>

        {error ? <ErrorBanner message={error} /> : null}

        {mustChangeUser ? (
          <form onSubmit={handleChangePassword} className="space-y-4">
            <div
              className="rounded-[12px] px-3.5 py-2.5 text-[12.5px]"
              style={{ background: 'var(--oa-warn-soft)', color: 'var(--oa-warn)' }}
            >
              欢迎 <strong>{mustChangeUser.displayName}</strong>。首次登录或密码被重置后，请先设置个人新密码方可进入系统。
            </div>
            <Field label="当前初始密码">
              <input
                type="password"
                className="oa-input"
                value={oldPassword}
                onChange={(e) => setOldPassword(e.target.value)}
                autoComplete="current-password"
                required
              />
            </Field>
            <Field label="设置新密码" hint="至少 8 位">
              <input
                type="password"
                className="oa-input"
                value={newPassword}
                onChange={(e) => setNewPassword(e.target.value)}
                autoComplete="new-password"
                required
              />
            </Field>
            <Field label="确认新密码">
              <input
                type="password"
                className="oa-input"
                value={confirmPassword}
                onChange={(e) => setConfirmPassword(e.target.value)}
                autoComplete="new-password"
                required
              />
            </Field>
            <div className="flex items-center justify-between gap-2 pt-1">
              <Button variant="ghost" onClick={onLogout} disabled={busy}>
                切换账号
              </Button>
              <Button variant="primary" type="submit" disabled={busy}>
                {busy ? '保存中…' : '完成改密并进入'}
              </Button>
            </div>
          </form>
        ) : (
          <form onSubmit={handleLogin} className="space-y-4">
            <Field label="登录账号">
              <input
                type="text"
                className="oa-input"
                placeholder="请输入员工登录名，如 admin"
                value={username}
                onChange={(e) => setUsername(e.target.value)}
                autoComplete="username"
                autoFocus
                required
              />
            </Field>
            <Field label="登录密码">
              <input
                type="password"
                className="oa-input"
                placeholder="请输入密码"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                autoComplete="current-password"
                required
              />
            </Field>
            <Button variant="primary" type="submit" className="w-full !h-10 !rounded-[12px]" disabled={busy}>
              <Lock size={14} strokeWidth={2} />
              <span>{busy ? '正在安全验证…' : '安全登录'}</span>
              <ArrowRight size={14} strokeWidth={2} />
            </Button>
            <div
              className="flex items-center justify-center gap-1.5 text-[11.5px] pt-1"
              style={{ color: 'var(--oa-text-3)' }}
            >
              <ShieldCheck size={13} strokeWidth={1.8} />
              <span>连续输错 5 次触发 15 分钟保护锁定 · 全过程只追加审计</span>
            </div>
          </form>
        )}
      </div>
    </div>
  );
}
