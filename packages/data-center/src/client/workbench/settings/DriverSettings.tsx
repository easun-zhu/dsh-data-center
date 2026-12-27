/**
 * 驱动管理: the shared Java runtime and the JDBC drivers listed by database type (an in-memory
 * preview until the Host's `JdbcRegistry` ships, see `JdbcSettings.tsx`), then the Host's driver
 * catalog with the externally loaded packs marked, a form to load a local `node-pack` directory
 * (behind a trust confirmation: a pack is arbitrary Node code running with the plugin's
 * privileges) and an unload action per external node-pack (behind a confirmation too: its sessions
 * are evicted first). JDBC packs appear too, but are unloaded in the JDBC table instead. Pure view
 * over `useDriverRegistry`.
 */
import { useState, type ReactNode } from 'react'
import type { DriverPackSource, DriverPackView } from '../../../shared/types.ts'
import { t } from '../../i18n.ts'
import { ErrorCard } from '../ErrorCard.tsx'
import { driverPackLabel, externalPacks, localised, useDriverRegistry, type DriverRegistry, type SettingsApi } from '../driver-registry.ts'
import { ConfirmDialog } from '../ui.tsx'
import { JdbcSettingsGroups } from './JdbcSettings.tsx'
import { SettingsGroup } from './controls.tsx'
import { canPickDirectory, pickDirectory } from './path-pickers.ts'

type Pending = { readonly kind: 'load'; readonly path: string } | { readonly kind: 'unload'; readonly pack: DriverPackView }

/** Where an external pack came from: a node-pack's directory, or a JDBC pack's JAR count and driver class. */
function sourceText(source: DriverPackSource): string {
  return source.kind === 'node-pack' ? source.path : t('{count} 个 jar · {class}', { count: source.jars.length, class: source.driverClass })
}

function ProductList({ pack }: { readonly pack: DriverPackView }): ReactNode {
  return (
    <>
      {pack.products.map((product) => (
        <span key={product.manifest.id} className="dc-pill" title={product.manifest.id} data-dc-driver-product={product.manifest.id}>{localised(product.manifest.label, product.manifest.id)}</span>
      ))}
    </>
  )
}

function RegistryGroup({ registry }: { readonly registry: DriverRegistry }): ReactNode {
  const [path, setPath] = useState('')
  const [pending, setPending] = useState<Pending>()
  const [notice, setNotice] = useState('')
  const external = externalPacks(registry.packs).length
  const submit = (): void => {
    const trimmed = path.trim()
    if (trimmed === '' || registry.busy !== undefined) return
    setPending({ kind: 'load', path: trimmed })
  }
  const confirm = async (): Promise<void> => {
    const current = pending
    setPending(undefined)
    if (current === undefined) return
    const ok = current.kind === 'load' ? await registry.load(current.path) : await registry.unload(current.pack.id)
    if (!ok) return
    setNotice(current.kind === 'load' ? t('已加载驱动包：{path}', { path: current.path }) : t('已卸载驱动包 {id}。', { id: current.pack.id }))
    if (current.kind === 'load') setPath('')
  }
  return (
    <SettingsGroup title={t('驱动包')} note={t('内置驱动随插件安装；也可以从本地目录加载驱动包（node-pack）。驱动包是任意 Node 代码，会以插件权限运行：只加载你信任的来源。加载后立即出现在连接表单的产品列表里。')}>
      <table className="dc-table" data-dc-driver-packs=""><thead><tr><th className="dc-th">{t('驱动')}</th><th className="dc-th">{t('版本')}</th><th className="dc-th">{t('产品')}</th><th className="dc-th">{t('来源')}</th><th className="dc-th" /></tr></thead><tbody>
        {registry.packs.length === 0 && <tr><td className="dc-td dc-muted" colSpan={5}>{registry.loading ? t('正在读取…') : t('没有已安装的驱动')}</td></tr>}
        {registry.packs.map((pack) => (
          <tr key={pack.id} data-dc-driver-pack={pack.id} data-dc-driver-external={pack.source === undefined ? undefined : ''}>
            <td className="dc-td">{driverPackLabel(pack)} <span className="dc-muted dc-mono">{pack.id}</span></td>
            <td className="dc-td dc-mono">{pack.version}</td>
            <td className="dc-td" style={{ display: 'flex', gap: 4, flexWrap: 'wrap' }}><ProductList pack={pack} /></td>
            <td className="dc-td dc-mono dc-muted" style={{ maxWidth: 220, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }} title={pack.source === undefined ? undefined : sourceText(pack.source)}>
              {pack.source === undefined ? t('内置') : sourceText(pack.source)}
            </td>
            <td className="dc-td">
              {pack.source?.kind === 'node-pack' && (
                <button type="button" className="dc-btn dc-btn-danger" style={{ padding: '0 6px' }} disabled={registry.busy !== undefined} onClick={() => setPending({ kind: 'unload', pack })} data-dc-driver-unload={pack.id}>{t('卸载')}</button>
              )}
            </td>
          </tr>
        ))}
      </tbody></table>
      <div style={{ display: 'flex', gap: 6, alignItems: 'center', marginTop: 6 }} data-dc-driver-load="">
        <input className="dc-input" style={{ flex: 1, minWidth: 0 }} value={path} placeholder={t('本地驱动包目录的绝对路径（package.json 的 dshDataCenter.manifest 提供纯 JSON manifest，入口导出 contribution）')} aria-label={t('驱动包目录')} onChange={(event) => setPath(event.target.value)}
          onKeyDown={(event) => { if (event.key === 'Enter') submit() }} data-dc-driver-path="" />
        {canPickDirectory() && (
          <button type="button" className="dc-btn" data-dc-path-pick="directory" onClick={() => void pickDirectory().then((directory) => { if (directory !== undefined) setPath(directory) })}>{t('浏览…')}</button>
        )}
        <button type="button" className="dc-btn" disabled={path.trim() === '' || registry.busy !== undefined} onClick={submit} data-dc-driver-load-submit="">{registry.busy === path.trim() && registry.busy !== '' ? t('加载中…') : t('加载')}</button>
        <button type="button" className="dc-btn dc-btn-ghost" onClick={() => void registry.reload()} disabled={registry.loading || registry.busy !== undefined} data-dc-driver-reload="">{t('刷新')}</button>
      </div>
      {registry.apiVersion !== undefined && <p className="dc-muted" style={{ margin: 0 }}>{t('驱动 API 版本 {version} · 外置驱动包 {count} 个', { version: registry.apiVersion, count: external })}</p>}
      {notice !== '' && <div className="dc-ok" role="status" data-dc-driver-notice="">{notice}</div>}
      <ErrorCard error={registry.error} testId="data-dc-driver-error" />
      {pending !== undefined && (
        <ConfirmDialog title={pending.kind === 'load' ? t('加载本地驱动包？') : t('卸载驱动包 {id}？', { id: pending.pack.id })} confirmLabel={pending.kind === 'load' ? t('加载') : t('卸载')} cancelLabel={t('取消')} danger
          onConfirm={() => void confirm()} onCancel={() => setPending(undefined)}>
          {pending.kind === 'load'
            ? <>
              <div>{t('将从 {path} 导入驱动包；它的模块级代码会以本插件的权限在 Host 进程中运行。', { path: pending.path })}</div>
              <div className="dc-muted">{t('确认后 Host 会先只读校验静态 manifest 与内容摘要，再导入入口模块（模块级代码此时以本插件权限执行）；只加载你信任的来源。')}</div>
            </>
            : <>
              <div>{t('{name} 的会话会先被断开；使用它的连接在重新加载前无法连接。', { name: driverPackLabel(pending.pack) })}</div>
            </>
          }
        </ConfirmDialog>
      )}
    </SettingsGroup>
  )
}

export function DriverSettings({ api }: { readonly api: SettingsApi | undefined }): ReactNode {
  const registry = useDriverRegistry(api)
  return (
    <div data-dc-settings="drivers" className="dc-settings-body">
      <JdbcSettingsGroups api={api} />
      <div data-dc-driver-registry=""><RegistryGroup registry={registry} /></div>
    </div>
  )
}
