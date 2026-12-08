import { describe, it, expect, beforeAll } from 'vitest'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

process.env.DATA_DIR = mkdtempSync(join(tmpdir(), 'knot-group-prune-'))
process.env.ADMIN_PASSWORD = 'test-password'

const { api } = await import('../src/api.ts')
const { initAuthFromEnv } = await import('../src/auth.ts')
const { db, migrate } = await import('../src/db.ts')
const { mergeSubNodes } = await import('../src/services/subscription.ts')

let cookie = ''
async function req(path: string, method = 'GET', body?: any) {
  const res = await api.request(path, {
    method,
    headers: { 'content-type': 'application/json', 'x-forwarded-for': '203.0.113.10', ...(cookie ? { cookie } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  })
  cookie = res.headers.get('set-cookie')?.split(';')[0] || cookie
  return { status: res.status, json: (await res.json().catch(() => null)) as any }
}

const uri = (name: string, port: number) => `trojan://secret@example.com:${port}#${encodeURIComponent(name)}`

async function importOne(name: string, port: number) {
  await req('/nodes/import', 'POST', { text: uri(name, port) })
  const nodes = (await req('/nodes')).json as any[]
  return nodes.find((n) => n.name === name)
}

beforeAll(async () => {
  initAuthFromEnv()
  expect((await req('/auth/login', 'POST', { password: 'test-password' })).status).toBe(200)
})

describe('清理已删除节点引用', () => {
  it('删除单个节点与批量删除会清理 customGroups、knownNodeIds 与 nodeIds，不影响临时分享', async () => {
    const n1 = await importOne('N1', 1001)
    const n2 = await importOne('N2', 1002)
    const n3 = await importOne('N3', 1003)

    const p = (await req('/profiles', 'POST', {
      name: '自建',
      nodeMode: 'pick',
      nodeIds: [n1.id, n2.id, n3.id],
      groupMode: 'custom',
      knownNodeIds: [n1.id, n2.id, n3.id],
      customGroups: [
        { id: 'g1', name: '🚀 节点选择', type: 'select', members: [`node:${n1.id}`, `node:${n2.id}`, `node:${n3.id}`, 'DIRECT'], autoNew: true, filter: '' },
        { id: 'g2', name: '自用', type: 'select', members: ['🚀 节点选择', `node:${n1.id}`, `node:${n3.id}`, 'REJECT'], autoNew: false, filter: '' },
      ],
    })).json

    const share = (await req('/shares', 'POST', { name: 's1', nodeIds: [n1.id, n2.id] })).json

    // 删除单个节点 n1
    expect((await req(`/nodes/${n1.id}`, 'DELETE')).status).toBe(200)
    let cur = ((await req('/profiles')).json as any[]).find((x) => x.id === p.id)
    expect(cur.nodeIds).toEqual([n2.id, n3.id])
    expect(cur.knownNodeIds).toEqual([n2.id, n3.id])
    expect(cur.customGroups[0].members).toEqual([`node:${n2.id}`, `node:${n3.id}`, 'DIRECT'])
    expect(cur.customGroups[1].members).toEqual(['🚀 节点选择', `node:${n3.id}`, 'REJECT'])

    // 临时分享保留原 nodeIds（界面上用于显示「已删除」）
    const curShare = ((await req('/shares')).json as any[]).find((x) => x.id === share.id)
    expect(curShare.nodeIds).toEqual([n1.id, n2.id])

    // 批量删除 n2
    expect((await req('/nodes/batch', 'POST', { action: 'delete', ids: [n2.id] })).status).toBe(200)
    cur = ((await req('/profiles')).json as any[]).find((x) => x.id === p.id)
    expect(cur.nodeIds).toEqual([n3.id])
    expect(cur.knownNodeIds).toEqual([n3.id])
    expect(cur.customGroups[0].members).toEqual([`node:${n3.id}`, 'DIRECT'])
  })

  it('订阅更新移除节点与删除订阅都会清理残留引用', async () => {
    const sub = {
      id: 'sub1',
      name: '测试订阅',
      url: 'https://example.com/sub',
      userAgent: 'clash.meta',
      intervalHours: 12,
      includeRegex: '',
      excludeRegex: '',
      namePrefix: '',
      enabled: true,
      createdAt: Date.now(),
    }
    db.data.subscriptions.push(sub)
    mergeSubNodes(sub, [
      { name: 'S1', type: 'trojan', server: 's1.example.com', port: 443, password: 'a' },
      { name: 'S2', type: 'trojan', server: 's2.example.com', port: 443, password: 'b' },
    ])
    const s1 = db.data.nodes.find((n) => n.name === 'S1')!
    const s2 = db.data.nodes.find((n) => n.name === 'S2')!

    const p = (await req('/profiles', 'POST', {
      name: '订阅配置',
      nodeMode: 'sources',
      sources: [sub.id],
      groupMode: 'custom',
      knownNodeIds: [s1.id, s2.id],
      customGroups: [{ id: 'gs', name: '🚀 节点选择', type: 'select', members: [`node:${s1.id}`, `node:${s2.id}`, 'DIRECT'], autoNew: true, filter: '' }],
    })).json

    // 订阅刷新后 S1 下线
    mergeSubNodes(sub, [{ name: 'S2', type: 'trojan', server: 's2.example.com', port: 443, password: 'b' }])
    let cur = ((await req('/profiles')).json as any[]).find((x) => x.id === p.id)
    expect(cur.knownNodeIds).toEqual([s2.id])
    expect(cur.customGroups[0].members).toEqual([`node:${s2.id}`, 'DIRECT'])

    // 删除订阅
    expect((await req(`/subs/${sub.id}`, 'DELETE')).status).toBe(200)
    cur = ((await req('/profiles')).json as any[]).find((x) => x.id === p.id)
    expect(cur.sources).toEqual([])
    expect(cur.knownNodeIds).toEqual([])
    expect(cur.customGroups[0].members).toEqual(['DIRECT'])
  })

  it('停用节点会从 groups-draft 的可用节点排除，但未重新应用前保留库内引用；保存配置与 migrate 会清理已删除节点', async () => {
    const keep = await importOne('Keep', 2001)
    const off = await importOne('Off', 2002)

    const p = (await req('/profiles', 'POST', {
      name: '停用测试',
      nodeMode: 'pick',
      nodeIds: [keep.id, off.id, 'ghost-id'],
      groupMode: 'custom',
      knownNodeIds: [keep.id, off.id, 'ghost-id'],
      customGroups: [{ id: 'g', name: '🚀 节点选择', type: 'select', members: [`node:${keep.id}`, `node:${off.id}`, 'node:ghost-id'], autoNew: false, filter: '' }],
    })).json

    // 保存时已过滤掉不存在的 ghost-id
    expect(p.nodeIds).toEqual([keep.id, off.id])
    expect(p.knownNodeIds).toEqual([keep.id, off.id])
    expect(p.customGroups[0].members).toEqual([`node:${keep.id}`, `node:${off.id}`])

    // 停用 off
    expect((await req(`/nodes/${off.id}`, 'PUT', { enabled: false })).status).toBe(200)
    const draft = (await req('/profiles/groups-draft', 'POST', { profile: p })).json
    expect(draft.nodes.map((n: any) => n.id)).toEqual([keep.id])

    // 库内仍保留 off，方便临时停用后重新启用恢复位置
    const stored = ((await req('/profiles')).json as any[]).find((x) => x.id === p.id)
    expect(stored.customGroups[0].members).toEqual([`node:${keep.id}`, `node:${off.id}`])

    // 模拟旧数据残留，migrate 应清理
    const raw = db.data.profiles.find((x) => x.id === p.id)!
    raw.nodeIds.push('legacy-dead')
    raw.knownNodeIds.push('legacy-dead')
    raw.customGroups[0].members.push('node:legacy-dead')
    migrate(db.data)
    expect(raw.nodeIds).toEqual([keep.id, off.id])
    expect(raw.knownNodeIds).toEqual([keep.id, off.id])
    expect(raw.customGroups[0].members).toEqual([`node:${keep.id}`, `node:${off.id}`])
  })
})

describe('规则与自定义代理组自动同步', () => {
  it('新增、停用、删除自定义规则（含规则集默认策略与行内策略）自动同步代理组', async () => {
    const n = await importOne('SyncNode', 3001)
    const getProfile = async (id: string) => ((await req('/profiles')).json as any[]).find((x) => x.id === id)

    // 先有一条已有规则 Claude（模拟更新前用户已在编辑器里手动建好同名分组，无 origin）
    expect(
      (await req('/rules/custom', 'PUT', [
        { id: 'rc', enabled: true, position: 'head', remark: 'Claude', kind: 'set', rules: 'DOMAIN-SUFFIX,claude.ai', policy: 'Claude' },
      ])).status,
    ).toBe(200)

    const p = (await req('/profiles', 'POST', {
      name: '同步配置',
      nodeMode: 'pick',
      nodeIds: [n.id],
      addFlags: false,
      regionGroups: true,
      modules: ['ai', 'cn', 'final'],
      useCustomRules: true,
      groupMode: 'custom',
      knownNodeIds: [n.id],
      customGroups: [
        // 故意把 节点选择 改名为 ✈️ 总代理，并故意删掉 ♻️ 自动选择（非规则目标，不应被补回）
        { id: 'gp', name: '✈️ 总代理', type: 'select', members: [`node:${n.id}`, 'DIRECT'], autoNew: true, filter: '', origin: '🚀 节点选择' },
        { id: 'gai', name: '🤖 AI 服务', type: 'select', members: ['✈️ 总代理', `node:${n.id}`], autoNew: false, filter: '', origin: '🤖 AI 服务' },
        { id: 'gcn', name: '🎯 国内直连', type: 'select', members: ['DIRECT', '✈️ 总代理'], autoNew: false, filter: '', origin: '🎯 国内直连' },
        // 手动建的同名规则组（无 origin）
        { id: 'gclaude', name: 'Claude', type: 'fallback', members: [`node:${n.id}`], autoNew: false, filter: '' },
        // 手动建的辅助组（与规则无关，不应被删）
        { id: 'ghelper', name: '我的测速组', type: 'url-test', members: [`node:${n.id}`], autoNew: false, filter: '' },
        // 地区组（当前无香港节点，但 regionGroups=true 时应保留）
        { id: 'ghk', name: '🇭🇰 香港节点', type: 'url-test', members: [], autoNew: true, filter: '港|HK', origin: '🇭🇰 香港节点' },
        { id: 'gfinal', name: '🐟 漏网之鱼', type: 'select', members: ['✈️ 总代理', 'DIRECT'], autoNew: false, filter: '', origin: '🐟 漏网之鱼' },
      ],
    })).json

    // 未启用自定义规则的配置不应受影响
    const pOff = (await req('/profiles', 'POST', {
      name: '不用自定义规则',
      nodeMode: 'pick',
      nodeIds: [n.id],
      modules: ['final'],
      useCustomRules: false,
      groupMode: 'custom',
      knownNodeIds: [n.id],
      customGroups: [{ id: 'f1', name: '🐟 漏网之鱼', type: 'select', members: ['DIRECT'], autoNew: false, filter: '', origin: '🐟 漏网之鱼' }],
    })).json

    // 新增：默认策略 Steam + 行内策略 reddit + 指向内置组 AI + 指向具体节点 SyncNode + 停用的规则 DisabledGrp
    expect(
      (await req('/rules/custom', 'PUT', [
        { id: 'rc', enabled: true, position: 'head', remark: 'Claude', kind: 'set', rules: 'DOMAIN-SUFFIX,claude.ai', policy: 'Claude' },
        { id: 'rs', enabled: true, position: 'head', remark: 'Steam', kind: 'set', rules: 'DOMAIN-SUFFIX,steampowered.com', policy: 'Steam' },
        { id: 'rr', enabled: true, position: 'head', remark: 'Reddit', kind: 'set', rules: '- DOMAIN-SUFFIX,reddit.com,reddit\n- DOMAIN-SUFFIX,openai.com,🤖 AI 服务', policy: '' },
        { id: 'rn', enabled: true, position: 'head', remark: '', kind: 'rule', type: 'DOMAIN', value: 'ip.sb', policy: 'SyncNode' },
        { id: 'rd', enabled: false, position: 'head', remark: '', kind: 'rule', type: 'DOMAIN', value: 'off.example.com', policy: 'DisabledGrp' },
      ])).status,
    ).toBe(200)

    let cur = await getProfile(p.id)
    const names = cur.customGroups.map((g: any) => g.name)
    expect(names).toEqual(['✈️ 总代理', '🤖 AI 服务', '🎯 国内直连', 'Claude', '我的测速组', '🇭🇰 香港节点', 'Steam', 'reddit', '🐟 漏网之鱼'])
    // 不应补回已删的 ♻️ 自动选择，不应为节点名或停用规则建组
    expect(names).not.toContain('♻️ 自动选择')
    expect(names).not.toContain('SyncNode')
    expect(names).not.toContain('DisabledGrp')
    // 新增的分组自动把父分组引用映射为改名后的 ✈️ 总代理
    expect(cur.customGroups.find((g: any) => g.name === 'Steam').members).toEqual(['✈️ 总代理', `node:${n.id}`, 'DIRECT'])
    // 原有手动建的 Claude 保持原类型与成员不变，不重复新增，并自动补上 origin
    expect(cur.customGroups.find((g: any) => g.name === 'Claude')).toMatchObject({ id: 'gclaude', type: 'fallback', members: [`node:${n.id}`], origin: 'Claude' })
    // 未启用自定义规则的配置不受影响
    expect((await getProfile(pOff.id)).customGroups.map((g: any) => g.name)).toEqual(['🐟 漏网之鱼'])

    // 把 reddit 改名为「红迪」，并让「🐟 漏网之鱼」引用「红迪」与「Claude」（避免与 ✈️ 总代理 形成循环）
    cur.customGroups = cur.customGroups.map((g: any) =>
      g.name === 'reddit' ? { ...g, name: '红迪' } : g.name === '🐟 漏网之鱼' ? { ...g, members: [...g.members, '红迪', 'Claude'] } : g,
    )
    expect((await req(`/profiles/${p.id}`, 'PUT', cur)).status).toBe(200)

    // 停用 Steam、删除 reddit 与 Claude 规则、删除指向内置组 AI 的自定义规则
    expect(
      (await req('/rules/custom', 'PUT', [
        { id: 'rs', enabled: false, position: 'head', remark: 'Steam', kind: 'set', rules: 'DOMAIN-SUFFIX,steampowered.com', policy: 'Steam' },
      ])).status,
    ).toBe(200)

    cur = await getProfile(p.id)
    expect(cur.customGroups.map((g: any) => g.name)).toEqual(['✈️ 总代理', '🤖 AI 服务', '🎯 国内直连', '我的测速组', '🇭🇰 香港节点', '🐟 漏网之鱼'])
    // 被删除分组在其他分组里的引用也应一并清理
    expect(cur.customGroups.find((g: any) => g.name === '🐟 漏网之鱼').members).toEqual(['✈️ 总代理', 'DIRECT'])

    // 模拟更新前「无 origin 的手动分组」在其规则首次被删除时也能自动移除
    expect(
      (await req('/rules/custom', 'PUT', [
        { id: 'rleg', enabled: true, position: 'head', remark: '', kind: 'rule', type: 'DOMAIN', value: 'leg.example.com', policy: 'Legacy' },
      ])).status,
    ).toBe(200)
    const rawP = db.data.profiles.find((x) => x.id === p.id)!
    delete rawP.customGroups.find((g) => g.name === 'Legacy')!.origin
    expect((await req('/rules/custom', 'PUT', [])).status).toBe(200)
    expect((await getProfile(p.id)).customGroups.map((g: any) => g.name)).not.toContain('Legacy')
  })

  it('groups-draft 同步未保存的模块 / 地区分组改动与历史遗留未同步规则，恢复规则历史也会同步', async () => {
    const n = await importOne('DraftNode', 3002)
    expect(
      (await req('/rules/custom', 'PUT', [
        { id: 'r1', enabled: true, position: 'head', remark: '', kind: 'rule', type: 'DOMAIN', value: 'a.example.com', policy: 'GroupA' },
      ])).status,
    ).toBe(200)

    // 模拟旧配置尚未包含 GroupA，但多了一个已删除规则的 GroupOld（带 origin）
    const p = (await req('/profiles', 'POST', {
      name: '草稿同步',
      nodeMode: 'pick',
      nodeIds: [n.id],
      addFlags: false,
      regionGroups: false,
      modules: ['ai', 'final'],
      useCustomRules: true,
      groupMode: 'custom',
      knownNodeIds: [n.id],
      customGroups: [
        { id: 'gp', name: '🚀 节点选择', type: 'select', members: [`node:${n.id}`, 'DIRECT'], autoNew: true, filter: '', origin: '🚀 节点选择' },
        { id: 'gai', name: '🤖 AI 服务', type: 'select', members: ['🚀 节点选择'], autoNew: false, filter: '', origin: '🤖 AI 服务' },
        { id: 'gold', name: 'GroupOld', type: 'select', members: ['🚀 节点选择'], autoNew: false, filter: '', origin: 'GroupOld' },
        { id: 'ghk', name: '🇭🇰 香港节点', type: 'url-test', members: [], autoNew: true, filter: '港|HK', origin: '🇭🇰 香港节点' },
        { id: 'gf', name: '🐟 漏网之鱼', type: 'select', members: ['🚀 节点选择'], autoNew: false, filter: '', origin: '🐟 漏网之鱼' },
      ],
    })).json

    // 在编辑页里把模块从 ai 换成 github（未保存），打开 groups-draft
    const draftRes = (await req('/profiles/groups-draft', 'POST', { profile: { ...p, modules: ['github', 'final'] } })).json
    expect(draftRes.groups.map((g: any) => g.name)).toEqual(['🚀 节点选择', '🐱 GitHub', 'GroupA', '🐟 漏网之鱼'])

    // 记录独立的历史快照后清空规则，再从历史恢复包含 GroupA 的版本
    const { commit } = await import('../src/history.ts')
    commit('rules', undefined, '保存 GroupA', [])
    const withA = ((await req('/history?kind=rules')).json as any[]).find((e) => e.summary === '保存 GroupA')
    expect((await req('/rules/custom', 'PUT', [])).status).toBe(200)
    expect(((await req('/profiles')).json as any[]).find((x) => x.id === p.id).customGroups.map((g: any) => g.name)).not.toContain('GroupA')
    expect((await req(`/history/${withA.id}/restore`, 'POST')).status).toBe(200)
    expect(((await req('/profiles')).json as any[]).find((x) => x.id === p.id).customGroups.map((g: any) => g.name)).toContain('GroupA')
  })
})
