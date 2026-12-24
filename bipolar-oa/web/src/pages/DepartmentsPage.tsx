/**
 * P27 部门管理与分支总闸（M01）：
 * - 新建/编辑部门；
 * - 一键停用部门分支（立刻封禁该部门全部 Agent 全入口并禁止其他 Agent 在该部门项目写入）；
 * - 恢复部门分支（严格仅老板可见与可操作）。
 */
import React, { useEffect, useState } from 'react';
import type { DepartmentDto, UserDto } from '../../../src/shared/api.js';
import { api, ApiError } from '../api.js';
import { Button, Chip, ConfirmModal, EmptyState, ErrorBanner, Field, Modal, useToast } from '../components/ui/index.js';

export function DepartmentsPage({ user, refreshTick }: { user: UserDto; refreshTick: number }) {
  const { showToast } = useToast();
  const [depts, setDepts] = useState<DepartmentDto[]>([]);
  const [error, setError] = useState('');

  const [formOpen, setFormOpen] = useState(false);
  const [editing, setEditing] = useState<DepartmentDto | null>(null);
  const [name, setName] = useState('');
  const [desc, setDesc] = useState('');

  const [disableTarget, setDisableTarget] = useState<DepartmentDto | null>(null);

  const load = async () => {
    setError('');
    try {
      const res = await api.departments();
      setDepts(res.departments);
    } catch (e) {
      setError(e instanceof ApiError ? e.message : '加载部门列表失败。');
    }
  };

  useEffect(() => {
    void load();
  }, [refreshTick]);

  const openCreate = () => {
    setEditing(null);
    setName('');
    setDesc('');
    setFormOpen(true);
  };

  const openEdit = (d: DepartmentDto) => {
    setEditing(d);
    setName(d.name);
    setDesc(d.description);
    setFormOpen(true);
  };

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      if (editing) {
        await api.updateDepartment(editing.id, { name: name.trim(), description: desc.trim() });
        showToast('部门信息已更新');
      } else {
        await api.createDepartment({ name: name.trim(), description: desc.trim() });
        showToast('已新建部门');
      }
      setFormOpen(false);
      await load();
    } catch (err) {
      showToast(err instanceof ApiError ? err.message : '保存失败');
    }
  };

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="text-[13px]" style={{ color: 'var(--oa-text-2)' }}>
          停用部门分支将立即阻断该部门全部 Agent 的一切入口及他部门 Agent 在本部门项目中的写入（人类保留查看）；恢复分支仅限老板。
        </div>
        <Button variant="primary" onClick={openCreate}>
          + 新建部门
        </Button>
      </div>

      {error ? <ErrorBanner message={error} onRetry={load} /> : null}

      {depts.length === 0 ? (
        <EmptyState title="尚未创建任何部门" description="先创建业务部门（如设计部、线上经营部、短视频宣传部、财务部）。" />
      ) : (
        <div className="oa-table-wrap">
          <table className="oa-table">
            <thead>
              <tr>
                <th>部门名称</th>
                <th>在职人数</th>
                <th>活跃 Agent / 令牌</th>
                <th>归属项目</th>
                <th>分支状态</th>
                <th className="text-right">操作</th>
              </tr>
            </thead>
            <tbody>
              {depts.map((d) => (
                <tr key={d.id} onClick={() => openEdit(d)}>
                  <td>
                    <div className="font-semibold text-[14px]">{d.name}</div>
                    {d.description ? (
                      <div className="text-[11.5px] truncate max-w-[260px]" style={{ color: 'var(--oa-text-3)' }}>
                        {d.description}
                      </div>
                    ) : null}
                  </td>
                  <td className="tabular-nums">{d.memberCount}</td>
                  <td className="tabular-nums">
                    {d.agentCount} / {d.activeTokenCount}
                  </td>
                  <td className="tabular-nums">{d.projectCount}</td>
                  <td>
                    {d.status === 'active' ? (
                      <span className="text-[12.5px]" style={{ color: 'var(--oa-text-2)' }}>
                        启用中
                      </span>
                    ) : (
                      <Chip tone="danger">分支已停用</Chip>
                    )}
                  </td>
                  <td className="text-right" onClick={(e) => e.stopPropagation()}>
                    <div className="inline-flex items-center gap-1.5">
                      <Button variant="glass" size="sm" onClick={() => openEdit(d)}>
                        编辑
                      </Button>
                      {d.status === 'active' ? (
                        <Button variant="danger-glass" size="sm" onClick={() => setDisableTarget(d)}>
                          停用分支
                        </Button>
                      ) : user.role === 'boss' ? (
                        <Button
                          variant="tonal"
                          size="sm"
                          onClick={async () => {
                            try {
                              await api.enableDepartment(d.id);
                              showToast(`已恢复「${d.name}」分支`);
                              await load();
                            } catch (err) {
                              showToast(err instanceof ApiError ? err.message : '恢复失败');
                            }
                          }}
                        >
                          老板恢复分支
                        </Button>
                      ) : (
                        <Chip tone="neutral">需老板恢复</Chip>
                      )}
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      <Modal open={formOpen} onClose={() => setFormOpen(false)} title={editing ? `编辑部门「${editing.name}」` : '新建部门'}>
        <form onSubmit={handleSave} className="space-y-3.5">
          <Field label="部门名称">
            <input className="oa-input" placeholder="如：设计部" value={name} onChange={(e) => setName(e.target.value)} required />
          </Field>
          <Field label="部门简介" hint="可选">
            <textarea rows={3} className="oa-textarea" value={desc} onChange={(e) => setDesc(e.target.value)} />
          </Field>
          <div className="flex justify-end gap-2 pt-1">
            <Button variant="glass" onClick={() => setFormOpen(false)}>
              取消
            </Button>
            <Button variant="primary" type="submit">
              {editing ? '保存修改' : '创建部门'}
            </Button>
          </div>
        </form>
      </Modal>

      <ConfirmModal
        open={!!disableTarget}
        onClose={() => setDisableTarget(null)}
        title={`停用「${disableTarget?.name ?? ''}」部门分支`}
        impact={`将立刻封禁「${disableTarget?.name ?? ''}」下全部 ${disableTarget?.agentCount ?? 0} 个 Agent 的 MCP、监听与代办入口，并阻断其他 Agent 在该部门项目写入（员工本人保留查看）。后续须由老板手动恢复。`}
        confirmLabel={`停用${disableTarget?.name ?? ''}分支`}
        onConfirm={async () => {
          if (!disableTarget) return;
          await api.disableDepartment(disableTarget.id);
          setDisableTarget(null);
          showToast(`已停用「${disableTarget.name}」分支`);
          await load();
        }}
      />
    </div>
  );
}
