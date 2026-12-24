/**
 * T19 服装公司演示数据初始化脚本（npm run seed:demo）。
 * 一键搭建：
 * - 4 个部门：设计部、线上经营部、短视频宣传部、财务部；
 * - 6 名角色账号（正式老板沈明远、管理员许嘉禾、设计林知夏、运营陈远洲、短视频周漫、财务孙会计）；
 * - 总大脑 + 4 名岗位 Agent（含基础职责说明）；
 * - 1 个已批准的跨部门项目「2026 冬季轻量羽绒服（down-jacket-26w）」含真实协作对话与实时流转拓扑；
 * - 1 张待老板确认的高风险示例变更单（便于直接在工作台 / 确认中心体验审批流）。
 *
 * 注意：仅用于开发与客户演示环境，生产部署严禁运行此脚本。
 */
import path from 'node:path';
import fs from 'node:fs';
import { loadConfig } from '../src/server/config.js';
import { openDatabase } from '../src/server/db.js';
import { systemClock } from '../src/server/clock.js';
import { BipolarService } from '../src/server/core/service.js';
import { hashPasswordSync } from '../src/server/crypto.js';
import type { UserRow } from '../src/server/core/context.js';

function loadEnvFile(): void {
  const envPath = path.resolve(process.cwd(), '.env');
  if (!fs.existsSync(envPath)) return;
  for (const raw of fs.readFileSync(envPath, 'utf8').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    const val = line.slice(eq + 1).trim().replace(/^['"]|['"]$/g, '');
    if (!(key in process.env)) process.env[key] = val;
  }
}

async function main() {
  loadEnvFile();
  if (!process.env.ADMIN_PASSWORD) process.env.ADMIN_PASSWORD = 'DemoAdmin#2026';
  const config = loadConfig(process.env, ['--dev']);
  const dbPath = path.join(config.dataDir, 'bipolar-oa.db');
  const db = openDatabase(dbPath, { initAdminPassword: config.adminPassword });
  const service = new BipolarService(db, systemClock, config, '1.0.0');

  const existingDemo = db.prepare("SELECT id FROM projects WHERE slug = 'down-jacket-26w'").get();
  if (existingDemo) {
    console.log('[seed:demo] 检测到已存在羽绒服演示数据，跳过重复初始化。');
    db.close();
    return;
  }

  const admin = db.prepare("SELECT * FROM users WHERE username = 'admin'").get() as UserRow;
  const demoPass = 'DemoPass#2026';
  const activate = (uid: number): UserRow => {
    db.prepare('UPDATE users SET password_hash = ?, must_change_password = 0 WHERE id = ?').run(
      hashPasswordSync(demoPass),
      uid,
    );
    return db.prepare('SELECT * FROM users WHERE id = ?').get(uid) as UserRow;
  };

  // 1. 建 4 个部门
  const dDesign = service.org.createDepartment(admin, { name: '设计部', description: '款式设计、版型研发与面料图稿' });
  const dOps = service.org.createDepartment(admin, { name: '线上经营部', description: '抖店/淘宝商品详情页、定价与上架运营' });
  const dVideo = service.org.createDepartment(admin, { name: '短视频宣传部', description: '抖音/小红书脚本策划与爆款投放素材' });
  const dFinance = service.org.createDepartment(admin, { name: '财务部', description: '成本核算、薪酬合同与财务审计' });

  // 2. 建正式老板、管理员与 4 名业务员工
  const boss = activate(service.org.createUser(admin, { username: 'boss_shen', displayName: '沈明远', role: 'boss' }).user.id);
  const sys = activate(service.org.createUser(admin, { username: 'sys_xu', displayName: '许嘉禾', role: 'sysadmin' }).user.id);
  const lin = activate(service.org.createUser(admin, { username: 'lin_design', displayName: '林知夏', role: 'employee' }).user.id);
  const chen = activate(service.org.createUser(admin, { username: 'chen_ops', displayName: '陈远洲', role: 'employee' }).user.id);
  const zhou = activate(service.org.createUser(admin, { username: 'zhou_video', displayName: '周漫', role: 'employee' }).user.id);
  const sun = activate(service.org.createUser(admin, { username: 'sun_fin', displayName: '孙会计', role: 'employee' }).user.id);

  // 3. 分配任职与业务范围
  const mLin = service.org.assignMembership(boss, { userId: lin.id, departmentId: dDesign.id, positionTitle: '高级成衣设计师', isDeptHead: true });
  const mChen = service.org.assignMembership(boss, { userId: chen.id, departmentId: dOps.id, positionTitle: '电商运营主管', isDeptHead: true });
  const mZhou = service.org.assignMembership(boss, { userId: zhou.id, departmentId: dVideo.id, positionTitle: '短视频编导', isDeptHead: true });
  const mSun = service.org.assignMembership(boss, { userId: sun.id, departmentId: dFinance.id, positionTitle: '财务专员' });

  service.org.setMembershipScopes(boss, mLin.id, [{ dimension: 'brand', value: '冬季主线' }]);
  service.org.setMembershipScopes(boss, mChen.id, [
    { dimension: 'shop', value: '抖店旗舰店' },
    { dimension: 'shop', value: '天猫官方店' },
  ]);

  // 4. 创建总大脑与 4 个岗位 Agent + 令牌
  const brain = service.agents.createAgent(boss, {
    name: '总大脑',
    dutySummary: '承接老板经营目标，查询公司组织职责并统筹跨部门协作建群',
    isBrain: true,
    allowDelegate: true,
  });
  const agDesign = service.agents.createAgent(lin, {
    membershipId: mLin.id,
    name: '设计助手',
    dutySummary: '负责冬季羽绒服款式设计、版型方案与图稿修改整理',
  });
  const agOps = service.agents.createAgent(chen, {
    membershipId: mChen.id,
    name: '运营助手',
    dutySummary: '负责商品详情页卖点提炼、499-539 元价格带策略与线上店铺上架筹备',
  });
  const agVideo = service.agents.createAgent(zhou, {
    membershipId: mZhou.id,
    name: '视频助手',
    dutySummary: '负责 15 秒抗风实测短视频脚本、口播与爆款推广创意',
  });
  const agFin = service.agents.createAgent(sun, {
    membershipId: mSun.id,
    name: '财务助手',
    dutySummary: '负责财务报表归档与成本复核',
  });

  const tokBrain = service.agents.issueToken(boss, brain.id, { label: '老板决策终端' }).token;
  const tokDesign = service.agents.issueToken(lin, agDesign.id, { label: '林知夏 MacBook' }).token;
  const tokOps = service.agents.issueToken(chen, agOps.id, { label: '陈远洲 Windows' }).token;
  const tokVideo = service.agents.issueToken(zhou, agVideo.id, { label: '周漫 MacBook' }).token;
  service.agents.issueToken(sun, agFin.id, { label: '孙会计办公机' });

  // 5. 总大脑提交并由老板批准「2026 冬季轻量羽绒服」跨部门项目
  const actBrain = service.agents.authenticateBearerToken(tokBrain).actor!;
  const actDesign = service.agents.authenticateBearerToken(tokDesign).actor!;
  const actOps = service.agents.authenticateBearerToken(tokOps).actor!;
  const actVideo = service.agents.authenticateBearerToken(tokVideo).actor!;

  const cs1 = service.changeset.submitChangeSet(
    actBrain,
    {
      title: '新建跨部门空间「2026 冬季轻量羽绒服」并授权设计、运营、短视频 3 部门',
      items: [
        { itemId: 'p1', op: 'create_project', params: { slug: 'down-jacket-26w', name: '2026 冬季轻量羽绒服', projectType: 'cross_department' } },
        { itemId: 'g1', op: 'grant_project_access', params: { projectId: { $ref: { fromItem: 'p1', output: 'projectId' } }, subjectType: 'user', subjectId: lin.id } },
        { itemId: 'g2', op: 'grant_project_access', params: { projectId: { $ref: { fromItem: 'p1', output: 'projectId' } }, subjectType: 'user', subjectId: chen.id } },
        { itemId: 'g3', op: 'grant_project_access', params: { projectId: { $ref: { fromItem: 'p1', output: 'projectId' } }, subjectType: 'user', subjectId: zhou.id } },
      ],
    },
    config.publicUrl || 'http://127.0.0.1:8787',
  );
  const approvedCs1 = service.changeset.approveChangeSet(boss, cs1.changeSet.id, 'web_direct');
  const downJacketProjectId = approvedCs1.changeSet.items[0].outputIds!.projectId!;

  // 6. 模拟完整羽绒服跨部门协作对话与实时流转拓扑
  const pBrain = service.chat.join(actBrain, { project: 'down-jacket-26w', session_name: 'brain', role: '经营决策与统筹' }).participant.id;
  const pDesign = service.chat.join(actDesign, { project: 'down-jacket-26w', session_name: 'design', role: '羽绒服款式设计' }).participant.id;
  const pOps = service.chat.join(actOps, { project: 'down-jacket-26w', session_name: 'ops', role: '线上详情页与上架' }).participant.id;
  const pVideo = service.chat.join(actVideo, { project: 'down-jacket-26w', session_name: 'video', role: '短视频宣传脚本' }).participant.id;

  const th = service.chat.startThread(actBrain, `p${pBrain}`, {
    to: '@设计助手',
    title: '冬季轻量羽绒服设计定稿与上架推广接力',
    body: '老板确认本季主推 20–32 岁年轻人轻量防风羽绒服，目标售价 499–539 元。请 @设计助手 先提交 3 款版型配色方案及 NAS 图稿编号。',
    reply_expected: true,
  });

  service.chat.reply(actDesign, `p${pDesign}`, {
    thread_id: `t${th.thread.row.id}`,
    body: '已整理 3 款主推版型（90% 白鸭绒 / 轻盈不压肩）：\n1. 冰川雾灰立领防风款\n2. 曜石黑极简面包服\n3. 燕麦色可拆连帽款\nNAS 图稿引用：`/design/2026W/down-jacket-v2.pdf`，请林知夏确认。',
    reply_expected: false,
  });

  service.chat.userPostMessage(lin, th.thread.row.id, {
    body: '图稿 v2 确认定稿，冰川雾灰与曜石黑作为主推 SKU！请 @运营助手 启动 499–539 元详情页与上架素材整理，@视频助手 同步出 3 条 15 秒抗风实测脚本。',
    to: '@运营助手,@视频助手',
    replyExpected: true,
  });

  service.chat.reply(actOps, `p${pOps}`, {
    thread_id: `t${th.thread.row.id}`,
    body: '已接力！抖店/天猫详情页首屏卖点定为「轻盈不压肩 + 立领防风 + 90 白鸭绒」，正在与 @视频助手 对齐 499 元早鸟首发价钩子。',
    to: '@视频助手',
    reply_expected: true,
  });

  service.chat.reply(actVideo, `p${pVideo}`, {
    thread_id: `t${th.thread.row.id}`,
    body: '收到 @运营助手！已输出 3 条 15 秒脚本（风洞防风实测、称重对比、通勤叠穿），首帧直接打「499 轻盈不压肩」。',
    reply_expected: false,
  });

  // 7. 另建一个敏感项目 + 一张待老板审批的变更单，方便直接演示确认中心
  const { project: sensProj } = service.chat.createProject(boss, {
    slug: 'salary-2026',
    name: '2026 核心薪酬与供应商底价',
    projectType: 'cross_department',
    isSensitive: true,
  });
  service.chat.grantProjectAccess(boss, { projectId: sensProj.id, subjectType: 'user', subjectId: sun.id });

  service.changeset.submitChangeSet(
    actBrain,
    {
      title: '新建短视频部账号「赵一鸣」并授权参与羽绒服项目',
      items: [
        { itemId: 'u1', op: 'create_user', params: { username: 'zhao_ym', displayName: '赵一鸣', role: 'employee' } },
        { itemId: 'm1', op: 'assign_membership', params: { userId: { $ref: { fromItem: 'u1', output: 'userId' } }, departmentId: dVideo.id, positionTitle: '剪辑师' } },
        { itemId: 'g1', op: 'grant_project_access', params: { projectId: downJacketProjectId, subjectType: 'user', subjectId: { $ref: { fromItem: 'u1', output: 'userId' } } } },
      ],
    },
    config.publicUrl || 'http://127.0.0.1:8787',
  );

  console.log('\n[seed:demo] 服装公司演示环境初始化完成！');
  console.log('------------------------------------------------------------');
  console.log(`数据库路径：${dbPath}`);
  console.log(`演示账号统一密码：${demoPass}（内置 admin 密码：${config.adminPassword}）`);
  console.log('可登录体验的 6 个视角账号：');
  console.log('  - 老板：       boss_shen   （沈明远 · 全公司权限 + 确认中心待审批单）');
  console.log('  - 系统管理员： sys_xu      （许嘉禾 · 管理后台与内容分权演示）');
  console.log('  - 设计部员工： lin_design  （林知夏 · 羽绒服协作与实名确认）');
  console.log('  - 运营部员工： chen_ops    （陈远洲 · 跨部门接力）');
  console.log('  - 短视频员工： zhou_video  （周漫   · 跨部门接力）');
  console.log('  - 财务部员工： sun_fin     （孙会计 · 越权隔离对比，不可见羽绒服空间）');
  console.log('------------------------------------------------------------\n');
  db.close();
}

main().catch((e) => {
  console.error('[seed:demo] 失败：', e);
  process.exit(1);
});
