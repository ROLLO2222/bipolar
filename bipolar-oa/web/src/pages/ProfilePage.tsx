/**
 * P02 个人设置与有效权限来源档案页。
 */
import React, { useEffect, useState } from 'react';
import { HardDrive, Lock } from 'lucide-react';
import type { EffectiveProjectPermissionDto, NasEffectivePermissionDto, UserDto } from '../../../src/shared/api.js';
import { SCOPE_DIMENSION_LABELS } from '../../../src/shared/org.js';
import { api, ApiError } from '../api.js';
import { formatTime, projectTypeLabel, roleLabel } from '../util.js';
import { Button, Chip, EmptyState, ErrorBanner, Field, useToast } from '../components/ui/index.js';

export function ProfilePage({ onRefreshSession }: { onRefreshSession: () => Promise<void> }) {
  const { showToast } = useToast();
  const [user, setUser] = useState<UserDto | null>(null);
  const [permissions, setPermissions] = useState<EffectiveProjectPermissionDto[]>([]);
  const [nasPermissions, setNasPermissions] = useState<NasEffectivePermissionDto[]>([]);
  const [oldPassword, setOldPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const load = async () => {
    try {
      const res = await api.myPermissions();
      setUser(res.user);
      setPermissions(res.permissions);
      setNasPermissions(res.nasPermissions ?? []);
    } catch (e) {
      setError(e instanceof ApiError ? e.message : '加载个人权限信息失败。');
    }
  };

  useEffect(() => {
    void load();
  }, []);

  const handleChangePwd = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');
    if (newPassword.length < 8) {
      setError('新密码至少需要 8 位字符。');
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
      showToast('密码已更新，其他设备旧会话已自动退出');
      await onRefreshSession();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : '修改密码失败。');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="grid grid-cols-1 lg:grid-cols-12 gap-4">
      <div className="lg:col-span-7 space-y-4">
        <section className="oa-sub-panel p-4 space-y-3">
          <div className="flex items-center justify-between gap-2">
            <h2 className="m-0 text-[15px] font-bold">我的组织身份与任职</h2>
            {user ? <Chip tone="brand">{roleLabel(user.role)}</Chip> : null}
          </div>
          {user ? (
            <div className="grid grid-cols-2 gap-3 text-[13px]">
              <div>
                <div className="text-[11.5px]" style={{ color: 'var(--oa-text-3)' }}>
                  姓名
                </div>
                <div className="font-semibold mt-0.5">{user.displayName}</div>
              </div>
              <div>
                <div className="text-[11.5px]" style={{ color: 'var(--oa-text-3)' }}>
                  登录账号
                </div>
                <div className="oa-mono font-semibold mt-0.5">{user.username}</div>
              </div>
            </div>
          ) : null}

          <div className="space-y-2 pt-2" style={{ borderTop: '1px solid var(--oa-hairline)' }}>
            <div className="text-[12px] font-semibold" style={{ color: 'var(--oa-text-3)' }}>
              当前与历史任职（含兼岗与业务范围）
            </div>
            {user && user.memberships.length > 0 ? (
              user.memberships.map((m) => (
                <div key={m.id} className="oa-list-row flex flex-wrap items-start justify-between gap-2">
                  <div>
                    <div className="font-semibold text-[13.5px]">
                      {m.departmentName} · {m.positionTitle}
                    </div>
                    <div className="flex flex-wrap gap-1.5 mt-1.5">
                      {m.isDeptHead ? <Chip tone="brand">部门负责人</Chip> : null}
                      {m.status === 'ended' ? <Chip tone="neutral">已结束</Chip> : null}
                      {m.departmentStatus === 'disabled' ? <Chip tone="danger">分支已停用</Chip> : null}
                      {m.scopes.map((s) => (
                        <Chip key={s.id} tone="agent">
                          {SCOPE_DIMENSION_LABELS[s.dimension]}：{s.value}
                        </Chip>
                      ))}
                    </div>
                  </div>
                </div>
              ))
            ) : (
              <EmptyState title="暂无岗位任职" description="由老板或系统管理员在「岗位与权限」为您配置部门与岗位。" />
            )}
          </div>
        </section>

        <section className="oa-sub-panel p-4 space-y-3">
          <h2 className="m-0 text-[15px] font-bold">我的有效协作空间权限及来源</h2>
          {permissions.length > 0 ? (
            <div className="space-y-2">
              {permissions.map((p) => (
                <div key={p.projectId} className="oa-list-row flex flex-wrap items-start justify-between gap-2">
                  <div className="min-w-0">
                    <div className="font-semibold flex items-center gap-2 flex-wrap">
                      <span>{p.projectName}</span>
                      <span className="oa-mono text-[11.5px]" style={{ color: 'var(--oa-text-3)' }}>
                        {p.projectSlug}
                      </span>
                      <Chip tone={p.isSensitive ? 'danger' : 'neutral'}>
                        {p.isSensitive ? '敏感项目' : projectTypeLabel(p.projectType)}
                      </Chip>
                    </div>
                    <div className="flex flex-wrap gap-1.5 mt-1.5">
                      {p.sources.map((src, idx) => (
                        <Chip key={idx} tone="neutral">
                          来源：{src}
                        </Chip>
                      ))}
                    </div>
                  </div>
                  <Chip tone={p.level === 'manager' ? 'brand' : 'neutral'}>
                    {p.level === 'manager' ? '可管理' : '成员'}
                  </Chip>
                </div>
              ))}
            </div>
          ) : (
            <EmptyState title="暂无已授权协作空间" description="系统管理员须由老板显式授权后方可查看业务对话。" />
          )}
        </section>

        {nasPermissions.length > 0 ? (
          <section className="oa-sub-panel p-4 space-y-3">
            <div className="flex items-center justify-between gap-2">
              <h2 className="m-0 text-[15px] font-bold flex items-center gap-2">
                <HardDrive size={15.5} strokeWidth={1.85} style={{ color: 'var(--oa-brand)' }} />
                <span>生效 NAS 资料空间权限 ({nasPermissions.length})</span>
              </h2>
            </div>
            <div className="space-y-2">
              {nasPermissions.map((np) => (
                <div key={np.spaceId} className="oa-list-row flex flex-wrap items-start justify-between gap-2">
                  <div className="min-w-0">
                    <div className="font-semibold flex items-center gap-1.5 flex-wrap">
                      {np.isSensitive ? (
                        <Lock
                          size={13}
                          strokeWidth={2}
                          className="shrink-0"
                          style={{ color: 'var(--oa-danger)' }}
                          aria-label="敏感空间"
                        />
                      ) : null}
                      <span>{np.name}</span>
                      <span className="oa-mono text-[11.5px]" style={{ color: 'var(--oa-text-3)' }}>
                        {np.slug}
                      </span>
                    </div>
                    <div className="flex flex-wrap gap-1.5 mt-1.5">
                      <Chip tone="neutral">来源：{np.source}</Chip>
                      {np.expiresAt ? (
                        <Chip tone="warn" className="tabular-nums">
                          有效期至 {formatTime(np.expiresAt)}
                        </Chip>
                      ) : null}
                    </div>
                  </div>
                  <Chip tone={np.accessLevel === 'rw' ? 'brand' : 'neutral'}>
                    {np.accessLevel === 'rw' ? '读写 rw' : '只读 ro'}
                  </Chip>
                </div>
              ))}
            </div>
          </section>
        ) : null}
      </div>

      <div className="lg:col-span-5">
        <section className="oa-sub-panel p-4 space-y-4">
          <div>
            <h2 className="m-0 text-[15px] font-bold">修改登录密码</h2>
            <p className="m-0 mt-1 text-[12px]" style={{ color: 'var(--oa-text-3)' }}>
              改密成功后会自动轮换会话并退出其他历史登录设备。
            </p>
          </div>
          {error ? <ErrorBanner message={error} /> : null}
          <form onSubmit={handleChangePwd} className="space-y-3.5">
            <Field label="当前密码">
              <input
                type="password"
                className="oa-input"
                value={oldPassword}
                onChange={(e) => setOldPassword(e.target.value)}
                required
              />
            </Field>
            <Field label="新密码" hint="至少 8 位">
              <input
                type="password"
                className="oa-input"
                value={newPassword}
                onChange={(e) => setNewPassword(e.target.value)}
                required
              />
            </Field>
            <Field label="再次确认新密码">
              <input
                type="password"
                className="oa-input"
                value={confirmPassword}
                onChange={(e) => setConfirmPassword(e.target.value)}
                required
              />
            </Field>
            <Button variant="primary" type="submit" disabled={busy}>
              {busy ? '提交中…' : '更新登录密码'}
            </Button>
          </form>
        </section>
      </div>
    </div>
  );
}
