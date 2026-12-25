import type { WorkforceChange } from "./workforce-panel-client";

export type Mutate = (command: WorkforceChange) => Promise<boolean>;
