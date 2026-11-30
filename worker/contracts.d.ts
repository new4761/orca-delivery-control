/** Private Delivery Control messages. These types do not describe Orca host methods. */
export type FailureClass = "quota" | "rate-limit" | "service" | "context-limit";

export interface Stage {
  id?: string;
  role: string;
  agentProfileId: string;
  model?: string | null;
  effort?: string | null;
  eligibleFailures?: FailureClass[];
  legacyOptions?: string;
}

export interface PresetInput {
  id?: string | null;
  revision?: number;
  draftId?: string;
  name: string;
  stages: Stage[];
  policy?: { eligibleFailures: FailureClass[] };
}

export interface RouteRef {
  routeId: string;
  activeSessionId: string;
  generation: number;
}

export interface Requests {
  read: Record<string, never>;
  save: PresetInput;
  archive: { id: string; revision: number };
  assign: { sessionKey: string; hostId: string; presetId: string; presetRevision: number; generation: number };
  pause: RouteRef;
  resume: RouteRef;
  prepare: RouteRef & { stageId: string; ownerStopped: boolean; failureClass: FailureClass };
  reconcile: RouteRef & { operationId: string; confirmed: boolean } &
    ({ targetId: string; cancel?: false } | { cancel: true });
}

export type Response<T> = { result: T } | { error: string };

export interface Revision {
  revision: number;
  name: string;
  stages: Stage[];
  policy: NonNullable<PresetInput["policy"]>;
}

export interface Preset {
  id: string;
  archived: boolean;
  revisions: Revision[];
}

export interface Session {
  key: string;
  id: string;
  hostId: string;
  workspaceId: string;
  title: string;
  workspace: string;
  profileId: string | null;
  state: string;
  kind: string;
  unique: boolean;
  focusedWorkspace: boolean;
  model: string | null;
  effort: string | null;
}

export interface Binding extends RouteRef {
  hostId: string;
  workspaceId: string;
  presetId: string;
  presetRevision: number;
  preset: Revision;
  stageIndex: number;
  formerSessionIds: string[];
  paused: boolean;
  status: string;
  observation: { at: number; category: string; source: string } | null;
  lastFailure?: { at: number; message: string } | null;
  activity: { at: number; message: string }[];
  next: { skipped: { index: number; reason: string }[] } & (
    { index: number; stage: Stage & { id: string } } | { index: null; stage: null }
  ) | null;
  pending: { id: string; stage: Stage; candidates: Pick<Session, "id" | "title" | "state">[] } | null;
}

export interface RoutingState {
  profiles: { id: string; name: string; models?: string[]; efforts?: string[] }[];
  sessions: Session[];
  bindings: Binding[];
  presets: Preset[];
  migration: { drafts: { id: string; name: string; stages: Stage[] }[]; count: number };
  autoBlocker: string;
  error: string | null;
  truncated: boolean;
}
