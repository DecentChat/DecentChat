import { createCoreAppState, type CoreAppState } from 'decent-client-core';

export interface AppState extends CoreAppState {
  threadOpen: boolean;
  sidebarOpen: boolean;
}

export function createAppState(overrides: Partial<AppState> = {}): AppState {
  const coreState = createCoreAppState(overrides);
  return {
    ...coreState,
    threadOpen: overrides.threadOpen ?? false,
    sidebarOpen: overrides.sidebarOpen ?? false,
  };
}
