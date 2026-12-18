/** Locale dictionaries: the JSON files under /locale are the single source (package `./locale/*.json`). */
import zh from '../../locale/zh.json' with { type: 'json' }
import en from '../../locale/en.json' with { type: 'json' }

export const dictionaries: Record<string, Record<string, string>> = { zh, en }
