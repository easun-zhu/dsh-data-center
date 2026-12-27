/**
 * AI 执行策略: the two policy groups that constrain the AI only — what it may execute and when a
 * run needs approval (the Host's AI policy, effective at the next AI run), and which Standard-mode
 * capabilities the workbench preset mounts into AI conversations. Manual runs in the workbench are
 * not limited by these switches.
 */
import type { ReactNode } from 'react'
import type { AiPolicySettings, PresetCapabilities } from '../../../shared/types.ts'
import { PRESET_CAPABILITIES_DEFAULTS } from '../../../shared/preset-capabilities.ts'
import { t } from '../../i18n.ts'
import { useStoreSelector } from '../../store/react.ts'
import type { PreferencesStore } from '../../store/preferencesStore.ts'
import { SettingsGroup } from './controls.tsx'

type PolicySwitchKey = Exclude<keyof AiPolicySettings, 'presetCapabilities'>

/** The SQL-category switches by audience: what is written, what changes structure, what is risky, and when to ask. Labels translate at call time. */
function policyGroups(): ReadonlyArray<{ readonly key: string; readonly label: string; readonly switches: readonly { readonly key: PolicySwitchKey; readonly label: string }[] }> {
  return [
    { key: 'writes', label: t('写入数据'), switches: [
      { key: 'allowInsert', label: t('允许 AI 执行 INSERT') }, { key: 'allowUpdate', label: t('允许 AI 执行 UPDATE') }, { key: 'allowDelete', label: t('允许 AI 执行 DELETE') },
    ] },
    { key: 'schema', label: t('结构变更'), switches: [
      { key: 'allowCreate', label: t('允许 AI 执行 CREATE') }, { key: 'allowAlter', label: t('允许 AI 执行 ALTER') }, { key: 'allowDrop', label: t('允许 AI 执行 DROP / TRUNCATE') },
    ] },
    { key: 'maintenance', label: t('维护与授权'), switches: [
      { key: 'allowGrant', label: t('允许 AI 执行 GRANT / REVOKE') }, { key: 'allowCall', label: t('允许 AI 调用存储过程 / 函数') },
      { key: 'allowMaintain', label: t('允许 AI 维护操作') }, { key: 'allowOther', label: t('允许 AI 执行无法归类的语句（不建议）') },
    ] },
    { key: 'approval', label: t('审批规则'), switches: [
      { key: 'confirmBeforeRun', label: t('允许的类别执行前仍需审批') }, { key: 'confirmNoWhere', label: t('无 WHERE 的 UPDATE / DELETE 必须审批') },
    ] },
  ]
}

/** The Standard-mode groups the workbench preset mounts, in catalog order; each is one checkbox bound to `presetCapabilities`. */
function capabilitySwitches(): readonly { readonly key: keyof PresetCapabilities; readonly label: string }[] {
  return [
    { key: 'shell', label: t('Shell（pwsh / bash）') }, { key: 'files', label: t('文件读写与搜索') }, { key: 'skills', label: t('Skills') },
    { key: 'web', label: t('联网搜索 / 抓取') }, { key: 'subagents', label: t('子代理') }, { key: 'planMode', label: t('Plan mode') },
    { key: 'compaction', label: t('上下文自动压缩') }, { key: 'automation', label: t('目标 / 后台任务 / 定时任务') },
    { key: 'agentContext', label: t('仓库指令（AGENTS.md 等）与时间上下文') }, { key: 'interaction', label: t('向用户提问、待办清单与进度更新') },
    { key: 'extras', label: t('cordis 检查、present、文档工具与插件管理') },
  ]
}

export function AiPolicySettings({ preferences }: { readonly preferences: PreferencesStore }): ReactNode {
  const policy = useStoreSelector(preferences.store, (state) => state.policy)
  const saving = useStoreSelector(preferences.store, (state) => state.saving)
  if (policy === undefined) return <p className="dc-muted" style={{ margin: 0 }}>{t('正在读取设置…')}</p>
  // The Host fills the defaults before handing a policy out; the guard only keeps an older Host answer renderable.
  const capabilities: PresetCapabilities = policy.presetCapabilities ?? PRESET_CAPABILITIES_DEFAULTS
  return (
    <div data-dc-settings="ai" className="dc-settings-body">
      <p className="dc-muted" style={{ margin: 0 }}>{t('以下开关只限制 AI。你在工作台手动执行不受这些开关限制，但仍受连接只读设置和数据库账号权限约束。')}</p>
      <p className="dc-muted" style={{ margin: 0 }}>{t('策略存放在本机，修改后立即作用于下一次 AI 执行，不需要重载插件。')}{t('当前修订 {revision}。', { revision: policy.revision })}{saving ? ` · ${t('保存中…')}` : ''}</p>
      {policyGroups().map((group) => (
        <SettingsGroup key={group.key} title={group.label} testId={`policy-${group.key}`}>
          {group.switches.map(({ key, label }) => (
            <label key={key} style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '3px 0' }}>
              <input type="checkbox" checked={policy[key]} disabled={saving} data-dc-policy-switch={key}
                onChange={(event) => { void preferences.savePolicy({ [key]: event.target.checked }) }} />
              <span>{label}</span>
            </label>
          ))}
        </SettingsGroup>
      ))}
      <SettingsGroup title={t('工作台预设能力')} note={t('控制 Database workbench 预设给 AI 对话挂载哪些 Standard 模式能力；DBA 人设与 db_* 工具始终开启。修改后对新对话立即生效，已打开的对话重新打开后生效，不需要重启。')} testId="preset">
        {capabilitySwitches().map(({ key, label }) => (
          <label key={key} style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '3px 0' }}>
            <input type="checkbox" checked={capabilities[key]} disabled={saving} data-dc-preset-capability={key}
              onChange={(event) => { void preferences.savePolicy({ presetCapabilities: { ...capabilities, [key]: event.target.checked } }) }} />
            <span>{t(label)}</span>
          </label>
        ))}
      </SettingsGroup>
    </div>
  )
}
