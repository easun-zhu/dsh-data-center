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

export interface LocaleLike {
  register(ns: string, locale: string, dictionary: Dictionary): () => void
  bind(ns: string): (key: string) => string
}

/** Fallback translator (Chinese dictionary, key itself when missing) for tests and a missing locale service. */
export function translate(key: string, dialect: 'zh' | 'en' = 'zh'): string {
  return dictionaries[dialect][key] ?? dictionaries.zh[key] ?? key
}

/** Registers both dictionaries with the DSH locale service; returns the bound translator (or the zh fallback). */
export function registerLocale(locale: LocaleLike | undefined): (key: string) => string {
  if (locale === undefined) return (key: string) => translate(key)
  for (const [id, dictionary] of Object.entries(dictionaries)) locale.register(LOCALE_NS, id, dictionary)
  const bound = locale.bind(LOCALE_NS)
  return (key: string) => {
    try { const value = bound(key); return value === '' || value === undefined || value === null ? translate(key) : value } catch { return translate(key) }
  }
}
