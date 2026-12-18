/** Workbench context: the one object the page tree reads; provided by the `main` entry's inject. */
import { createContext, useContext, type ReactNode } from 'react'
import type { Workbench } from '../stores/index.ts'

export const WorkbenchContext = createContext<Workbench | null>(null)

export function WorkbenchProvider(props: { readonly workbench: Workbench; readonly children: ReactNode }): ReactNode {
  return <WorkbenchContext.Provider value={props.workbench}>{props.children}</WorkbenchContext.Provider>
}

export function useWorkbench(): Workbench {
  const workbench = useContext(WorkbenchContext)
  if (workbench === null) throw new Error('database: workbench context is missing')
  return workbench
}
