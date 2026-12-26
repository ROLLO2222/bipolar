/**
 * P29 岗位与权限管理（M01 / M02）：
 * - 左侧选员工，右侧集中管理：多任职兼岗分配、部门负责人标记、调岗结束任职、业务范围标签（品牌/区域/门店/店铺/工厂/主体）、
 *   以及最终有效项目权限与授权来源清单。
 */
import React, { useEffect, useState } from 'react';
import { HardDrive, Lock } from 'lucide-react';
import type {
  DepartmentDto,
  EffectiveProjectPermissionDto,
  MembershipDto,
  NasEffectivePermissionDto,
  ScopeDimension,
  UserDto,
} from '../../../src/shared/api.js';
import { SCOPE_DIMENSION_LABELS } from '../../../src/shared/org.js';
import { api, ApiError } from '../api.js';
import { formatTime, projectTypeLabel, roleLabel } from '../util.js';
import {
  Button,
  Chip,
  ConfirmModal,
  EmptyState,
  ErrorBanner,
  Field,
  Modal,
  useToast,
} from '../components/ui/index.js';

export function PermissionsPage({ refreshTick }: { refreshTick: number }) {
  const { showToast } = useToast();
  const [users, setUsers] = useState<UserDto[]>([]);
  const [depts, setDepts] = useState<DepartmentDto[]>([]);
  const [selectedUserId, setSelectedUserId] = useState<number | null>(null);
  const [effectivePerms, setEffectivePerms] = useState<EffectiveProjectPermissionDto[]>([]);
  const [effectiveNasPerms, setEffectiveNasPerms] = useState<NasEffectivePermissionDto[]>([]);
  const [error, setError] = useState('');

  // 分配新任职弹窗
  const [assignOpen, setAssignOpen] = useState(false);
  const [deptId, setDeptId] = useState('');
  const [positionTitle, setPositionTitle] = useState('');
  const [isHead, setIsHead] = useState(false);

  // 编辑业务范围弹窗
  const [scopeTarget, setScopeTarget] = useState<MembershipDto | null>(null);
  const [scopeList, setScopeList] = useState<{ dimension: ScopeDimension; value: string }[]>([]);
  const [newDim, setNewDim] = useState<ScopeDimension>('brand');
  const [newVal, setNewVal] = useState('');

  const [endTarget, setEndTarget] = useState<MembershipDto | null>(null);

  const load = async () => {
    setError('');
    try {
      const [uRes, dRes] = await Promise.all([api.users(), api.departments()]);
      setUsers(uRes.users);
      setDepts(dRes.departments);
      setSelectedUserId((prev) =>
        prev && uRes.users.some((u) => u.id === prev) ? prev : uRes.users[0]?.id ?? null,
      );
    } catch (e) {
      setError(e instanceof ApiError ? e.message : '加载组织权限数据失败。');
    }
  };

  useEffect(() => {
    void load();
  }, [refreshTick]);

  useEffect(() => {
    if (!selectedUserId) return;
    void api
      .userPermissions(selectedUserId)
      .then((res) => {
        setEffectivePerms(res.permissions);
        setEffectiveNasPerms(res.nasPermissions ?? []);
      })
      .catch(() => {
        setEffectivePerms([]);
        setEffectiveNasPerms([]);
      });
  }, [selectedUserId, users]);

  const selectedUser = users.find((u) => u.id === selectedUserId) ?? null;

  const handleAssign = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedUser) return;
    try {
      await api.assignMembership({
        userId: selectedUser.id,
        departmentId: Number(deptId),
        positionTitle: positionTitle.trim(),
        isDeptHead: isHead,
      });
      setAssignOpen(false);
      setPositionTitle('');
      setIsHead(false);
      showToast('已分配新岗位任职');
      await load();
    } catch (err) {
      showToast(err instanceof ApiError ? err.message : '分配失败');
    }
  };

  const handleSaveScopes = async () => {
    if (!scopeTarget) return;
    try {
      await api.setMembershipScopes(scopeTarget.id, scopeList);
      setScopeTarget(null);
      showToast('业务范围标签已更新');
      await load();
    } catch (err) {
      showToast(err instanceof ApiError ? err.message : '保存失败');
    }
  };

  return (
    <div className="h-full flex flex-col gap-3 min-h-0">
      {error ? <ErrorBanner message={error} onRetry={load} /> : null}

      <div className="flex-1 min-h-0 grid grid-cols-1 lg:grid-cols-12 gap-4">
        {/* 左侧员工列表 */}
        <div className="lg:col-span-4 overflow-y-auto space-y-2 pr-0.5">
          {users.map((u) => (
            <div
              key={u.id}
              className={`oa-list-row clickable !py-2.5 ${selectedUserId === u.id ? 'selected' : ''}`}
              onClick={() => setSelectedUserId(u.id)}
            >
              <div className="flex items-center justify-between gap-2">
                <div className="font-semibold text-[13.5px] truncate">{u.displayName}</div>
                <Chip tone={u.role === 'boss' ? 'brain' : u.role === 'sysadmin' ? 'brand' : 'neutral'}>
                  {roleLabel(u.role)}
                </Chip>
              </div>
              <div className="text-[11.5px] mt-1 truncate" style={{ color: 'var(--oa-text-3)' }}>
                {u.memberships.filter((m) => m.status === 'active').map((m) => `${m.departmentName}/${m.positionTitle}`).join(' · ') || '暂无在职任职'}
              </div>
            </div>
          ))}
        </div>

        {/* 右侧任职、范围与有效权限来源 */}
        <div className="lg:col-span-8 overflow-y-auto space-y-4 pr-0.5">
          {selectedUser ? (
            <>
              <section className="oa-sub-panel p-4 space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <h2 className="m-0 text-[15px] font-bold">{selectedUser.displayName} · 任职与兼岗</h2>
                    <div className="text-[12px]" style={{ color: 'var(--oa-text-3)' }}>
                      支持一人兼任多部门岗位；每个岗位 Agent 严格隔离在对应任职权限内。
                    </div>
                  </div>
                  <Button
                    variant="primary"
                    size="sm"
                    onClick={() => {
                      setDeptId(depts[0] ? String(depts[0].id) : '');
                      setAssignOpen(true);
                    }}
                  >
                    + 分配岗位任职
                  </Button>
                </div>

                {selectedUser.memberships.length === 0 ? (
                  <EmptyState title="尚未分配岗位任职" />
                ) : (
                  <div className="space-y-2">
                    {selectedUser.memberships.map((m) => (
                      <div key={m.id} className="oa-list-row space-y-2">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <div className="font-semibold text-[14px]">
                            {m.departmentName} · {m.positionTitle}
                          </div>
                          <div className="flex flex-wrap items-center gap-1.5">
                            {m.isDeptHead ? <Chip tone="brand">部门负责人</Chip> : null}
                            {m.status === 'ended' ? <Chip tone="neutral">已结束</Chip> : null}
                            {m.status === 'active' ? (
                              <>
                                <Button
                                  variant="glass"
                                  size="sm"
                                  onClick={async () => {
                                    try {
                                      await api.updateMembershipHead(m.id, !m.isDeptHead);
                                      showToast(m.isDeptHead ? '已取消部门负责人' : '已设为部门负责人');
                                      await load();
                                    } catch (err) {
                                      showToast(err instanceof ApiError ? err.message : '操作失败');
                                    }
                                  }}
                                >
                                  {m.isDeptHead ? '取消负责人' : '设为负责人'}
                                </Button>
                                <Button
                                  variant="glass"
                                  size="sm"
                                  onClick={() => {
                                    setScopeTarget(m);
                                    setScopeList(m.scopes.map((s) => ({ dimension: s.dimension, value: s.value })));
                                  }}
                                >
                                  业务范围 ({m.scopes.length})
                                </Button>
                                <Button variant="danger-glass" size="sm" onClick={() => setEndTarget(m)}>
                                  结束任职
                                </Button>
                              </>
                            ) : null}
                          </div>
                        </div>
                        {m.scopes.length > 0 ? (
                          <div className="flex flex-wrap gap-1.5">
                            {m.scopes.map((s) => (
                              <Chip key={s.id} tone="agent">
                                {SCOPE_DIMENSION_LABELS[s.dimension]}：{s.value}
                              </Chip>
                            ))}
                          </div>
                        ) : null}
                      </div>
                    ))}
                  </div>
                )}
              </section>

              <section className="oa-sub-panel p-4 space-y-3">
                <h2 className="m-0 text-[15px] font-bold">最终生效协作空间权限及来源 ({effectivePerms.length})</h2>
                {effectivePerms.length === 0 ? (
                  <div className="text-[12.5px]" style={{ color: 'var(--oa-text-3)' }}>
                    当前无已授权协作空间（可在「项目管理」中为该员工或其岗位 Agent 分配授权）。
                  </div>
                ) : (
                  <div className="space-y-2">
                    {effectivePerms.map((p) => (
                      <div key={p.projectId} className="oa-list-row flex flex-wrap items-center justify-between gap-2">
                        <div>
                          <div className="font-semibold text-[13.5px] flex items-center gap-1.5 flex-wrap">
                            {p.isSensitive ? (
                              <Lock size={13} strokeWidth={2} className="shrink-0" style={{ color: 'var(--oa-danger)' }} aria-label="敏感项目" />
                            ) : null}
                            <span>{p.projectName}</span>
                            <span className="text-[11.5px] font-normal" style={{ color: 'var(--oa-text-3)' }}>
                              {projectTypeLabel(p.projectType)}
                            </span>
                          </div>
                          <div className="flex flex-wrap gap-1.5 mt-1">
                            {p.sources.map((s, idx) => (
                              <Chip key={idx} tone="neutral">
                                {s}
                              </Chip>
                            ))}
                          </div>
                        </div>
                        <Chip tone={p.level === 'manager' ? 'brand' : 'neutral'}>
                          {p.level === 'manager' ? '项目管理者' : '成员'}
                        </Chip>
                      </div>
                    ))}
                  </div>
                )}
              </section>

              {effectiveNasPerms.length > 0 ? (
                <section className="oa-sub-panel p-4 space-y-3">
                  <h2 className="m-0 text-[15px] font-bold flex items-center gap-2">
                    <HardDrive size={15.5} strokeWidth={1.85} style={{ color: 'var(--oa-brand)' }} />
                    <span>生效 NAS 资料空间权限 ({effectiveNasPerms.length})</span>
                  </h2>
                  <div className="space-y-2">
                    {effectiveNasPerms.map((np) => (
                      <div key={np.spaceId} className="oa-list-row flex flex-wrap items-center justify-between gap-2">
                        <div className="min-w-0">
                          <div className="font-semibold text-[13.5px] flex items-center gap-1.5 flex-wrap">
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
                            <span className="oa-mono text-[11.5px] font-normal" style={{ color: 'var(--oa-text-3)' }}>
                              {np.slug}
                            </span>
                          </div>
                          <div className="flex flex-wrap gap-1.5 mt-1">
                            <Chip tone="neutral">{np.source}</Chip>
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
            </>
          ) : (
            <EmptyState title="请选择左侧员工管理岗位与权限" />
          )}
        </div>
      </div>

      {/* 分配任职弹框 */}
      <Modal open={assignOpen} onClose={() => setAssignOpen(false)} title={`为「${selectedUser?.displayName ?? ''}」分配岗位任职`}>
        <form onSubmit={handleAssign} className="space-y-3.5">
          <Field label="所属部门">
            <select className="oa-select" value={deptId} onChange={(e) => setDeptId(e.target.value)} required>
              {depts.map((d) => (
                <option key={d.id} value={d.id}>
                  {d.name}
                  {d.status === 'disabled' ? '（分支已停用）' : ''}
                </option>
              ))}
            </select>
          </Field>
          <Field label="岗位名称">
            <input
              className="oa-input"
              placeholder="如：高级服装设计师 / 抖店运营"
              value={positionTitle}
              onChange={(e) => setPositionTitle(e.target.value)}
              required
            />
          </Field>
          <label className="flex items-center gap-2 text-[13px] cursor-pointer">
            <input type="checkbox" checked={isHead} onChange={(e) => setIsHead(e.target.checked)} />
            设为该部门负责人
          </label>
          <div className="flex justify-end gap-2">
            <Button variant="glass" onClick={() => setAssignOpen(false)}>
              取消
            </Button>
            <Button variant="primary" type="submit">
              分配任职
            </Button>
          </div>
        </form>
      </Modal>

      {/* 业务范围标签弹框 */}
      <Modal
        open={!!scopeTarget}
        onClose={() => setScopeTarget(null)}
        title={`配置业务范围 · ${scopeTarget?.departmentName ?? ''} ${scopeTarget?.positionTitle ?? ''}`}
      >
        <div className="space-y-3.5">
          <div className="flex gap-2">
            <select className="oa-select !w-[130px]" value={newDim} onChange={(e) => setNewDim(e.target.value as ScopeDimension)}>
              {(Object.keys(SCOPE_DIMENSION_LABELS) as ScopeDimension[]).map((k) => (
                <option key={k} value={k}>
                  {SCOPE_DIMENSION_LABELS[k]}
                </option>
              ))}
            </select>
            <input
              className="oa-input flex-1"
              placeholder="范围值，如：冬季主线 / 华东大区 / 抖店旗舰店"
              value={newVal}
              onChange={(e) => setNewVal(e.target.value)}
            />
            <Button
              variant="tonal"
              onClick={() => {
                if (!newVal.trim()) return;
                setScopeList((prev) => [...prev, { dimension: newDim, value: newVal.trim() }]);
                setNewVal('');
              }}
            >
              添加
            </Button>
          </div>
          <div className="flex flex-wrap gap-1.5 min-h-[40px]">
            {scopeList.map((s, idx) => (
              <Chip key={`${s.dimension}-${s.value}-${idx}`} tone="agent">
                {SCOPE_DIMENSION_LABELS[s.dimension]}：{s.value}
                <button
                  type="button"
                  className="border-none bg-transparent cursor-pointer ml-1 text-inherit"
                  onClick={() => setScopeList((prev) => prev.filter((_, i) => i !== idx))}
                >
                  ×
                </button>
              </Chip>
            ))}
          </div>
          <div className="flex justify-end gap-2">
            <Button variant="glass" onClick={() => setScopeTarget(null)}>
              取消
            </Button>
            <Button variant="primary" onClick={handleSaveScopes}>
              保存业务范围
            </Button>
          </div>
        </div>
      </Modal>

      {/* 调岗结束任职高危确认 */}
      <ConfirmModal
        open={!!endTarget}
        onClose={() => setEndTarget(null)}
        title={`结束任职「${endTarget?.departmentName ?? ''} · ${endTarget?.positionTitle ?? ''}」`}
        impact="结束任职将同步停用绑定在该岗位上的 Agent、永久撤销其接入令牌并作废该岗位 Agent 的待批变更单。"
        confirmLabel="确认结束任职"
        onConfirm={async () => {
          if (!endTarget) return;
          await api.endMembership(endTarget.id);
          setEndTarget(null);
          showToast('已结束任职并回收旧岗位 Agent 凭证');
          await load();
        }}
      />
    </div>
  );
}
