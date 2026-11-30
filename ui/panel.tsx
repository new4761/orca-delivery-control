import {
  atom, read, set, plugin, Badge, Box, Button, Callout, Card, Checkbox, Collapsible,
  EmptyState, Heading, IconButton, Input, List, ListItem, RelativeTime, Row, Select,
  Separator, Spinner, Stack, Tab, Tabs, Text
} from "orca";
import type { JsonValue } from "orca";
import type {
  Binding, FailureClass, Preset, PresetInput, Requests, Response, RoutingState, Session, Stage
} from "../worker/contracts";

type Editor = PresetInput & { policy: NonNullable<PresetInput["policy"]> };
type Page = "sessions" | "presets";

const state = atom<RoutingState | null>(null);
const tab = atom<Page>("sessions");
const selected = atom("");
const draft = atom<Editor | null>(null);
const activeNode = atom<number | null>(null);
const routePage = atom(0);
const presetPage = atom(0);
const sessionOffset = atom(0);
const assignment = atom("");
const successor = atom("");
const ownerConfirmed = atom(false);
const failure = atom("");
const busy = atom(false);
const loadError = atom("");
const feedback = atom<{ message: string; error?: boolean } | null>(null);

const pageSize = 12;
const failureLabels: Record<FailureClass, string> = {
  quota: "Usage or quota exhaustion",
  "rate-limit": "Terminal rate limit",
  service: "Terminal service error",
  "context-limit": "Context limit"
};
const defaultFailures: FailureClass[] = ["quota", "rate-limit", "service"];
const blankStage = (role: string): Stage => ({ role, agentProfileId: "", model: null, effort: null });
const latest = (preset: Preset) => preset.revisions[preset.revisions.length - 1];
const stageTitle = (index: number) => index === 0 ? "Primary agent" : "Fallback " + index;
const stageCount = (count: number) => count + (count === 1 ? " stage" : " stages");
const option = (value: string, label = value) => ({ value, label });
const profile = (id: string | null) => read(state)?.profiles.find(agent => agent.id === id);
const profileName = (id: string | null) => profile(id)?.name ?? (id ? id + " · Unresolved" : "Choose installed agent");
const settingsText = (stage: Stage) => [stage.model, stage.effort].filter(Boolean).join(" · ") || "Orca profile defaults";
const stageName = (stage: Stage) => [profileName(stage.agentProfileId), stage.model, stage.effort].filter(Boolean).join(" · ");
const sameLocation = (binding: Binding, session: Session) =>
  binding.hostId === session.hostId && binding.workspaceId === session.workspaceId;
const activeBinding = (session: Session) => read(state)?.bindings.find(binding =>
  sameLocation(binding, session) && binding.activeSessionId === session.id);
const formerBinding = (session: Session) => read(state)?.bindings.find(binding =>
  sameLocation(binding, session) && binding.formerSessionIds.includes(session.id));
const routeRef = ({ routeId, generation, activeSessionId }: Binding) => ({ routeId, generation, activeSessionId });
const errorMessage = (error: unknown) => error instanceof Error ? error.message : "The routing request failed.";

let refreshAfterRequest = false;

async function request<K extends keyof Requests, T = null>(name: K, input: Requests[K]): Promise<T> {
  const response = await plugin.request("routing." + name, input as unknown as JsonValue) as unknown as Response<T>;
  if (response && "error" in response) throw new Error(response.error);
  if (!response || !("result" in response)) throw new Error("Delivery Control returned an invalid response.");
  return response.result;
}

function resetSessionFields() {
  set(assignment, "");
  set(successor, "");
  set(ownerConfirmed, false);
  set(failure, "");
}

function selectSession(key: string) {
  if (key === read(selected)) return;
  set(selected, key);
  const session = read(state)?.sessions.find(item => item.key === key);
  set(routePage, Math.floor(((session && activeBinding(session)?.stageIndex) || 0) / pageSize));
  resetSessionFields();
  set(feedback, null);
}

async function settleRequest() {
  set(busy, false);
  if (refreshAfterRequest) {
    refreshAfterRequest = false;
    if (read(tab) === "sessions") await refresh();
  }
}

async function refresh() {
  if (read(busy)) return;
  set(busy, true);
  try {
    const previousSession = read(state)?.sessions.find(item => item.key === read(selected));
    const previousBinding = previousSession && activeBinding(previousSession);
    const snapshot = await request<"read", RoutingState>("read", {});
    set(state, snapshot);
    set(loadError, "");
    const session = snapshot.sessions.find(item => item.key === read(selected));
    if (!session) {
      selectSession((snapshot.sessions.find(item => item.focusedWorkspace) ?? snapshot.sessions[0])?.key ?? "");
    } else {
      const binding = activeBinding(session);
      if (binding?.stageIndex !== previousBinding?.stageIndex) {
        set(routePage, Math.floor((binding?.stageIndex ?? 0) / pageSize));
      }
      if (binding?.generation !== previousBinding?.generation || binding?.pending?.id !== previousBinding?.pending?.id ||
          previousSession?.state !== session.state) resetSessionFields();
    }
  } catch (error) {
    set(loadError, errorMessage(error));
  } finally {
    await settleRequest();
  }
}

async function change<K extends Exclude<keyof Requests, "read">>(
  name: K, input: Requests[K], message: string, finish?: () => void
) {
  if (read(busy) || read(loadError)) return;
  set(busy, true);
  try {
    await request(name, input);
    finish?.();
    resetSessionFields();
    set(feedback, { message });
  } catch (error) {
    set(feedback, { message: errorMessage(error), error: true });
    await settleRequest();
    return;
  }
  set(busy, false);
  await refresh();
}

function changeTab(value: string) {
  if (read(busy) || (value !== "presets" && value !== "sessions")) return;
  set(tab, value);
  set(routePage, value === "presets" ? Math.floor((read(activeNode) ?? 0) / pageSize) : 0);
  if (value === "sessions") {
    const session = read(state)?.sessions.find(item => item.key === read(selected));
    if (session) set(routePage, Math.floor((activeBinding(session)?.stageIndex ?? 0) / pageSize));
  }
  set(feedback, null);
}

function Pager({ total, index, size, onChange }: {
  total: number; index: number; size: number; onChange: (index: number) => void;
}) {
  if (total <= size) return null;
  return <Row gap="sm" align="center" wrap>
    <Button variant="ghost" size="sm" disabled={index === 0} onPress={() => onChange(index - 1)}>Previous</Button>
    <Text muted size="xs">{index * size + 1}–{Math.min((index + 1) * size, total)} of {total}</Text>
    <Button variant="ghost" size="sm" disabled={(index + 1) * size >= total} onPress={() => onChange(index + 1)}>Next</Button>
  </Row>;
}

function ProfileChips({ stages }: { stages: Stage[] }) {
  return <Row gap="xs" align="center" wrap>
    {stages.slice(0, 8).map((stage, index) =>
      <Row gap="xs" align="center">
        {index > 0 && <Text muted size="xs">→</Text>}
        <Badge tone={profile(stage.agentProfileId) ? "neutral" : "warning"}>{profileName(stage.agentProfileId)}</Badge>
      </Row>
    )}
    {stages.length > 8 && <Text muted size="xs">+{stages.length - 8} more</Text>}
  </Row>;
}

function openEditor(preset?: Preset, mode: "new" | "edit" | "duplicate" = "new") {
  const version = preset && structuredClone(latest(preset));
  const editor = version ? {
    ...version,
    id: mode === "edit" ? preset.id : null,
    name: mode === "duplicate" ? version.name.slice(0, 90) + " copy" : version.name,
    stages: mode === "duplicate" ? version.stages.map(({ id, ...stage }) => stage) : version.stages
  } : { name: "", stages: [blankStage("Leader")], policy: { eligibleFailures: [...defaultFailures] } };
  showEditor(editor, mode === "new" ? 0 : null);
}

function showEditor(editor: Editor, node: number | null) {
  set(draft, editor);
  set(routePage, 0);
  set(activeNode, node);
  set(feedback, null);
}

function closeEditor() {
  set(draft, null);
  set(activeNode, null);
  set(routePage, 0);
  set(feedback, null);
}

function editStage(index: number, values: Partial<Stage>) {
  const editor = read(draft);
  if (!editor) return;
  set(draft, { ...editor, stages: editor.stages.map((stage, i) => i === index ? { ...stage, ...values } : stage) });
}

function moveStage(index: number, direction: number) {
  const editor = read(draft);
  const next = index + direction;
  if (!editor || next < 0 || next >= editor.stages.length) return;
  const stages = [...editor.stages];
  [stages[index], stages[next]] = [stages[next], stages[index]];
  set(draft, { ...editor, stages });
  set(activeNode, next);
  set(routePage, Math.floor(next / pageSize));
}

function removeStage(index: number) {
  const editor = read(draft);
  if (!editor || editor.stages.length === 1) return;
  const stages = editor.stages.filter((_, i) => i !== index);
  set(draft, { ...editor, stages });
  set(activeNode, null);
  set(routePage, Math.floor(Math.min(index, stages.length - 1) / pageSize));
}

function addStage() {
  const editor = read(draft);
  if (!editor) return;
  const index = editor.stages.length;
  set(draft, { ...editor, stages: [...editor.stages, blankStage("Worker")] });
  set(activeNode, index);
  set(routePage, Math.floor(index / pageSize));
}

function validateEditor(editor: Editor) {
  if (!editor.name.trim()) return "Enter a preset name.";
  const index = editor.stages.findIndex(stage => {
    const agent = profile(stage.agentProfileId);
    return !agent || !stage.role.trim() || (stage.model && !agent.models?.includes(stage.model)) ||
      (stage.effort && !agent.efforts?.includes(stage.effort));
  });
  if (index < 0) return null;
  set(activeNode, index);
  set(routePage, Math.floor(index / pageSize));
  const stage = editor.stages[index];
  if (!profile(stage.agentProfileId)) return "Choose an installed agent for stage " + (index + 1) + ".";
  if (!stage.role.trim()) return "Enter a role for stage " + (index + 1) + ".";
  return "Review the model and effort for stage " + (index + 1) + ".";
}

function saveEditor() {
  const editor = read(draft);
  if (!editor) return;
  const error = validateEditor(editor);
  if (error) {
    set(feedback, { message: error, error: true });
    return;
  }
  return change("save", editor, "Preset saved.", () => {
    closeEditor();
    set(presetPage, 0);
  });
}

function FailureChoices({ values, setValues }: {
  values: FailureClass[]; setValues: (values: FailureClass[]) => void;
}) {
  const classes = values.includes("context-limit") ? [...defaultFailures, "context-limit" as const] : defaultFailures;
  return <Stack gap="xs">
    {classes.map(value => <Checkbox label={failureLabels[value]} checked={values.includes(value)}
      onChange={checked => setValues(checked ? [...values, value] : values.filter(item => item !== value))} />)}
  </Stack>;
}

function StageInspector({ editor, index }: { editor: Editor; index: number }) {
  const stage = editor.stages[index];
  const agent = profile(stage.agentProfileId);
  const options = (read(state)?.profiles ?? []).map(item => option(item.id, item.name));
  if (stage.agentProfileId && !agent) options.unshift(option(stage.agentProfileId, profileName(stage.agentProfileId)));
  const modelOptions = agent?.models ?? [];
  const effortOptions = agent?.efforts ?? [];
  return <Box border="accent" background="card" radius="md" padding="sm" direction="column" gap="sm">
    <Row justify="between" align="center">
      <Heading level={3}>{stageTitle(index)} settings</Heading>
      <IconButton icon="close" label="Close node editor" variant="ghost" size="sm" onPress={() => set(activeNode, null)} />
    </Row>
    <Select label="Agent profile" placeholder="Choose installed agent" options={options} value={stage.agentProfileId}
      onChange={value => editStage(index, { agentProfileId: value, model: null, effort: null })} />
    <Input label="Execution role" value={stage.role} maxLength={100} onChange={value => editStage(index, { role: value })} />
    <Text size="xs" muted>Role is a label. Priority follows the stage order.</Text>
    {modelOptions.length > 0 || effortOptions.length > 0 || !!stage.model || !!stage.effort
      ? <Collapsible title="Model and effort">
        {(modelOptions.length > 0 || !!stage.model) && <Select label="Model" value={stage.model ?? ""}
          options={[option("", "Orca default"), ...modelOptions.map(value => option(value)),
            ...(stage.model && !modelOptions.includes(stage.model) ? [option(stage.model, stage.model + " · Unverified")] : [])]}
          onChange={value => editStage(index, { model: value || null })} />}
        {(effortOptions.length > 0 || !!stage.effort) && <Select label="Effort" value={stage.effort ?? ""}
          options={[option("", "Orca default"), ...effortOptions.map(value => option(value)),
            ...(stage.effort && !effortOptions.includes(stage.effort) ? [option(stage.effort, stage.effort + " · Unverified")] : [])]}
          onChange={value => editStage(index, { effort: value || null })} />}
      </Collapsible>
      : <Text size="xs" muted>Model and effort inherit the Orca profile.</Text>}
    {stage.legacyOptions && <Text size="xs" muted>Previous setting for review · {stage.legacyOptions}</Text>}
    <Collapsible title="Failure conditions">
      <Checkbox label="Use preset defaults" checked={stage.eligibleFailures === undefined}
        onChange={useDefaults => {
          const { eligibleFailures, ...rest } = stage;
          const next = useDefaults ? rest : { ...rest, eligibleFailures: [...editor.policy.eligibleFailures] };
          set(draft, { ...editor, stages: editor.stages.map((item, i) => i === index ? next : item) });
        }} />
      {stage.eligibleFailures && <FailureChoices values={stage.eligibleFailures}
        setValues={values => editStage(index, { eligibleFailures: values })} />}
      <Text size="xs" muted>Verify an eligible terminal failure before preparing a handoff.</Text>
    </Collapsible>
    <Row gap="xs" wrap>
      <Button size="sm" disabled={index === 0} onPress={() => moveStage(index, -1)}>Move up</Button>
      <Button size="sm" disabled={index === editor.stages.length - 1} onPress={() => moveStage(index, 1)}>Move down</Button>
      <Button size="sm" tone="danger" variant="ghost" disabled={editor.stages.length === 1}
        onPress={() => removeStage(index)}>Remove</Button>
    </Row>
  </Box>;
}

function Route({ stages, editor, binding }: { stages: Stage[]; editor?: Editor; binding?: Binding }) {
  const current = binding?.stageIndex;
  const index = Math.min(read(routePage), Math.ceil(stages.length / pageSize) - 1);
  const start = Math.max(0, index * pageSize);
  const editing = read(activeNode);
  return <Stack gap="sm">
    {editor && start === 0 && <Box padding="xs" border radius="sm" align="center">
      <Text size="xs" muted>Incoming agent task</Text>
    </Box>}
    {stages.slice(start, start + pageSize).map((stage, localIndex) => {
      const position = start + localIndex;
      const title = stageTitle(position) + " · " + profileName(stage.agentProfileId);
      const isCurrent = position === (editor ? editing : current);
      const final = position === stages.length - 1;
      const description = [stage.role || "Role required", settingsText(stage)].join(" · ");
      return <Stack gap="xs">
        <Box direction="row" align="center" gap="sm">
          <Box grow shrink direction="column" border={isCurrent ? "accent" : true}
            background={isCurrent ? "muted" : "card"} radius="md" padding="xs">
            {editor ? <List label={stageTitle(position)}>
              <ListItem title={title} description={description} current={isCurrent}
                onPress={() => set(activeNode, isCurrent ? null : position)} />
            </List> : <Stack gap="xs">
              <Row gap="xs" align="center" justify="between" wrap>
                <Text size="sm" weight="semibold">{title}</Text>
                {current !== undefined && <Badge tone={isCurrent ? "accent" : "neutral"}>
                  {isCurrent ? "Current stage" : position < current ? "Earlier stage" : "Standby"}
                </Badge>}
              </Row>
              <Text size="xs" muted>{description}</Text>
            </Stack>}
          </Box>
          {editor && <Box shrink={false}><Text size="xs" tone="success">Success → Done</Text></Box>}
        </Box>
        {editor && isCurrent && <StageInspector editor={editor} index={position} />}
        {(editor || !final) && <Box paddingX="sm">
          <Text size="xs" tone="warning">{final ? "↓ Eligible failure · no next agent" : "↓ On eligible failure"}</Text>
        </Box>}
      </Stack>;
    })}
    {editor && start + pageSize >= stages.length && <Box padding="xs" border radius="sm" align="center">
      <Text size="xs" tone="warning">Route exhausted · pause safely</Text>
    </Box>}
    <Pager total={stages.length} index={Math.max(0, index)} size={pageSize} onChange={value => {
      set(routePage, value);
      if (editor) set(activeNode, null);
    }} />
  </Stack>;
}

function PresetEditor({ editor }: { editor: Editor }) {
  return <Stack gap="md">
    <Row align="center" gap="sm" wrap>
      <IconButton icon="close" label="Back to presets" variant="ghost" onPress={closeEditor} disabled={read(busy)} />
      <Box grow><Heading level={2}>{editor.id ? "Edit preset" : editor.draftId ? "Review migrated preset" : "New preset"}</Heading></Box>
      <Text size="xs" muted>{stageCount(editor.stages.length)}</Text>
    </Row>
    <Input label="Preset name" value={editor.name} maxLength={100} onChange={name => {
      const current = read(draft);
      if (current) set(draft, { ...current, name });
    }} />
    <Row gap="sm" align="center" justify="between" wrap>
      <Stack gap="xs">
        <Text weight="semibold">Priority based</Text>
      </Stack>
      <Row gap="xs" wrap>
        <Button size="sm" variant="ghost" disabled={read(busy)} onPress={closeEditor}>Cancel</Button>
        <Button size="sm" variant="solid" tone="accent" disabled={read(busy) || !!read(loadError)} onPress={saveEditor}>Save preset</Button>
      </Row>
    </Row>
    <Separator />
    <Route stages={editor.stages} editor={editor} />
    <Button icon="add" onPress={addStage}>Add fallback layer</Button>
    <Collapsible title="Preset failure defaults">
      <FailureChoices values={editor.policy.eligibleFailures} setValues={eligibleFailures =>
        set(draft, { ...editor, policy: { eligibleFailures } })} />
      <Text muted size="xs">Stages inherit these settings unless they have their own failure conditions.</Text>
    </Collapsible>
    <Text muted size="xs">Handoff uses Orca’s native terminal action.</Text>
  </Stack>;
}

function Presets({ snapshot }: { snapshot: RoutingState }) {
  const editor = read(draft);
  if (editor) return <PresetEditor editor={editor} />;
  const available = snapshot.presets.filter(item => !item.archived);
  const index = Math.max(0, Math.min(read(presetPage), Math.ceil(available.length / pageSize) - 1));
  return <Stack gap="sm">
    <Row gap="sm" align="center" justify="between" wrap>
      <Heading level={2}>Routing presets</Heading>
      <Button icon="add" variant="solid" tone="accent" disabled={read(busy)} onPress={() => openEditor()}>New preset</Button>
    </Row>
    {available.length === 0 && <EmptyState title="No presets" description="Create a primary stage and add fallbacks as needed." />}
    {available.slice(index * pageSize, (index + 1) * pageSize).map(preset => {
      const revision = latest(preset);
      const assignments = snapshot.bindings.filter(item => item.presetId === preset.id);
      const prior = assignments.filter(item => item.presetRevision !== revision.revision).length;
      return <Box border background="card" radius="md" padding="sm" direction="column" gap="sm">
          <Row gap="sm" align="center" justify="between" wrap>
            <Text weight="semibold">{revision.name}</Text>
            <Badge>v{revision.revision}</Badge>
          </Row>
          <ProfileChips stages={revision.stages} />
          <Text size="xs" muted>
            Priority based · {stageCount(revision.stages.length)} · {assignments.length === 0 ? "Unassigned" :
              assignments.length + (assignments.length === 1 ? " session" : " sessions")}
            {prior > 0 ? " · " + prior + " on earlier revisions" : ""}
          </Text>
          <Row gap="xs" wrap>
            <Button size="sm" onPress={() => openEditor(preset, "edit")} disabled={read(busy)}>Edit</Button>
            <Button size="sm" variant="ghost" onPress={() => openEditor(preset, "duplicate")} disabled={read(busy)}>Duplicate</Button>
            <Button size="sm" variant="ghost" disabled={read(busy) || !!read(loadError)} onPress={() =>
              change("archive", { id: preset.id, revision: revision.revision }, "Preset archived. Existing sessions keep their revisions.")}>Archive</Button>
          </Row>
      </Box>;
    })}
    <Pager total={available.length} index={index} size={pageSize} onChange={value => set(presetPage, value)} />
    {(snapshot.migration.count > 0 || snapshot.migration.drafts.length > 0) && <Collapsible title="Previous settings">
      <Text size="xs" muted>Legacy settings and history are archived. Choose a primary agent before saving a migrated draft.</Text>
      <List label="Migrated presets">{snapshot.migration.drafts.map(legacy => <ListItem title={legacy.name} description="Review draft" icon="edit"
        onPress={() => showEditor({
          name: legacy.name,
          stages: structuredClone(legacy.stages),
          draftId: legacy.id,
          policy: { eligibleFailures: [...defaultFailures] }
        }, 0)} />)}</List>
    </Collapsible>}
  </Stack>;
}

function Handoff({ binding, session, snapshot }: { binding: Binding; session: Session; snapshot: RoutingState }) {
  const pending = binding.pending;
  const ref = routeRef(binding);
  const blocked = read(busy) || !!read(loadError) || !!snapshot.error || snapshot.truncated;
  if (pending) {
    const candidates = pending.candidates;
    return <Card title="Reconcile native handoff">
      <Stack gap="sm">
        <Text size="sm">In the source terminal, use Orca’s Hand off to agent action and choose {stageName(pending.stage)}.</Text>
        <Text size="xs" muted>Refresh when the successor appears. Verify it has the unfinished objective and is the only writer.</Text>
        <Button size="sm" icon="refresh" disabled={read(busy)} onPress={refresh}>Refresh sessions</Button>
        {candidates.length > 1 && <Callout tone="warning">More than one possible successor appeared. The route is still on the source stage.</Callout>}
        {candidates.length === 1 && <Stack gap="sm">
          <Select label="Successor session" placeholder="Select successor" value={read(successor)}
            options={candidates.map(item => option(item.id, item.title))} onChange={value => {
              set(successor, value);
              set(ownerConfirmed, false);
            }} />
          <Checkbox label="I verified Orca delivered the context to this successor and the original session and supervised work are stopped."
            checked={read(ownerConfirmed)} onChange={value => set(ownerConfirmed, value)} />
          <Button tone="accent" disabled={blocked || !read(ownerConfirmed) || read(successor) !== candidates[0].id}
            onPress={() => {
              const targetId = read(successor);
              return change("reconcile", { ...ref, operationId: pending.id, targetId, confirmed: read(ownerConfirmed) },
                "Successor now uses the pinned preset.", () => {
                  set(selected, JSON.stringify([session.hostId, session.workspaceId, targetId]));
                  set(routePage, Math.floor(((binding.next?.index ?? binding.stageIndex + 1)) / pageSize));
                });
            }}>Confirm native handoff</Button>
        </Stack>}
        {candidates.length === 0 && <Stack gap="sm">
          <Checkbox label="I did not start the native handoff." checked={read(ownerConfirmed)}
            onChange={value => set(ownerConfirmed, value)} />
          <Button disabled={blocked || !read(ownerConfirmed)} onPress={() => change("reconcile", {
            ...ref, operationId: pending.id, cancel: true, confirmed: read(ownerConfirmed)
          }, "Prepared handoff cancelled.")}>Cancel prepared handoff</Button>
        </Stack>}
      </Stack>
    </Card>;
  }
  if (binding.paused || !binding.next?.stage) return null;
  if (session.kind !== "terminal") return <Text size="xs" muted>Native handoff from this Orca session surface is unverified.</Text>;
  const active = binding.preset.stages[binding.stageIndex];
  const eligible = active.eligibleFailures ?? binding.preset.policy.eligibleFailures;
  const target = binding.next.stage;
  const stopped = session.state === "done" && session.unique;
  return <Collapsible title="Handoff to next">
    <Stack gap="sm">
      {!stopped && <Text size="xs" muted>Orca must report a single source session as done before you can prepare a transfer.</Text>}
      {eligible.length === 0 && <Text size="xs" muted>This stage has no eligible failure conditions.</Text>}
      {stopped && eligible.length > 0 && <Stack gap="sm">
        <Select label="Verified terminal failure" placeholder="Choose eligible failure" value={read(failure)}
          options={eligible.map(value => option(value, failureLabels[value]))} onChange={value => {
            set(failure, value);
            set(ownerConfirmed, false);
          }} />
        <Checkbox label="I verified this failure left work unfinished. The source has stopped writing and all supervised work is settled."
          checked={read(ownerConfirmed)} onChange={value => set(ownerConfirmed, value)} />
        <Button disabled={blocked || !read(ownerConfirmed) || !eligible.includes(read(failure) as FailureClass)}
          onPress={() => change("prepare", {
            ...ref, stageId: target.id, ownerStopped: read(ownerConfirmed), failureClass: read(failure) as FailureClass
          }, "Prepared. Use Orca’s native handoff action.")}>Prepare native handoff</Button>
      </Stack>}
    </Stack>
  </Collapsible>;
}

function SessionDetail({ session, snapshot }: { session: Session; snapshot: RoutingState }) {
  const binding = activeBinding(session);
  const former = formerBinding(session);
  const versions = snapshot.presets.filter(preset => {
    if (preset.archived) return false;
    const revision = latest(preset);
    const samePreset = binding?.presetId === preset.id;
    const stage = revision.stages[samePreset ? binding.stageIndex : 0];
    return stage?.agentProfileId === session.profileId && (!stage.model || stage.model === session.model) &&
      (!stage.effort || stage.effort === session.effort) &&
      (!samePreset || stage.id === binding.preset.stages[binding.stageIndex].id);
  });
  const blocked = read(busy) || !!read(loadError) || !!snapshot.error;
  const lastFailure = binding?.lastFailure ??
    (binding?.observation?.category === "unknown-failure" ? {
      at: binding.observation.at,
      message: "Orca reported a failure without a provider error class."
    } : null);
  const lastActivity = binding?.activity.at(-1);
  const assignmentControl = versions.length > 0 && session.unique && !former && !binding?.pending && !snapshot.truncated &&
    <Stack gap="sm">
      <Select label="Assign preset revision" placeholder="Choose preset" value={read(assignment)}
        options={versions.slice(0, 500).map(item => option(item.id, latest(item).name + " · v" + latest(item).revision))}
        onChange={value => set(assignment, value)} />
      <Button size="sm" variant={binding ? "outline" : "solid"} tone={binding ? "neutral" : "accent"}
        disabled={blocked || !read(assignment)} onPress={() => {
          const preset = versions.find(item => item.id === read(assignment));
          if (preset) return change("assign", {
            hostId: session.hostId, sessionKey: session.key, presetId: preset.id,
            presetRevision: latest(preset).revision, generation: binding?.generation ?? 0
          }, "Preset revision applied.");
        }}>{binding ? "Apply selected revision" : "Assign preset"}</Button>
    </Stack>;
  return <Stack gap="md">
    <Box border background="card" radius="md" padding="sm" direction="column" gap="sm">
        <Row gap="xs" align="center" wrap>
          <Badge tone={session.state === "working" ? "accent" : "neutral"}>{session.state}</Badge>
          <Text size="xs" muted>{[session.workspace, profileName(session.profileId), session.model ?? "Model unknown", session.effort]
            .filter(Boolean).join(" · ")}</Text>
        </Row>
        {former && <Text size="sm">This session handed off ownership. Open the successor to manage the route.</Text>}
        {binding && <Stack gap="xs">
          <Text size="xs" muted>Assigned preset</Text>
          <Text size="sm" weight="semibold">{binding.preset.name} · v{binding.presetRevision}</Text>
          <ProfileChips stages={binding.preset.stages} />
        </Stack>}
        {assignmentControl && (binding
          ? <Collapsible title="Change assigned preset">{assignmentControl}</Collapsible>
          : assignmentControl)}
        {versions.length === 0 && !binding && !former && !snapshot.truncated && !snapshot.error && session.unique &&
          <Text size="xs" muted>Create a preset with this session’s primary agent.</Text>}
        {!session.unique && <Text size="xs" tone="warning">Orca reports this session in more than one location.</Text>}
    </Box>
    {binding && <Stack gap="sm">
      <Row gap="sm" align="center" justify="between" wrap>
        <Heading level={2}>Session route</Heading>
        <Badge tone={binding.paused || binding.pending ? "warning" :
          binding.observation?.category === "completed" ? "success" : "neutral"}>
          {binding.paused || binding.pending ? binding.status :
            binding.observation?.category === "completed" ? "Completed" : binding.status}
        </Badge>
      </Row>
      <Text size="xs" muted>Stage {binding.stageIndex + 1} of {binding.preset.stages.length} · pinned to v{binding.presetRevision}</Text>
      <Route stages={binding.preset.stages} binding={binding} />
      <Text size="sm">{binding.next?.stage ? "Next fallback · " + stageName(binding.next.stage) : "No eligible fallback remains."}</Text>
      {binding.next?.skipped.map(item =>
        <Text size="xs" muted>Skipped stage {item.index + 1} · {item.reason}</Text>)}
      <Text size="xs" muted>{lastFailure ? "Last failure · " + lastFailure.message : "No terminal failure observed."}</Text>
      {lastActivity && <Text size="xs" muted>Latest activity · {lastActivity.message}</Text>}
      <Callout tone="warning" title="Manual handoff">{snapshot.autoBlocker}</Callout>
      <Handoff binding={binding} session={session} snapshot={snapshot} />
      <Button size="sm" variant="ghost" disabled={blocked || (binding.paused && !!binding.pending)} onPress={() =>
        change(binding.paused ? "resume" : "pause", routeRef(binding), binding.paused ? "Manual routing resumed." : "Route paused.")}>
        {binding.paused ? "Resume manual routing" : "Pause route"}
      </Button>
      {binding.activity.length > 0 && <Collapsible title="Activity history">
        <Stack gap="xs">
          {[...binding.activity].reverse().map(item => <Row gap="xs" align="start" wrap>
            <Text size="xs" muted><RelativeTime at={item.at} /></Text>
            <Text size="xs">{item.message}</Text>
          </Row>)}
        </Stack>
      </Collapsible>}
    </Stack>}
  </Stack>;
}

function Sessions({ snapshot }: { snapshot: RoutingState }) {
  const session = snapshot.sessions.find(item => item.key === read(selected));
  const index = Math.max(0, Math.min(read(sessionOffset), Math.ceil(snapshot.sessions.length / pageSize) - 1));
  const listed = snapshot.sessions.slice(index * pageSize, (index + 1) * pageSize);
  if (session && !listed.includes(session)) listed.unshift(session);
  const missing = snapshot.bindings.filter(binding => !snapshot.sessions.some(item =>
    sameLocation(binding, item) && binding.activeSessionId === item.id));
  return <Stack gap="md">
    <Row gap="sm" align="center" justify="between" wrap>
      <Heading level={2}>Orca sessions</Heading>
      <Button size="sm" icon="refresh" disabled={read(busy)} onPress={refresh}>Refresh</Button>
    </Row>
    {snapshot.truncated && <Callout tone="warning">Orca returned a partial session list. Assignment and handoff are paused.</Callout>}
    {session ? <Stack gap="sm">
      <Select label="Choose an Orca session" labelHidden value={session.key} onChange={selectSession}
        options={listed.map(item => option(item.key,
          listed.some(other => other !== item && other.title === item.title) ? item.title + " · " + item.workspace : item.title))} />
      <Pager total={snapshot.sessions.length} index={index} size={pageSize} onChange={value => set(sessionOffset, value)} />
      <SessionDetail session={session} snapshot={snapshot} />
    </Stack> : !snapshot.error && <EmptyState title="No Orca sessions" description="Start an Orca agent, then refresh this list." />}
    {missing.length > 0 && <Collapsible title={"Sessions unavailable · " + missing.length}>
      {missing.slice(0, pageSize).map(binding => <Text size="xs" muted>
        {binding.preset.name} · stage {binding.stageIndex + 1} · {binding.pending ? "Needs reconciliation" : "Session missing from Orca"}
      </Text>)}
    </Collapsible>}
  </Stack>;
}

export function setup() {
  const subscription = plugin.on("routing.changed", () => {
    if (read(tab) !== "sessions") return;
    if (read(busy)) refreshAfterRequest = true;
    else void refresh();
  });
  void refresh();
  return () => subscription.dispose();
}

export default function DeliveryControl() {
  const snapshot = read(state);
  const error = read(loadError) || snapshot?.error;
  const message = read(feedback);
  return <Stack gap="md">
    <Heading level={1}>Delivery Control</Heading>
    {error && <Callout tone="warning" title={error}>
      <Button size="sm" disabled={read(busy)} onPress={refresh}>Retry discovery</Button>
    </Callout>}
    {message && <Callout tone={message.error ? "danger" : "success"}>{message.message}</Callout>}
    <Tabs label="Delivery Control" value={read(tab)} onChange={changeTab}>
      <Tab value="sessions" label="Sessions">
        {snapshot ? <Sessions snapshot={snapshot} /> : !error && <Spinner label="Reading Orca sessions" />}
      </Tab>
      <Tab value="presets" label="Presets">
        {snapshot ? <Presets snapshot={snapshot} /> : !error && <Spinner label="Reading routing presets" />}
      </Tab>
    </Tabs>
  </Stack>;
}
