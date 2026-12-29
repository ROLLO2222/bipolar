/**
 * NAS 文件权限网关核心安全、权限矩阵、文件操作、MCP 四工具与变更单闭环全量测试（Plan v2）。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { loadConfig } from '../src/server/config.js';
import { parseDfPkOutput } from '../src/server/core/nas.js';
import {
  CookieClient,
  activateTestUser,
  createTestEnv,
  mcpCall,
  startHttpTestServer,
  type HttpTestServer,
} from './helpers.js';

describe('NAS 文件权限网关（安全隔离、四维权限、流式上传与 MCP 闭环）', () => {
  let tmpRoot = '';
  let nasRoot = '';
  let outsideDir = '';
  let srv: HttpTestServer | null = null;

  beforeEach(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'bipolar-nas-test-'));
    nasRoot = path.join(tmpRoot, 'synology');
    outsideDir = path.join(tmpRoot, 'outside-secret');
    fs.mkdirSync(nasRoot, { recursive: true });
    fs.mkdirSync(outsideDir, { recursive: true });
    fs.writeFileSync(path.join(outsideDir, 'secret.txt'), 'TOP_SECRET_OUTSIDE', 'utf8');
  });

  afterEach(async () => {
    if (srv) {
      await srv.close();
      srv = null;
    }
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  it('Fail-Closed 默认关闭：未配置 NAS_ALLOWED_ROOTS 时 MCP 不注册 nas_* 工具且不破坏原有工具数', async () => {
    srv = await startHttpTestServer({ nasAllowedRoots: [] });
    const { service, adminUser } = srv.env;
    const bossBrain = service.agents.createAgent(adminUser, {
      name: '总大脑',
      dutySummary: '统筹',
      isBrain: true,
      allowDelegate: true,
    });
    const issued = service.agents.issueToken(adminUser, bossBrain.id, { label: 'test-brain' });

    const toolsRes = await mcpCall(srv.baseUrl, issued.token, 'tools/list', {});
    const names = ((toolsRes.result as { tools?: { name: string }[] })?.tools ?? []).map((t) => t.name);
    expect(names.length).toBe(12);
    expect(names.some((n) => n.startsWith('nas_'))).toBe(false);

    // 尝试登记挂载卷被拒绝
    await expect(
      service.nas.createMount(adminUser, { name: '测试卷', rootPath: nasRoot, protocol: 'local' }),
    ).rejects.toThrow(/NAS_ALLOWED_ROOTS/);
  });

  it('挂载白名单双向排斥、严禁空间父子重叠、SMB 哨兵防脱挂与路径穿越/软链拦截', async () => {
    const env = createTestEnv({ nasAllowedRoots: [nasRoot, '/'] });
    try {
      const { service, adminUser } = env;

      // 1. 即使把 / 误配进白名单，双向排斥依然拦截 / 与系统目录/项目目录/DATA_DIR
      await expect(
        service.nas.createMount(adminUser, { name: '非法根', rootPath: '/', protocol: 'local' }),
      ).rejects.toThrow(/系统目录|重叠/);
      await expect(
        service.nas.createMount(adminUser, { name: '越出白名单', rootPath: outsideDir, protocol: 'local' }),
      ).rejects.toThrow(/白名单/);

      // 2. 合法 SMB 挂载自动写入哨兵文件
      const mount = await service.nas.createMount(adminUser, {
        name: '群晖主卷',
        rootPath: nasRoot,
        protocol: 'smb',
        nasHost: '192.168.110.49',
        shareName: 'company_nas',
      });
      expect(mount.online).toBe(true);
      expect(fs.existsSync(path.join(nasRoot, '.bipolar-nas-mount.json'))).toBe(true);

      // 3. 动态新建部门目录空间 + 严禁父子重叠（P0-1）
      const designDept = service.org.createDepartment(adminUser, { name: '设计部' });
      const spDesign = await service.nas.createSpace(adminUser, {
        mountId: mount.id,
        slug: 'design',
        name: '设计部资料',
        relativePath: 'design',
        spaceType: 'department',
        departmentId: designDept.id,
        defaultAccess: 'rw',
      });
      expect(fs.existsSync(path.join(nasRoot, 'design'))).toBe(true);

      // 禁止建父目录 '' 或子目录 'design/vip'
      await expect(
        service.nas.createSpace(adminUser, {
          mountId: mount.id,
          slug: 'root-all',
          name: '整卷',
          relativePath: '',
          spaceType: 'company',
        }),
      ).rejects.toThrow(/重叠/);
      await expect(
        service.nas.createSpace(adminUser, {
          mountId: mount.id,
          slug: 'design-sub',
          name: '设计子目录',
          relativePath: 'design/vip',
          spaceType: 'shared',
        }),
      ).rejects.toThrow(/重叠/);

      // 4. 软链、元数据目录、路径穿越与跨平台非法名拦截
      fs.symlinkSync(path.join(outsideDir, 'secret.txt'), path.join(nasRoot, 'design', 'escape-link.txt'));
      fs.mkdirSync(path.join(nasRoot, 'design', '@eaDir'), { recursive: true });
      fs.writeFileSync(path.join(nasRoot, 'design', 'spec.md'), '# 羽绒服版型说明\n充绒量 180g', 'utf8');

      // listFiles 自动跳过软链和 @eaDir，绝不崩溃
      const listed = await service.nas.listFiles({ kind: 'user', user: adminUser }, spDesign.id, '');
      expect(listed.entries.map((e) => e.name)).toEqual(['spec.md']);

      // 读取软链与 .. 穿越均被拒绝
      await expect(
        service.nas.readTextFile({ kind: 'user', user: adminUser }, spDesign.id, 'escape-link.txt'),
      ).rejects.toThrow(/符号链接/);
      await expect(
        service.nas.readTextFile({ kind: 'user', user: adminUser }, spDesign.id, '../outside-secret/secret.txt'),
      ).rejects.toThrow(/\.\./);
      await expect(
        service.nas.createDirectory(adminUser, spDesign.id, '', 'CON'),
      ).rejects.toThrow(/保留设备名/);
      await expect(
        service.nas.createDirectory(adminUser, spDesign.id, '', '@eaDir'),
      ).rejects.toThrow(/系统元数据/);

      // 5. 模拟 SMB 脱挂（哨兵文件丢失）-> 立刻判为 offline 并阻断数据面操作
      fs.unlinkSync(path.join(nasRoot, '.bipolar-nas-mount.json'));
      const mountsAfter = await service.nas.listMounts(adminUser);
      expect(mountsAfter[0].online).toBe(false);
      await expect(
        service.nas.listFiles({ kind: 'user', user: adminUser }, spDesign.id, ''),
      ).rejects.toThrow(/离线/);
    } finally {
      env.close();
    }
  });

  it('四维权限矩阵：sysadmin 分权与密码保护、兼岗 Agent 严格求交、敏感双授权、部门停用、过期重授与 G9 急停', async () => {
    const env = createTestEnv({ nasAllowedRoots: [nasRoot] });
    try {
      const { service, adminUser, clock } = env;
      const mount = await service.nas.createMount(adminUser, {
        name: '主卷',
        rootPath: nasRoot,
        protocol: 'local',
      });

      const designDept = service.org.createDepartment(adminUser, { name: '设计部' });
      const devDept = service.org.createDepartment(adminUser, { name: '开发部' });

      const spDesign = await service.nas.createSpace(adminUser, {
        mountId: mount.id,
        slug: 'design',
        name: '设计部目录',
        relativePath: 'design',
        spaceType: 'department',
        departmentId: designDept.id,
        defaultAccess: 'rw',
      });
      const spDev = await service.nas.createSpace(adminUser, {
        mountId: mount.id,
        slug: 'dev',
        name: '开发部目录',
        relativePath: 'dev',
        spaceType: 'department',
        departmentId: devDept.id,
        defaultAccess: 'rw',
      });
      const spCompany = await service.nas.createSpace(adminUser, {
        mountId: mount.id,
        slug: 'company',
        name: '全公司制度',
        relativePath: 'company',
        spaceType: 'company',
        defaultAccess: 'ro',
      });
      const spSecret = await service.nas.createSpace(adminUser, {
        mountId: mount.id,
        slug: 'cost-secret',
        name: '核心成本底价',
        relativePath: 'cost-secret',
        spaceType: 'shared',
        defaultAccess: 'ro',
        isSensitive: true,
      });

      // 创建管理员、兼岗员工（同时任职设计部与开发部）、单岗开发员
      const sysadminCreated = await service.org.createUser(adminUser, {
        username: 'sys_it',
        displayName: 'IT管理员',
        role: 'sysadmin',
      });
      const sysadmin = activateTestUser(env, sysadminCreated.user.id);

      const dualCreated = await service.org.createUser(adminUser, {
        username: 'dual_user',
        displayName: '兼岗设计师',
        role: 'employee',
      });
      const dualUser = activateTestUser(env, dualCreated.user.id);
      const memDesign = service.org.assignMembership(adminUser, {
        userId: dualUser.id,
        departmentId: designDept.id,
        positionTitle: '主设计',
      });
      const memDev = service.org.assignMembership(adminUser, {
        userId: dualUser.id,
        departmentId: devDept.id,
        positionTitle: '兼职前端',
      });

      const devCreated = await service.org.createUser(adminUser, {
        username: 'dev_only',
        displayName: '开发员小王',
        role: 'employee',
      });
      const devUser = activateTestUser(env, devCreated.user.id);
      const memDevOnly = service.org.assignMembership(adminUser, {
        userId: devUser.id,
        departmentId: devDept.id,
        positionTitle: '后端工程师',
      });

      // 绑定岗位 Agent
      const designAgent = service.agents.createAgent(dualUser, {
        membershipId: memDesign.id,
        name: '设计助手',
        dutySummary: '服装设计',
      });
      const designTok = service.agents.issueToken(dualUser, designAgent.id, { label: 'design-cli' });
      const designActor = service.agents.authenticateBearerToken(designTok.token).actor!;

      const devAgent = service.agents.createAgent(devUser, {
        membershipId: memDevOnly.id,
        name: '开发助手',
        dutySummary: '后端开发',
      });
      const devTok = service.agents.issueToken(devUser, devAgent.id, { label: 'dev-cli' });
      const devActor = service.agents.authenticateBearerToken(devTok.token).actor!;

      const bossBrain = service.agents.createAgent(adminUser, {
        name: '总大脑',
        dutySummary: '统筹全局',
        isBrain: true,
        allowDelegate: true,
      });
      const brainTok = service.agents.issueToken(adminUser, bossBrain.id, { label: 'brain-cli' });
      const brainActor = service.agents.authenticateBearerToken(brainTok.token).actor!;

      // 1. P0-2：sysadmin 不可自动读取全公司/部门/敏感空间，也不可自授，也不可建/改敏感空间，也不可在 browseMountDirectories 看到敏感目录
      expect(service.nas.evaluateUserNasAccess(sysadmin, service.nas.getSpace(spCompany.id)!).allowed).toBe(false);
      expect(service.nas.evaluateUserNasAccess(sysadmin, service.nas.getSpace(spDesign.id)!).allowed).toBe(false);
      expect(service.nas.evaluateUserNasAccess(sysadmin, service.nas.getSpace(spSecret.id)!).allowed).toBe(false);
      expect(() =>
        service.nas.grantAccess(sysadmin, {
          spaceId: spDesign.id,
          subjectType: 'user',
          subjectId: sysadmin.id,
          accessLevel: 'rw',
        }),
      ).toThrow(/系统管理员不可给自己/);
      await expect(
        service.nas.createSpace(sysadmin, {
          mountId: mount.id,
          slug: 'sys-secret',
          name: '非法敏感',
          relativePath: 'sys-secret',
          spaceType: 'shared',
          isSensitive: true,
        }),
      ).rejects.toThrow(/老板/);
      const browsedBySysadmin = await service.nas.browseMountDirectories(sysadmin, mount.id, '');
      expect(browsedBySysadmin.dirs.map((d) => d.name)).not.toContain('cost-secret');
      await expect(service.nas.browseMountDirectories(sysadmin, mount.id, 'cost-secret')).rejects.toThrow(/无权浏览/);

      // 2. P0-3：兼岗员工本人可进设计部和开发部，但其绑定在设计部的 Agent 绝不能访问开发部空间！
      expect(service.nas.evaluateUserNasAccess(dualUser, service.nas.getSpace(spDev.id)!).allowed).toBe(true);
      expect(service.nas.evaluateAgentNasAccess(designActor, service.nas.getSpace(spDesign.id)!).allowed).toBe(true);
      expect(service.nas.evaluateAgentNasAccess(designActor, service.nas.getSpace(spDev.id)!).allowed).toBe(false);
      expect(memDev.id).toBeGreaterThan(0);

      // 3. 敏感空间双授权 + sysadmin 重置敏感成员密码保护（P0-2）
      service.nas.grantAccess(adminUser, {
        spaceId: spSecret.id,
        subjectType: 'user',
        subjectId: devUser.id,
        accessLevel: 'ro',
      });
      // devUser 本人可读敏感空间，但 sysadmin 被禁止重置 devUser 密码！
      expect(service.nas.evaluateUserNasAccess(devUser, service.nas.getSpace(spSecret.id)!).allowed).toBe(true);
      expect(service.policy.canResetPassword(sysadmin, devUser).allowed).toBe(false);
      // 但 devAgent 尚未获得老板的 agent 级授权，不能访问敏感空间
      expect(service.nas.evaluateAgentNasAccess(devActor, service.nas.getSpace(spSecret.id)!).allowed).toBe(false);
      // 老板补充授权 devAgent 后，双授权生效
      service.nas.grantAccess(adminUser, {
        spaceId: spSecret.id,
        subjectType: 'agent',
        subjectId: devAgent.id,
        accessLevel: 'ro',
      });
      expect(service.nas.evaluateAgentNasAccess(devActor, service.nas.getSpace(spSecret.id)!).allowed).toBe(true);
      // 总大脑在非敏感空间默认 ro，在敏感空间未授权时不可访问
      expect(service.nas.evaluateAgentNasAccess(brainActor, service.nas.getSpace(spDesign.id)!).level).toBe('ro');
      expect(
        service.nas.evaluateAgentNasAccess(brainActor, service.nas.getSpace(spDesign.id)!, { requireWrite: true }).allowed,
      ).toBe(false);
      expect(service.nas.evaluateAgentNasAccess(brainActor, service.nas.getSpace(spSecret.id)!).allowed).toBe(false);

      // 4. 跨部门临时授权、到期失效与重授无 UNIQUE 冲突（P1-2）
      const expTs = clock.now() + 3600_000;
      service.nas.grantAccess(adminUser, {
        spaceId: spDesign.id,
        subjectType: 'department',
        subjectId: devDept.id,
        accessLevel: 'ro',
        expiresAt: expTs,
        reason: '联调临时查看设计稿',
      });
      expect(service.nas.evaluateAgentNasAccess(devActor, service.nas.getSpace(spDesign.id)!).level).toBe('ro');
      clock.advance(3600_001);
      expect(service.nas.evaluateAgentNasAccess(devActor, service.nas.getSpace(spDesign.id)!).allowed).toBe(false);
      // 过期后重新授权同一主体不触发 UNIQUE 冲突
      const reGrant = service.nas.grantAccess(adminUser, {
        spaceId: spDesign.id,
        subjectType: 'department',
        subjectId: devDept.id,
        accessLevel: 'ro',
        expiresAt: clock.now() + 7200_000,
      });
      expect(reGrant.id).toBeGreaterThan(0);

      // 5. 拒绝名单拦截老板/总大脑加入，且对普通员工生效优先级最高
      expect(() =>
        service.nas.createDeny(adminUser, { spaceId: spDesign.id, subjectType: 'user', subjectId: adminUser.id }),
      ).toThrow(/禁止将老板/);
      expect(() =>
        service.nas.createDeny(adminUser, { spaceId: spDesign.id, subjectType: 'agent', subjectId: bossBrain.id }),
      ).toThrow(/禁止将总大脑/);
      service.nas.createDeny(adminUser, { spaceId: spDesign.id, subjectType: 'user', subjectId: devUser.id, reason: '风控隔离' });
      expect(service.nas.evaluateUserNasAccess(devUser, service.nas.getSpace(spDesign.id)!).allowed).toBe(false);
      expect(service.nas.evaluateAgentNasAccess(devActor, service.nas.getSpace(spDesign.id)!).allowed).toBe(false);

      // 6. G9 全局暂停阻断 Agent 写入，解除后恢复 + 禁止覆写二进制文件（P1-4）
      service.chat.setGlobalPause(adminUser, true, '演练暂停');
      await expect(
        service.nas.writeTextFile({ kind: 'mcp', actor: designActor }, 'design', 'plan.md', 'hello'),
      ).rejects.toThrow(/全局暂停/);
      service.chat.setGlobalPause(adminUser, false);
      await service.nas.writeTextFile({ kind: 'mcp', actor: designActor }, 'design', 'plan.md', 'hello');
      fs.writeFileSync(path.join(nasRoot, 'design', 'photo.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]));
      await expect(
        service.nas.writeTextFile({ kind: 'mcp', actor: designActor }, 'design', 'photo.png', 'hack'),
      ).rejects.toThrow(/二进制/);

      // 7. 部门分支停用：该部门 Agent 立即全入口封禁，人类保留 ro 查看（B4）
      service.org.disableDepartment(adminUser, designDept.id);
      expect(service.nas.evaluateAgentNasAccess(designActor, service.nas.getSpace(spDesign.id)!).allowed).toBe(false);
      expect(service.nas.evaluateUserNasAccess(dualUser, service.nas.getSpace(spDesign.id)!).level).toBe('ro');

      // 8. P0-4 审计隔离：敏感空间操作日志对无权 sysadmin 不可见，且 nas.file.* 也不暴露给 sysadmin
      await service.nas.writeTextFile({ kind: 'user', user: adminUser }, spSecret.id, 'price.txt', '199元');
      const bossAudit = service.audit.list(adminUser.id, service.policy, { limit: 100 });
      expect(bossAudit.items.some((i) => i.action === 'nas.file.write' && i.detail.includes('核心成本底价'))).toBe(true);
      const sysAudit = service.audit.list(sysadmin.id, service.policy, { limit: 100 });
      expect(sysAudit.items.some((i) => i.action.startsWith('nas.file.'))).toBe(false);
      expect(sysAudit.items.some((i) => i.detail.includes('核心成本底价'))).toBe(false);
    } finally {
      env.close();
    }
  });

  it('HTTP 接口与 MCP 闭环：流式上传 413 限额、SVG XSS 仅文本预览、PNG 光栅内联 CSP、跨部门变更单审批与防枚举', async () => {
    srv = await startHttpTestServer({ nasAllowedRoots: [nasRoot], nasMaxUploadBytes: 1024 });
    const { service, adminUser } = srv.env;

    const designDept = service.org.createDepartment(adminUser, { name: '设计部' });
    const devDept = service.org.createDepartment(adminUser, { name: '开发部' });

    const devCreated = await service.org.createUser(adminUser, {
      username: 'zhang_dev',
      displayName: '张开发',
      role: 'employee',
    });
    const devUser = activateTestUser(srv.env, devCreated.user.id, 'DevPass#2026');
    const devMem = service.org.assignMembership(adminUser, {
      userId: devUser.id,
      departmentId: devDept.id,
      positionTitle: '开发负责人',
      isDeptHead: true,
    });
    const devAgent = service.agents.createAgent(devUser, {
      membershipId: devMem.id,
      name: '开发助手',
      dutySummary: '负责系统研发',
    });
    service.agents.updateAgent(devUser, devAgent.id, { allowDelegate: true });
    const devToken = service.agents.issueToken(devUser, devAgent.id, { label: 'dev-mcp' });

    const bossClient = new CookieClient(srv.baseUrl);
    await bossClient.login('admin', 'AdminPass#2026');

    // 老板通过 HTTP API 登记挂载卷 + 创建设计部空间和敏感空间
    const mRes = await bossClient.req<{ mount: { id: number } }>('POST', '/api/nas/mounts', {
      name: '群晖测试卷',
      rootPath: nasRoot,
      protocol: 'local',
    });
    expect(mRes.status).toBe(201);
    const mountId = mRes.data.mount.id;

    const sDesignRes = await bossClient.req<{ space: { id: number; slug: string } }>('POST', '/api/nas/spaces', {
      mountId,
      slug: 'design',
      name: '设计部图库',
      relativePath: 'design',
      spaceType: 'department',
      departmentId: designDept.id,
      defaultAccess: 'rw',
    });
    expect(sDesignRes.status).toBe(201);
    const designSpaceId = sDesignRes.data.space.id;

    const sSecretRes = await bossClient.req<{ space: { id: number } }>('POST', '/api/nas/spaces', {
      mountId,
      slug: 'vip-pricing',
      name: '财务底价',
      relativePath: 'vip-pricing',
      spaceType: 'shared',
      defaultAccess: 'ro',
      isSensitive: true,
    });
    expect(sSecretRes.status).toBe(201);

    // 1. 流式上传：合法文本/PNG/SVG 成功，超 1024B 返回 413 且无残留 .part 文件
    const uploadRaw = async (name: string, body: Buffer | string) =>
      fetch(`${srv!.baseUrl}/api/nas/spaces/${designSpaceId}/upload?dir=&name=${encodeURIComponent(name)}`, {
        method: 'POST',
        headers: {
          Cookie: bossClient.cookie,
          Origin: srv!.baseUrl,
          'Content-Type': 'application/octet-stream',
        },
        body: typeof body === 'string' ? body : new Uint8Array(body),
      });

    const upSvg = await uploadRaw('icon.svg', '<svg><script>alert(1)</script></svg>');
    expect(upSvg.status).toBe(201);
    const upPng = await uploadRaw(
      'sample.png',
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]),
    );
    expect(upPng.status).toBe(201);
    const upTooBig = await uploadRaw('huge.bin', Buffer.alloc(2048, 0x41));
    expect(upTooBig.status).toBe(413);
    const leftoverParts = fs.readdirSync(path.join(nasRoot, 'design')).filter((n) => n.startsWith('.oa-upload-'));
    expect(leftoverParts.length).toBe(0);

    // 2. P0-6 预览安全：SVG 必须走 JSON 文本预览而非 image/svg+xml；PNG 才走 inline + 严格 CSP
    const prevSvg = await fetch(`${srv.baseUrl}/api/nas/spaces/${designSpaceId}/preview?path=icon.svg`, {
      headers: { Cookie: bossClient.cookie },
    });
    expect(prevSvg.status).toBe(200);
    expect(prevSvg.headers.get('content-type')).toContain('application/json');
    const svgJson = (await prevSvg.json()) as { mode: string; preview: { content: string } };
    expect(svgJson.mode).toBe('text');
    expect(svgJson.preview.content).toContain('<svg>');

    const prevPng = await fetch(`${srv.baseUrl}/api/nas/spaces/${designSpaceId}/preview?path=sample.png`, {
      headers: { Cookie: bossClient.cookie },
    });
    expect(prevPng.status).toBe(200);
    expect(prevPng.headers.get('content-type')).toBe('image/png');
    expect(prevPng.headers.get('content-security-policy')).toContain("default-src 'none'");
    expect(prevPng.headers.get('x-content-type-options')).toBe('nosniff');

    // 3. 启用 NAS 后，开发助手 MCP 暴露 4 个 nas_* 工具（9 基础 + 3 代办 + 4 NAS = 16）
    const devToolsRes = await mcpCall(srv.baseUrl, devToken.token, 'tools/list', {});
    const devToolNames = ((devToolsRes.result as { tools?: { name: string }[] })?.tools ?? []).map((t) => t.name);
    expect(devToolNames).toContain('nas_list_spaces');
    expect(devToolNames).toContain('nas_list_files');
    expect(devToolNames).toContain('nas_read_file');
    expect(devToolNames).toContain('nas_write_file');

    // 未获跨部门授权前，开发助手无法读取设计部空间
    const deniedRead = await mcpCall(srv.baseUrl, devToken.token, 'tools/call', {
      name: 'nas_list_files',
      arguments: { space: 'design' },
    });
    expect(deniedRead.isError).toBe(true);

    // 4. P0-4 防枚举：开发助手申请不存在空间与申请敏感空间均返回同形 notFound 错误
    const enumNonExist = await mcpCall(srv.baseUrl, devToken.token, 'tools/call', {
      name: 'submit_change_set',
      arguments: {
        title: '试探不存在空间',
        items: [
          {
            itemId: 'g1',
            op: 'grant_nas_access',
            params: { space: 'not-exist-xyz', subjectType: 'department', subjectId: devDept.id, accessLevel: 'ro' },
          },
        ],
      },
    });
    const enumSecret = await mcpCall(srv.baseUrl, devToken.token, 'tools/call', {
      name: 'submit_change_set',
      arguments: {
        title: '试探敏感空间',
        items: [
          {
            itemId: 'g1',
            op: 'grant_nas_access',
            params: { space: 'vip-pricing', subjectType: 'department', subjectId: devDept.id, accessLevel: 'ro' },
          },
        ],
      },
    });
    expect(enumNonExist.isError).toBe(true);
    expect(enumSecret.isError).toBe(true);
    expect(enumNonExist.text).toBe(enumSecret.text);

    // 5. 开发助手通过变更单提交跨部门临时只读申请 -> 老板批准 -> 开发助手立即读取设计部文件成功
    const reqGrant = await mcpCall(srv.baseUrl, devToken.token, 'tools/call', {
      name: 'submit_change_set',
      arguments: {
        title: '申请开发部临时读取设计部图库',
        items: [
          {
            itemId: 'nas1',
            op: 'grant_nas_access',
            params: {
              space: 'design',
              subjectType: 'department',
              subjectId: devDept.id,
              accessLevel: 'ro',
              durationHours: 24,
              reason: '对接羽绒服详情页切图',
            },
          },
        ],
      },
    });
    expect(reqGrant.isError).toBeFalsy();
    const csList = await bossClient.req<{ changeSets: { id: number; status: string }[] }>('GET', '/api/change-sets?status=pending');
    expect(csList.data.changeSets.length).toBe(1);
    const approveRes = await bossClient.req('POST', `/api/change-sets/${csList.data.changeSets[0].id}/approve`, {});
    expect(approveRes.status).toBe(200);

    // 批准后开发助手可立即列出并读取设计部文本文件，但尝试写入仍被 ro 拦截
    const okList = await mcpCall(srv.baseUrl, devToken.token, 'tools/call', {
      name: 'nas_list_files',
      arguments: { space: 'design' },
    });
    expect(okList.isError).toBeFalsy();
    expect(okList.text).toContain('icon.svg');

    const deniedWrite = await mcpCall(srv.baseUrl, devToken.token, 'tools/call', {
      name: 'nas_write_file',
      arguments: { space: 'design', path: 'note.md', content: 'try write' },
    });
    expect(deniedWrite.isError).toBe(true);

    // 6. P2-1 & P1-3：/api/me/permissions 返回生效 NAS 权限，且 /api/nas/status 不向普通员工暴露宿主机绝对路径
    const devClient = new CookieClient(srv.baseUrl);
    await devClient.login('zhang_dev', 'DevPass#2026');
    const mePerm = await devClient.req<{ nasPermissions: { slug: string; accessLevel: string }[] }>('GET', '/api/me/permissions');
    expect(mePerm.status).toBe(200);
    expect(mePerm.data.nasPermissions.some((p) => p.slug === 'design' && p.accessLevel === 'ro')).toBe(true);

    const empStatus = await devClient.req<{ enabled: boolean; allowedRoots: string[] }>('GET', '/api/nas/status');
    expect(empStatus.status).toBe(200);
    expect(empStatus.data.enabled).toBe(true);
    expect(empStatus.data.allowedRoots).toEqual([]);
    const bossStatus = await bossClient.req<{ allowedRoots: string[] }>('GET', '/api/nas/status');
    expect(bossStatus.data.allowedRoots.length).toBe(1);

    // 7. P1-2：误用 application/json 请求上传端点被明确拒绝 400 而非静默写 0 字节
    const jsonUpload = await bossClient.req('POST', `/api/nas/spaces/${designSpaceId}/upload?dir=&name=bad.txt`, { a: 1 });
    expect(jsonUpload.status).toBe(400);
  });

  it('R1 安全复审回归：大小写变体绕过拦截、跨挂载卷子目录重叠拦截、归档敏感空间保护、升敏感清旧授权与环境变量解析', async () => {
    // P1-1：校验 NAS_MAX_UPLOAD_MB / KB 环境变量正常生效
    const cfg = loadConfig({
      ADMIN_PASSWORD: 'AdminPass#2026',
      NAS_ALLOWED_ROOTS: nasRoot,
      NAS_MAX_UPLOAD_MB: '250',
      NAS_MAX_AGENT_READ_KB: '512',
      NAS_MAX_AGENT_WRITE_KB: '2048',
    });
    expect(cfg.nasMaxUploadBytes).toBe(250 * 1024 * 1024);
    expect(cfg.nasMaxAgentReadBytes).toBe(512 * 1024);
    expect(cfg.nasMaxAgentWriteBytes).toBe(2048 * 1024);

    const env = createTestEnv({ nasAllowedRoots: [nasRoot] });
    try {
      const { service, adminUser, clock } = env;
      const mount = await service.nas.createMount(adminUser, {
        name: '主卷',
        rootPath: nasRoot,
        protocol: 'local',
      });
      const sysCreated = await service.org.createUser(adminUser, {
        username: 'sys_r1',
        displayName: '管理员R1',
        role: 'sysadmin',
      });
      const sysadmin = activateTestUser(env, sysCreated.user.id);
      const deptA = service.org.createDepartment(adminUser, { name: '研发部' });
      const spSecret = await service.nas.createSpace(adminUser, {
        mountId: mount.id,
        slug: 'cost-secret',
        name: '底价机密',
        relativePath: 'cost-secret',
        spaceType: 'shared',
        isSensitive: true,
      });

      // P0-1：大小写变体路径既不能通过 browseMountDirectories 浏览，也不能创建重叠空间
      await expect(service.nas.browseMountDirectories(sysadmin, mount.id, 'COST-SECRET')).rejects.toThrow(/无权浏览/);
      await expect(
        service.nas.createSpace(sysadmin, {
          mountId: mount.id,
          slug: 'cost-bypass',
          name: '绕过尝试',
          relativePath: 'Cost-Secret',
          spaceType: 'company',
        }),
      ).rejects.toThrow(/重叠/);

      // P0-2：禁止跨挂载卷登记子目录挂载卷击穿敏感目录
      await expect(
        service.nas.createMount(sysadmin, {
          name: '子卷绕过',
          rootPath: path.join(nasRoot, 'cost-secret'),
          protocol: 'local',
        }),
      ).rejects.toThrow(/重叠/);

      // P0-2：敏感空间归档后，sysadmin 依然既不能浏览也不能新建重叠父空间
      await service.nas.updateSpace(adminUser, spSecret.id, { status: 'archived' });
      const browsed = await service.nas.browseMountDirectories(sysadmin, mount.id, '');
      expect(browsed.dirs.map((d) => d.name.toLowerCase())).not.toContain('cost-secret');
      await expect(service.nas.browseMountDirectories(sysadmin, mount.id, 'cost-secret')).rejects.toThrow(/无权浏览/);
      await expect(
        service.nas.createSpace(sysadmin, {
          mountId: mount.id,
          slug: 'cover-all',
          name: '整卷覆盖',
          relativePath: '',
          spaceType: 'company',
        }),
      ).rejects.toThrow(/重叠/);

      // P1-3：updateSpace 非法枚举抛 400（而非 500 CHECK 崩溃）；普通空间升敏感自动撤销不合规旧授权
      const spNormal = await service.nas.createSpace(adminUser, {
        mountId: mount.id,
        slug: 'normal-docs',
        name: '常规资料',
        relativePath: 'normal-docs',
        spaceType: 'shared',
        defaultAccess: 'ro',
      });
      service.nas.grantAccess(sysadmin, {
        spaceId: spNormal.id,
        subjectType: 'department',
        subjectId: deptA.id,
        accessLevel: 'rw',
      });
      await expect(
        service.nas.updateSpace(adminUser, spNormal.id, { spaceType: 'bad_type' as never }),
      ).rejects.toThrow(/无效的 NAS 空间类型/);

      await service.nas.updateSpace(adminUser, spNormal.id, { isSensitive: true });
      const grantsAfter = service.nas.listGrants(adminUser, spNormal.id);
      expect(grantsAfter.every((g) => g.revokedAt !== null)).toBe(true);

      // P1-4：兼岗员工的设计部 Agent 获显式 Agent 授权访问开发部空间时，与主人权与过期时间严格求交
      const empCreated = await service.org.createUser(adminUser, {
        username: 'dual_r1',
        displayName: '双岗R1',
        role: 'employee',
      });
      const emp = activateTestUser(env, empCreated.user.id);
      const deptB = service.org.createDepartment(adminUser, { name: '美术部' });
      const mA = service.org.assignMembership(adminUser, { userId: emp.id, departmentId: deptA.id, positionTitle: '研发' });
      const mB = service.org.assignMembership(adminUser, { userId: emp.id, departmentId: deptB.id, positionTitle: '美术' });
      expect(mB.id).toBeGreaterThan(0);

      const spArt = await service.nas.createSpace(adminUser, {
        mountId: mount.id,
        slug: 'art-assets',
        name: '美术资源',
        relativePath: 'art-assets',
        spaceType: 'department',
        departmentId: deptB.id,
        defaultAccess: 'rw',
      });
      const agA = service.agents.createAgent(emp, { membershipId: mA.id, name: '研发助手' });
      const tokA = service.agents.issueToken(emp, agA.id, { label: 'dev-a' });
      const actorA = service.agents.authenticateBearerToken(tokA.token).actor!;
      // 未显式授给 agA 时，严格禁止串门到美术部
      expect(service.nas.evaluateAgentNasAccess(actorA, service.nas.getSpace(spArt.id)!).allowed).toBe(false);
      // 显式授给 agA 只读临时权后，与主人权限求交放行且保留正确过期时间
      const exp = clock.now() + 3600_000;
      service.nas.grantAccess(adminUser, {
        spaceId: spArt.id,
        subjectType: 'agent',
        subjectId: agA.id,
        accessLevel: 'ro',
        expiresAt: exp,
      });
      const dec = service.nas.evaluateAgentNasAccess(actorA, service.nas.getSpace(spArt.id)!);
      expect(dec.allowed).toBe(true);
      expect(dec.level).toBe('ro');
      expect(dec.expiresAt).toBe(exp);
    } finally {
      env.close();
    }
  });

  it('大文件分片断点续传：50GB 配置上限、多分片续传、跨用户防劫持、错序/超限回滚、中途撤权拦截与取消清理', async () => {
    // 1. 校验 50GB 上限配置可正常解析，超 50GB 被拒绝
    const cfg50g = loadConfig({
      ADMIN_PASSWORD: 'AdminPass#2026',
      NAS_ALLOWED_ROOTS: nasRoot,
      NAS_MAX_UPLOAD_MB: '51200',
    });
    expect(cfg50g.nasMaxUploadBytes).toBe(51200 * 1024 * 1024);
    expect(() =>
      loadConfig({
        ADMIN_PASSWORD: 'AdminPass#2026',
        NAS_ALLOWED_ROOTS: nasRoot,
        NAS_MAX_UPLOAD_MB: '51201',
      }),
    ).toThrow(/NAS_MAX_UPLOAD_MB/);

    const maxBytes = 200 * 1024;
    const chunkSize = 64 * 1024;
    srv = await startHttpTestServer({ nasAllowedRoots: [nasRoot], nasMaxUploadBytes: maxBytes });
    const { service, adminUser } = srv.env;

    const designDept = service.org.createDepartment(adminUser, { name: '设计部' });
    const emp1Created = await service.org.createUser(adminUser, {
      username: 'designer_a',
      displayName: '设计师A',
      role: 'employee',
    });
    const emp1 = activateTestUser(srv.env, emp1Created.user.id, 'PassA#2026');
    service.org.assignMembership(adminUser, { userId: emp1.id, departmentId: designDept.id, positionTitle: '设计师' });

    const emp2Created = await service.org.createUser(adminUser, {
      username: 'designer_b',
      displayName: '设计师B',
      role: 'employee',
    });
    const emp2 = activateTestUser(srv.env, emp2Created.user.id, 'PassB#2026');
    service.org.assignMembership(adminUser, { userId: emp2.id, departmentId: designDept.id, positionTitle: '设计师' });

    const mount = await service.nas.createMount(adminUser, { name: '主卷', rootPath: nasRoot, protocol: 'local' });
    const sp = await service.nas.createSpace(adminUser, {
      mountId: mount.id,
      slug: 'design',
      name: '设计资料',
      relativePath: 'design',
      spaceType: 'department',
      departmentId: designDept.id,
      defaultAccess: 'rw',
    });

    const clientA = new CookieClient(srv.baseUrl);
    await clientA.login('designer_a', 'PassA#2026');
    const clientB = new CookieClient(srv.baseUrl);
    await clientB.login('designer_b', 'PassB#2026');

    const putChunk = async (client: CookieClient, uploadId: string, offset: number, buf: Buffer) =>
      fetch(`${srv!.baseUrl}/api/nas/spaces/${sp.id}/uploads/${uploadId}/chunk?offset=${offset}`, {
        method: 'PUT',
        headers: {
          Cookie: client.cookie,
          Origin: srv!.baseUrl,
          'Content-Type': 'application/octet-stream',
        },
        body: new Uint8Array(buf),
      });

    // 2. 超出 maxUploadBytes 的 init 直接返回 413 且不创建 .part
    const tooBigInit = await clientA.req('POST', `/api/nas/spaces/${sp.id}/uploads/init`, {
      dir: '',
      name: 'huge.psd',
      totalSize: maxBytes + 1,
      lastModified: 1700000000000,
      chunkSize,
    });
    expect(tooBigInit.status).toBe(413);
    expect(fs.readdirSync(path.join(nasRoot, 'design')).filter((n) => n.startsWith('.oa-upload-')).length).toBe(0);

    // 3. 构造 150KB 测试文件，按 64KB + 64KB + 22KB 分三片上传并测试断点续传
    const payload = Buffer.alloc(150 * 1024);
    for (let i = 0; i < payload.length; i += 1) payload[i] = i % 251;
    const lm = 1735000000123;

    const init1 = await clientA.req<{ uploadId: string; uploadedBytes: number; resumed: boolean }>(
      'POST',
      `/api/nas/spaces/${sp.id}/uploads/init`,
      { dir: '', name: 'autumn-pack.bin', totalSize: payload.length, lastModified: lm, chunkSize },
    );
    expect(init1.status).toBe(201);
    expect(init1.data.uploadedBytes).toBe(0);
    expect(init1.data.resumed).toBe(false);
    const uploadId = init1.data.uploadId;

    // 写入第 1 片（0..64KB）
    const c1 = await putChunk(clientA, uploadId, 0, payload.subarray(0, chunkSize));
    expect(c1.status).toBe(200);

    // 跨用户会话劫持拦截：同部门的 B 无法读写/完成/取消 A 的上传会话
    const hijackChunk = await putChunk(clientB, uploadId, chunkSize, payload.subarray(chunkSize, chunkSize * 2));
    expect(hijackChunk.status).toBe(404);
    const hijackAbort = await clientB.req('DELETE', `/api/nas/spaces/${sp.id}/uploads/${uploadId}`);
    expect(hijackAbort.status).toBe(404);

    // 错序偏移拦截返回 409
    const badOffset = await putChunk(clientA, uploadId, 0, payload.subarray(0, 1024));
    expect(badOffset.status).toBe(409);

    // 单片超限返回 413 且自动截断回滚到 64KB，不破坏后续续传
    const overChunk = await putChunk(clientA, uploadId, chunkSize, Buffer.alloc(chunkSize + 1024, 0x55));
    expect(overChunk.status).toBe(413);

    // 模拟中断后重新选择同一文件：init 自动命中断点续传并返回 uploadedBytes = 64KB
    const initResume = await clientA.req<{ uploadId: string; uploadedBytes: number; resumed: boolean }>(
      'POST',
      `/api/nas/spaces/${sp.id}/uploads/init`,
      { dir: '', name: 'autumn-pack.bin', totalSize: payload.length, lastModified: lm, chunkSize },
    );
    expect(initResume.status).toBe(201);
    expect(initResume.data.uploadId).toBe(uploadId);
    expect(initResume.data.resumed).toBe(true);
    expect(initResume.data.uploadedBytes).toBe(chunkSize);

    // 继续传第 2 片和第 3 片并完成原子落盘
    const c2 = await putChunk(clientA, uploadId, chunkSize, payload.subarray(chunkSize, chunkSize * 2));
    expect(c2.status).toBe(200);
    const c3 = await putChunk(clientA, uploadId, chunkSize * 2, payload.subarray(chunkSize * 2));
    expect(c3.status).toBe(200);

    const comp = await clientA.req<{ relativePath: string; sizeBytes: number }>(
      'POST',
      `/api/nas/spaces/${sp.id}/uploads/${uploadId}/complete`,
      {},
    );
    expect(comp.status).toBe(201);
    expect(comp.data.relativePath).toBe('autumn-pack.bin');
    expect(comp.data.sizeBytes).toBe(payload.length);

    const saved = fs.readFileSync(path.join(nasRoot, 'design', 'autumn-pack.bin'));
    expect(saved.equals(payload)).toBe(true);
    expect(fs.readdirSync(path.join(nasRoot, 'design')).filter((n) => n.startsWith('.oa-upload-')).length).toBe(0);

    // 4. 0 字节文件分片闭环
    const zeroInit = await clientA.req<{ uploadId: string }>('POST', `/api/nas/spaces/${sp.id}/uploads/init`, {
      dir: '',
      name: 'empty.txt',
      totalSize: 0,
      chunkSize,
    });
    expect(zeroInit.status).toBe(201);
    const zeroComp = await clientA.req<{ sizeBytes: number }>(
      'POST',
      `/api/nas/spaces/${sp.id}/uploads/${zeroInit.data.uploadId}/complete`,
      {},
    );
    expect(zeroComp.status).toBe(201);
    expect(zeroComp.data.sizeBytes).toBe(0);

    // 5. 主动取消与中途撤权拦截
    const cancelInit = await clientA.req<{ uploadId: string }>('POST', `/api/nas/spaces/${sp.id}/uploads/init`, {
      dir: '',
      name: 'to-cancel.bin',
      totalSize: chunkSize * 2,
      chunkSize,
    });
    expect(cancelInit.status).toBe(201);
    const cc1 = await putChunk(clientA, cancelInit.data.uploadId, 0, payload.subarray(0, chunkSize));
    expect(cc1.status).toBe(200);

    // 中途把 A 加入拒绝名单 -> 再传第 2 片立刻被 403 拦截
    const deny = service.nas.createDeny(adminUser, { spaceId: sp.id, subjectType: 'user', subjectId: emp1.id, reason: '测试撤权' });
    const deniedC2 = await putChunk(clientA, cancelInit.data.uploadId, chunkSize, payload.subarray(chunkSize, chunkSize * 2));
    expect(deniedC2.status).toBe(403);

    // 解除拒绝后主动取消，验证 .part 立即被清理
    service.nas.liftDeny(adminUser, deny.id);
    const abortRes = await clientA.req('DELETE', `/api/nas/spaces/${sp.id}/uploads/${cancelInit.data.uploadId}`);
    expect(abortRes.status).toBe(200);
    expect(fs.readdirSync(path.join(nasRoot, 'design')).filter((n) => n.startsWith('.oa-upload-')).length).toBe(0);

    // 6. 验证 NAS MCP 不存在空间与敏感空间的提示语已指向 nas_list_spaces 且保持同形防枚举
    const memA = service.policy.listActiveMemberships(emp1.id)[0];
    const agA = service.agents.createAgent(emp1, { membershipId: memA.id, name: '设计小助' });
    const tokA = service.agents.issueToken(emp1, agA.id, { label: 'test-mcp' });
    await service.nas.createSpace(adminUser, {
      mountId: mount.id,
      slug: 'top-secret',
      name: '机密目录',
      relativePath: 'top-secret',
      spaceType: 'shared',
      isSensitive: true,
    });
    const mNotExist = await mcpCall(srv.baseUrl, tokA.token, 'tools/call', {
      name: 'nas_list_files',
      arguments: { space: 'no-such-space' },
    });
    const mSecret = await mcpCall(srv.baseUrl, tokA.token, 'tools/call', {
      name: 'nas_list_files',
      arguments: { space: 'top-secret' },
    });
    expect(mNotExist.isError).toBe(true);
    expect(mSecret.isError).toBe(true);
    expect(mNotExist.text).toBe(mSecret.text);
    expect(mNotExist.text).toContain('nas_list_spaces');

    // 7. R1 回归（P1-1）：普通员工请求 8 个 REST 入口时，敏感空间与不存在空间返回完全同形 404（error + advice 一致）
    const spSecretRow = service.nas.getSpaceBySlug('top-secret')!;
    const missingId = 999999;
    const compare404 = async (method: string, suffix: string, body?: unknown, rawBinary = false) => {
      const callOne = async (sid: number) => {
        if (rawBinary) {
          const r = await fetch(`${srv!.baseUrl}/api/nas/spaces/${sid}${suffix}`, {
            method,
            headers: { Cookie: clientA.cookie, Origin: srv!.baseUrl, 'Content-Type': 'application/octet-stream' },
            body: 'abc',
          });
          return { status: r.status, json: await r.json() };
        }
        const r = await clientA.req(method, `/api/nas/spaces/${sid}${suffix}`, body);
        return { status: r.status, json: r.data };
      };
      const [a, b] = await Promise.all([callOne(spSecretRow.id), callOne(missingId)]);
      expect(a.status).toBe(404);
      expect(b.status).toBe(404);
      expect(a.json).toEqual(b.json);
    };
    await compare404('GET', '/preview?path=a.txt');
    await compare404('GET', '/download?path=a.txt');
    await compare404('POST', '/upload?dir=&name=a.txt', undefined, true);
    await compare404('POST', '/mkdir', { dir: '', name: 'sub' });
    await compare404('POST', '/rename', { path: 'a.txt', newName: 'b.txt' });
    await compare404('DELETE', '/entry?path=a.txt');
    await compare404('GET', '/grants');
    await compare404('GET', '/denies');

    // 8. R1 回归（P1-2 & P2-1）：并发 PUT /chunk 前置锁防竞争、同路径新版本清旧 .part、并发 init 严格守住 16 会话配额
    const raceInit = await clientA.req<{ uploadId: string }>('POST', `/api/nas/spaces/${sp.id}/uploads/init`, {
      dir: '',
      name: 'race.bin',
      totalSize: chunkSize * 2,
      lastModified: 1735000001000,
      chunkSize,
    });
    expect(raceInit.status).toBe(201);
    const [r1, r2] = await Promise.all([
      putChunk(clientA, raceInit.data.uploadId, 0, payload.subarray(0, chunkSize)),
      putChunk(clientA, raceInit.data.uploadId, 0, payload.subarray(0, chunkSize)),
    ]);
    expect([r1.status, r2.status].sort()).toEqual([200, 409]);

    // 同路径换新版本（不同 lastModified）自动清理旧会话与旧 .part
    const newVerInit = await clientA.req<{ uploadId: string; resumed: boolean }>(
      'POST',
      `/api/nas/spaces/${sp.id}/uploads/init`,
      { dir: '', name: 'race.bin', totalSize: chunkSize, lastModified: 1735000009999, chunkSize },
    );
    expect(newVerInit.status).toBe(201);
    expect(newVerInit.data.resumed).toBe(false);
    expect(newVerInit.data.uploadId).not.toBe(raceInit.data.uploadId);
    expect(fs.readdirSync(path.join(nasRoot, 'design')).filter((n) => n.startsWith('.oa-upload-')).length).toBe(1);
    await clientA.req('DELETE', `/api/nas/spaces/${sp.id}/uploads/${newVerInit.data.uploadId}`);

    // 并发 20 个不同文件的 init 请求，单用户配额严格锁定 16 个
    const burst = await Promise.all(
      Array.from({ length: 20 }, (_, idx) =>
        clientA.req<{ uploadId?: string }>('POST', `/api/nas/spaces/${sp.id}/uploads/init`, {
          dir: '',
          name: `burst-${idx}.bin`,
          totalSize: chunkSize,
          chunkSize,
        }),
      ),
    );
    const okBurst = burst.filter((r) => r.status === 201);
    const rejBurst = burst.filter((r) => r.status === 409);
    expect(okBurst.length).toBe(16);
    expect(rejBurst.length).toBe(4);
    for (const r of okBurst) {
      await clientA.req('DELETE', `/api/nas/spaces/${sp.id}/uploads/${r.data.uploadId}`);
    }
    expect(fs.readdirSync(path.join(nasRoot, 'design')).filter((n) => n.startsWith('.oa-upload-')).length).toBe(0);
  });

  it('全格式安全在线预览：PDF SAMEORIGIN+CSP、视频 Range 206、扩展图片、DOCX/XLSX 纯 JSON 解析、Zip Bomb 防护与 SVG 防 XSS', async () => {
    const zlib = await import('node:zlib');
    // 构造标准最小 ZIP 工具函数（支持 STORE 与 DEFLATE），用于测试真实 .docx / .xlsx 与 Zip Bomb
    const buildZip = (files: { name: string; data: Buffer; deflate?: boolean }[]): Buffer => {
      const localParts: Buffer[] = [];
      const cdParts: Buffer[] = [];
      let offset = 0;
      for (const f of files) {
        const nameBuf = Buffer.from(f.name, 'utf8');
        const method = f.deflate ? 8 : 0;
        const body = f.deflate ? zlib.deflateRawSync(f.data) : f.data;
        const lh = Buffer.alloc(30);
        lh.writeUInt32LE(0x04034b50, 0);
        lh.writeUInt16LE(20, 4);
        lh.writeUInt16LE(method, 8);
        lh.writeUInt32LE(body.length, 18);
        lh.writeUInt32LE(f.data.length, 22);
        lh.writeUInt16LE(nameBuf.length, 26);
        localParts.push(lh, nameBuf, body);

        const cd = Buffer.alloc(46);
        cd.writeUInt32LE(0x02014b50, 0);
        cd.writeUInt16LE(20, 4);
        cd.writeUInt16LE(20, 6);
        cd.writeUInt16LE(method, 10);
        cd.writeUInt32LE(body.length, 20);
        cd.writeUInt32LE(f.data.length, 24);
        cd.writeUInt16LE(nameBuf.length, 28);
        cd.writeUInt32LE(offset, 42);
        cdParts.push(cd, nameBuf);
        offset += lh.length + nameBuf.length + body.length;
      }
      const cdBuf = Buffer.concat(cdParts);
      const eocd = Buffer.alloc(22);
      eocd.writeUInt32LE(0x06054b50, 0);
      eocd.writeUInt16LE(files.length, 8);
      eocd.writeUInt16LE(files.length, 10);
      eocd.writeUInt32LE(cdBuf.length, 12);
      eocd.writeUInt32LE(offset, 16);
      return Buffer.concat([...localParts, cdBuf, eocd]);
    };

    srv = await startHttpTestServer({ nasAllowedRoots: [nasRoot] });
    const { service, adminUser } = srv.env;
    const mount = await service.nas.createMount(adminUser, { name: '主卷', rootPath: nasRoot, protocol: 'local' });
    const sp = await service.nas.createSpace(adminUser, {
      mountId: mount.id,
      slug: 'docs',
      name: '全格式资料',
      relativePath: 'docs',
      spaceType: 'company',
      defaultAccess: 'rw',
    });

    const dir = path.join(nasRoot, 'docs');
    fs.writeFileSync(path.join(dir, 'policy.pdf'), Buffer.from('%PDF-1.4\n%test-pdf-payload\n', 'utf8'));
    fs.writeFileSync(path.join(dir, 'clip.mp4'), Buffer.alloc(4096, 0x22));
    fs.writeFileSync(path.join(dir, 'voice.mp3'), Buffer.alloc(1024, 0x33));
    fs.writeFileSync(path.join(dir, 'bitmap.bmp'), Buffer.from([0x42, 0x4d, 0x00, 0x00]));
    fs.writeFileSync(path.join(dir, 'xss.svg'), '<svg><script>alert(1)</script></svg>', 'utf8');

    // 真实结构 .docx（含标题、粗体段落、XSS 文本转义与表格）
    const docxXml = `<?xml version="1.0" encoding="UTF-8"?>
      <w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
        <w:body>
          <w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>门店资金管理制度</w:t></w:r></w:p>
          <w:p><w:r><w:rPr><w:b/></w:rPr><w:t>第一条：严禁 &lt;script&gt; 注入</w:t></w:r></w:p>
          <w:tbl>
            <w:tr><w:tc><w:p><w:r><w:t>项目</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>金额</w:t></w:r></w:p></w:tc></w:tr>
            <w:tr><w:tc><w:p><w:r><w:t>备用金</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>5000元</w:t></w:r></w:p></w:tc></w:tr>
          </w:tbl>
        </w:body>
      </w:document>`;
    fs.writeFileSync(path.join(dir, 'receipt.docx'), buildZip([{ name: 'word/document.xml', data: Buffer.from(docxXml, 'utf8'), deflate: true }]));

    // 真实结构 .xlsx（含共享字符串、内联字符串、列跳跃与数值）
    const workbookXml = `<workbook xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="财务明细" r:id="rId1"/></sheets></workbook>`;
    const relsXml = `<Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/></Relationships>`;
    const sharedXml = `<sst><si><t>品类</t></si><si><t>羽绒服</t></si></sst>`;
    const sheetXml = `<worksheet><sheetData><row r="1"><c r="A1" t="s"><v>0</v></c><c r="C1" t="inlineStr"><is><t>数量</t></is></c></row><row r="2"><c r="A2" t="s"><v>1</v></c><c r="C2"><v>120</v></c></row></sheetData></worksheet>`;
    fs.writeFileSync(
      path.join(dir, 'sheet.xlsx'),
      buildZip([
        { name: 'xl/workbook.xml', data: Buffer.from(workbookXml, 'utf8'), deflate: true },
        { name: 'xl/_rels/workbook.xml.rels', data: Buffer.from(relsXml, 'utf8'), deflate: true },
        { name: 'xl/sharedStrings.xml', data: Buffer.from(sharedXml, 'utf8'), deflate: true },
        { name: 'xl/worksheets/sheet1.xml', data: Buffer.from(sheetXml, 'utf8'), deflate: true },
      ]),
    );

    // 构造 Zip Bomb 伪装 .docx（9MB 全零高压缩，超出 8MB XML 解压硬限 -> 安全降级 binary 绝不崩溃）
    fs.writeFileSync(path.join(dir, 'bomb.docx'), buildZip([{ name: 'word/document.xml', data: Buffer.alloc(9 * 1024 * 1024, 0x20), deflate: true }]));

    const bossClient = new CookieClient(srv.baseUrl);
    await bossClient.login('admin', 'AdminPass#2026');

    // 1. listFiles 准确分类各格式 previewKind
    const listRes = await bossClient.req<{ entries: { name: string; previewKind: string }[] }>('GET', `/api/nas/spaces/${sp.id}/files`);
    const kindByName = Object.fromEntries(listRes.data.entries.map((e) => [e.name, e.previewKind]));
    expect(kindByName['policy.pdf']).toBe('pdf');
    expect(kindByName['clip.mp4']).toBe('video');
    expect(kindByName['voice.mp3']).toBe('audio');
    expect(kindByName['bitmap.bmp']).toBe('image');
    expect(kindByName['receipt.docx']).toBe('docx');
    expect(kindByName['sheet.xlsx']).toBe('xlsx');
    expect(kindByName['xss.svg']).toBe('text');

    // 2. PDF 响应头校验（SAMEORIGIN + 严格 CSP + nosniff + inline）
    const pdfRes = await fetch(`${srv.baseUrl}/api/nas/spaces/${sp.id}/preview?path=policy.pdf`, {
      headers: { Cookie: bossClient.cookie },
    });
    expect(pdfRes.status).toBe(200);
    expect(pdfRes.headers.get('content-type')).toBe('application/pdf');
    expect(pdfRes.headers.get('x-frame-options')).toBe('SAMEORIGIN');
    expect(pdfRes.headers.get('content-security-policy')).toContain("frame-ancestors 'self'");
    expect(pdfRes.headers.get('x-content-type-options')).toBe('nosniff');

    // 3. 视频支持 HTTP Range 206 拖拽播放 + media-src CSP
    const vidRes = await fetch(`${srv.baseUrl}/api/nas/spaces/${sp.id}/preview?path=clip.mp4`, {
      headers: { Cookie: bossClient.cookie, Range: 'bytes=0-1023' },
    });
    expect(vidRes.status).toBe(206);
    expect(vidRes.headers.get('content-type')).toBe('video/mp4');
    expect(vidRes.headers.get('content-security-policy')).toContain("media-src 'self'");
    expect((await vidRes.arrayBuffer()).byteLength).toBe(1024);

    // 4. 扩展图片 BMP 正常返回严格 img-src CSP
    const bmpRes = await fetch(`${srv.baseUrl}/api/nas/spaces/${sp.id}/preview?path=bitmap.bmp`, {
      headers: { Cookie: bossClient.cookie },
    });
    expect(bmpRes.status).toBe(200);
    expect(bmpRes.headers.get('content-type')).toBe('image/bmp');
    expect(bmpRes.headers.get('content-security-policy')).toContain("img-src 'self'");

    // 5. DOCX 纯结构化 JSON 解析（标题、粗体段落、表格无重复提取）
    const docxRes = await bossClient.req<{ mode: string; preview: { blocks: { type: string; text?: string; rows?: string[][] }[] } }>(
      'GET',
      `/api/nas/spaces/${sp.id}/preview?path=receipt.docx`,
    );
    expect(docxRes.status).toBe(200);
    expect(docxRes.data.mode).toBe('docx');
    expect(docxRes.data.preview.blocks.length).toBe(3);
    expect(docxRes.data.preview.blocks[0]).toEqual({ type: 'heading', level: 1, text: '门店资金管理制度' });
    expect(docxRes.data.preview.blocks[1]).toEqual({ type: 'paragraph', text: '第一条：严禁 <script> 注入', bold: true });
    expect(docxRes.data.preview.blocks[2]).toEqual({
      type: 'table',
      rows: [
        ['项目', '金额'],
        ['备用金', '5000元'],
      ],
    });

    // 6. XLSX 纯结构化 JSON 解析（工作表名、共享字符串与列对齐）
    const xlsxRes = await bossClient.req<{ mode: string; preview: { sheets: { name: string; rows: string[][] }[] } }>(
      'GET',
      `/api/nas/spaces/${sp.id}/preview?path=sheet.xlsx`,
    );
    expect(xlsxRes.status).toBe(200);
    expect(xlsxRes.data.mode).toBe('xlsx');
    expect(xlsxRes.data.preview.sheets[0].name).toBe('财务明细');
    expect(xlsxRes.data.preview.sheets[0].rows).toEqual([
      ['品类', '', '数量'],
      ['羽绒服', '', '120'],
    ]);

    // 7. Zip Bomb 防护：超 8MB 解压硬限安全降级 binary 不崩溃；SVG 仍强制走纯文本 JSON
    const bombRes = await bossClient.req<{ mode: string }>('GET', `/api/nas/spaces/${sp.id}/preview?path=bomb.docx`);
    expect(bombRes.status).toBe(200);
    expect(bombRes.data.mode).toBe('binary');

    const svgRes = await bossClient.req<{ mode: string }>('GET', `/api/nas/spaces/${sp.id}/preview?path=xss.svg`);
    expect(svgRes.status).toBe(200);
    expect(svgRes.data.mode).toBe('text');

    // 8. R1/R2 回归（P0-1 严格 O(N) 线性防御）：1MB 级百万个未闭合 `<` 末尾带 `>` 必须在 500ms 内完成
    const redosXml = `<w:document><w:body>${'<'.repeat(1_000_000)}><w:p>${'<w:pStyle '.repeat(20_000)}${'<w:t>'.repeat(20_000)}></w:p></w:body></w:document>`;
    fs.writeFileSync(path.join(dir, 'redos.docx'), buildZip([{ name: 'word/document.xml', data: Buffer.from(redosXml, 'utf8'), deflate: true }]));
    const t0 = Date.now();
    const redosRes = await bossClient.req<{ mode: string }>('GET', `/api/nas/spaces/${sp.id}/preview?path=redos.docx`);
    expect(redosRes.status).toBe(200);
    expect(Date.now() - t0).toBeLessThan(500);

    // XLSX sharedStrings 同样覆盖 1MB 级未闭合 `<t ` 末尾带 `>` 线性防御
    const redosShared = `<sst><si>${'<t '.repeat(350_000)}></si></sst>`;
    fs.writeFileSync(
      path.join(dir, 'redos.xlsx'),
      buildZip([
        { name: 'xl/workbook.xml', data: Buffer.from(workbookXml, 'utf8'), deflate: true },
        { name: 'xl/_rels/workbook.xml.rels', data: Buffer.from(relsXml, 'utf8'), deflate: true },
        { name: 'xl/sharedStrings.xml', data: Buffer.from(redosShared, 'utf8'), deflate: true },
        { name: 'xl/worksheets/sheet1.xml', data: Buffer.from(sheetXml, 'utf8'), deflate: true },
      ]),
    );
    const t1 = Date.now();
    const redosXlsxRes = await bossClient.req<{ mode: string }>('GET', `/api/nas/spaces/${sp.id}/preview?path=redos.xlsx`);
    expect(redosXlsxRes.status).toBe(200);
    expect(Date.now() - t1).toBeLessThan(500);

    // 9. R1 回归（P0-2 XLSX 共享字符串引用放大炸弹）：100KB 字符串被 4000 个单元格引用 -> 输出被硬截断在 300KB 内不 OOM
    const hugeStr = 'A'.repeat(100_000);
    const bombShared = `<sst><si><t>${hugeStr}</t></si></sst>`;
    const bombRows = Array.from({ length: 200 }, (_, r) => {
      const cells = Array.from({ length: 20 }, (_, c) => `<c r="${String.fromCharCode(65 + c)}${r + 1}" t="s"><v>0</v></c>`).join('');
      return `<row r="${r + 1}">${cells}</row>`;
    }).join('');
    const bombSheet = `<worksheet><sheetData>${bombRows}</sheetData></worksheet>`;
    fs.writeFileSync(
      path.join(dir, 'amp.xlsx'),
      buildZip([
        { name: 'xl/workbook.xml', data: Buffer.from(workbookXml, 'utf8'), deflate: true },
        { name: 'xl/_rels/workbook.xml.rels', data: Buffer.from(relsXml, 'utf8'), deflate: true },
        { name: 'xl/sharedStrings.xml', data: Buffer.from(bombShared, 'utf8'), deflate: true },
        { name: 'xl/worksheets/sheet1.xml', data: Buffer.from(bombSheet, 'utf8'), deflate: true },
      ]),
    );
    const ampHttp = await fetch(`${srv.baseUrl}/api/nas/spaces/${sp.id}/preview?path=amp.xlsx`, {
      headers: { Cookie: bossClient.cookie },
    });
    expect(ampHttp.status).toBe(200);
    const ampText = await ampHttp.text();
    expect(ampText.length).toBeLessThan(300_000);
    const ampJson = JSON.parse(ampText) as { mode: string; preview: { truncated: boolean } };
    expect(ampJson.mode).toBe('xlsx');
    expect(ampJson.preview.truncated).toBe(true);

    // 10. R1 回归（P1-1 点目录 + % + # 文件名预览与下载均返回 200）
    const dotSub = path.join(dir, '.assets', '2023#新品');
    fs.mkdirSync(dotSub, { recursive: true });
    fs.writeFileSync(path.join(dotSub, '含绒量90%检测#1.pdf'), Buffer.from('%PDF-1.4 DOT_OK', 'utf8'));
    const specialRel = '.assets/2023#新品/含绒量90%检测#1.pdf';
    const specialPrev = await fetch(`${srv.baseUrl}/api/nas/spaces/${sp.id}/preview?path=${encodeURIComponent(specialRel)}`, {
      headers: { Cookie: bossClient.cookie },
    });
    expect(specialPrev.status).toBe(200);
    expect(await specialPrev.text()).toBe('%PDF-1.4 DOT_OK');
    const specialDl = await fetch(`${srv.baseUrl}/api/nas/spaces/${sp.id}/download?path=${encodeURIComponent(specialRel)}`, {
      headers: { Cookie: bossClient.cookie },
    });
    expect(specialDl.status).toBe(200);
    expect(await specialDl.text()).toBe('%PDF-1.4 DOT_OK');
  });

  it('一键扫描候选挂载卷与批量登记挂载卷/目录空间：权限隔离、软链过滤、防父子重叠、敏感保护与单次上限', async () => {
    // 准备一个含多个平级部门共享子目录的白名单根，以及一个软链逃逸陷阱与一个群晖元数据目录
    const batchRoot = path.join(tmpRoot, 'multi-shares');
    fs.mkdirSync(path.join(batchRoot, '财务部'), { recursive: true });
    fs.mkdirSync(path.join(batchRoot, '设计部'), { recursive: true });
    fs.mkdirSync(path.join(batchRoot, '电商中心'), { recursive: true });
    fs.mkdirSync(path.join(batchRoot, '@eaDir'), { recursive: true });
    fs.symlinkSync(outsideDir, path.join(batchRoot, 'evil-link'));

    srv = await startHttpTestServer({ nasAllowedRoots: [batchRoot] });
    const { service, adminUser } = srv.env;

    const designDept = service.org.createDepartment(adminUser, { name: '设计部' });
    const financeDept = service.org.createDepartment(adminUser, { name: '财务部' });
    const sysCreated = await service.org.createUser(adminUser, {
      username: 'sys_batch',
      displayName: '管理员B',
      role: 'sysadmin',
    });
    activateTestUser(srv.env, sysCreated.user.id, 'SysPass#2026');
    const empCreated = await service.org.createUser(adminUser, {
      username: 'emp_batch',
      displayName: '员工B',
      role: 'employee',
    });
    activateTestUser(srv.env, empCreated.user.id, 'EmpPass#2026');

    const bossClient = new CookieClient(srv.baseUrl);
    await bossClient.login('admin', 'AdminPass#2026');
    const sysClient = new CookieClient(srv.baseUrl);
    await sysClient.login('sys_batch', 'SysPass#2026');
    const empClient = new CookieClient(srv.baseUrl);
    await empClient.login('emp_batch', 'EmpPass#2026');

    // 1. 普通员工禁止调用 discover / batch 接口（403）
    expect((await empClient.req('GET', '/api/nas/mounts/discover')).status).toBe(403);
    expect((await empClient.req('POST', '/api/nas/mounts/batch', { items: [] })).status).toBe(403);
    expect((await empClient.req('POST', '/api/nas/spaces/batch', { items: [] })).status).toBe(403);

    // 2. 老板扫描白名单根：自动发现白名单根自身 + 3 个合法子共享目录，严格跳过 @eaDir 与符号链接 evil-link
    const disc1 = await bossClient.req<{
      allowedRoots: string[];
      candidates: { rootPath: string; suggestedName: string; isRootItself: boolean; alreadyMounted: boolean; conflictReason: string | null }[];
    }>('GET', '/api/nas/mounts/discover');
    expect(disc1.status).toBe(200);
    const names1 = disc1.data.candidates.map((c) => c.suggestedName);
    expect(names1).toContain('财务部');
    expect(names1).toContain('设计部');
    expect(names1).toContain('电商中心');
    expect(names1).not.toContain('@eaDir');
    expect(names1).not.toContain('evil-link');

    // 3. 批量登记挂载卷并同时自动创建部门目录空间（含 1 个冲突父根验证隔离报错不影响其余合法项）
    const batchMountRes = await bossClient.req<{
      created: { mount: { id: number; name: string }; space: { slug: string; isSensitive: boolean } | null; spaceError: string | null }[];
      failed: { rootPath: string; error: string }[];
    }>('POST', '/api/nas/mounts/batch', {
      items: [
        {
          name: '群晖-设计部',
          rootPath: path.join(batchRoot, '设计部'),
          protocol: 'local',
          nasHost: '192.168.110.49',
          shareName: '设计部',
          autoCreateSpace: {
            slug: 'design-share',
            name: '设计部',
            spaceType: 'department',
            departmentId: designDept.id,
            defaultAccess: 'rw',
          },
        },
        {
          name: '群晖-财务部',
          rootPath: path.join(batchRoot, '财务部'),
          protocol: 'local',
          nasHost: '192.168.110.49',
          shareName: '财务部',
          autoCreateSpace: {
            slug: 'finance-share',
            name: '财务部',
            spaceType: 'department',
            departmentId: financeDept.id,
            defaultAccess: 'ro',
            isSensitive: true,
          },
        },
        // 故意追加父目录以验证后端防父子重叠拦截
        {
          name: '非法父目录',
          rootPath: batchRoot,
          protocol: 'local',
        },
      ],
    });
    expect(batchMountRes.status).toBe(201);
    expect(batchMountRes.data.created.length).toBe(2);
    expect(batchMountRes.data.created[0].space?.slug).toBe('design-share');
    expect(batchMountRes.data.created[1].space?.isSensitive).toBe(true);
    expect(batchMountRes.data.failed.length).toBe(1);
    expect(batchMountRes.data.failed[0].error).toMatch(/重叠/);

    // 4. 登记后再次扫描：已登记项标记 alreadyMounted，父根标记 conflictReason，剩余未登记「电商中心」依然可勾选
    const disc2 = await bossClient.req<{
      candidates: { suggestedName: string; isRootItself: boolean; alreadyMounted: boolean; conflictReason: string | null }[];
    }>('GET', '/api/nas/mounts/discover');
    expect(disc2.status).toBe(200);
    const rootItem = disc2.data.candidates.find((c) => c.isRootItself)!;
    expect(rootItem.conflictReason).toMatch(/重叠/);
    expect(disc2.data.candidates.find((c) => c.suggestedName === '设计部')?.alreadyMounted).toBe(true);
    expect(disc2.data.candidates.find((c) => c.suggestedName === '电商中心')?.alreadyMounted).toBe(false);

    // 5. sysadmin 批量创建目录空间：正常平级目录成功，尝试创建敏感空间被安全红线拦截
    const opsMount = await service.nas.createMount(adminUser, {
      name: '群晖-电商中心',
      rootPath: path.join(batchRoot, '电商中心'),
      protocol: 'local',
    });
    fs.mkdirSync(path.join(batchRoot, '电商中心', '2024素材'), { recursive: true });
    fs.mkdirSync(path.join(batchRoot, '电商中心', '2025素材'), { recursive: true });
    fs.mkdirSync(path.join(batchRoot, '电商中心', '机密底价'), { recursive: true });

    const batchSpaceRes = await sysClient.req<{
      created: { slug: string }[];
      failed: { relativePath: string; error: string }[];
    }>('POST', '/api/nas/spaces/batch', {
      items: [
        { mountId: opsMount.id, slug: 'ops-2024', name: '2024素材', relativePath: '2024素材', spaceType: 'shared', defaultAccess: 'rw' },
        { mountId: opsMount.id, slug: 'ops-2025', name: '2025素材', relativePath: '2025素材', spaceType: 'shared', defaultAccess: 'ro' },
        {
          mountId: opsMount.id,
          slug: 'ops-secret',
          name: '机密底价',
          relativePath: '机密底价',
          spaceType: 'shared',
          isSensitive: true,
        },
      ],
    });
    expect(batchSpaceRes.status).toBe(201);
    expect(batchSpaceRes.data.created.map((s) => s.slug)).toEqual(['ops-2024', 'ops-2025']);
    expect(batchSpaceRes.data.failed.length).toBe(1);
    expect(batchSpaceRes.data.failed[0].error).toMatch(/老板/);

    // 6. 单次超过 50 项上限被拒绝（400，挂载卷与目录空间双接口均覆盖）
    const over50 = Array.from({ length: 51 }, (_, i) => ({ name: `m${i}`, rootPath: path.join(batchRoot, `x${i}`) }));
    expect((await bossClient.req('POST', '/api/nas/mounts/batch', { items: over50 })).status).toBe(400);
    const over50Spaces = Array.from({ length: 51 }, (_, i) => ({
      mountId: opsMount.id,
      slug: `sp-${i}`,
      name: `sp-${i}`,
      relativePath: `dir-${i}`,
      spaceType: 'shared',
    }));
    expect((await bossClient.req('POST', '/api/nas/spaces/batch', { items: over50Spaces })).status).toBe(400);

    // 7. R1 回归（P1-1）：数组含非法元素（null / 非对象 autoCreateSpace）返回脱敏失败提示，绝不泄露 TypeError
    const badBatchMounts = await bossClient.req<{
      created: { spaceError: string | null }[];
      failed: { error: string }[];
    }>('POST', '/api/nas/mounts/batch', {
      items: [null, 'bad-str'],
    });
    expect(badBatchMounts.status).toBe(201);
    expect(badBatchMounts.data.failed.length).toBe(2);
    expect(badBatchMounts.data.failed[0].error).toBe('请求项格式无效。');
    expect(badBatchMounts.data.failed[0].error).not.toMatch(/TypeError/i);

    const badBatchSpaces = await bossClient.req<{ failed: { error: string }[] }>('POST', '/api/nas/spaces/batch', {
      items: [null, 123],
    });
    expect(badBatchSpaces.status).toBe(201);
    expect(badBatchSpaces.data.failed.length).toBe(2);
    expect(badBatchSpaces.data.failed[0].error).toBe('请求项格式无效。');

    // 8. R1 回归（P1-3）：同批父子/大小写重叠拦截 + SMB 批量登记写哨兵 + 已登记白名单根下敏感空间不对 sysadmin 泄露
    fs.mkdirSync(path.join(batchRoot, '电商中心', 'DesignSub', 'nested'), { recursive: true });
    const overlapSpaces = await bossClient.req<{ created: { slug: string }[]; failed: { error: string }[] }>(
      'POST',
      '/api/nas/spaces/batch',
      {
        items: [
          { mountId: opsMount.id, slug: 'design-sub', name: '设计子集', relativePath: 'DesignSub', spaceType: 'shared' },
          { mountId: opsMount.id, slug: 'design-case', name: '大小写变体', relativePath: 'designsub', spaceType: 'shared' },
          { mountId: opsMount.id, slug: 'design-child', name: '子目录穿透', relativePath: 'DesignSub/nested', spaceType: 'shared' },
        ],
      },
    );
    expect(overlapSpaces.status).toBe(201);
    expect(overlapSpaces.data.created.map((s) => s.slug)).toEqual(['design-sub']);
    expect(overlapSpaces.data.failed.length).toBe(2);
    expect(overlapSpaces.data.failed.every((f) => /重叠/.test(f.error))).toBe(true);

    // 独立白名单根登记为 SMB 挂载卷后，生成哨兵文件，且卷内敏感目录 cost-secret 绝不在 sysadmin 调 discover 时展开泄露
    await srv.close();
    const smbRoot = path.join(tmpRoot, 'smb-single-root');
    fs.mkdirSync(path.join(smbRoot, 'cost-secret'), { recursive: true });
    fs.mkdirSync(path.join(smbRoot, 'public-docs'), { recursive: true });
    srv = await startHttpTestServer({ nasAllowedRoots: [smbRoot, smbRoot] });
    const { service: s2, adminUser: a2 } = srv.env;
    const sys2 = await s2.org.createUser(a2, { username: 'sys_disc2', displayName: '管理员2', role: 'sysadmin' });
    activateTestUser(srv.env, sys2.user.id, 'SysPass2#2026');
    const boss2 = new CookieClient(srv.baseUrl);
    await boss2.login('admin', 'AdminPass#2026');
    const sys2Client = new CookieClient(srv.baseUrl);
    await sys2Client.login('sys_disc2', 'SysPass2#2026');

    const smbBatch = await boss2.req<{ created: { mount: { id: number }; spaceError: string | null }[] }>(
      'POST',
      '/api/nas/mounts/batch',
      {
        items: [{ name: '群晖SMB卷', rootPath: smbRoot, protocol: 'smb', nasHost: '192.168.110.49', shareName: 'smb-single', autoCreateSpace: true }],
      },
    );
    expect(smbBatch.status).toBe(201);
    expect(smbBatch.data.created.length).toBe(1);
    expect(smbBatch.data.created[0].spaceError).toBe('自动创建空间参数格式无效。');
    expect(fs.existsSync(path.join(smbRoot, '.bipolar-nas-mount.json'))).toBe(true);

    await s2.nas.createSpace(a2, {
      mountId: smbBatch.data.created[0].mount.id,
      slug: 'cost-secret',
      name: '核心底价',
      relativePath: 'cost-secret',
      spaceType: 'shared',
      isSensitive: true,
    });

    const sysDisc = await sys2Client.req<{
      allowedRoots: string[];
      candidates: { rootPath: string; suggestedName: string; alreadyMounted: boolean }[];
    }>('GET', '/api/nas/mounts/discover');
    expect(sysDisc.status).toBe(200);
    // P2-1：重复白名单根自动去重
    expect(sysDisc.data.allowedRoots.length).toBe(1);
    // 已登记白名单根不再展开其子目录，绝不泄露 cost-secret
    expect(sysDisc.data.candidates.length).toBe(1);
    expect(sysDisc.data.candidates[0].alreadyMounted).toBe(true);
    expect(sysDisc.data.candidates.some((c) => c.suggestedName === 'cost-secret')).toBe(false);
  });

  it('df -Pk 容量解析校准：兼容超长 SMB 共享折行、含空格路径、满盘 0 剩余及真实挂载容量', async () => {
    // 1. 标准单行
    expect(
      parseDfPkOutput(
        'Filesystem   1024-blocks      Used Available Capacity  Mounted on\n//192.168.110.49/Bipolar-lab 31250000000 1250000000 30000000000    4% /nas/Bipolar-lab\n',
      ),
    ).toEqual({
      totalBytes: 31250000000 * 1024,
      freeBytes: 30000000000 * 1024,
    });

    // 2. 超长设备名折行 + 含空格共享名与含空格挂载点路径
    expect(
      parseDfPkOutput(
        [
          'Filesystem 1024-blocks Used Available Use% Mounted on',
          '//bipolar_oa_svc@192.168.110.49/My Share 2026',
          '  10485760   2097152   8388608  20% /Volumes/My Share 2026',
        ].join('\n'),
      ),
    ).toEqual({
      totalBytes: 10485760 * 1024,
      freeBytes: 8388608 * 1024,
    });

    // 3. 磁盘满盘 Available = 0 合法
    expect(
      parseDfPkOutput('Filesystem 1024-blocks Used Available Use% Mounted on\n/dev/sda1 2048 2048 0 100% /mnt/full\n'),
    ).toEqual({
      totalBytes: 2048 * 1024,
      freeBytes: 0,
    });

    // 4. 异常或空输出安全返回 null
    expect(parseDfPkOutput('')).toBeNull();
    expect(parseDfPkOutput('Filesystem 1024-blocks\ninvalid output')).toBeNull();

    // 5. 真实挂载卷健康检查返回准确非空正整数容量
    srv = await startHttpTestServer({ nasAllowedRoots: [nasRoot] });
    const mount = await srv.env.service.nas.createMount(srv.env.adminUser, {
      name: '容量校准测试卷',
      rootPath: nasRoot,
      protocol: 'local',
    });
    expect(mount.online).toBe(true);
    expect(typeof mount.totalBytes).toBe('number');
    expect((mount.totalBytes ?? 0) > 0).toBe(true);
    expect(typeof mount.freeBytes).toBe('number');
    expect((mount.freeBytes ?? -1) >= 0).toBe(true);
  });
});
