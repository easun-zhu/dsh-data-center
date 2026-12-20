/**
 * Grid module surface: layout maths, the view (sort / filter / columns) and the menu bridge. Pure TypeScript
 * only — no JSX, no React — so Node's type stripping loads it in tests and the results store can keep a
 * tab's view; the virtualised table component that renders it lives in views/VirtualTable.tsx.
 */
export { columnWidths, DEFAULT_GRID_FONT_SIZE, rowHeightOf, visibleRange, type GridColumn } from './layout.ts'
export {
  applyView, compareCells, directionOf, EMPTY_VIEW, isCustomized, isNullish, isNumericColumn, matchesFilter, NUMBER_OPERATORS, removeFilter, setFilter, setHidden,
  setSort, setWidth, sortRank, TEXT_OPERATORS, toggleSort, VALUELESS_OPERATORS, MAX_COLUMN_WIDTH, MIN_COLUMN_WIDTH,
  type AppliedView, type FilterOperator, type FilterRule, type GridView, type SortDirection, type SortKey,
} from './view.ts'
export {
  bindGridMenu, COLUMN_COPY_FORMATS, gridCellTarget, gridColumnTarget, gridMenuActionsFor, gridRowTarget, ROW_COPY_FORMATS,
  type CopyFormat, type GridCellMenuValue, type GridColumnMenuValue, type GridMenuActions, type GridMenuTarget, type GridMenuTrigger, type GridRowMenuValue,
} from './menu-bridge.ts'
