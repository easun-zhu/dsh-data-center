/**
 * Client-side locale plumbing. The DSH `locale` service owns the active language: `register(ns, id,
 * dict)` adds a dictionary and `bind(ns)` returns the translator the slots/labels consume. The
 * dictionaries are the package `locale/*.json` files (the same ones DSH reads for the manifest), with
 * the `ui` section holding the workbench's own labels.
 *
 * The workbench's own copy uses the Chinese source sentence as its key: `t('执行当前')` reads
 * naturally in code and the English translation lives in the `i18n-text-*.ts` tables. Both
 * dictionaries must carry the key: DSH walks `zh → en` for an active Chinese locale and would find
 * the English entry in the `en` dictionary when `zh` lacks it. The zh table therefore mirrors every
 * source key back to itself. Components import the module-level `t`; `registerLocale` installs the
 * locale-service-bound translator once at apply time (with the zh dictionary as the fallback for a
 * missing service or a missing key).
 */
import zh from '../../locale/zh.json' with { type: 'json' }
import en from '../../locale/en.json' with { type: 'json' }
import { loadChunk } from './chunk-loader.ts'

export const LOCALE_NS = 'dsh-data-center'

type Dictionary = Record<string, string>
type NestedDictionary = { readonly [key: string]: unknown }

function flatten(value: NestedDictionary, prefix = '', out: Dictionary = {}): Dictionary {
  for (const [key, entry] of Object.entries(value)) {
    const at = prefix === '' ? key : `${prefix}.${key}`
    if (entry !== null && typeof entry === 'object' && !Array.isArray(entry)) flatten(entry as NestedDictionary, at, out)
    else if (typeof entry === 'string') out[at] = entry
  }
  return out
}

const zhDictionary: Dictionary = { ...flatten(zh as NestedDictionary) }
const enDictionary: Dictionary = { ...flatten(en as NestedDictionary) }

export const dictionaries: Readonly<Record<'zh' | 'en', Dictionary>> = {
  zh: zhDictionary,
  en: enDictionary,
}

let englishDictionaryLoad: Promise<void> | undefined

/**
 * Loads the English source-key dictionary chunk (built separately from the shell) and merges it
 * into the live dictionaries. The zh dictionary mirrors every key back to itself so DSH's zh→en
 * fallback chain stays Chinese. Idempotent; a failed load can be retried.
 */
export function ensureEnglishDictionary(): Promise<void> {
  if (englishDictionaryLoad !== undefined) return englishDictionaryLoad
  englishDictionaryLoad = loadChunk('i18n-en').then((chunk) => {
    const text: Dictionary = { ...chunk.EN_TEXT_A, ...chunk.EN_TEXT_B }
    for (const [key, value] of Object.entries(text)) {
      enDictionary[key] = value
      zhDictionary[key] = key
    }
  }).catch((cause: unknown) => {
    englishDictionaryLoad = undefined
    throw cause
  })
  return englishDictionaryLoad
}

/** Parameters for `{name}` placeholders in a dictionary value. */
export type TranslateParams = Readonly<Record<string, unknown>>
type BoundTranslate = (key: string, params?: TranslateParams) => string

/** The subset of DSH's LocaleRuntime the client uses for the in-settings language switch. */
export interface LocaleSnapshotLike {
  readonly active: string
  readonly revision: number
}

export interface LocaleLike {
  register(ns: string, locale: string, dictionary: Dictionary): () => void
  bind(ns: string): BoundTranslate
  getSnapshot?(): LocaleSnapshotLike
  subscribe?(listener: () => void): () => void
  setLocale?(id: string): void
}

/** The translator slots consume, plus a disposer that removes this registration from the locale service. */
export interface BoundTranslator {
  (key: string, params?: TranslateParams): string
  /** Idempotent: removes every dictionary this call registered successfully. */
  dispose(): void
}

function interpolate(template: string, params: TranslateParams | undefined): string {
  if (params === undefined) return template
  return template.replace(/\{(\w+)\}/g, (match, name: string) => name in params ? String(params[name]) : match)
}

/** Fallback translator (Chinese dictionary, key itself when missing) for tests and a missing locale service. */
export function translate(key: string, dialect: 'zh' | 'en' = 'zh', params?: TranslateParams): string {
  return interpolate(dictionaries[dialect][key] ?? dictionaries.zh[key] ?? key, params)
}

/**
 * The translator every component imports. Until `registerLocale` installs the service-bound one it
 * reads the bundled zh dictionary, so module code loaded before `apply` (and tests) still shows the
 * Chinese source text.
 */
let activeTranslator: BoundTranslate | undefined
/** The service captured by `registerLocale`, used by the reactive locale hooks and the switcher. */
let localeService: LocaleLike | undefined

export function t(key: string, params?: TranslateParams): string {
  if (activeTranslator !== undefined) return activeTranslator(key, params)
  return translate(key, 'zh', params)
}

/** `useSyncExternalStore` snapshot: DSH bumps `revision` on locale switches and dictionary changes. */
export function getUiLocaleRevision(): number {
  return localeService?.getSnapshot?.().revision ?? 0
}

export function subscribeUiLocale(listener: () => void): () => void {
  const service = localeService
  if (service?.subscribe === undefined) return () => undefined
  return service.subscribe(listener)
}

/** The active UI language, restricted to the two dictionaries the workbench ships. */
export function currentUiLocale(): 'zh' | 'en' {
  return localeService?.getSnapshot?.().active === 'zh' ? 'zh' : 'en'
}

/** Switch the whole DSH client language through the locale service's own durable preference write. */
export function setUiLocale(id: 'zh' | 'en'): void {
  localeService?.setLocale?.(id)
}

/**
 * Registers both dictionaries with the DSH locale service and returns the bound translator (or the
 * zh fallback). The returned function also owns `dispose()`: the caller's scope effect must call it
 * so a hot reload / plugin re-enable does not leak dictionaries or trip the service's duplicate
 * registration guard. A duplicate is tolerated (the already-registered dictionary keeps winning);
 * other registration errors are tolerated as well, because the bound translator can still work and
 * this module's bundled fallback covers the rest.
 */
export function registerLocale(locale: LocaleLike | undefined): BoundTranslator {
  if (locale === undefined) {
    const fallback = ((key: string, params?: TranslateParams) => translate(key, 'zh', params)) as BoundTranslator
    fallback.dispose = () => undefined
    activeTranslator = fallback
    localeService = undefined
    return fallback
  }
  const disposers: (() => void)[] = []
  for (const [id, dictionary] of Object.entries(dictionaries)) {
    try {
      const dispose = locale.register(LOCALE_NS, id, dictionary)
      if (typeof dispose === 'function') disposers.push(dispose)
    } catch (cause) {
      // DSH throws when (namespace, locale) already has an owner. Keep the existing dictionary and
      // carry on: re-applying a plugin must not fail just because an earlier registration lives on.
      console.warn(`[dsh-data-center] locale ${LOCALE_NS}/${id} was not registered: ${cause instanceof Error ? cause.message : String(cause)}`)
    }
  }
  let bound: BoundTranslate | undefined
  try { bound = locale.bind(LOCALE_NS) } catch { bound = undefined }
  const translator = ((key: string, params?: TranslateParams): string => {
    if (bound !== undefined) {
      try {
        const value = bound(key, params)
        // DSH's translate returns the key itself when no dictionary has it. Both that and an empty
        // value mean "fall back", otherwise the bundled zh text would never be reached.
        if (value !== '' && value !== undefined && value !== null && value !== key) return interpolate(value, params)
      } catch { /* fall back to the bundled dictionary below */ }
    }
    return translate(key, 'zh', params)
  }) as BoundTranslator
  translator.dispose = () => {
    for (const dispose of disposers.splice(0)) {
      try { dispose() } catch { /* best effort; a disposed locale service is already gone */ }
    }
    if (activeTranslator === translator) activeTranslator = undefined
    if (localeService === locale) localeService = undefined
  }
  activeTranslator = translator
  localeService = locale
  return translator
}

/**
 * Installs a translator the shell already bound (`registerLocale`) into THIS copy of the module.
 * The workbench chunk is bundled on its own, so its `t()` / `useUiLocaleRevision()` read their own
 * module state that the shell's `registerLocale` never touches; without this the chunk would show
 * the bundled Chinese fallback in an English UI and never re-render on a language switch.
 * Idempotent for the same pair.
 */
export function installLocale(translator: BoundTranslator, locale: LocaleLike | undefined): void {
  if (activeTranslator !== translator) activeTranslator = translator
  if (localeService !== locale) localeService = locale
}
