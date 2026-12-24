/**
 * P30 项目管理与成员/拒绝名单治理台（老板、管理员、部门负责人及跨部门项目管理者均按范围可见）：
 * - 查看所辖项目属性与归档状态；
 * - 右侧抽屉管理：增删项目授权（员工 / 部门 / 岗位 Agent / 全公司）、设置跨部门管理者、
 *   查看显式拒绝名单（access_denies）并一键「显式重新准入」曾被移出的成员。
 */
import React, { useEffect, useState } from 'react';
import { Lock } from 'lucide-react';
import type {
  AgentDto,
  DepartmentDto,
  GrantLevel,
  GrantSubjectType,
  ProjectDenyDto,
  ProjectDto,
  ProjectGrantDto,
  UserDto,
} from '../../../src/shared/api.js';
import { api, ApiError } from '../api.js';
import { projectTypeLabel } from '../util.js';
import {
  Button,
  Chip,
  Drawer,
  EmptyState,
  ErrorBanner,
  Field,
  useToast,
} from '../components/ui/index.js';

export function ProjectsPage({
  user,
  refreshTick,
  onRefreshOverview,
}: {
  user: UserDto;
  refreshTick: number;
  onRefreshOverview: () => Promise<void>;
}) {
  const { showToast } = useToast();
  const [projects, setProjects] = useState<ProjectDto[]>([]);
  const [selected, setSelected] = useState<ProjectDto | null>(null);
  const [grants, setGrants] = useState<ProjectGrantDto[]>([]);
  const [denies, setDenies] = useState<ProjectDenyDto[]>([]);
  const [error, setError] = useState('');

  const [users, setUsers] = useState<UserDto[]>([]);
  const [depts, setDepts] = useState<DepartmentDto[]>([]);
  const [agents, setAgents] = useState<AgentDto[]>([]);

  const [subjectType, setSubjectType] = useState<GrantSubjectType>('user');
  const [subjectId, setSubjectId] = useState('');
  const [grantLevel, setGrantLevel] = useState<GrantLevel>('member');

  // Codex #11：项目属性编辑表单状态
  const [editName, setEditName] = useState('');
  const [editType, setEditType] = useState<ProjectDto['projectType']>('cross_department');
  const [editDeptId, setEditDeptId] = useState('');
  const [editAccessMode, setEditAccessMode] = useState<ProjectDto['accessMode']>('explicit_only');
  const [editSensitive, setEditSensitive] = useState(false);

  const load = async () => {
    setError('');
    try {
      const res = await api.listProjects();
      setProjects(res.projects);
      setSelected((prev) => (prev ? res.projects.find((p) => p.id === prev.id) ?? null : null));
    } catch (e) {
      setError(e instanceof ApiError ? e.message : '加载项目列表失败。');
    }
  };

  useEffect(() => {
    void load();
  }, [refreshTick]);

  const openProject = async (p: ProjectDto) => {
    setSelected(p);
    setEditName(p.name);
    setEditType(p.projectType);
    setEditDeptId(p.departmentId ? String(p.departmentId) : '');
    setEditAccessMode(p.accessMode);
    setEditSensitive(p.isSensitive);
    try {
      const gd = await api.projectGrants(p.id);
      setGrants(gd.grants);
      setDenies(gd.denies);
      if (p.canManage) {
        const [uRes, dRes, aRes] = await Promise.all([
          api.users().catch(() => ({ users: [] })),
          api.departments().catch(() => ({ departments: [] })),
          api.agentsOverview().catch(() => ({ agents: [], legacyTokens: [] })),
        ]);
        setUsers(uRes.users);
        setDepts(dRes.departments);
        setAgents(aRes.agents);
      }
    } catch (e) {
      showToast(e instanceof ApiError ? e.message : '加载项目授权明细失败');
    }
  };

  const handleGrant = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selected) return;
    try {
      await api.grantProjectAccess(selected.id, {
        subjectType,
        subjectId: subjectType === 'company' ? 0 : Number(subjectId),
        grantLevel,
      });
      showToast('已添加项目授权');
      await openProject(selected);
      await onRefreshOverview();
    } catch (err) {
      showToast(err instanceof ApiError ? err.message : '授权失败');
    }
  };

  const handleArchiveToggle = async (p: ProjectDto) => {
    try {
      const res = await api.updateProject(p.id, { archived: !p.archived });
      showToast(p.archived ? `已恢复项目「${p.name}」` : `已归档项目「${p.name}」`, {
        undoLabel: '撤销',
        onUndo: async () => {
          await api.updateProject(p.id, { archived: p.archived });
          await load();
          await onRefreshOverview();
        },
      });
      setSelected(res.project);
      await load();
      await onRefreshOverview();
    } catch (err) {
      showToast(err instanceof ApiError ? err.message : '操作失败');
    }
  };

  return (
    <div className="space-y-4">
      <div className="text-[13px]" style={{ color: 'var(--oa-text-2)' }}>
        点击任意项目在右侧管理成员授权、敏感项目 Agent 双授权及显式拒绝名单（重新准入）。无权查看的敏感项目已自动隐藏。
      </div>

      {error ? <ErrorBanner message={error} onRetry={load} /> : null}

      {projects.length === 0 ? (
        <EmptyState title="暂无可管理的项目" />
      ) : (
        <div className="oa-table-wrap">
          <table className="oa-table">
            <thead>
              <tr>
                <th>项目名称 / 标识</th>
                <th>类型与准入模式</th>
                <th>归属部门</th>
                <th>聊天室</th>
                <th>状态</th>
              </tr>
            </thead>
            <tbody>
              {projects.map((p) => (
                <tr key={p.id} onClick={() => openProject(p)}>
                  <td>
                    <div className="font-semibold text-[14px] flex items-center gap-1.5 flex-wrap">
                      {p.isSensitive ? (
                        <Lock size={13.5} strokeWidth={2} className="shrink-0" style={{ color: 'var(--oa-danger)' }} aria-label="敏感项目" />
                      ) : null}
                      <span>{p.name}</span>
                      {p.isLegacy ? <Chip tone="warn">旧迁移</Chip> : null}
                    </div>
                    <div className="oa-mono text-[11.5px]" style={{ color: 'var(--oa-text-3)' }}>
                      {p.slug}
                    </div>
                  </td>
                  <td>
                    <div className="flex items-center gap-1.5 flex-wrap">
                      <Chip tone={p.isSensitive ? 'danger' : 'neutral'}>{projectTypeLabel(p.projectType)}</Chip>
                      <span className="text-[11.5px]" style={{ color: 'var(--oa-text-3)' }}>
                        {p.accessMode === 'department_default' ? '本部门默认' : '显式授权'}
                      </span>
                    </div>
                  </td>
                  <td className="text-[12.5px]">{p.departmentName ?? '—'}</td>
                  <td className="tabular-nums">{p.rooms.length}</td>
                  <td>{p.archived ? <Chip tone="neutral">已归档</Chip> : <span className="text-[12.5px]">活跃</span>}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      <Drawer
        open={!!selected}
        onClose={() => setSelected(null)}
        title={selected?.name ?? ''}
        subtitle={selected ? `${selected.slug} · ${projectTypeLabel(selected.projectType)}` : undefined}
      >
        {selected ? (
          <div className="space-y-5">
            {selected.canManage ? (
              <form
                className="space-y-3 oa-list-row"
                onSubmit={async (e) => {
                  e.preventDefault();
                  try {
                    const res = await api.updateProject(selected.id, {
                      name: editName.trim(),
                      projectType: user.role !== 'employee' ? editType : undefined,
                      departmentId: user.role !== 'employee' ? (editDeptId ? Number(editDeptId) : null) : undefined,
                      accessMode: editAccessMode,
                      isSensitive: user.role === 'boss' ? editSensitive : undefined,
                    });
                    setSelected(res.project);
                    showToast('项目属性已保存');
                    await load();
                    await onRefreshOverview();
                  } catch (err) {
                    showToast(err instanceof ApiError ? err.message : '保存项目属性失败');
                  }
                }}
              >
                <div className="flex items-center justify-between gap-2">
                  <div className="text-[12.5px] font-bold">项目属性编辑</div>
                  <Button variant="glass" size="sm" onClick={() => handleArchiveToggle(selected)}>
                    {selected.archived ? '恢复为活跃' : '归档项目'}
                  </Button>
                </div>
                <Field label="项目名称">
                  <input className="oa-input" value={editName} onChange={(e) => setEditName(e.target.value)} required />
                </Field>
                {user.role !== 'employee' ? (
                  <div className="grid grid-cols-2 gap-2">
                    <Field label="项目类型">
                      <select
                        className="oa-select"
                        value={editType}
                        onChange={(e) => setEditType(e.target.value as ProjectDto['projectType'])}
                      >
                        <option value="cross_department">跨部门项目</option>
                        <option value="department">部门项目</option>
                        {!editSensitive ? <option value="company">全公司项目</option> : null}
                      </select>
                    </Field>
                    <Field label="归属部门">
                      <select className="oa-select" value={editDeptId} onChange={(e) => setEditDeptId(e.target.value)}>
                        <option value="">无归属部门</option>
                        {depts.map((d) => (
                          <option key={d.id} value={d.id}>
                            {d.name}
                          </option>
                        ))}
                      </select>
                    </Field>
                  </div>
                ) : null}
                {editType === 'department' && !editSensitive ? (
                  <Field label="准入模式">
                    <select
                      className="oa-select"
                      value={editAccessMode}
                      onChange={(e) => setEditAccessMode(e.target.value as ProjectDto['accessMode'])}
                    >
                      <option value="department_default">本部门默认全员可见</option>
                      <option value="explicit_only">仅指定授权成员可见</option>
                    </select>
                  </Field>
                ) : null}
                {user.role === 'boss' && editType !== 'company' ? (
                  <label className="flex items-center gap-2 text-[12.5px] cursor-pointer">
                    <input
                      type="checkbox"
                      checked={editSensitive}
                      onChange={(e) => setEditSensitive(e.target.checked)}
                    />
                    敏感项目保护（须逐人 + 逐 Agent 双重显式授权）
                  </label>
                ) : null}
                <Button variant="primary" size="sm" type="submit">
                  保存项目属性
                </Button>
              </form>
            ) : null}

            {/* 新增授权表单 */}
            {selected.canManage && (!selected.isSensitive || user.role === 'boss') ? (
              <form onSubmit={handleGrant} className="space-y-3 oa-list-row">
                <div className="text-[12.5px] font-bold">新增项目访问授权</div>
                <div className="grid grid-cols-2 gap-2">
                  <Field label="授权对象类型">
                    <select
                      className="oa-select"
                      value={subjectType}
                      onChange={(e) => {
                        setSubjectType(e.target.value as GrantSubjectType);
                        setSubjectId('');
                      }}
                    >
                      <option value="user">员工（user）</option>
                      <option value="agent">指定 Agent（含敏感/总大脑）</option>
                      {!selected.isSensitive ? <option value="department">整个部门</option> : null}
                      {!selected.isSensitive ? <option value="company">全公司</option> : null}
                    </select>
                  </Field>
                  <Field label="授权级别">
                    <select className="oa-select" value={grantLevel} onChange={(e) => setGrantLevel(e.target.value as GrantLevel)}>
                      <option value="member">成员</option>
                      <option value="manager">项目管理者</option>
                    </select>
                  </Field>
                </div>
                {subjectType !== 'company' ? (
                  <Field label="选择具体主体">
                    <select className="oa-select" value={subjectId} onChange={(e) => setSubjectId(e.target.value)} required>
                      <option value="">请选择…</option>
                      {subjectType === 'user'
                        ? users.map((u) => (
                            <option key={u.id} value={u.id}>
                              {u.displayName}（{u.username}）
                            </option>
                          ))
                        : subjectType === 'department'
                          ? depts.map((d) => (
                              <option key={d.id} value={d.id}>
                                {d.name}
                              </option>
                            ))
                          : agents.map((a) => (
                              <option key={a.id} value={a.id}>
                                {a.name}
                                {a.isBrain ? ' [总大脑]' : ''} · {a.ownerDisplayName}
                              </option>
                            ))}
                    </select>
                  </Field>
                ) : null}
                <Button variant="primary" size="sm" type="submit">
                  授予访问权
                </Button>
              </form>
            ) : null}

            {/* 已生效授权列表 */}
            <div className="space-y-2">
              <div className="text-[12px] font-semibold" style={{ color: 'var(--oa-text-3)' }}>
                显式授权名单 ({grants.length})
              </div>
              {grants.length === 0 ? (
                <div className="text-[12px]" style={{ color: 'var(--oa-text-3)' }}>
                  暂无额外显式授权
                </div>
              ) : (
                grants.map((g) => (
                  <div key={g.id} className="oa-list-row flex items-center justify-between gap-2 !py-2">
                    <div className="min-w-0">
                      <div className="text-[13px] font-semibold truncate">{g.subjectLabel}</div>
                      <div className="text-[11px]" style={{ color: 'var(--oa-text-3)' }}>
                        {g.subjectType} · {g.grantLevel === 'manager' ? '项目管理者' : '成员'}
                      </div>
                    </div>
                    {selected.canManage ? (
                      <Button
                        variant="danger-glass"
                        size="sm"
                        onClick={async () => {
                          await api.revokeGrant(g.id);
                          showToast('已撤销该条授权');
                          await openProject(selected);
                          await onRefreshOverview();
                        }}
                      >
                        撤销
                      </Button>
                    ) : null}
                  </div>
                ))
              )}
            </div>

            {/* 显式拒绝名单（B4 显式重新准入） */}
            <div className="space-y-2 pt-2" style={{ borderTop: '1px solid var(--oa-hairline)' }}>
              <div className="text-[12px] font-semibold" style={{ color: 'var(--oa-danger)' }}>
                显式移出 / 拒绝名单 ({denies.length})
              </div>
              {denies.length === 0 ? (
                <div className="text-[12px]" style={{ color: 'var(--oa-text-3)' }}>
                  无被移出或拒绝访问的成员
                </div>
              ) : (
                denies.map((d) => (
                  <div key={d.id} className="oa-list-row flex items-center justify-between gap-2 !py-2">
                    <div className="min-w-0">
                      <div className="text-[13px] font-semibold truncate">{d.subjectLabel}</div>
                      <div className="text-[11px]" style={{ color: 'var(--oa-text-3)' }}>
                        {d.resourceType === 'room' ? '聊天室移出' : '项目拒绝'} · {d.reason}
                      </div>
                    </div>
                    {selected.canManage ? (
                      <Button
                        variant="tonal"
                        size="sm"
                        onClick={async () => {
                          await api.liftDeny(d.id);
                          showToast('已显式重新准入该成员');
                          await openProject(selected);
                        }}
                      >
                        重新准入
                      </Button>
                    ) : null}
                  </div>
                ))
              )}
            </div>
          </div>
        ) : null}
      </Drawer>
    </div>
  );
}
