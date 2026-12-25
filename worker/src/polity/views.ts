/**
 * Polity Console View Facade (`worker/src/polity/views.ts`).
 * Re-exports domain-scoped views cleanly:
 *  - `views/shared.ts`: row types, SVG icons, badges, labels, diff blocks & Git-native repo workspace shell
 *  - `views/parliament.ts`: Tab 1 PR-native Parliament (`/`, `/parliament`, `/parliament/<id>`)
 *  - `views/court.ts`: Tab 2 Public Constitutional Court & Appeal Portal (`/court`)
 *  - `views/context.ts`: Tab 3 Citizen Sovereign Context Slot Editor (`/context`)
 *  - `views/workspace.ts`: Tab 4 Git-native Code Explorer, Directory Tree, Commits, Search, Whitepaper & Audit Log
 */

export * from './views/shared.ts';
export * from './views/rules.ts';
export * from './views/parliament.ts';
export * from './views/court.ts';
export * from './views/context.ts';
export * from './views/workspace.ts';
