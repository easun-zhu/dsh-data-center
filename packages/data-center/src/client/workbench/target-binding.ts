/**
 * Target binding rules for SQL tabs (design §8.2). A tab executes against exactly its own
 * `targetRef`; the toolbar dropdown explicitly rewrites it when the user chooses a connection, while
 * sidebar selection only decides what new tabs inherit. These pure helpers decide, from the current
 * connection list, whether a tab's target is still usable and what the UI should say when it is not.
 * Nothing here guesses a replacement connection.
 */
import type { ConnectionView, EditorTabRecord, TargetRequest } from '../../shared/types.ts'
import type { TargetSnapshot } from '../../shared/types.ts'
import { FEATURE_SLICES } from '../../shared/features.ts'
import { t } from '../i18n.ts'
import { featureReason, isSupported } from './helpers.ts'

export type TargetBinding =
  /** The tab has no target yet (draft); the first explicit bind creates one. */
  | { readonly kind: 'unbound' }
  /** The connection exists and its revision matches `expectedRevision`. */
  | { readonly kind: 'bound'; readonly connection: ConnectionView }
  /** The connection exists but was edited since the tab was bound (`revision !== expectedRevision`). */
  | { readonly kind: 'changed'; readonly connection: ConnectionView }
  /** The connection was deleted (or its target is otherwise unknown to the Host). */
  | { readonly kind: 'missing' }

export function targetBinding(target: TargetRequest | undefined, connections: readonly ConnectionView[]): TargetBinding {
  if (target === undefined) return { kind: 'unbound' }
  const connection = connections.find((candidate) => candidate.id === target.connectionId)
  if (connection === undefined) return { kind: 'missing' }
  if (target.expectedRevision !== undefined && target.expectedRevision !== connection.revision) return { kind: 'changed', connection }
  return { kind: 'bound', connection }
}

/** A target that cannot be executed against: deleted or changed. Unbound tabs are handled by the bind button. */
export function targetProblem(binding: TargetBinding): 'missing' | 'changed' | undefined {
  return binding.kind === 'missing' || binding.kind === 'changed' ? binding.kind : undefined
}

/** The capsule text shown next to a dead target. */
export function targetProblemText(binding: TargetBinding): string | undefined {
  switch (binding.kind) {
    case 'missing': return t('目标已失效，请重绑')
    case 'changed': return t('目标已变更（rev {revision}），请重绑', { revision: binding.connection.revision })
    default: return undefined
  }
}

export function isTargetUsable(binding: TargetBinding): binding is { readonly kind: 'bound'; readonly connection: ConnectionView } {
  return binding.kind === 'bound'
}

export interface ExecuteGate {
  readonly running: boolean
  /** `query.execute` is not supported (or not yet probed) on the target's capabilities. */
  readonly queryBlocked: boolean
  readonly queryReason?: string
  /** The product requires a namespace (MySQL database) and neither the tab nor the connection has one. */
  readonly namespaceMissing?: boolean
}

/**
 * Why the execute/explain/export buttons are disabled (`undefined` = enabled). A dead target is a
 * disabled state, never an "enabled, error on click" state; restored tabs with dead targets get the same.
 */
export function executeDisabledReason(tab: EditorTabRecord | undefined, binding: TargetBinding, gate: ExecuteGate, capability: { readonly supported: boolean; readonly reason?: string } = { supported: true }): string | undefined {
  const problem = targetProblemText(binding)
  if (problem !== undefined) return t('{problem}。请先把这个标签显式重绑到当前连接版本。', { problem })
  if (tab === undefined || binding.kind === 'unbound') return t('请先给这个 SQL 标签绑定连接目标。')
  if (gate.running) return t('当前标签已有运行中的查询，请先等待或停止。')
  if (gate.queryBlocked) return gate.queryReason ?? t('当前目标不支持执行查询。')
  if (gate.namespaceMissing === true) return t('请先选择数据库：当前连接没有配置默认数据库，请用工具栏的数据库下拉框选择一个库，或在连接配置里填写数据库。')
  if (!capability.supported) return capability.reason ?? t('当前目标不支持此操作。')
  return undefined
}

export interface PlanGate {
  /** Disabled reason (`undefined` = enabled). */
  readonly disabled: string | undefined
  /** Hover title for the button (enabled action or disabled reason). */
  readonly title: string
}

/**
 * Capability and target gate shared by the single toolbar 「执行计划」 button (estimated plan,
 * `analyze = false`) and the plan pane's 「查看实际执行计划」 button (`analyze = true`).
 * Both wait for the live capability probe, so a missing privilege disables the button up front
 * and explains why on hover instead of failing on click.
 */
export function planGate(
  snapshot: TargetSnapshot | undefined,
  tab: EditorTabRecord | undefined,
  binding: TargetBinding,
  gate: ExecuteGate,
  analyze: boolean,
): PlanGate {
  const featureId = analyze ? FEATURE_SLICES.planner.analyze : FEATURE_SLICES.planner.estimated
  const feature = snapshot?.capabilities.features[featureId]
  const disabled = executeDisabledReason(tab, binding, gate, snapshot === undefined
    ? { supported: false, reason: t('等待能力探测…') }
    : { supported: isSupported(snapshot.capabilities, featureId), reason: featureReason(feature) })
  if (disabled !== undefined) {
    const declaredAbsent = feature?.state === 'unavailable' && feature.reason === 'unsupported'
    const estimatedSupported = snapshot !== undefined && isSupported(snapshot.capabilities, FEATURE_SLICES.planner.estimated)
    if (declaredAbsent) {
      return {
        disabled,
        title: analyze
          ? (estimatedSupported
              ? t('这个数据库驱动只支持估计执行计划，不支持实际执行计划（EXPLAIN ANALYZE）。')
              : t('这个数据库驱动不提供执行计划，所以「执行计划」不可用。'))
          : t('这个数据库驱动不提供执行计划，所以「执行计划」不可用。'),
      }
    }
    return { disabled, title: disabled }
  }
  return {
    disabled: undefined,
    title: analyze
      ? t('实际执行光标所在语句（有选中则用选区）并显示真实执行计划（只接受读）')
      : t('显示光标所在语句（有选中则用选区）的估计执行计划'),
  }
}
