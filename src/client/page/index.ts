/** Page module surface: the `main` entry, the sidebar glyph, the settings entry, the AI pane's slot entries, the tool cards and the sql fence layer. */
export { DatabasePage, type DatabasePageProps } from './DatabasePage.tsx'
export {
  connectionTarget,
  type ConnectionMenuAction, type ConnectionMenuTarget, type ConnectionMenuValue, type ContextMenuBindingsLike, type ContextMenusLike,
  type OpenContextMenu, type UseContextMenuLike,
} from './contextMenu.ts'
export { PanelIcon } from './PanelIcon.tsx'
export { SettingsSectionEntry } from './SettingsSection.tsx'
export { ErrorBoundary } from './ErrorBoundary.tsx'
export { EmbeddedConversationEntry, type EmbeddedConversationProps } from './EmbeddedConversation.tsx'
export { DbExplainToolCard, DbRunToolCard, type ToolViewOwnerProps } from './DbToolCard.tsx'
export { SqlFenceLayer, type SqlFenceLayerProps } from './SqlFenceLayer.tsx'
