import type { CustomRule } from '../../shared/types.ts'
import { db } from './db.ts'
import { expandCustomRules } from '../../shared/rules-yaml.ts'
import { syncCustomGroups, type GenContext } from './core/generate.ts'

export function genCtx(): GenContext {
  const d = db.data
  return { nodes: d.nodes, subscriptions: d.subscriptions, templates: d.templates, customRules: expandCustomRules(d.customRules), settings: d.settings }
}

/** 收集已启用自定义规则引用到的全部策略名（含规则集展开后的行内策略） */
export function customRulePolicies(list: CustomRule[]): Set<string> {
  return new Set(
    expandCustomRules(list)
      .filter((r) => r.enabled)
      .map((r) => r.policy.trim())
      .filter(Boolean),
  )
}

/** 自定义规则变更后，同步所有启用了自定义规则且处于自定义代理组模式的输出配置 */
export function syncProfilesForRules(prevPolicies: ReadonlySet<string>) {
  const nextPolicies = customRulePolicies(db.data.customRules)
  const removed = new Set([...prevPolicies].filter((p) => !nextPolicies.has(p)))
  const ctx = genCtx()
  for (const p of db.data.profiles) {
    if (p.groupMode === 'custom' && p.customGroups.length && p.useCustomRules) {
      p.customGroups = syncCustomGroups(ctx, p, removed)
    }
  }
}
