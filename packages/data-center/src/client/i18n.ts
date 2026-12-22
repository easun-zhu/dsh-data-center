/**
 * Client-side locale plumbing. The DSH `locale` service owns the active language: `register(ns, id,
 * dict)` adds a dictionary and `bind(ns)` returns the translator the slots/labels consume. The
 * dictionaries are the package `locale/*.json` files (the same ones DSH reads for the manifest), with
 * the `ui` section holding the workbench's own labels.
 */
import zh from '../../locale/zh.json' with { type: 'json' }
import en from '../../locale/en.json' with { type: 'json' }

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

export const dictionaries: Readonly<Record<'zh' | 'en', Dictionary>> = {
  zh: flatten(zh as NestedDictionary),
  en: flatten(en as NestedDictionary),
}

/** Parameters for `{name}` placeholders in a dictionary value. */
export type TranslateParams = Readonly<Record<string, unknown>>
type BoundTranslate = (key: string, params?: TranslateParams) => string

export interface LocaleLike {
  register(ns: string, locale: string, dictionary: Dictionary): () => void
  bind(ns: string): BoundTranslate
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
  const t = ((key: string, params?: TranslateParams): string => {
    if (bound !== undefined) {
      try {
        const value = bound(key, params)
        // DSH's translate returns the key itself when no dictionary has it. Both that and an empty
        // value mean "fall back", otherwise the bundled zh text would never be reached.
        if (value !== '' && value !== undefined && value !== null && value !== key) return value
      } catch { /* fall back to the bundled dictionary below */ }
    }
    return translate(key, 'zh', params)
  }) as BoundTranslator
  t.dispose = () => {
    for (const dispose of disposers.splice(0)) {
      try { dispose() } catch { /* best effort; a disposed locale service is already gone */ }
    }
  }
  return t
}
