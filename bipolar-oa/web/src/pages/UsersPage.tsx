/**
 * P28 账号管理（M01 员工花名册与生命周期）：
 * - 新建员工账号（一次性弹出 SecretCard 展示随机初始密码）；
 * - 修改资料与角色（管理员禁改自己/老板/管理员；最后活跃老板受保护）；
 * - 分级密码重置（重置即踢出旧会话并暂停其 Agent）；
 * - 停用/恢复账号（恢复不复活已撤销的旧令牌）。
 */
import React, { useEffect, useMemo, useState } from 'react';
import type { UserDto, UserRole } from '../../../src/shared/api.js';
import { api, ApiError } from '../api.js';
import { formatTime, roleLabel } from '../util.js';
import {
  Button,
  Chip,
  ConfirmModal,
  Drawer,
  ErrorBanner,
  Field,
  Modal,
  SecretCard,
  useToast,
} from '../components/ui/index.js';

export function UsersPage({ user: me, refreshTick }: { user: UserDto; refreshTick: number }) {
  const { showToast } = useToast();
  const [users, setUsers] = useState<UserDto[]>([]);
  const [search, setSearch] = useState('');
  const [roleFilter, setRoleFilter] = useState<'all' | UserRole>('all');
  const [statusFilter, setStatusFilter] = useState<'all' | 'active' | 'disabled' | 'must_change'>('all');
  const [error, setError] = useState('');
  const [selected, setSelected] = useState<UserDto | null>(null);

  const [createOpen, setCreateOpen] = useState(false);
  const [cUsername, setCUsername] = useState('');
  const [cDisplayName, setCDisplayName] = useState('');
  const [cRole, setCRole] = useState<UserRole>('employee');

  const [editName, setEditName] = useState('');
  const [editRole, setEditRole] = useState<UserRole>('employee');

  const [oneTimeSecret, setOneTimeSecret] = useState<{ title: string; label: string; secret: string } | null>(null);
  const [confirmAction, setConfirmAction] = useState<{ kind: 'disable' | 'reset'; target: UserDto } | null>(null);

  const load = async () => {
    setError('');
    try {
      const res = await api.users();
      setUsers(res.users);
      setSelected((prev) => (prev ? res.users.find((u) => u.id === prev.id) ?? null : null));
    } catch (e) {
      setError(e instanceof ApiError ? e.message : '加载员工列表失败。');
    }
  };

  useEffect(() => {
    void load();
  }, [refreshTick]);

  const filtered = useMemo(() => {
    const kw = search.trim().toLowerCase();
    return users.filter((u) => {
      if (roleFilter !== 'all' && u.role !== roleFilter) return false;
      if (statusFilter === 'active' && u.status !== 'active') return false;
      if (statusFilter === 'disabled' && u.status !== 'disabled') return false;
      if (statusFilter === 'must_change' && !u.mustChangePassword) return false;
      if (!kw) return true;
      return (
        u.displayName.toLowerCase().includes(kw) ||
        u.username.toLowerCase().includes(kw) ||
        u.memberships.some((m) => m.departmentName.toLowerCase().includes(kw) || m.positionTitle.toLowerCase().includes(kw))
      );
    });
  }, [users, search, roleFilter, statusFilter]);

  const openInspector = (u: UserDto) => {
    setSelected(u);
    setEditName(u.displayName);
    setEditRole(u.role);
  };

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      const res = await api.createUser({ username: cUsername.trim(), displayName: cDisplayName.trim(), role: cRole });
      setCreateOpen(false);
      setCUsername('');
      setCDisplayName('');
      setCRole('employee');
      setOneTimeSecret({
        title: `新员工账号「${res.user.displayName}」创建成功`,
        label: `${res.user.displayName}（${res.user.username}）初始密码`,
        secret: res.initialPassword,
      });
      showToast('员工账号已创建，请复制一次性初始密码');
      await load();
    } catch (err) {
      showToast(err instanceof ApiError ? err.message : '创建失败');
    }
  };

  const handleUpdate = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selected) return;
    try {
      await api.updateUser(selected.id, {
        displayName: editName.trim(),
        role: me.role === 'boss' && editRole !== selected.role ? editRole : undefined,
      });
      showToast('员工资料已更新');
      await load();
    } catch (err) {
      showToast(err instanceof ApiError ? err.message : '更新失败');
    }
  };

  const canTouchTarget = (target: UserDto) => {
    if (me.role === 'boss') return true;
    return target.id !== me.id && target.role === 'employee' && !target.isBuiltinAdmin;
  };

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <input
            className="oa-input !w-full sm:!w-[240px]"
            placeholder="搜索姓名、登录名或部门岗位…"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
          />
          <select
            className="oa-select !w-auto"
            aria-label="按角色筛选"
            value={roleFilter}
            onChange={(e) => setRoleFilter(e.target.value as 'all' | UserRole)}
          >
            <option value="all">全部角色</option>
            <option value="boss">老板</option>
            <option value="sysadmin">系统管理员</option>
            <option value="employee">普通员工</option>
          </select>
          <select
            className="oa-select !w-auto"
            aria-label="按状态筛选"
            value={statusFilter}
            onChange={(e) => setStatusFilter(e.target.value as 'all' | 'active' | 'disabled' | 'must_change')}
          >
            <option value="all">全部状态</option>
            <option value="active">启用中</option>
            <option value="must_change">待首次改密</option>
            <option value="disabled">已停用</option>
          </select>
        </div>
        <Button variant="primary" onClick={() => setCreateOpen(true)}>
          + 新建员工账号
        </Button>
      </div>

      {error ? <ErrorBanner message={error} onRetry={load} /> : null}

      {oneTimeSecret ? (
        <SecretCard
          title={oneTimeSecret.title}
          items={[{ label: oneTimeSecret.label, secret: oneTimeSecret.secret, meta: '首次登录强制改密' }]}
          onClose={() => setOneTimeSecret(null)}
        />
      ) : null}

      <div className="oa-table-wrap">
        <table className="oa-table">
          <thead>
            <tr>
              <th>员工姓名 / 账号</th>
              <th>系统角色</th>
              <th>当前任职概要</th>
              <th>账号状态</th>
              <th>创建时间</th>
            </tr>
          </thead>
          <tbody>
            {filtered.map((u) => {
              const activeM = u.memberships.filter((m) => m.status === 'active');
              return (
                <tr key={u.id} onClick={() => openInspector(u)}>
                  <td>
                    <div className="font-semibold">
                      {u.displayName}
                      {u.isBuiltinAdmin ? <Chip tone="warn" className="ml-1.5">内置</Chip> : null}
                    </div>
                    <div className="oa-mono text-[11.5px]" style={{ color: 'var(--oa-text-3)' }}>
                      {u.username}
                    </div>
                  </td>
                  <td>
                    <Chip tone={u.role === 'boss' ? 'brain' : u.role === 'sysadmin' ? 'brand' : 'neutral'}>
                      {roleLabel(u.role)}
                    </Chip>
                  </td>
                  <td className="text-[12.5px]" style={{ color: 'var(--oa-text-2)' }}>
                    {activeM.length
                      ? activeM.map((m) => `${m.departmentName}·${m.positionTitle}`).join('；')
                      : '未分配任职'}
                  </td>
                  <td>
                    {u.status === 'disabled' ? (
                      <Chip tone="danger">已停用</Chip>
                    ) : u.mustChangePassword ? (
                      <Chip tone="warn">待首次改密</Chip>
                    ) : (
                      <span className="text-[12.5px]" style={{ color: 'var(--oa-text-2)' }}>
                        正常
                      </span>
                    )}
                  </td>
                  <td className="tabular-nums text-[12px]" style={{ color: 'var(--oa-text-3)' }}>
                    {formatTime(u.createdAt)}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>

      {/* 右侧员工详情与生命周期管理抽屉 */}
      <Drawer
        open={!!selected}
        onClose={() => setSelected(null)}
        title={selected?.displayName ?? ''}
        subtitle={selected ? `${selected.username} · ${roleLabel(selected.role)}` : undefined}
      >
        {selected ? (
          <div className="space-y-5">
            {canTouchTarget(selected) ? (
              <form onSubmit={handleUpdate} className="space-y-3">
                <Field label="员工姓名">
                  <input className="oa-input" value={editName} onChange={(e) => setEditName(e.target.value)} required />
                </Field>
                {me.role === 'boss' && !selected.isBuiltinAdmin ? (
                  <Field label="系统角色" hint="仅老板可调整">
                    <select className="oa-select" value={editRole} onChange={(e) => setEditRole(e.target.value as UserRole)}>
                      <option value="employee">普通员工</option>
                      <option value="sysadmin">系统管理员</option>
                      <option value="boss">老板</option>
                    </select>
                  </Field>
                ) : null}
                <Button variant="primary" size="sm" type="submit">
                  保存资料
                </Button>
              </form>
            ) : (
              <div className="text-[12.5px]" style={{ color: 'var(--oa-text-3)' }}>
                系统管理员不能修改自身、老板或其他管理员账号。
              </div>
            )}

            {canTouchTarget(selected) && selected.id !== me.id ? (
              <div className="space-y-2.5 pt-3" style={{ borderTop: '1px solid var(--oa-hairline)' }}>
                <div className="text-[12px] font-semibold" style={{ color: 'var(--oa-text-3)' }}>
                  安全生命周期操作
                </div>
                <div className="flex flex-wrap gap-2">
                  {selected.status === 'active' ? (
                    <>
                      <Button
                        variant="glass"
                        size="sm"
                        onClick={() => setConfirmAction({ kind: 'reset', target: selected })}
                      >
                        重置登录密码
                      </Button>
                      <Button
                        variant="danger-glass"
                        size="sm"
                        onClick={() => setConfirmAction({ kind: 'disable', target: selected })}
                      >
                        停用账号
                      </Button>
                    </>
                  ) : !selected.isBuiltinAdmin ? (
                    <Button
                      variant="tonal"
                      size="sm"
                      onClick={async () => {
                        await api.enableUser(selected.id);
                        showToast('账号已恢复（旧令牌保持撤销，需本人重新签发）');
                        await load();
                      }}
                    >
                      恢复账号
                    </Button>
                  ) : null}
                </div>
              </div>
            ) : null}
          </div>
        ) : null}
      </Drawer>

      {/* 新建员工账号弹框 */}
      <Modal open={createOpen} onClose={() => setCreateOpen(false)} title="新建员工账号">
        <form onSubmit={handleCreate} className="space-y-3.5">
          <Field label="登录名" hint="字母、数字、点、下划线或连字符">
            <input
              className="oa-input oa-mono"
              placeholder="如：lin_zhixia"
              value={cUsername}
              onChange={(e) => setCUsername(e.target.value)}
              required
            />
          </Field>
          <Field label="员工姓名">
            <input
              className="oa-input"
              placeholder="如：林知夏"
              value={cDisplayName}
              onChange={(e) => setCDisplayName(e.target.value)}
              required
            />
          </Field>
          <Field label="系统角色">
            <select className="oa-select" value={cRole} onChange={(e) => setCRole(e.target.value as UserRole)}>
              <option value="employee">普通员工</option>
              {me.role === 'boss' ? <option value="sysadmin">系统管理员</option> : null}
              {me.role === 'boss' ? <option value="boss">老板</option> : null}
            </select>
          </Field>
          <div className="text-[12px]" style={{ color: 'var(--oa-text-3)' }}>
            初始密码将由服务端随机生成并仅展示一次，员工首次登录须强制修改密码。
          </div>
          <div className="flex justify-end gap-2">
            <Button variant="glass" onClick={() => setCreateOpen(false)}>
              取消
            </Button>
            <Button variant="primary" type="submit">
              创建并生成初始密码
            </Button>
          </div>
        </form>
      </Modal>

      {/* 停用或重置密码高危确认弹框 */}
      <ConfirmModal
        open={!!confirmAction}
        onClose={() => setConfirmAction(null)}
        title={
          confirmAction?.kind === 'disable'
            ? `停用员工账号「${confirmAction.target.displayName}」`
            : `重置「${confirmAction?.target.displayName ?? ''}」登录密码`
        }
        impact={
          confirmAction?.kind === 'disable'
            ? '停用后将立刻销毁该员工全部登录会话、断开实时连接、永久撤销其所有 Agent 令牌并作废待批变更单。'
            : '重置后将立刻销毁其全部会话、暂停其名下既有 Agent 访问并生成新的一次性初始密码（敏感项目成员须老板操作）。'
        }
        confirmLabel={confirmAction?.kind === 'disable' ? '确认停用账号' : '确认重置密码'}
        onConfirm={async () => {
          if (!confirmAction) return;
          try {
            if (confirmAction.kind === 'disable') {
              await api.disableUser(confirmAction.target.id);
              showToast('账号已停用，全部会话与令牌已撤销');
            } else {
              const res = await api.resetUserPassword(confirmAction.target.id);
              setOneTimeSecret({
                title: `已重置「${res.user.displayName}」登录密码`,
                label: `${res.user.displayName}（${res.user.username}）新初始密码`,
                secret: res.initialPassword,
              });
              showToast('密码已重置，请复制一次性初始密码');
            }
            setConfirmAction(null);
            await load();
          } catch (err) {
            showToast(err instanceof ApiError ? err.message : '操作失败');
            setConfirmAction(null);
          }
        }}
      />
    </div>
  );
}
