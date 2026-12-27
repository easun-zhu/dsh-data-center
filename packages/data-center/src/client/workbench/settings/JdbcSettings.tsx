/**
 * JDBC groups of the 驱动 dialog (design: docs/JDBC驱动接入设计-2026-12-26.md §2): the shared Java
 * runtime row that opens the Java-runtime dialog (directory, JVM options, running JVMs), and the
 * JDBC drivers listed by database type with the add / edit / unload flows and the "new custom
 * database" form. Every action goes through `useJdbcSettings`, an in-memory PREVIEW until the
 * Host's `JdbcRegistry` ships; the preview notice in the table group says so on screen.
 */
import { useEffect, useState, type ReactNode } from 'react'
import { t } from '../../i18n.ts'
import { ConfirmDialog, Modal, ui } from '../ui.tsx'
import { NumberInput, SettingsGroup } from './controls.tsx'
import { canPickDirectory, canPickFiles, mergePathLines, pickDirectory, pickFiles } from './path-pickers.ts'
import {
  formatJdbcProperties, jdbcDriverName, jdbcText, parseJdbcProperties, useJdbcSettings,
  type JdbcCompatModeView, type JdbcDriverInput, type JdbcDriverView, type JdbcFamilyView, type JdbcJarCandidate, type JdbcSettings, type JavaRuntimeView, type JavaSettings,
} from './jdbc-settings.ts'

const LABEL_WIDTH = 96

function Field({ label, children }: { readonly label: string; readonly children: ReactNode }): ReactNode {
  return (
    <label style={ui.row}>
      <span className="dc-label" style={{ width: LABEL_WIDTH }}>{label}</span>
      {children}
    </label>
  )
}

function javaSourceLabel(source: JavaRuntimeView['source']): string {
  switch (source) {
    case 'setting': return t('指定目录')
    case 'driver-override': return t('驱动覆盖')
    case 'JAVA_HOME': return 'JAVA_HOME'
    case 'PATH': return 'PATH'
    case 'common-dir': return t('常见安装目录')
    default: return t('未找到 Java')
  }
}

/** The one-line verdict of a Java runtime view: where it came from, what it is, or what is wrong. */
function javaSummary(java: JavaRuntimeView): { readonly tone: 'ok' | 'error'; readonly text: string } {
  const source = javaSourceLabel(java.source)
  if (!java.ok) {
    const problem = java.problem === 'too-old' ? t('Java {version} 版本过低（需要 11 或更高版本）', { version: java.version ?? '' }) : t('未找到 Java（需要 11 或更高版本）')
    return { tone: 'error', text: `${source}: ${problem}` }
  }
  return { tone: 'ok', text: `${source}: ${[java.vendor, java.version].filter(Boolean).join(' ')} · ${java.javaHome ?? ''}` }
}

function jvmStateLabel(state: 'running' | 'starting' | 'idle'): string {
  return state === 'running' ? t('运行中') : state === 'starting' ? t('启动中') : t('空闲')
}

// ---- Java runtime ------------------------------------------------------------------------------------

function JavaRuntimeDialog({ jdbc, onClose }: { readonly jdbc: JdbcSettings; readonly onClose: () => void }): ReactNode {
  const { javaSettings, jvms, drivers } = jdbc.view
  const [home, setHome] = useState(javaSettings.javaHome ?? '')
  const [result, setResult] = useState<JavaRuntimeView>()
  useEffect(() => { setHome(javaSettings.javaHome ?? '') }, [javaSettings.javaHome])
  const summary = javaSummary(result ?? jdbc.view.java)
  const commit = (patch: Partial<JavaSettings>): void => { void jdbc.saveJava({ ...javaSettings, ...patch }) }
  const commitHome = (): void => { if (home !== (javaSettings.javaHome ?? '')) commit({ javaHome: home }) }
  const test = async (): Promise<void> => { setResult(await jdbc.testJava(javaSettings.mode === 'manual' ? home : undefined)) }
  return (
    <Modal title={t('Java 运行时')} onClose={onClose} width={560} testId="java-runtime">
      <div className="dc-settings-body">
        <SettingsGroup title={t('Java 目录')}>
          <label style={ui.row}>
            <input type="radio" name="dc-java-mode" checked={javaSettings.mode === 'auto'} onChange={() => commit({ mode: 'auto' })} data-dc-java-mode="auto" />
            <span>{t('自动检测（推荐）')}</span>
            <span className="dc-muted">{t('按 JAVA_HOME → PATH → 常见安装目录查找')}</span>
          </label>
          <div style={ui.row}>
            <label style={{ ...ui.row, flex: 'none' }}>
              <input type="radio" name="dc-java-mode" checked={javaSettings.mode === 'manual'} onChange={() => commit({ mode: 'manual', javaHome: home })} data-dc-java-mode="manual" />
              <span>{t('指定目录')}</span>
            </label>
            <input type="text" className="dc-input dc-mono" style={{ flex: 1, minWidth: 0 }} value={home} disabled={javaSettings.mode !== 'manual'} placeholder={t('目录里必须有 bin/java（Windows 为 java.exe）')}
              aria-label={t('Java 目录')} data-dc-java-field="javaHome" data-dc-modal-autofocus={javaSettings.mode === 'manual' ? '' : undefined}
              onChange={(event) => setHome(event.target.value)} onBlur={commitHome}
              onKeyDown={(event) => { if (event.key === 'Enter') { event.preventDefault(); commitHome() } else if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); setHome(javaSettings.javaHome ?? '') } }} />
            {canPickDirectory() && (
              <button type="button" className="dc-btn" disabled={javaSettings.mode !== 'manual'} data-dc-path-pick="directory"
                onClick={() => void pickDirectory().then((directory) => { if (directory !== undefined) { setHome(directory); commit({ mode: 'manual', javaHome: directory }) } })}>{t('浏览…')}</button>
            )}
          </div>
          <div style={{ ...ui.row, gap: 8 }}>
            <button type="button" className="dc-btn" disabled={jdbc.busy !== undefined} onClick={() => void test()} data-dc-java-test="">{jdbc.busy === 'test-java' ? t('测试中…') : t('测试')}</button>
            <span className={summary.tone === 'ok' ? 'dc-ok' : 'dc-error'} data-dc-java-result={summary.tone} style={{ flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }} title={summary.text}>{summary.text}</span>
          </div>
        </SettingsGroup>
        <SettingsGroup title={t('JVM 参数')}>
          <label style={ui.row}>
            <span className="dc-label" style={{ width: LABEL_WIDTH }}>{t('最大堆内存（MB）')}</span>
            <NumberInput value={javaSettings.maxHeapMb} min={128} max={8192} onCommit={(value) => commit({ maxHeapMb: value })} testId="maxHeapMb" dataAttribute="data-dc-java-field" ariaLabel={t('最大堆内存（MB）')} />
            <span className="dc-muted">{t('每个 JVM 的 -Xmx 上限；驱动各自一个 JVM，这是上限不是预占。')}</span>
          </label>
          <label style={ui.row}>
            <span className="dc-label" style={{ width: LABEL_WIDTH }}>{t('空闲退出（分钟）')}</span>
            <NumberInput value={javaSettings.idleMinutes} min={1} max={240} onCommit={(value) => commit({ idleMinutes: value })} testId="idleMinutes" dataAttribute="data-dc-java-field" ariaLabel={t('空闲退出（分钟）')} />
            <span className="dc-muted">{t('某个 JVM 没有会话超过这个时间就自行退出，下次使用时再启动。')}</span>
          </label>
        </SettingsGroup>
        <SettingsGroup title={t('运行中的 JVM')} note={t('每个驱动组一个进程：数据库类型、驱动版本、Java 目录、JVM 选项都相同的驱动共用一个；驱动类只加载一次。')} testId="jvms">
          {jvms.length === 0
            ? <p className="dc-muted" style={{ margin: 0 }} data-dc-jvm-empty="">{t('没有运行中的 JVM（首次连接时按需启动）')}</p>
            : (
              <table className="dc-table" data-dc-jvm-table=""><thead><tr><th className="dc-th">JVM</th><th className="dc-th">{t('驱动')}</th><th className="dc-th">{t('状态')}</th><th className="dc-th">{t('内存')}</th><th className="dc-th">PID</th></tr></thead><tbody>
                {jvms.map((jvm, index) => (
                  <tr key={jvm.key} data-dc-jvm-row={index}>
                    <td className="dc-td dc-mono">#{index + 1}</td>
                    <td className="dc-td">{jvm.driverIds.map((id) => drivers.find((driver) => driver.id === id)).filter((driver) => driver !== undefined).map((driver) => jdbcDriverName(driver!)).join(' · ')}</td>
                    <td className="dc-td">{jvmStateLabel(jvm.state)}</td>
                    <td className="dc-td dc-mono">{jvm.rssMb !== undefined ? t('{mb} MB', { mb: jvm.rssMb }) : ''}</td>
                    <td className="dc-td dc-mono">{jvm.pid ?? ''}</td>
                  </tr>
                ))}
              </tbody></table>
            )}
        </SettingsGroup>
        <div style={{ ...ui.row, justifyContent: 'flex-end', gap: 6 }}>
          <button type="button" className="dc-btn dc-btn-ghost" onClick={() => commit({ mode: 'auto', javaHome: undefined, maxHeapMb: 512, idleMinutes: 5 })} data-dc-java-reset="">{t('恢复默认')}</button>
          <button type="button" className="dc-btn" onClick={onClose} data-dc-java-close="">{t('关闭')}</button>
        </div>
      </div>
    </Modal>
  )
}

function JdbcRuntimeGroup({ jdbc }: { readonly jdbc: JdbcSettings }): ReactNode {
  const [open, setOpen] = useState(false)
  const summary = javaSummary(jdbc.view.java)
  const running = jdbc.view.jvms.filter((jvm) => jvm.state === 'running')
  const totalMb = running.reduce((sum, jvm) => sum + (jvm.rssMb ?? 0), 0)
  return (
    <SettingsGroup title={t('Java 运行时')} note={t('所有 JDBC 驱动共用的 Java；单个驱动可以在高级选项里覆盖。')} testId="java-runtime">
      <div style={{ ...ui.row, gap: 8 }} data-dc-jdbc-java="">
        <span className={summary.tone === 'ok' ? 'dc-ok' : 'dc-error'} data-dc-jdbc-java-status={summary.tone} style={{ flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }} title={summary.text}>{summary.text}</span>
        <button type="button" className="dc-btn" disabled={jdbc.busy !== undefined} onClick={() => void jdbc.testJava(undefined)} data-dc-jdbc-java-test="">{jdbc.busy === 'test-java' ? t('测试中…') : t('测试')}</button>
        <button type="button" className="dc-btn" onClick={() => setOpen(true)} data-dc-jdbc-java-open="">{t('配置…')}</button>
      </div>
      {running.length > 0 && <p className="dc-muted" style={{ margin: 0 }} data-dc-jdbc-java-summary="">{t('{running} 个 JVM 运行中 · 共 {mb} MB', { running: running.length, mb: totalMb })}</p>}
      {open && <JavaRuntimeDialog jdbc={jdbc} onClose={() => setOpen(false)} />}
    </SettingsGroup>
  )
}

// ---- JDBC drivers by database type -----------------------------------------------------------------

function statusBadge(driver: JdbcDriverView | undefined, java: JavaRuntimeView): ReactNode {
  if (driver === undefined) return <span className="dc-muted">—</span>
  if (!driver.enabled) return <span className="dc-muted" data-dc-jdbc-status="disabled">{t('已停用')}</span>
  if (driver.status === 'needs-confirm') return <span className="dc-warn" data-dc-jdbc-status="needs-confirm" title={t('jar 文件在信任之后发生了变化，请重新识别并确认。')}>{t('需要重新确认')}</span>
  if (!java.ok) return <span className="dc-error" data-dc-jdbc-status="java-missing">{t('缺少 Java')}</span>
  return <span className="dc-ok" data-dc-jdbc-status="ready" title={t('就绪')}>✓</span>
}

type FormMode =
  | { readonly kind: 'add'; readonly family: JdbcFamilyView }
  | { readonly kind: 'edit'; readonly driver: JdbcDriverView }
  | { readonly kind: 'new' }

function JdbcDriversGroup({ jdbc }: { readonly jdbc: JdbcSettings }): ReactNode {
  const { families, drivers, compatModes, java, jvms } = jdbc.view
  const [form, setForm] = useState<FormMode>()
  const [unloading, setUnloading] = useState<JdbcDriverView>()
  const [notice, setNotice] = useState('')
  const running = jvms.filter((jvm) => jvm.state === 'running').length
  const compatLabel = (presetId: string): string => jdbcText(compatModes.find((mode) => mode.id === presetId)?.label, presetId)
  const unload = async (driver: JdbcDriverView): Promise<void> => {
    setUnloading(undefined)
    await jdbc.remove(driver.id)
    setNotice(t('已卸载 {name}；它的 JVM 已退出，引用它的连接记录保留。', { name: jdbcDriverName(driver) }))
  }
  return (
    <SettingsGroup title={t('JDBC 驱动（按数据库）')} note={t('按数据库类型组织：内置类型可以附加 JDBC 连接方式，自定义类型只有 JDBC。每个驱动各自一个 JVM（同类型、同版本、同 Java 目录、同 JVM 选项的共用），驱动类只加载一次。')} testId="jdbc">
      <div className="dc-warn" role="status" data-dc-jdbc-preview="">{t('预览：JDBC 接入尚未实现，这里的改动不会保存。')}</div>
      <table className="dc-table" data-dc-jdbc-table=""><thead><tr><th className="dc-th">{t('数据库')}</th><th className="dc-th">{t('原生')}</th><th className="dc-th">{t('JDBC 驱动')}</th><th className="dc-th">{t('状态')}</th><th className="dc-th" /></tr></thead><tbody>
        {families.map((family) => {
          const own = drivers.filter((driver) => driver.familyId === family.id)
          const rows: readonly (JdbcDriverView | undefined)[] = own.length === 0 ? [undefined] : own
          return rows.map((driver, index) => (
            <tr key={driver?.id ?? `${family.id}:empty`} data-dc-jdbc-family={family.id} data-dc-jdbc-driver={driver?.id}>
              {index === 0 && (
                <td className="dc-td" rowSpan={rows.length}>
                  {family.badge !== undefined && <span className="dc-pill" style={{ borderColor: family.badge.color, color: family.badge.color, marginRight: 6 }}>{family.badge.code}</span>}
                  {jdbcText(family.label)}
                </td>
              )}
              {index === 0 && <td className="dc-td dc-muted" rowSpan={rows.length}>{family.builtIn ? t('内置') : '—'}</td>}
              <td className="dc-td">
                {driver === undefined
                  ? <span className="dc-muted">{t('未配置')}</span>
                  : (
                    <>
                      <span className="dc-mono" data-dc-jdbc-driver-name="">{jdbcDriverName(driver)}</span>
                      <span className="dc-muted"> · {t('{count} 个 jar', { count: driver.jars.length })}</span>
                      {!family.builtIn && <span className="dc-pill" style={{ marginLeft: 6 }} title={jdbcText(compatModes.find((mode) => mode.id === driver.presetId)?.hint)}>{compatLabel(driver.presetId)}</span>}
                      <div className="dc-muted dc-mono dc-jdbc-path" title={driver.jars.map((jar) => jar.path).join('\n')}>{driver.jars[0]?.path ?? ''}{driver.jars.length > 1 ? ` +${driver.jars.length - 1}` : ''}</div>
                    </>
                  )}
              </td>
              <td className="dc-td">{statusBadge(driver, java)}</td>
              <td className="dc-td" style={{ textAlign: 'right' }}>
                {driver === undefined
                  ? <button type="button" className="dc-btn" onClick={() => setForm({ kind: 'add', family })} data-dc-jdbc-add={family.id}>{t('添加')}</button>
                  : (
                    <>
                      {index === 0 && <button type="button" className="dc-btn dc-btn-ghost" title={t('再添加一个版本')} onClick={() => setForm({ kind: 'add', family })} data-dc-jdbc-add={family.id}>+ {t('添加')}</button>}
                      {' '}
                      <button type="button" className="dc-btn" onClick={() => setForm({ kind: 'edit', driver })} data-dc-jdbc-edit={driver.id}>{t('编辑')}</button>
                      {' '}
                      <button type="button" className="dc-btn dc-btn-danger" onClick={() => setUnloading(driver)} data-dc-jdbc-unload={driver.id}>{t('卸载')}</button>
                    </>
                  )}
              </td>
            </tr>
          ))
        })}
      </tbody></table>
      <div style={{ ...ui.row, gap: 10 }}>
        <button type="button" className="dc-btn" onClick={() => setForm({ kind: 'new' })} data-dc-jdbc-new="">+ {t('新建自定义数据库')}</button>
        <span className="dc-muted" style={{ flex: 1, textAlign: 'right' }} data-dc-jdbc-summary="">{t('已配置 {count} 个 JDBC 驱动 · {running} 个 JVM 运行中', { count: drivers.length, running })}</span>
      </div>
      {notice !== '' && <div className="dc-ok" role="status" data-dc-jdbc-notice="">{notice}</div>}
      {form !== undefined && (
        <JdbcDriverForm jdbc={jdbc} mode={form} onClose={() => setForm(undefined)}
          onSaved={(driver) => { setForm(undefined); setNotice(t('已保存 {name}（预览：不会持久化）', { name: jdbcDriverName(driver) })) }} />
      )}
      {unloading !== undefined && (
        <ConfirmDialog title={t('卸载 JDBC 驱动 {name}？', { name: jdbcDriverName(unloading) })} confirmLabel={t('卸载')} cancelLabel={t('取消')} danger
          onConfirm={() => void unload(unloading)} onCancel={() => setUnloading(undefined)}>
          <div>{t('{name} 的会话会先被断开，所属 JVM 随之退出；引用它的连接记录保留，但标为「驱动已卸载」，重新添加后可继续使用。', { name: jdbcDriverName(unloading) })}</div>
        </ConfirmDialog>
      )}
    </SettingsGroup>
  )
}

// ---- The add / edit / new-custom-database form --------------------------------------------------------

/** The JAR text area and the identify row; the only place driver classes get "loaded" (preview: simulated by the parent). */
function JarField({ jdbc, jars, onJars, identified, driverClass, onDriverClass, identifyProblem, onIdentify, sample, autofocus }: {
  readonly jdbc: JdbcSettings
  readonly jars: string
  readonly onJars: (value: string) => void
  readonly identified: JdbcJarCandidate | undefined
  readonly driverClass: string
  readonly onDriverClass: (value: string) => void
  readonly identifyProblem: string
  readonly onIdentify: () => Promise<void>
  readonly sample: JdbcJarCandidate | undefined
  readonly autofocus: boolean
}): ReactNode {
  return (
    <SettingsGroup title={t('驱动 jar')} note={t('用「选择文件…」多选 jar，或每行粘贴一个绝对路径；jar 是任意代码，保存前会先只读识别，信任确认之后才在独立的 JVM 里测试加载。')}>
      <textarea className="dc-input dc-mono" rows={2} style={{ width: '100%' }} value={jars} placeholder="C:\drivers\connector.jar" aria-label={t('驱动 jar')}
        data-dc-jdbc-field="jars" data-dc-modal-autofocus={autofocus ? '' : undefined} onChange={(event) => onJars(event.target.value)} />
      <div style={{ ...ui.row, gap: 8 }}>
        {canPickFiles() && (
          <button type="button" className="dc-btn" data-dc-path-pick="files"
            onClick={() => void pickFiles({ accept: '.jar', multiple: true }).then((paths) => { if (paths.length > 0) onJars(mergePathLines(jars, paths)) })}>{t('选择文件…')}</button>
        )}
        <button type="button" className="dc-btn" disabled={jdbc.busy !== undefined} onClick={() => void onIdentify()} data-dc-jdbc-identify="">{jdbc.busy === 'inspect' ? t('识别中…') : t('识别')}</button>
        {identified === undefined
          ? identifyProblem !== '' && <span className="dc-error" data-dc-jdbc-identify-problem="">{identifyProblem}</span>
          : <span className="dc-ok" data-dc-jdbc-identified={driverClass}>{t('识别到 {title} {version} · {class}', { title: identified.title, version: identified.driverVersion, class: driverClass })}</span>}
      </div>
      {identified !== undefined && identified.classes.length > 1 && (
        <Field label={t('驱动类')}>
          <select className="dc-input dc-mono" style={{ flex: 1 }} value={driverClass} onChange={(event) => onDriverClass(event.target.value)} data-dc-jdbc-field="driverClass">
            {identified.classes.map((candidate) => <option key={candidate} value={candidate}>{candidate}</option>)}
          </select>
        </Field>
      )}
    </SettingsGroup>
  )
}

function JdbcDriverForm({ jdbc, mode, onClose, onSaved }: { readonly jdbc: JdbcSettings; readonly mode: FormMode; readonly onClose: () => void; readonly onSaved: (driver: JdbcDriverView) => void }): ReactNode {
  const { families, compatModes } = jdbc.view
  const editing = mode.kind === 'edit' ? mode.driver : undefined
  const family: JdbcFamilyView | undefined = mode.kind === 'add' ? mode.family : mode.kind === 'edit' ? families.find((candidate) => candidate.id === mode.driver.familyId) : undefined
  const [label, setLabel] = useState('')
  const [presetId, setPresetId] = useState(editing?.presetId ?? family?.presetId ?? compatModes[0]?.id ?? '')
  // The preset (the compatibility mode for a custom database, the family otherwise) decides the URL template, the port, the allowlist and what identify reports.
  const preset: JdbcCompatModeView | JdbcFamilyView | undefined = mode.kind === 'new' ? compatModes.find((candidate) => candidate.id === presetId) : family
  const [jars, setJars] = useState(editing?.jars.map((jar) => jar.path).join('\n') ?? '')
  const [identified, setIdentified] = useState<JdbcJarCandidate | undefined>(editing === undefined ? undefined : { driverClass: editing.driverClass, driverVersion: editing.driverVersion, title: editing.driverTitle, classes: [editing.driverClass] })
  const [driverClass, setDriverClass] = useState(editing?.driverClass ?? '')
  const [urlTemplate, setUrlTemplate] = useState(editing?.urlTemplate ?? preset?.urlTemplate ?? '')
  const [port, setPort] = useState(String(editing?.defaultPort ?? preset?.defaultPort ?? ''))
  const [properties, setProperties] = useState(editing === undefined ? formatJdbcProperties(preset?.propertyDefaults ?? {}) : formatJdbcProperties(editing.properties))
  const [javaMode, setJavaMode] = useState<'global' | 'manual'>(editing?.javaHome === undefined ? 'global' : 'manual')
  const [javaHome, setJavaHome] = useState(editing?.javaHome ?? '')
  const [jvmOptions, setJvmOptions] = useState(editing?.jvmOptions.join('\n') ?? '')
  const [loadResult, setLoadResult] = useState<{ readonly ok: boolean; readonly text: string }>()
  const [identifyProblem, setIdentifyProblem] = useState('')
  const [problem, setProblem] = useState('')
  const jarList = jars.split('\n').map((path) => path.trim()).filter((path) => path !== '')
  const title = mode.kind === 'new'
    ? t('新建自定义数据库')
    : mode.kind === 'edit'
      ? t('编辑 JDBC 驱动 — {name}', { name: jdbcDriverName(editing!) })
      : t('添加 JDBC 驱动 — {family}', { family: jdbcText(family!.label) })
  const canSave = jarList.length > 0 && driverClass !== '' && urlTemplate.trim() !== '' && (mode.kind !== 'new' || label.trim() !== '')
  const pickPreset = (id: string, next: JdbcCompatModeView | undefined): void => {
    setPresetId(id)
    setUrlTemplate(next?.urlTemplate ?? '')
    setPort(next?.defaultPort === undefined ? '' : String(next.defaultPort))
    setProperties(formatJdbcProperties(next?.propertyDefaults ?? {}))
    setIdentified(undefined)
    setDriverClass('')
    setLoadResult(undefined)
  }
  const buildInput = (): JdbcDriverInput => ({
    id: editing?.id,
    familyId: mode.kind === 'new' ? `custom-${label.trim().toLowerCase().replace(/[^a-z0-9]+/g, '-')}` : family!.id,
    familyLabel: mode.kind === 'new' ? label.trim() : undefined,
    presetId, driverClass, driverVersion: identified?.driverVersion ?? '', driverTitle: identified?.title ?? driverClass,
    jars: jarList, urlTemplate: urlTemplate.trim(), defaultPort: port.trim() === '' ? undefined : Number(port),
    properties: parseJdbcProperties(properties),
    javaHome: javaMode === 'manual' && javaHome.trim() !== '' ? javaHome.trim() : undefined,
    jvmOptions: jvmOptions.split('\n').map((option) => option.trim()).filter((option) => option !== ''),
  })
  const identify = async (): Promise<void> => {
    setLoadResult(undefined)
    const paths = jars.split('\n').map((path) => path.trim()).filter((path) => path !== '')
    const result = await jdbc.inspect(paths, preset?.sample)
    if (!result.ok || result.candidate === undefined) {
      setIdentified(undefined)
      setDriverClass('')
      setIdentifyProblem(result.problem === 'empty' ? t('请先填写驱动 jar') : result.problem === 'not-jar' ? t('路径必须以 .jar 结尾') : t('没有在 jar 里找到 java.sql.Driver 实现'))
      return
    }
    setIdentified(result.candidate)
    setDriverClass(result.candidate.driverClass)
    setIdentifyProblem('')
  }
  const testLoad = async (): Promise<void> => {
    setProblem('')
    const result = await jdbc.testLoad(buildInput())
    setLoadResult(result.ok
      ? { ok: true, text: t('加载成功：驱动可实例化，接受 {url}', { url: result.url ?? '' }) }
      : { ok: false, text: t('加载失败：{message}', { message: result.problem ?? '' }) })
  }
  const save = async (): Promise<void> => {
    setProblem('')
    if (mode.kind === 'new' && families.some((candidate) => candidate.id === `custom-${label.trim().toLowerCase().replace(/[^a-z0-9]+/g, '-')}`)) {
      setProblem(t('已经有同名的自定义数据库'))
      return
    }
    onSaved(await jdbc.save(buildInput()))
  }
  return (
    <Modal title={title} onClose={onClose} width={640} testId="jdbc-form">
      <div className="dc-settings-body">
        {mode.kind === 'new' && (
          <SettingsGroup title={t('数据库')}>
            <Field label={t('显示名')}>
              <input type="text" className="dc-input" style={{ flex: 1, minWidth: 0 }} value={label} maxLength={32} data-dc-jdbc-field="label" data-dc-modal-autofocus="" onChange={(event) => setLabel(event.target.value)} />
            </Field>
            <div style={{ ...ui.row, alignItems: 'flex-start' }}>
              <span className="dc-label" style={{ width: LABEL_WIDTH, paddingTop: 4 }}>{t('兼容模式')}</span>
              <div role="radiogroup" aria-label={t('兼容模式')} style={{ flex: 1, display: 'flex', flexDirection: 'column', gap: 4 }} data-dc-jdbc-presets="">
                {compatModes.map((candidate) => (
                  <label key={candidate.id} style={{ display: 'flex', gap: 6, alignItems: 'baseline' }}>
                    <input type="radio" name="dc-jdbc-preset" value={candidate.id} checked={presetId === candidate.id} onChange={() => pickPreset(candidate.id, candidate)} data-dc-jdbc-preset={candidate.id} />
                    <span>{jdbcText(candidate.label)} <span className="dc-muted">{jdbcText(candidate.hint)}</span></span>
                  </label>
                ))}
              </div>
            </div>
          </SettingsGroup>
        )}
        <JarField jdbc={jdbc} jars={jars} onJars={setJars} identified={identified} driverClass={driverClass} onDriverClass={setDriverClass} identifyProblem={identifyProblem} onIdentify={identify} sample={preset?.sample} autofocus={mode.kind !== 'new'} />
        <SettingsGroup title={t('连接')}>
          <Field label={t('URL 模板')}>
            <input type="text" className="dc-input dc-mono" style={{ flex: 1, minWidth: 0 }} value={urlTemplate} data-dc-jdbc-field="urlTemplate" onChange={(event) => setUrlTemplate(event.target.value)} />
          </Field>
          <p className="dc-muted" style={{ paddingLeft: LABEL_WIDTH, margin: 0 }}>{t('占位符：{host} {port} {database} {service}；模板决定连接表单的字段。')}</p>
          <Field label={t('默认端口')}>
            <input type="text" className="dc-input dc-mono" inputMode="numeric" style={{ width: 110 }} value={port} data-dc-jdbc-field="port" onChange={(event) => setPort(event.target.value.replace(/\D/g, ''))} />
          </Field>
          <div style={{ ...ui.row, alignItems: 'flex-start' }}>
            <span className="dc-label" style={{ width: LABEL_WIDTH, paddingTop: 6 }}>{t('连接属性')}</span>
            <div style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', gap: 4 }}>
              <div style={{ display: 'flex', gap: 4, flexWrap: 'wrap' }} data-dc-jdbc-allowlist="">
                {(preset?.propertyAllowlist ?? []).map((key) => <span key={key} className="dc-pill dc-mono">{key}</span>)}
                {(preset?.propertyAllowlist.length ?? 0) === 0 && <span className="dc-muted">{t('通用模式允许任意属性')}</span>}
              </div>
              <textarea className="dc-input dc-mono" rows={3} style={{ width: '100%' }} value={properties} placeholder={t('每行 key=value')} aria-label={t('连接属性')} data-dc-jdbc-field="properties" onChange={(event) => setProperties(event.target.value)} />
            </div>
          </div>
        </SettingsGroup>
        <SettingsGroup title={t('高级')}>
          <div style={ui.row}>
            <span className="dc-label" style={{ width: LABEL_WIDTH }}>{t('Java 运行时')}</span>
            <label style={ui.row}><input type="radio" name="dc-jdbc-java" checked={javaMode === 'global'} onChange={() => setJavaMode('global')} data-dc-jdbc-java-mode="global" /> {t('使用全局设置')}</label>
            <label style={ui.row}><input type="radio" name="dc-jdbc-java" checked={javaMode === 'manual'} onChange={() => setJavaMode('manual')} data-dc-jdbc-java-mode="manual" /> {t('指定目录')}</label>
          </div>
          {javaMode === 'manual' && (
            <Field label=" ">
              <input type="text" className="dc-input dc-mono" style={{ flex: 1, minWidth: 0 }} value={javaHome} data-dc-jdbc-field="javaHome" aria-label={t('Java 目录')} onChange={(event) => setJavaHome(event.target.value)} />
              {canPickDirectory() && (
                <button type="button" className="dc-btn" data-dc-path-pick="directory" onClick={() => void pickDirectory().then((directory) => { if (directory !== undefined) setJavaHome(directory) })}>{t('浏览…')}</button>
              )}
            </Field>
          )}
          <div style={{ ...ui.row, alignItems: 'flex-start' }}>
            <span className="dc-label" style={{ width: LABEL_WIDTH, paddingTop: 6 }}>{t('JVM 选项')}</span>
            <div style={{ flex: 1, minWidth: 0 }}>
              <textarea className="dc-input dc-mono" rows={2} style={{ width: '100%' }} value={jvmOptions} placeholder={t('每行一个，例如 -Duser.timezone=UTC')} aria-label={t('JVM 选项')} data-dc-jdbc-field="jvmOptions" onChange={(event) => setJvmOptions(event.target.value)} />
              <p className="dc-muted" style={{ margin: 0 }}>{t('追加在默认参数之后，只作用于这个驱动的 JVM；和全局 Java 目录或 JVM 选项不同的驱动会独立成一个 JVM。')}</p>
            </div>
          </div>
        </SettingsGroup>
        {loadResult !== undefined && <div className={loadResult.ok ? 'dc-ok' : 'dc-error'} role="status" data-dc-jdbc-load-result={loadResult.ok ? 'ok' : 'failed'}>{loadResult.text}</div>}
        {problem !== '' && <div className="dc-error" role="alert" data-dc-jdbc-form-problem="">{problem}</div>}
        <div style={{ ...ui.row, justifyContent: 'flex-end', gap: 6 }}>
          <button type="button" className="dc-btn" onClick={onClose} data-dc-jdbc-cancel="">{t('取消')}</button>
          <button type="button" className="dc-btn" disabled={identified === undefined || jdbc.busy !== undefined} onClick={() => void testLoad()} data-dc-jdbc-test-load="">{jdbc.busy === 'test-load' ? t('加载中…') : t('测试加载')}</button>
          <button type="button" className="dc-btn dc-btn-primary" disabled={!canSave || jdbc.busy !== undefined} onClick={() => void save()} data-dc-jdbc-save="">{t('保存')}</button>
        </div>
      </div>
    </Modal>
  )
}

/** Both JDBC groups of the 驱动 dialog; the Host-backed node-pack group renders after them. */
export function JdbcSettingsGroups(): ReactNode {
  const jdbc = useJdbcSettings()
  return (
    <>
      <JdbcRuntimeGroup jdbc={jdbc} />
      <JdbcDriversGroup jdbc={jdbc} />
    </>
  )
}
