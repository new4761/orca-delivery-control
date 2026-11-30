"use strict";

feedback.classList.add("session-feedback");
const pages = ["Overview", "Tasks", "Workflows", "Routing presets", "Providers & models", "Sessions", "History"];
const primaryTabs = [["Overview", "Overview"], ["Sessions", "Sessions"], ["Routing presets", "Presets"]];
let page = pages[0], state, editor, busy = false, historyFilter = "", discovery = null;
let sessionSearch = "", sessionFilter = "all", selectedSession = "";
const bridge = window.orca?.plugin;
const taskContainer = el("div", "task-views");
const taskContent = el("div", "task-panel");
const taskFeedback = el("div", "task-feedback");
taskFeedback.setAttribute("role", "status");
taskContainer.append(taskContent, taskFeedback);
let taskViews;
const get = (rows, ref) => rows.find(row => row.id === ref.id && row.revision === ref.revision);
const latest = rows => [...new Map(rows.map(row => [row.id, row])).values()].filter(row => !row.archived);
const version = row => row.label + " v" + row.revision;
const refKey = row => row.id + ":" + row.revision;
const parseRef = value => {
  const [id, revision] = value.split(":");
  return { id, revision: Number(revision) };
};
const slug = value => value.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
const split = value => value.split(",").map(item => item.trim()).filter(Boolean);
const roleLabel = role => ({ single: "Single agent", leader: "Leader", worker: "Worker" })[role];

function el(tag, cls, ...children) {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  for (const child of children.flat(Infinity)) if (child != null && child !== false) node.append(child);
  return node;
}

const small = text => el("p", "small", text);
const card = (...children) => el("section", "card session-card", children);
const heading = title => el("h2", "", title);
function field(text, control) {
  const caption = el("span", "", text);
  caption.id = "label-" + (++fieldIndex);
  control.setAttribute("aria-labelledby", caption.id);
  return el("label", "", caption, control);
}
let fieldIndex = 0;
const row = (...children) => el("div", "row", children);
function button(text, action, props = {}) {
  const node = el("button", props.primary ? "primary" : "", text);
  node.type = props.submit ? "submit" : "button";
  node.disabled = !!props.disabled;
  if (props.label) node.setAttribute("aria-label", props.label);
  if (action) node.addEventListener("click", action);
  return node;
}
function input(type, value = "") {
  const node = el("input");
  node.type = type;
  node.value = value;
  return node;
}
function select(options, value, onChange) {
  const node = el("select");
  for (const [key, label] of options) {
    const option = el("option", "", label);
    option.value = key;
    node.append(option);
  }
  node.value = value ?? options[0]?.[0] ?? "";
  if (onChange) node.addEventListener("change", () => onChange(node.value));
  return node;
}
const options = (rows, value = row => row.id, label = row => row.label) => rows.map(row => [value(row), label(row)]);
const versions = (rows, selected) => rows.filter(row => !row.archived &&
  (latest(rows).some(current => current.id === row.id) || refKey(row) === selected));
const policies = [["hold", "Hold"], ["skip", "Skip"], ["probe", "One bounded probe"]];
const modes = [["single", "Single agent"], ["leader_worker", "Leader + workers"]];
const statuses = { configured: "Configured", active: "Active · receipt verified", held: "Held", reconcile: "Receipt unresolved",
  waiting: "Waiting", fencing: "Fence unresolved", handoff: "Ready to resume" };

async function request(action, value) {
  if (!bridge?.request) throw Error("Open Delivery Control in Orca to use its controller.");
  const response = await bridge.request("sessions." + action, value ?? null, { timeoutMs: 10_000 });
  if (response?.error) throw Error(response.error);
  if (!response || !Object.hasOwn(response, "result")) throw Error("Routing controller is disconnected.");
  return response.result;
}

function status(message, error = false) {
  feedback.replaceChildren(message ? el("p", error ? "callout" : "small", message) : "");
}
async function execute(action, getValue, message, close = false) {
  if (busy) return;
  busy = true;
  status("Saving…");
  try {
    const result = await request(action, getValue());
    state = await request("read");
    if (close) editor = null;
    render();
    status(result === "reconcile" ? "The receipt is unresolved. Inspect it before retrying." : message);
    if (close) app.querySelector("main h2")?.focus();
  } catch (error) {
    status(error.message || "The controller could not verify the action.", true);
  } finally { busy = false; }
}

function edit(kind, original = {}, duplicate = false) {
  const value = structuredClone(original);
  if (duplicate) { delete value.id; value.label += " copy"; }
  if (kind === "route" && !value.candidates) Object.assign(value, { candidates: [], unknown: "hold", retryLimit: 1, instructions: "", recovery: "stay" });
  if (kind === "workflow" && !value.mode) value.mode = "single";
  editor = { kind, value, previous: duplicate ? 0 : original.revision ?? 0, node: null };
  render();
  app.querySelector("form input")?.focus();
}

function form(title, body, save, label = "Save") {
  const node = el("form", "session-form", heading(title), body,
    row(button(label, null, { submit: true, primary: true }), button("Cancel", () => {
      editor = null; render(); app.querySelector("main h2")?.focus();
    })));
  node.addEventListener("submit", event => { event.preventDefault(); save(); });
  return card(node);
}

function nameFields(value) {
  const name = input("text", value.label);
  name.required = true;
  name.maxLength = 100;
  name.oninput = () => { value.label = name.value; };
  return field("Name", name);
}

function versionEditor() {
  const { kind, value, previous } = editor;
  if (kind === "route" && editor.node != null && value.candidates?.[editor.node]) return nodeEditor(value);
  const title = { route: "Routing preset", workflow: "Workflow", deployment: "Model deployment",
    provider: "Provider", account: "Account" }[kind];
  const details = { route: routeFields, workflow: workflowFields, deployment: deploymentFields,
    provider: providerFields, account: accountFields }[kind]();
  return form(previous ? "Edit " + title.toLowerCase() : "New " + title.toLowerCase(), [nameFields(value), details],
    () => execute("save", () => ({ kind, previous, value: { ...value, id: value.id ?? slug(value.label) } }),
      previous ? "Saved a new revision. Existing sessions keep their pinned version." : "Configuration saved.", true),
    previous ? "Save new revision" : "Save " + title.toLowerCase());
}

function routeFields() {
  const value = editor.value;
  const available = latest(state.config.deployments).filter(dep => !value.candidates.some(row => row.deployment === dep.id));
  const add = select([["", "Choose a deployment"], ...options(available, refKey, version)]);
  const rerenderRank = (index, direction) => {
    render();
    const label = app.querySelectorAll(".rank-tools")[index]?.querySelector('[data-move="' + direction + '"]:not(:disabled)');
    (label ?? app.querySelectorAll(".rank-tools")[index]?.querySelector('input'))?.focus();
  };
  const ordered = el("ol", "rank-list", value.candidates.map((candidate, index) => {
    const { deployment, revision } = candidate;
    const dep = get(state.config.deployments, { id: deployment, revision });
    const effort = select((dep?.efforts ?? []).map(level => [level, level]), candidate.effort, level => { candidate.effort = level; });
    const move = (offset, direction, text) => {
      const target = index + offset;
      const control = button(text, () => {
        [value.candidates[index], value.candidates[target]] = [value.candidates[target], value.candidates[index]];
        rerenderRank(target, direction);
      }, { label: direction + " " + (dep?.label ?? deployment),
        disabled: target < 0 || target >= value.candidates.length });
      control.dataset.move = direction;
      return control;
    };
    const enabled = input("checkbox");
    enabled.checked = candidate.enabled;
    enabled.onchange = () => { candidate.enabled = enabled.checked; };
    return el("li", "rank", el("div", "stack", el("h3", "", String(index + 1) + ". " + (dep ? version(dep) : deployment)),
      field("Effort for " + (dep?.label ?? deployment), effort),
      small(dep ? dep.account + " · " + dep.host : "Pinned deployment is missing."),
      candidate.notes && small("Stage: " + candidate.notes)),
    el("div", "rank-tools", field("Enabled", enabled), move(-1, "Move up", "↑"), move(1, "Move down", "↓"),
      button("Edit stage", () => { editor.node = index; render(); app.querySelector("main h2")?.focus(); },
        { label: "Edit stage " + (dep?.label ?? deployment) }),
      button("Remove", () => { value.candidates.splice(index, 1); render(); document.getElementById("add-deployment")?.focus(); },
        { label: "Remove " + (dep?.label ?? deployment) })));
  }));
  const retries = input("number", value.retryLimit);
  retries.min = 0; retries.max = 5;
  retries.oninput = () => { value.retryLimit = retries.valueAsNumber; };
  const addModel = button("Add deployment", () => {
    const ref = parseRef(add.value);
    const dep = get(state.config.deployments, ref);
    if (!dep) return;
    value.candidates.push({ deployment: dep.id, revision: dep.revision, effort: dep.efforts[0], enabled: true });
    render(); document.getElementById("add-deployment")?.focus();
  });
  addModel.id = "add-deployment";
  addModel.disabled = true;
  add.onchange = () => { addModel.disabled = !add.value; };
  if (editor.node != null && value.candidates[editor.node]) return [nodeEditor(value)];
  const instructions = el("textarea");
  instructions.value = value.instructions ?? "";
  instructions.rows = 4;
  instructions.placeholder = "Shared instructions for all route stages";
  instructions.oninput = () => { value.instructions = instructions.value; };
  return [ordered, field("Model deployment", add), row(addModel), el("div", "session-fields",
    field("Unknown quota", select(policies, value.unknown, mode => { value.unknown = mode; })),
    field("Retry limit", retries)),
    field("Preset instructions · optional", instructions),
    small("Preserved across handoffs. Instructions do not replace the routing engine."),
    field("Recovery policy", select([["stay", "Stay on fallback"], ["manual", "Manual failback"],
      ["safe", "Return when healthy and safe"]], value.recovery ?? "stay", mode => { value.recovery = mode; })),
    small("On eligible failure → next stage · On successful completion → finish route · All eligible stages unavailable → Pause"),
    small("Failback occurs at the next safe boundary.")];
}

function nodeEditor(value) {
  const index = editor.node;
  const candidate = value.candidates[index];
  const dep = get(state.config.deployments, { id: candidate.deployment, revision: candidate.revision });
  const available = latest(state.config.deployments);
  const picker = select(options(available, refKey, version), candidate.deployment + ":" + candidate.revision, selected => {
    const ref = parseRef(selected);
    const next = get(state.config.deployments, ref);
    candidate.deployment = ref.id; candidate.revision = ref.revision;
    if (next && !next.efforts.includes(candidate.effort)) candidate.effort = next.efforts[0];
    render();
  });
  const notes = el("textarea");
  notes.value = candidate.notes ?? "";
  notes.rows = 3;
  notes.placeholder = "Additional instructions for this stage";
  notes.oninput = () => { candidate.notes = notes.value; };
  const agents = discovery?.agents?.length ? discovery.agents.map(agent => [agent.id, agent.name + (agent.isDefault ? " · default" : "")])
    : [[candidate.agent ?? "", candidate.agent ?? "Orca default agent"]];
  const agentSelect = select([["", "Orca default"], ...agents.filter(([key]) => key)], candidate.agent ?? "",
    picked => { candidate.agent = picked || undefined; render(); });
  const surfaceSelect = select([["", "Orca default"], ["chat", "Chat"], ["terminal", "Terminal"]],
    candidate.surface ?? "", picked => { candidate.surface = picked || undefined; });
  const moveNode = offset => {
    const target = index + offset;
    [value.candidates[index], value.candidates[target]] = [value.candidates[target], value.candidates[index]];
    editor.node = target; render();
  };
  return form(index ? "Fallback " + index : "Primary agent", [
    field("Agent profile", picker),
    field("Agent harness / ADE", agentSelect),
    field("Launch surface", surfaceSelect),
    card(small("Harness / ADE · " + (candidate.agent ?? "Orca default") + " · " + (candidate.surface ?? "Orca surface")),
      small("Provider / account · " + (dep ? (state.config.accounts.find(row => row.id === dep.account)?.provider ?? "Unknown") + " · " + dep.account : "Unknown") + " · chosen by Orca per launch"),
      small("Model / effort · " + (dep?.model ?? "Profile default") + " · " + candidate.effort),
      small("Fast mode and permission mode follow the agent's Orca settings; Orca exposes no per-launch control for them."),
      small("Role is independent of route priority and never grants extra permissions.")),
    field("Stage instructions · optional", notes),
    row(button("↑ Move up", () => moveNode(-1), { disabled: index === 0 }),
      button("↓ Move down", () => moveNode(1), { disabled: index === value.candidates.length - 1 }),
      button("Remove", () => { value.candidates.splice(index, 1); editor.node = null; render(); },
        { disabled: value.candidates.length === 1 })),
  ], () => { editor.node = null; render(); }, "Done");
}

function openTeamSetup() {
  page = "Workflows";
  status("");
  const template = latest(state.config.workflows).find(workflow => workflow.id === "software-delivery");
  const { leader, worker } = template ?? {};
  edit("workflow", { mode: "leader_worker", leader, worker });
}

function workflowFields() {
  const value = editor.value;
  const team = value.mode === "leader_worker";
  const topology = el("fieldset", "stack", el("legend", "", "Workflow mode"),
    el("div", "session-modes", modes.map(([key, label]) => {
      const choice = input("radio", key);
      choice.name = "workflow-mode";
      choice.id = "workflow-mode-" + key;
      choice.checked = value.mode === key;
      choice.onchange = () => {
        value.mode = key;
        render();
        document.getElementById(choice.id)?.focus();
      };
      return field(label, choice);
    })));
  const roles = team ? ["leader", "worker"] : ["single"];
  value.workers = 1;
  return [topology, team && small("Choose a routing preset for each role. Saving the workflow leaves execution offline."),
    roles.map(role => {
      const ref = value[role];
      const key = ref && ref.route + ":" + ref.revision;
      const picker = select([["", "Choose a revision"], ...options(versions(state.config.routes, key), refKey, version)],
        key, selected => {
          const { id, revision } = parseRef(selected);
          value[role] = { route: id, revision };
          const pos = picker.id;
          render(); document.getElementById(pos)?.focus();
        });
      picker.id = role + "-route";
      picker.required = true;
      const route = ref && get(state.config.routes, { id: ref.route, revision: ref.revision });
      return el("fieldset", "stack session-role", el("legend", "", roleLabel(role)),
        field(roleLabel(role) + " routing preset", picker), route && chain(route));
    })];
}

function providerFields() {
  const value = editor.value;
  value.adapter ??= "fixture";
  return field("Adapter", select([["fixture", "Fixture"], ["orca-agent", "Orca agent"],
    ["gateway", "HTTP gateway (request only)"]], value.adapter, adapter => { value.adapter = adapter; }));
}
function accountFields() {
  const value = editor.value;
  const accounts = state.config.providers;
  value.provider ??= accounts[0]?.id;
  value.buckets ??= [];
  const buckets = input("text", value.buckets.join(", "));
  buckets.oninput = () => { value.buckets = split(buckets.value); };
  const credential = input("text", value.credentialRef ?? "");
  credential.oninput = () => { value.credentialRef = credential.value || null; };
  return [field("Provider", select(options(accounts), value.provider, provider => { value.provider = provider; })),
    field("Verified quota bucket IDs", buckets), field("Credential reference (optional)", credential),
    small("Enter a reference name only. Fixture requests never access credentials.")];
}
function deploymentFields() {
  const value = editor.value;
  value.account ??= state.config.accounts[0]?.id;
  value.host ??= "local";
  value.model ??= null;
  value.efforts ??= ["high"];
  value.capabilities ??= [];
  const model = input("text", value.model ?? "");
  model.oninput = () => { value.model = model.value || null; };
  const host = input("text", value.host);
  host.required = true;
  host.oninput = () => { value.host = host.value; };
  const effort = input("text", value.efforts.join(", "));
  effort.required = true;
  effort.oninput = () => { value.efforts = split(effort.value); };
  return [field("Account", select(options(state.config.accounts, x => x.id, x => x.label ?? x.id), value.account,
    account => { value.account = account; })), el("div", "session-fields", field("Canonical model ID", model),
    field("Execution host", host), field("Supported efforts", effort)),
    el("fieldset", "stack settings", el("legend", "", "Fixture capabilities"),
      ["workspace", "tools", "checkpoint", "fence", "coordinate"].map(capability => {
        const enabled = input("checkbox");
        enabled.checked = value.capabilities.includes(capability);
        enabled.onchange = () => {
          value.capabilities = value.capabilities.filter(x => x !== capability);
          if (enabled.checked) value.capabilities.push(capability);
        };
        return field(capability, enabled);
      }))];
}

function chain(route) {
  return el("ol", "", route.candidates.filter(row => row.enabled).map(candidate => {
    const deployment = get(state.config.deployments, { id: candidate.deployment, revision: candidate.revision });
    const provider = deployment ? state.config.accounts.find(row => row.id === deployment.account)?.provider : null;
    return el("li", "", [candidate.agent ?? provider ?? "agent", deployment?.model ?? deployment?.label ?? candidate.deployment,
      candidate.effort, provider ?? "provider", candidate.surface ?? "Orca surface"].filter(Boolean).join(" · "));
  }));
}
function routeChips(route) {
  return el("div", "chip-row", route.candidates.map((candidate, index) => {
    const dep = get(state.config.deployments, { id: candidate.deployment, revision: candidate.revision });
    return [index ? el("span", "chip-arrow", "→") : null,
      el("span", "chip" + (candidate.enabled ? "" : " chip-off"), (dep?.label ?? candidate.deployment) + " · " + candidate.effort)];
  }).flat());
}
function routeAssignments(route) {
  const workflows = latest(state.config.workflows).filter(workflow =>
    ["single", "leader", "worker"].some(role => workflow[role]?.route === route.id));
  const sessions = state.sessions.filter(session => {
    const workflow = get(state.config.workflows, session.workflow);
    return workflow && ["single", "leader", "worker"].some(role => workflow[role]?.route === route.id);
  });
  return { workflows: workflows.length, sessions: sessions.length };
}
function configCard(kind, item, details) {
  const referenced = kind === "route" && (() => {
    const counts = routeAssignments(item);
    return counts.workflows > 0 || counts.sessions > 0;
  })();
  return card(heading(version(item)), details, row(button("Edit", () => edit(kind, item), { label: "Edit " + item.label }),
    kind !== "deployment" && button("Duplicate", () => edit(kind, item, true), { label: "Duplicate " + item.label }),
    button("Archive", () => {
      editor = { kind: "archive", type: kind, value: item }; render();
      app.querySelector("form button")?.focus();
    }, { label: "Archive " + item.label, disabled: referenced })),
    referenced && small("Referenced by a workflow or session pin. Unassign it first; active history is preserved."));
}
function versionsPage(kind) {
  const isRoute = kind === "route";
  const available = latest(isRoute ? state.config.routes : state.config.workflows);
  return [row(heading(page), button(isRoute ? "New preset" : "New workflow", () => edit(kind), { primary: true })),
    !isRoute && row(button("Set up leader + workers", openTeamSetup)),
    available.map(item => configCard(kind, item, isRoute ? [routeChips(item),
      small("Unknown quota · " + item.unknown + " · " +
        ({ stay: "Stay on fallback", manual: "Manual failback", safe: "Return when healthy and safe" })[item.recovery ?? "stay"]),
      small(routeAssignments(item).sessions + " assigned sessions · " + routeAssignments(item).workflows + " workflows"),
      small(item.instructions?.trim() ? "Dedicated instructions" : "No preset instructions")] : [
      small(item.mode === "single" ? "Single agent" : "Leader + one worker"),
      ["single", "leader", "worker"].filter(role => item[role]).map(role => {
        const ref = item[role];
        const route = get(state.config.routes, { id: ref.route, revision: ref.revision });
        return small(roleLabel(role) + " · " + (route ? version(route) : "Missing preset"));
      })]))];
}

function providers() {
  return [heading(page), row(button("Add provider", () => edit("provider"), { primary: true }),
    button("Add account", () => edit("account")), button("Add deployment", () => edit("deployment"))),
    state.config.providers.map(provider => card(heading(provider.label), small({
      fixture: "Fixture adapter", gateway: "HTTP gateway · request only", "orca-agent": "Orca agent · native recovery unverified"
    }[provider.adapter]), state.config.accounts.filter(account => account.provider === provider.id)
      .map(account => small((account.label ?? account.id) + " · " + (account.buckets.join(", ") || "No verified quota buckets"))))),
    latest(state.config.deployments).map(dep => configCard("deployment", dep, [small(dep.model ?? "Canonical model unresolved"),
      small(dep.account + " · " + dep.host + " · " + dep.efforts.join(", ")), small("Quota · " +
        (state.observations.find(item => item.scope === "deployment:" + dep.id + ":" + dep.revision && item.expiresAt > Date.now())?.status ?? "Unknown")),
      state.config.providers.some(provider => provider.adapter === "fixture" &&
        state.config.accounts.some(account => account.provider === provider.id && account.id === dep.account)) &&
      row(button("Set fixture quota", () => { editor = { kind: "observe", value: dep }; render(); },
        { label: "Set fixture quota for " + dep.label }))]))];
}

function assignment() {
  const value = editor.value;
  const initial = value.workflow;
  const key = initial && refKey(initial);
  const picker = select([["", "Choose a workflow revision"], ...options(versions(state.config.workflows, key), refKey, version)],
    key, selected => {
      value.workflow = parseRef(selected);
      render(); document.getElementById("assign-workflow")?.focus();
    });
  picker.id = "assign-workflow";
  picker.required = true;
  const workflow = initial && get(state.config.workflows, initial);
  const target = (label, key) => {
    const node = input("text", value[key] ?? "");
    node.required = true;
    node.oninput = () => { value[key] = node.value; };
    return field(label, node);
  };
  return form("Assign fixture session", [nameFields(value), field("Workflow revision", picker),
    el("div", "session-fields", target(workflow?.mode === "leader_worker" ? "Leader task ID" : "Task ID", "task"),
      target(workflow?.mode === "leader_worker" ? "Leader worktree ID" : "Worktree ID", "worktree")),
    workflow?.mode === "leader_worker" && el("div", "session-fields", target("Worker task ID", "workerTask"),
      target("Worker worktree ID", "workerWorktree"))],
  () => execute("assign", () => ({ ...value, id: value.id ?? slug(value.label), fixture: true, native: true }),
    "Session configured.", true), "Assign workflow");
}
function observation() {
  const dep = editor.value;
  const account = state.config.accounts.find(row => row.id === dep.account);
  const scope = select([["", "This deployment"], ...account.buckets.map(bucket => [bucket, bucket])]);
  const quota = select([["available", "Available"], ["unavailable", "Exhausted / cooling down"],
    ["unknown", "Unknown"], ["blocked", "Adapter blocker"]]);
  const minutes = input("number", 30);
  minutes.min = 1; minutes.max = 1440; minutes.required = true;
  return form("Set fixture quota", [small(dep.label), field("Scope", scope), field("Status", quota),
    field("Valid for minutes", minutes)], () => execute("observe", () => ({ deployment: dep.id,
    revision: dep.revision, bucket: scope.value, status: quota.value, minutes: minutes.valueAsNumber }),
    "Fixture observation recorded.", true), "Record observation");
}
function roleCard(session, slot, overview) {
  const args = { session: session.id, role: slot.role, epoch: slot.epoch };
  const receipt = slot.attempt;
  return el("div", "stack settings", el("div", "between", el("h3", "", roleLabel(slot.role)),
    el("span", "pill " + (slot.phase === "held" ? "warn" : ""), statuses[slot.phase] ?? slot.phase)),
    small(slot.preset + " · Epoch " + slot.epoch),
    receipt && small("Effective · " + receipt.model + " · " + receipt.effort),
    slot.checkpoint && small("Checkpoint · " + slot.checkpoint.boundary),
    slot.ownedAt && small("Context · " + Math.max(0, Math.floor((Date.now() - slot.ownedAt) / 60_000)) + " min / 240 min"),
    slot.wait && small("Waiting for " + slot.wait.kind + " · " + slot.wait.target),
    slot.reason && small(slot.reason),
    !overview && !session.terminal && row(
      ["configured", "waiting", "handoff"].includes(slot.phase) &&
        button(slot.phase === "handoff" ? "Resume fixture" : "Dispatch fixture",
          () => execute("dispatch", () => args, "See the role and History for the routing result."), { primary: true }),
      slot.phase === "reconcile" && button("Reconcile receipt", () => execute("reconcile", () => args, "Receipt checked.")),
      slot.phase === "fencing" && button("Verify fixture fence", () => execute("recover", () => args, "Fixture fence confirmed.")),
      slot.phase === "active" && button("Save checkpoint", () => {
        editor = { kind: "checkpoint", args }; render();
      }),
      slot.phase === "active" && slot.checkpoint?.epoch === slot.epoch && button("Prepare recovery", () => {
        editor = { kind: "recover", args }; render();
      })));
}
function sessionCard(session, overview = false) {
  const workflow = get(state.config.workflows, session.workflow);
  return card(heading(session.label), small((workflow ? version(workflow) : "Missing workflow") + " · " +
    (session.terminal ? "Closed" : "Fixture")), session.roles.map(slot => roleCard(session, slot, overview)),
    !overview && !session.terminal && session.roles.every(slot => slot.phase === "configured") && row(
      button("Reassign", () => {
        const worker = session.roles.find(slot => slot.role === "worker");
        editor = { kind: "assign", value: { ...session, previous: session.revision, workerTask: worker?.task,
          workerWorktree: worker?.worktree } };
        render();
      }),
      button("Close fixture", () => { editor = { kind: "retire", value: session }; render(); })));
}
function freshObservation(scope) {
  return state.observations.find(item => item.scope === scope && item.expiresAt > Date.now());
}
function poolStatus(account) {
  const deps = latest(state.config.deployments).filter(dep => dep.account === account.id);
  const scopes = [...account.buckets.map(bucket => "bucket:" + bucket),
    ...deps.map(dep => "deployment:" + dep.id + ":" + dep.revision)];
  const seen = scopes.map(freshObservation).filter(Boolean);
  if (seen.some(item => item.status === "unavailable" || item.status === "blocked")) return "Limited";
  if (seen.some(item => item.status === "available")) return "Available";
  return "Unknown";
}
function overviewPage() {
  const accounts = state.config.accounts;
  const counts = { Available: 0, Limited: 0, Unknown: 0 };
  for (const account of accounts) counts[poolStatus(account)] += 1;
  const health = [heading("Provider health"),
    el("div", "summary-grid", Object.entries(counts).map(([name, count]) =>
      el("div", "card", el("p", "metric", String(count)), small(name)))),
    ...state.config.providers.map(provider => card(heading(provider.label),
      small("Adapter · " + provider.adapter),
      accounts.filter(account => account.provider === provider.id).map(account =>
        el("div", "between", el("span", "", (account.label ?? account.id) + " · " +
          (account.buckets.join(", ") || "Quota pool unverified")),
          el("span", "pill " + (poolStatus(account) === "Limited" ? "warn" : poolStatus(account) === "Available" ? "good" : ""),
            poolStatus(account)))),
      small("Usage and reset time unknown when no fresh evidence. No paid model request is used for probing.")))];
  const profiles = [heading("Agent profiles"), small("Separate from providers. A harness/ADE such as Pi is not a provider."),
    ...latest(state.config.deployments).map(dep => {
      const account = state.config.accounts.find(row => row.id === dep.account);
      const provider = state.config.providers.find(row => row.id === account?.provider);
      const status = freshObservation("deployment:" + dep.id + ":" + dep.revision)?.status ?? "unknown";
      return el("div", "card between", el("div", "", el("h3", "", dep.label),
        small((provider?.label ?? "Unknown provider") + " · " + dep.host + " · " + (dep.model ?? "Profile default"))),
        el("span", "pill", status === "unknown" ? "Unverified" : status));
    })];
  const harnesses = [heading("Installed agent harnesses"),
    card(discovery?.agents?.length ? discovery.agents.map(agent =>
      el("div", "between", el("span", "", agent.name), el("span", "pill", agent.isDefault ? "Orca default" : "Installed")))
      : small("Harness discovery unavailable. Orca remains the source of truth for installed agents."))];
  const activity = [heading("Recent routing activity"),
    card(state.journal.length ? state.journal.slice(-5).reverse().map(entry =>
      el("article", "session-event stack", el("h3", "", entry.type),
        small(entry.session + " · " + roleLabel(entry.role) + " · " + new Date(entry.at).toLocaleString()),
        entry.reason && small(entry.reason))) : small("No routing events recorded."))];
  return [...health, ...harnesses, ...profiles, ...activity, ...sessionList(true)];
}
function sessionDetail(session) {
  const workflow = get(state.config.workflows, session.workflow);
  const rows = session.roles.map(slot => {
    const ref = workflow?.[slot.role];
    const route = ref && get(state.config.routes, { id: ref.route, revision: ref.revision });
    const pending = ["reconcile", "fencing", "handoff"].includes(slot.phase);
    return el("div", "stack settings", el("h3", "", roleLabel(slot.role)),
      small("Assigned preset · " + (route ? version(route) : "Missing preset") + " · pinned revision (workflow " +
        (workflow ? version(workflow) : "missing") + ")"),
      route && routeChips(route),
      small("Configured route: " + (slot.preset ?? "Unassigned")),
      small("Actual owner: " + (slot.attempt ? slot.attempt.model + " · " + slot.attempt.effort + " · confirmed" :
        pending ? "None — handoff pending, previous owner not replaced" : "None confirmed yet")),
      el("span", "pill " + (pending ? "warn" : slot.phase === "active" ? "good" : ""),
        pending ? "Handoff pending" : slot.phase === "active" ? "Owner confirmed" : statuses[slot.phase] ?? slot.phase),
      route?.instructions?.trim() && small("Preset instructions · " + route.instructions),
      (route?.candidates ?? []).filter(c => c.notes).map(c => small("Stage · " + c.notes)));
  });
  const events = state.journal.filter(entry => entry.session === session.id).slice(-8).reverse();
  return card(heading("Selected session"), small(session.label + " · Assignment is not proof of protection."),
    el("p", "callout", state.nativeBlocker), ...rows,
    heading("Event history"),
    events.length ? events.map(entry => el("article", "session-event stack", el("h3", "", entry.type),
      small(roleLabel(entry.role) + " · " + new Date(entry.at).toLocaleString()), entry.reason && small(entry.reason))) :
      small("No events for this session."));
}
function sessionList(overview) {
  if (!overview) {
    const query = sessionSearch.toLowerCase();
    const visible = state.sessions.filter(session =>
      (session.label + " " + session.id).toLowerCase().includes(query) &&
      (sessionFilter === "all" || (sessionFilter === "closed" ? session.terminal :
        session.roles.some(slot => slot.phase === sessionFilter))));
    const chosen = visible.find(session => session.id === selectedSession) ?? visible[0];
    const search = input("search", sessionSearch);
    search.placeholder = "Search sessions…";
    search.setAttribute("aria-label", "Search sessions");
    search.oninput = () => { sessionSearch = search.value; render();
      const next = app.querySelector("[aria-label='Search sessions']"); next?.focus(); next?.setSelectionRange(next.value.length, next.value.length); };
    return [row(heading(page), button("Assign fixture", () => {
      editor = { kind: "assign", value: {} }; render(); app.querySelector("form input")?.focus();
    }, { primary: true })),
    row(search, field("Filter", select([["all", "All"], ["configured", "Configured"], ["active", "Active"],
      ["handoff", "Handoff pending"], ["closed", "Closed"]], sessionFilter, value => { sessionFilter = value; render(); }))),
    small(state.sessions.length + " sessions · " + visible.length + " shown"),
    ...visible.map(session => {
      const cardNode = sessionCard(session, false);
      cardNode.addEventListener("click", event => {
        if (event.target.closest("button,select,input,textarea,a")) return;
        selectedSession = session.id; render();
      });
      if (chosen?.id === session.id) cardNode.classList.add("selected-card");
      return cardNode;
    }),
    visible.length === 0 && card(small("No matching sessions.")),
    chosen && sessionDetail(chosen)];
  }
  return [row(heading(page), !overview && button("Assign fixture", () => {
    editor = { kind: "assign", value: {} }; render(); app.querySelector("form input")?.focus();
  }, { primary: true })),
  overview && card(heading("Leader + workers"), small("Give the leader and the worker separate fallback chains."),
    row(button("Set up leader + workers", openTeamSetup, { primary: true }))),
  card(el("div", "between", el("h3", "", "Controller"), el("span", "pill mode", "Fixture available")),
    small(state.nativeBlocker),
    overview && small("Watchdog · Read-only check at " + new Date(state.watchdog.checkedAt).toLocaleTimeString()),
    overview && state.watchdog.due.map(item => small(item.session + " · " + roleLabel(item.role) + " · " + item.reason))),
  (overview ? state.sessions.filter(session => !session.terminal).slice(-4) : state.sessions)
    .map(session => sessionCard(session, overview)),
  state.sessions.length === 0 && card(small("No sessions assigned.")),
  overview && card(el("h3", "", "Legacy routing"),
    state.legacy ? small(state.legacy.presets.length + " legacy presets copied for review. " +
      (state.legacy.reservation ? "An existing reservation was retained." : "No prior reservation found.")) :
      button("Import legacy settings for review", () => execute("migrate", () => ({}), "Legacy settings retained.")))];
}

function history() {
  return [heading(page), field("Session", select([["", "All sessions"], ...options(state.sessions)], historyFilter,
    value => { historyFilter = value; render(); app.querySelector("main select")?.focus(); })),
  card(state.journal.length ? state.journal.filter(entry => !historyFilter || entry.session === historyFilter).slice(-80).reverse().map(entry =>
    el("article", "session-event stack", el("h3", "", entry.type), small(entry.session + " · " + roleLabel(entry.role) +
      " · " + new Date(entry.at).toLocaleString()), entry.reason && small(entry.reason),
    entry.requested && small("Requested · " + entry.requested.model + " · " + entry.requested.effort),
    entry.receipt && small("Effective · " + entry.receipt.model + " · " + entry.receipt.effort),
    entry.decisions?.length && el("details", "", el("summary", "", "Candidate decisions"), el("ol", "",
      entry.decisions.map(decision => el("li", "", decision.deployment + " · " + decision.reason))))))
    : small("No routing events recorded."))];
}

function recovery() {
  const { kind, args } = editor;
  const boundary = input("text", "safe-boundary");
  boundary.required = true;
  const reason = select([["quota", "Quota exhausted"], ["context", "Context exhausted"], ["deadline", "Four-hour deadline"],
    ["transient", "Transient rate limit"]]);
  const seconds = input("number", 60);
  seconds.min = 1; seconds.max = 3600;
  const retryDelay = field("Retry delay in seconds", seconds);
  retryDelay.hidden = true;
  reason.onchange = () => { retryDelay.hidden = reason.value !== "transient"; };
  if (kind === "checkpoint") return form("Save fixture checkpoint", field("Boundary ID", boundary),
    () => execute("checkpoint", () => ({ ...args, boundary: boundary.value }), "Checkpoint saved.", true),
    "Save checkpoint");
  return form("Prepare fixture recovery", [small("Fence the current fixture executor and keep the same task and checkpoint."),
    field("Recovery reason", reason), retryDelay],
  () => execute("recover", () => ({ ...args, reason: reason.value, seconds: seconds.valueAsNumber }),
    "Fixture executor fenced.", true), "Fence fixture executor");
}

function region() {
  if (page === "Tasks") return taskContainer;
  if (!state) return card(heading("Routing controller"), small(bridge ? "Connecting…" : "Open Delivery Control in Orca."));
  if (editor?.kind === "assign") return assignment();
  if (editor?.kind === "observe") return observation();
  if (["checkpoint", "recover"].includes(editor?.kind)) return recovery();
  if (editor?.kind === "retire") {
    const session = editor.value;
    return form("Close fixture session", small(session.label + " will release its fixture reservations."),
      () => execute("retire", () => ({ session: session.id, previous: session.revision }), "Fixture closed.", true),
      "Close fixture");
  }
  if (editor?.kind === "archive") {
    const { value, type } = editor;
    return form("Archive " + value.label, small("Existing sessions keep their pinned versions."),
      () => execute("archive", () => ({ kind: type, id: value.id, revision: value.revision }), "Archived.", true),
      "Archive configuration");
  }
  if (editor) return versionEditor();
  return ({ Overview: overviewPage, Workflows: () => versionsPage("workflow"),
    "Routing presets": () => versionsPage("route"), "Providers & models": providers,
    Sessions: () => sessionList(false), History: history })[page]();
}

function render() {
  const nav = select(pages.map(page => [page, page]), page, selected => {
    page = selected; editor = null; status("");
    render();
    if (page === "Tasks") {
      taskViews ??= createTaskViews(taskContent, taskFeedback);
      taskViews.show();
    }
    document.getElementById("session-navigation")?.focus();
  });
  nav.id = "session-navigation";
  const mark = el("span", "mark", "⇄");
  mark.setAttribute("aria-hidden", "true");
  const tabs = el("nav", "dc-tabs", primaryTabs.map(([target, text]) => {
    const tab = button(text, () => { page = target; editor = null; status(""); render();
      if (page === "Tasks") { taskViews ??= createTaskViews(taskContent, taskFeedback); taskViews.show(); } });
    if (page === target) tab.setAttribute("aria-current", "page");
    return tab;
  }));
  tabs.setAttribute("aria-label", "Main navigation");
  const content = el("main", "session-content", region());
  const firstTitle = content.querySelector("h2");
  if (firstTitle) firstTitle.tabIndex = -1;
  app.replaceChildren(el("header", "session-header", el("div", "brand", mark, el("h1", "", "Delivery Control")),
    tabs, el("nav", "session-nav", field("Section", nav))), content);
  feedback.hidden = page === "Tasks";
}
render();
async function connect() {
  try {
    state = await request("read");
    discovery = await request("discovery").catch(() => null);
    if (page !== "Tasks") render();
    status("");
  }
  catch (error) {
    status(error.message, true);
    feedback.append(button("Retry connection", connect));
  }
}
if (bridge) void connect();
