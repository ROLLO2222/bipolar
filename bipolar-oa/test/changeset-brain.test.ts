/**
 * T11 测试组 4：AI 代办变更单动态分档、总大脑强制确认、同单 $ref DAG、审批人拆单、
 * 并发双批准原子性、版本冲突校验与初始密码一次性闭环（B6 / B7 / H1 / H3）。
 */
import { describe, expect, it } from 'vitest';
import { createTestEnv, activateTestUser } from './helpers.js';

describe('AI 代办变更单与总大脑安全闭环（B6 / B7 / H1 / H3）', () => {
  it('总大脑提交同单 $ref 建项目+建员工+授权强制老板确认；批准原子执行且初始密码仅返一次不落审计', () => {
    const env = createTestEnv();
    try {
      const dDesign = env.service.org.createDepartment(env.adminUser, { name: '设计部' });
      const brain = env.service.agents.createAgent(env.adminUser, {
        name: '总大脑',
        isBrain: true,
        allowDelegate: true,
      });
      const brainTok = env.service.agents.issueToken(env.adminUser, brain.id, { label: 'boss' }).token;
      const brainActor = env.service.agents.authenticateBearerToken(brainTok).actor!;

      // H3：禁止 AI 在 create_user 中自定义口令
      expect(() =>
        env.service.changeset.submitChangeSet(
          brainActor,
          {
            title: '试图自定密码',
            items: [
              {
                itemId: 'u1',
                op: 'create_user',
                params: { username: 'bad', displayName: '坏人', password: 'MyPassword123' },
              },
            ],
          },
          'https://oa.example.local',
        ),
      ).toThrow(/禁止 AI 指定/);

      // B7：前向引用与类型错配被拒绝
      expect(() =>
        env.service.changeset.submitChangeSet(
          brainActor,
          {
            title: '前向引用',
            items: [
              {
                itemId: 'g1',
                op: 'grant_project_access',
                params: { projectId: { $ref: { fromItem: 'p1', output: 'projectId' } }, subjectType: 'department', subjectId: dDesign.id },
              },
              {
                itemId: 'p1',
                op: 'create_project',
                params: { slug: 'bad-order', name: '错序项目' },
              },
            ],
          },
          'https://oa.example.local',
        ),
      ).toThrow(/不存在或未在前序出现/);

      // 合法同单 $ref：建新员工 -> 分配任职 -> 建跨部门项目 -> 授权该新员工
      const sub = env.service.changeset.submitChangeSet(
        brainActor,
        {
          title: '为冬季羽绒服新建协作项目并引入新员工',
          idempotencyKey: 'idem-down-jacket-01',
          items: [
            { itemId: 'u1', op: 'create_user', params: { username: 'zhao', displayName: '赵一鸣', role: 'employee' } },
            {
              itemId: 'm1',
              op: 'assign_membership',
              params: {
                userId: { $ref: { fromItem: 'u1', output: 'userId' } },
                departmentId: dDesign.id,
                positionTitle: '版师',
              },
            },
            {
              itemId: 'p1',
              op: 'create_project',
              params: { slug: 'down-jacket', name: '冬季羽绒服', projectType: 'cross_department' },
            },
            {
              itemId: 'g1',
              op: 'grant_project_access',
              params: {
                projectId: { $ref: { fromItem: 'p1', output: 'projectId' } },
                subjectType: 'user',
                subjectId: { $ref: { fromItem: 'u1', output: 'userId' } },
                grantLevel: 'member',
              },
            },
          ],
        },
        'https://oa.example.local',
      );
      expect(sub.changeSet.status).toBe('pending');
      expect(sub.changeSet.approverRole).toBe('boss');
      expect(sub.confirmUrl).toContain('https://oa.example.local/#/confirm/');

      // 幂等重复提交返回同一张单
      const subDup = env.service.changeset.submitChangeSet(
        brainActor,
        {
          title: '重复提交',
          idempotencyKey: 'idem-down-jacket-01',
          items: [{ itemId: 'x', op: 'create_department', params: { name: '不会执行' } }],
        },
        'https://oa.example.local',
      );
      expect(subDup.deduplicated).toBe(true);
      expect(subDup.changeSet.id).toBe(sub.changeSet.id);

      // 老板批准：原子执行，一次性返回新账号明文初始密码
      const approved = env.service.changeset.approveChangeSet(env.adminUser, sub.changeSet.id, 'web_direct');
      expect(approved.changeSet.status).toBe('approved');
      expect(approved.createdUserSecrets.length).toBe(1);
      const initPwd = approved.createdUserSecrets[0].initialPassword;
      expect(initPwd.length).toBeGreaterThanOrEqual(12);

      // B7：第二次重复批准必须被冲突拒绝
      expect(() => env.service.changeset.approveChangeSet(env.adminUser, sub.changeSet.id, 'web_direct')).toThrow(/不可重复批准/);

      // H3：AI 查询状态、数据库 change_sets 与 audit_log 均绝不包含该初始密码明文
      const aiView = env.service.changeset.getChangeSetStatusForAgent(brainActor, sub.changeSet.code);
      expect(JSON.stringify(aiView)).not.toContain(initPwd);
      const csRaw = env.db.prepare('SELECT items_json FROM change_sets WHERE id = ?').get(sub.changeSet.id) as { items_json: string };
      expect(csRaw.items_json).not.toContain(initPwd);
      const audits = env.db.prepare('SELECT before_json, after_json, detail FROM audit_log').all();
      expect(JSON.stringify(audits)).not.toContain(initPwd);
    } finally {
      env.close();
    }
  });

  it('B6 按生效差异动态分档 + H1 审批人拆单 + B7 提交后版本变更 TOCTOU 冲突保护', () => {
    const env = createTestEnv();
    try {
      const dept = env.service.org.createDepartment(env.adminUser, { name: '行政部' });
      const { user: sys } = env.service.org.createUser(env.adminUser, {
        username: 'sys_ops',
        displayName: '系统管理员',
        role: 'sysadmin',
      });
      const sysRow = activateTestUser(env, sys.id);
      const mSys = env.service.org.assignMembership(env.adminUser, {
        userId: sysRow.id,
        departmentId: dept.id,
        positionTitle: '管理员',
      });
      const sysAgent = env.service.agents.createAgent(sysRow, {
        membershipId: mSys.id,
        name: '管理助手',
        allowDelegate: true,
      });
      const sysTok = env.service.agents.issueToken(sysRow, sysAgent.id, { label: 'sys' }).token;
      const sysActor = env.service.agents.authenticateBearerToken(sysTok).actor!;

      // 1) Guard 收紧可直执，放宽必须升档为 confirm + highRisk
      const tighten = env.service.changeset.submitChangeSet(
        sysActor,
        {
          title: '收紧单AI连续发言',
          items: [{ itemId: 'l1', op: 'update_guard_limits', params: { limits: { threadPerAiStreak: 4 } } }],
        },
        'https://oa.example.local',
      );
      expect(tighten.changeSet.status).toBe('executed');
      expect(env.service.chat.getGlobalLimits().threadPerAiStreak).toBe(4);

      const relax = env.service.changeset.submitChangeSet(
        sysActor,
        {
          title: '放宽单AI连续发言',
          items: [{ itemId: 'l2', op: 'update_guard_limits', params: { limits: { threadPerAiStreak: 20 } } }],
        },
        'https://oa.example.local',
      );
      expect(relax.changeSet.status).toBe('pending');
      expect(relax.changeSet.hasHighRisk).toBe(true);

      // 2) H1 审批人拆单：管理员代办不可把「恢复停用分支（需老板批）」和「新建员工（本人批）」混在同一单
      const d2 = env.service.org.createDepartment(env.adminUser, { name: '停用部门测试' });
      env.service.org.disableDepartment(env.adminUser, d2.id);
      expect(() =>
        env.service.changeset.submitChangeSet(
          sysActor,
          {
            title: '混单尝试',
            items: [
              { itemId: 'e1', op: 'enable_department', params: { departmentId: d2.id } },
              { itemId: 'u1', op: 'create_user', params: { username: 'm1', displayName: '混单员工' } },
            ],
          },
          'https://oa.example.local',
        ),
      ).toThrow(/拆分为两张独立变更单/);

      // 单独提交 enable_department：指定 approverRole = boss，管理员自己不能批，老板可以批
      const enableReq = env.service.changeset.submitChangeSet(
        sysActor,
        {
          title: '申请恢复停用部门',
          items: [{ itemId: 'e1', op: 'enable_department', params: { departmentId: d2.id } }],
        },
        'https://oa.example.local',
      );
      expect(enableReq.changeSet.approverRole).toBe('boss');
      expect(() => env.service.changeset.approveChangeSet(sysRow, enableReq.changeSet.id)).toThrow(/合法审批人/);

      // 3) B7 TOCTOU 版本校验：提交后部门被改名（version 递增），原待批变更单审批时被安全拦截
      env.service.org.updateDepartment(env.adminUser, d2.id, { name: '停用部门已改名' });
      expect(() => env.service.changeset.approveChangeSet(env.adminUser, enableReq.changeSet.id)).toThrow(/已发生变化/);
    } finally {
      env.close();
    }
  });
});
