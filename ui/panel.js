"use strict";
const defaults = JSON.parse(document.getElementById("defaults").textContent);
const host = window.orca;
const draftKey = "delivery-control-draft-v1";
const snapshotKey = "delivery-control-snapshot-v1";
const presetKey = "delivery-control-presets-v1";
const museQuotaDefaults = {five_hour:"wait", weekly:"failover"};
const names = rehearsal ? ["Overview", "Failover", "Providers", "History"] : ["Routing", "Tasks", "Providers", "History"];
const taskLabels = {Routing:"Worker rules", Tasks:"Dispatch", Providers:"Provider usage", History:"Task history"};
const providerNames = { codex: "Codex", muse: "Muse", claude: "Claude" };
const clone = value => JSON.parse(JSON.stringify(value));
const label = value => String(value || "Unknown").toLowerCase().replaceAll("_", " ")
  .replace(/\b(ci|pr|api)\b/g, acronym => acronym.toUpperCase())
  .replace(/^./, char => char.toUpperCase());
const localTime = new Intl.DateTimeFormat(undefined, {
  hour: "2-digit", minute: "2-digit", timeZoneName: "short"
});
const localDate = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric" });
function timestamp(value, withDate = true) {
  const date = new Date(value * 1000);
  if (!Number.isFinite(value) || !Number.isFinite(date.getTime())) return "Unknown";
  const clock = localTime.format(date);
  return withDate ? localDate.format(date) + " · " + clock : clock;
}
const age = value => value == null ? "Unknown" : Math.floor(value / 3600) + "h " + Math.floor(value / 60 % 60) + "m";

let page = rehearsal ? "Overview" : "Tasks", role = "leader", view = defaults.fixture, imported = false;
let draft = clone(defaults.policy), baselineRevision = 0, dirty = false, ready = false, dragging = null;
let simulation = "healthy", trace = null, filter = {}, busy = false;
let catalog = {revision:0, presets:[], assignments:[]}, catalogReady = false, catalogBusy = false;
let editorPreset = "", legacyDraft = clone(defaults.policy), sessionChoice = "", assignChoice = "";
let failoverView = "presets";
const hasHostBridge = typeof host?.plugin?.request === "function";
const liveSource = !rehearsal;
let quota = null, quotaLoading = false, quotaError = false;
let activity = null, activityLoading = false, activityError = false;
const routeForm = {run:"", task:"", worktree:""};
let route = null, routeRuns = [], routeTasks = [], routeBusy = false;
let catalogRules = null, savedRules = null, editRules = null;
let rulesBusy = false, rulesError = "", rulesNotice = "";
let routeError = "", routeInitialized = false;

function el(tag, cls, ...children) {
  const element = document.createElement(tag);
  if (cls) element.className = cls;
  for (const child of children.flat(Infinity)) {
    if (child !== undefined && child !== null && child !== false) element.append(child instanceof Node ? child : String(child));
  }
  return element;
}
function wrap(...items) { return el("div", "row", items); }
function card(...items) { return el("section", "card", items); }
function small(value) { return el("p", "small", value); }
function mono(value) { return el("p", "mono", value); }
function pill(text, variant = "") { return el("span", "pill " + variant, text); }
function line(title, nodes) { return el("div", "section-title", el("h2", "", title), nodes); }
function notify(text) { feedback.textContent = text; }
function button(text, invoke, opts = {}) {
  const item = el("button", opts.cls || "", text);
  item.type = "button";
  item.disabled = Boolean(opts.disabled);
  if (opts.name) {
    item.setAttribute("aria-label", opts.name);
    item.title = opts.name;
  }
  if (opts.id) item.id = opts.id;
  item.addEventListener("click", async () => {
    try { await invoke(); }
    catch (error) { notify(error instanceof Error ? error.message : "The local operation failed."); }
  });
  return item;
}
function details(title, content) {
  return el("details", "stack", el("summary", "", title), content);
}
function fields(values) {
  return el("dl", "detail-grid", values.map(([term, value]) =>
    el("div", "", el("dt", "", term), el("dd", "", value ?? "Unknown"))));
}
function selectField(title, options, selected, change) {
  const select = el("select", "");
  for (const [value, title] of options) {
    const option = el("option", "", title);
    option.value = value;
    select.append(option);
  }
  select.value = selected;
  select.onchange = () => change(select.value);
  return el("label", "", el("span", "small", title), select);
}
function explain(title, copy) {
  return el("div", "callout", el("strong", "", title), el("p", "", copy));
}
function dialog(title, ...content) {
  const opener = document.activeElement;
  const modal = el("dialog", "stack", el("h2", "", title), content);
  modal.setAttribute("aria-label", title);
  const close = button("Done", () => modal.close());
  modal.append(wrap(close));
  modal.addEventListener("close", () => {
    modal.remove();
    if (opener?.isConnected) opener.focus();
  });
  document.body.append(modal);
  modal.showModal();
  return modal;
}
function textDialog(title, copy, value) {
  const text = el("textarea", "");
  text.value = value;
  text.readOnly = true;
  text.rows = 7;
  const field = el("label", "", small(copy), text);
  dialog(title, field, button("Select text", () => { text.focus(); text.select(); }));
}
async function readLocal(key = draftKey) {
  if (host?.storage?.get) return host.storage.get(key);
  return JSON.parse(window.localStorage.getItem(key) || "null");
}
async function writeLocal(value, key = draftKey) {
  if (host?.storage?.set) await host.storage.set(key, value);
  else window.localStorage.setItem(key, JSON.stringify(value));
}
function checkedCatalog(saved) {
  if (saved == null) return {revision:0, presets:[], assignments:[]};
  const ids = new Set(), names = new Set(), assignments = new Set();
  if (!Number.isSafeInteger(saved.revision) || saved.revision < 0 ||
      !Array.isArray(saved.presets) || !Array.isArray(saved.assignments)) throw new Error("Invalid preset catalog.");
  for (const p of saved.presets) {
    if (!p || typeof p.id !== "string" || !/^[a-zA-Z0-9_-]{1,80}$/.test(p.id) ||
        typeof p.name !== "string" || !p.name.trim() || ids.has(p.id) || names.has(p.name.toLowerCase()) ||
        !Array.isArray(p.versions) || !p.versions.length ||
        !p.versions.every((v,i) => v?.version === i+1 &&
          v.policy?.roles?.leader?.models && v.policy?.roles?.worker?.models)) throw new Error("Invalid or ambiguous preset catalog.");
    ids.add(p.id); names.add(p.name.toLowerCase());
  }
  for (const a of saved.assignments) {
    const key = JSON.stringify([a?.ledger_id, a?.task_id]);
    if (!a || typeof a.ledger_id !== "string" || typeof a.task_id !== "string" ||
        !saved.presets.find(p => p.id === a.preset_id)?.versions.some(v => v.version === a.version) ||
        assignments.has(key)) throw new Error("Invalid or ambiguous saved session assignment.");
    assignments.add(key);
  }
  return saved;
}
async function changeCatalog(mutator) {
  if (!catalogReady || catalogBusy) throw new Error("Preset storage is not ready.");
  catalogBusy = true;
  try {
    const latest = checkedCatalog(await readLocal(presetKey));
    if (latest.revision !== catalog.revision || JSON.stringify(latest) !== JSON.stringify(catalog)) {
      throw new Error("Preset catalog changed. Reload before saving.");
    }
    const next = clone(catalog);
    mutator(next);
    next.revision += 1;
    checkedCatalog(next);
    await writeLocal(next, presetKey);
    catalog = next;
  } finally { catalogBusy = false; }
}
function presetById(id) { return catalog.presets.find(p => p.id === id); }
function latestPreset(p) { return p?.versions.at(-1); }
function selectEditor(id) {
  if (dirty) {
    notify("Save current edits before switching preset.");
    render(); return;
  }
  const chosen = presetById(id);
  if (id && !chosen) { notify("Preset not found."); render(); return; }
  if (!editorPreset) legacyDraft = clone(draft);
  editorPreset = id;
  draft = clone(chosen ? latestPreset(chosen).policy : legacyDraft);
  trace = null; render();
  document.getElementById("preset-editor")?.focus();
}
function createPreset() {
  const field = el("input", "text-input");
  field.type = "text"; field.maxLength = 80; field.placeholder = "e.g. Codex first";
  dialog("Create named preset", small("Save a copy of the current editor, including both role orders. The legacy draft is unchanged."),
    el("label", "", "Preset name", field),
    button("Create preset", async () => {
      const name = field.value.trim();
      if (!name || name.toLowerCase() === "default fixture") throw new Error("Choose a nonempty, unique preset name.");
      const id = "preset-" + Array.from(crypto.getRandomValues(new Uint8Array(16)), b => b.toString(16).padStart(2,"0")).join("");
      const version = {version:1, policy:clone(draft)};
      await changeCatalog(next => {
        if (next.presets.some(p => p.name.toLowerCase() === name.toLowerCase()))
          throw new Error("A preset with that name already exists.");
        next.presets.push({id, name, versions:[version]});
      });
      field.closest("dialog").close();
      if (!dirty) selectEditor(id);
      else render();
      notify("Named preset saved · v1. Current sessions are unchanged.");
    }, {cls:"primary"}));
}
async function savePresetVersion() {
  const selected = presetById(editorPreset);
  if (!selected || !dirty) return;
  const pending = clone(draft), id = selected.id;
  await changeCatalog(next => {
    const target = next.presets.find(p => p.id === id);
    target.versions.push({version:latestPreset(target).version+1,policy:pending});
  });
  dirty = JSON.stringify(draft) !== JSON.stringify(pending);
  notify("Preset version saved. Existing session pins are unchanged.");
  render(); document.getElementById("save-preset-version")?.focus();
}
function bindingPin(slot) {
  const b = slot?.preset_binding;
  return b ? {preset_id:b.preset_id,version:b.version,policy_revision:b.policy_revision,policy_hash:b.policy_hash} : null;
}
function eligibleSnapshot() {
  return imported && typeof view.ledger_id === "string" && /^[a-f0-9]{32}$/.test(view.ledger_id) &&
    view.goal && typeof view.goal.id === "string" && Number.isSafeInteger(view.goal.item_version) &&
    new Set(view.slots.map(s => s.task)).size === view.slots.length &&
    view.slots.every(s => typeof s.task === "string" && ["leader","worker"].includes(s.role));
}
function localAssignment(slot) {
  return catalog.assignments.find(a => a.ledger_id === view.ledger_id && a.task_id === slot?.task);
}
function sessionEvidence(slot) {
  const b = slot.preset_binding;
  const a = localAssignment(slot);
  const match = b && a && a.preset_id === b.preset_id && a.version === b.version;
  const state = slot.preset_state;
  return [b && small("Controller: " + b.name + " · v" + b.version + " · policy r" + b.policy_revision),
    pill(state === "fixture_verified" ? "Fixture verified" : state === "fixture_configured" ? "Fixture configured" :
      "Held / not verified", state === "fixture_verified" ? "good" : state === "fixture_configured" ? "mode" : "warn"),
    a && small("Local assignment: " + (presetById(a.preset_id)?.name || "Missing preset") + " · v" + a.version +
      (match ? " · matches last snapshot" : " · configured only")),
    slot.preset_reason && small(slot.preset_reason)];
}
function assignmentBundle(a) {
  const p = presetById(a.preset_id), version = p?.versions.find(v => v.version === a.version);
  if (!p || !version) throw new Error("Saved assignment refers to a missing preset version.");
  return {schema_version:1,mode:"fixture",ledger_id:a.ledger_id,goal_id:a.goal_id,
    item_version:a.item_version,task_id:a.task_id,expected_binding:a.expected_binding,
    preset:{id:p.id,name:p.name,version:a.version,policy:version.policy}};
}
function presetPanel() {
  const picker = selectField("Preset editor", [["","Legacy draft"],
    ...catalog.presets.map(p => [p.id,p.name + " · v" + latestPreset(p).version])], editorPreset, selectEditor);
  picker.querySelector("select").id = "preset-editor";
  picker.querySelector("select").disabled = !catalogReady;
  const current = presetById(editorPreset);
  return card(el("div","between",el("h2","","Named failover presets"),pill("Local configuration","mode")),
    picker, current && small("Editing " + current.name + " · v" + latestPreset(current).version +
      (dirty ? " · unsaved edits" : " · saved")),
    el("div","toolbar",button("New preset",createPreset,{disabled:!catalogReady || catalogBusy}),
      current && button("Save preset version",savePresetVersion,{id:"save-preset-version",disabled:!dirty || catalogBusy})),
    small("Each saved version is immutable. New versions never change a started session."));
}
function assignmentPanel() {
  const valid = eligibleSnapshot();
  const available = valid ? view.slots : [];
  const chosen = available.find(s => s.task === sessionChoice);
  const chosenPreset = presetById(assignChoice);
  const existing = chosen && localAssignment(chosen);
  const sessionPicker = selectField("Fixture session",[["","Choose session"],...available.map(s=>[s.task,label(s.role)+" · "+s.bot+" · "+s.task])],
    chosen ? sessionChoice : "", value=>{sessionChoice=value;render();document.getElementById("fixture-session-select")?.focus();});
  sessionPicker.querySelector("select").id = "fixture-session-select";
  const presetPicker = selectField("Assign preset",[["","Choose preset"],...catalog.presets.map(p=>[p.id,p.name+" · v"+latestPreset(p).version])],
    chosenPreset ? assignChoice : "",value=>{assignChoice=value;render();document.getElementById("assignment-preset-select")?.focus();});
  presetPicker.querySelector("select").id = "assignment-preset-select";
  presetPicker.querySelector("select").disabled = !chosen || Boolean(chosen.dispatch);
  const canAssign = chosen && !chosen.dispatch && !["COMPLETED","CANCELLED"].includes(view.goal.status)
    && (!chosen.preset_binding || chosen.preset_state === "fixture_configured");
  const save = async () => {
    if (!canAssign || !chosenPreset || !eligibleSnapshot()) throw new Error("Select an unstarted fixture session and preset.");
    const version = latestPreset(chosenPreset).version;
    const a = {ledger_id:view.ledger_id,goal_id:view.goal.id,item_version:view.goal.item_version,
      task_id:chosen.task,preset_id:chosenPreset.id,version,expected_binding:bindingPin(chosen)};
    await changeCatalog(next => {
      next.assignments = next.assignments.filter(x => x.ledger_id !== a.ledger_id || x.task_id !== a.task_id);
      next.assignments.push(a);
    });
    notify("Assignment saved locally. Export and apply to the fixture controller; not live applied.");
    render(); document.getElementById("export-assignment")?.focus();
  };
  return card(el("div","between",el("h2","","Session assignments"),pill("Live not connected","warn")),
    small("A session here is a controller task, not an Orca chat. Import a fresh private fixture snapshot to assign it."),
    valid ? small("Ledger " + view.ledger_id.slice(0,8) + " · " + view.goal.id) :
      explain("No assignable controller identity", "Import status from prepare-demo. Sample or legacy snapshots cannot establish an assignment target."),
    sessionPicker,
    chosen && el("div","stack",el("h3","","Assignment evidence"),...sessionEvidence(chosen),
      chosen.dispatch && explain("Pinned for this session", "Running, held or previously started sessions cannot be reassigned. Start a new authorized task instead.")),
    presetPicker,
    el("div","toolbar",button("Save assignment",save,{id:"session-focus",disabled:!catalogReady || catalogBusy || !canAssign || !chosenPreset}),
      existing && !chosen.dispatch && button("Export assignment JSON",()=>textDialog("Export fixture assignment",
        "Save this JSON to a file and run preset-apply on the exact private ledger, then import fresh status. No live launch is performed.",
        JSON.stringify(assignmentBundle(existing),null,2)),{id:"export-assignment"})),
    available.length > 0 && el("div","stack",available.filter(s=>s.task !== chosen?.task).map(s=>el("div","session-summary stack",
      el("h3","",label(s.role)+" · "+s.bot),...sessionEvidence(s)))),
    small("Configured is local intent. Fixture verified is evidence from the last imported fake dispatch. Live applied is unavailable."));
}
function readSnapshot(text) {
  if (text.length > 1_000_000) throw new Error("Snapshot is too large.");
  const data = JSON.parse(text);
  if (!data || data.schema_version !== 1 || data.source !== "fixture" || data.mode !== "dry_run" ||
      !((data.observed_at === null && data.observed_ts === null) ||
        (typeof data.observed_at === "string" && Number.isFinite(data.observed_ts))) ||
      !["slots", "providers", "history", "held_contexts", "pending_actions"].every(key =>
        Array.isArray(data[key]) && data[key].every(row => row && typeof row === "object")) ||
      !data.providers.every(provider => Array.isArray(provider.models) && provider.models.every(Boolean)) ||
      !data.history.every(event => event.detail && typeof event.detail === "object") ||
      (data.goal && typeof data.goal !== "object")) {
    throw new Error("Choose a schema 1 fixture snapshot exported by Delivery Control.");
  }
  return data;
}
function openImport() {
  const textarea = el("textarea", "");
  textarea.rows = 6;
  textarea.placeholder = "Paste fixture snapshot JSON";
  const input = el("input", "");
  input.type = "file";
  input.accept = ".json,application/json";
  input.onchange = async () => {
    if (!input.files.length) return;
    if (input.files[0].size > 1_000_000) { notify("Snapshot is too large."); return; }
    textarea.value = await input.files[0].text();
  };
  dialog("Import status snapshot", small("Export a fixture snapshot with the controller status command."),
    el("label", "", "JSON file", input), el("label", "", "Snapshot JSON", textarea),
    button("Read snapshot", async () => {
      const next = readSnapshot(textarea.value);
      view = next;
      imported = true;
      sessionChoice = "";
      textarea.closest("dialog").close();
      render();
      document.getElementById("open-import")?.focus();
      try {
        await writeLocal({snapshot:next}, snapshotKey);
        notify("Read-only snapshot loaded.");
      } catch {
        notify("Snapshot loaded. Local storage is unavailable.");
      }
    }, { cls: "primary" }));
}
function statusToolbar() {
  return el("div", "toolbar", button("Import status", openImport, {id:"open-import"}),
    imported && button("Load sample", async () => {
      await writeLocal({snapshot:null}, snapshotKey);
      view = defaults.fixture;
      imported = false;
      sessionChoice = "";
      render();
      document.getElementById("open-import")?.focus();
    }));
}
function overview() {
  const g = view.goal;
  if (!g) return [card(el("h2", "", "No fixture goal"), small("Import a controller status snapshot."),
    statusToolbar())];
  const wait = view.wait;
  const state = label(g.status);
  const singleWorker = view.slots.length === 1 && view.slots[0].role === "worker";
  const top = card(
    el("div", "between", small("Managed goal"), pill(state, wait ? "warn" : g.status === "COMPLETED" ? "good" : "")),
    el("h2", "", g.id === "fixture-pos-101" ? "POS release verification" : g.id),
    mono(g.target),
    fields([["Phase", label(g.phase)], ["Goal owner", g.owner], ["Evidence", String(view.evidence_count)],
            ["Item version", String(g.item_version)]]),
    wait && explain(label(wait.kind) + " wait", wait.target),
    statusToolbar()
  );
  top.classList.add("hero");
  const slots = el("div", singleWorker ? "stack" : "stack slot-grid", (singleWorker ? ["worker"] : ["leader", "worker"]).map(name => {
    const slot = view.slots.find(row => row.role === name);
    const isWaiting = ["fenced", "fence_pending", "suspended", "waiting", "unknown"].includes(slot?.state);
    const time = slot?.acquired == null ? null : Math.max(0, view.observed_ts - slot.acquired);
    return card(el("div", "between", el("h3", "", label(name)), pill(slot?.state ? label(slot.state) : "Standby", isWaiting ? "warn" : "")),
      el("p", "model", slot?.model || "Awaiting assignment"),
      slot?.preset_binding && small(slot.preset_binding.name + " · v" + slot.preset_binding.version),
      slot?.preset_state && pill(slot.preset_state === "fixture_verified" ? "Fixture verified" : slot.preset_state === "fixture_configured" ? "Fixture configured" : "Preset held"),
      fields([["Bot", slot?.bot], ["Context age", time == null ? "Unknown" : age(time) + " / 4h"],
        ["Provider", providerNames[slot?.provider]], ["Requested effort", slot?.effort ? label(slot.effort) : null]]),
      slot && details("Execution details", fields([["Effective model", slot.effective], ["Account", slot.account],
        ["Task", slot.task], ["Epoch", slot.epoch], ["Context", slot.context], ["Next eligible", slot.next_eligible],
        ["Last switch", slot.last_switch],
        ...(["single_worker", "single_worker_fallback"].includes(slot.launch_mode) ? [["Launch mode", label(slot.launch_mode)]] : [])])));
  }));
  const held = view.held_contexts;
  const resume = item => button("Show resume brief", () => textDialog("Resume brief",
    "Select and copy this read-only checkpoint reference.",
    [item.checkpoint_id, item.task_id, label(item.phase), item.context].join("\n")));
  const recovery = card(el("div", "between", el("h3", "", "Checkpoint recovery"),
      pill(held.length > 1 ? held.length + " continuations held" :
        held.length ? "Continuation held" : "No held continuation", held.length ? "warn" : "")),
    held.length ? small((held.length === 1 ? label(held[0].cause) + " · " : "") + "Waiting for a verified fresh context")
      : small("No continuation is waiting for a claim."),
    held.length > 1 && held.map(item => details(item.task_id + " · " + label(item.cause), resume(item))),
    view.pending_actions.length > 0 && explain("Unresolved actions", view.pending_actions.map(a => label(a.kind)).join(", ")),
    el("div", "toolbar", button("View evidence", () => navigate("History")), held.length === 1 && resume(held[0])));
  return [top, line(singleWorker ? "Single worker" : "Execution slots"), slots, recovery];
}
function ranks() {
  return draft.roles[role].models;
}
function changed() {
  dirty = true;
  trace = null;
}
function reorder(from, to, control) {
  const rows = ranks();
  if (!Number.isInteger(to) || from === to || to < 0 || to >= rows.length) return;
  const [row] = rows.splice(from, 1);
  rows.splice(to, 0, row);
  rows.forEach((value, index) => { value.rank = index + 1; });
  changed();
  render();
  const focus = document.getElementById(control + "-" + to);
  const backup = document.getElementById((control === "up" ? "down-" : "up-") + to);
  (focus?.disabled ? backup : focus)?.focus();
  notify(row.alias + " moved to position " + (to + 1) + ".");
}
function roleButton(name) {
  const control = button(label(name), () => {
    role = name; trace = null; render(); document.getElementById("role-" + name).focus();
  }, {id: "role-" + name});
  control.setAttribute("aria-pressed", String(role === name));
  return control;
}
function rankRow(row, i) {
  const slot = el("li", "rank");
  if (!row.enabled) slot.dataset.enabled = "false";
  const grip = el("span", "grip", "⠿");
  grip.title = "Drag to reorder";
  grip.draggable = true;
  grip.setAttribute("aria-hidden", "true");
  grip.ondragstart = event => {
    dragging = i;
    event.dataTransfer.setData("text/plain", String(i));
    event.dataTransfer.effectAllowed = "move";
  };
  grip.ondragend = () => { dragging = null; };
  slot.ondragover = event => {
    if (dragging !== null) { event.preventDefault(); slot.dataset.drop = "true"; }
  };
  slot.ondragleave = () => { delete slot.dataset.drop; };
  slot.ondrop = event => {
    event.preventDefault();
    if (dragging !== null) reorder(dragging, i, "up");
    dragging = null;
    delete slot.dataset.drop;
  };
  const name = el("div", "", el("p", "model", row.alias),
    small(providerNames[row.provider_hint] + " · High" + (row.enabled ? "" : " · Disabled")),
    small(row.mapping_verified ? "Fixture mapping" : "Mapping unverified"));
  const enable = el("input", "");
  enable.type = "checkbox";
  enable.checked = row.enabled;
  enable.setAttribute("aria-label", "Enable " + row.alias);
  enable.onchange = () => {
    row.enabled = enable.checked;
    changed(); render();
    document.querySelectorAll(".rank input")[i].focus();
  };
  const check = el("label", "", enable);
  check.title = "Enable " + row.alias;
  slot.append(grip, name, el("div", "rank-tools",
    button("↑", () => reorder(i, i-1, "up"), {name: "Move " + row.alias + " up", id: "up-"+i, disabled: i === 0}),
    button("↓", () => reorder(i, i+1, "down"), {name: "Move " + row.alias + " down", id: "down-"+i, disabled: i === ranks().length-1}),
    check));
  return slot;
}
function simulate() {
  if (simulation === "no_work") return { title: "No work runnable", items: [] };
  const items = [];
  let enabledCount = 0;
  for (const row of ranks()) {
    if (!row.enabled) { items.push([row.alias, "Disabled"]); continue; }
    enabledCount += 1;
    if (enabledCount === 1 && simulation === "unknown") {
      items.push([row.alias, "Unknown quota"]);
      return {title:"Held for quota evidence", items};
    }
    if (simulation === "all_exhausted" || simulation === "first_exhausted" && enabledCount === 1) {
      items.push([row.alias, "Exhausted fixture bucket"]);
      if (!draft.routing.fallback_enabled) return {title:"Held because failover is off", items};
      continue;
    }
    return { title: row.alias + " selected at High", items: [...items, [row.alias, "Ready in fixture"]] };
  }
  return { title: "Waiting for an eligible model", items };
}
async function saveDraft() {
  if (editorPreset || busy || !ready || !dirty) return;
  busy = true;
  const pending = clone(draft);
  try {
    const current = await readLocal();
    if ((current?.version || 0) !== baselineRevision) throw new Error("Saved draft changed. Reload the panel before saving.");
    await writeLocal({ version: baselineRevision + 1, policy: pending });
    baselineRevision += 1;
    legacyDraft = clone(pending);
    dirty = JSON.stringify(draft) !== JSON.stringify(pending);
    notify("Policy draft saved locally.");
  } finally {
    busy = false;
    render();
    document.getElementById("simulate")?.focus();
  }
}
function showDiff() {
  const original = (view.active_order || defaults.policy.roles);
  dialog("Review policy changes", small("Compare the saved controller order with this local draft."),
    ["leader", "worker"].map(name => {
      const text = rows => rows.map(row => row.alias + (row.enabled ? "" : " (off)")).join(" → ");
      return card(el("h3", "", label(name)), small("Active order"), el("p", "", text(original[name].models)),
        small("Draft order"), el("p", "", text(draft.roles[name].models)));
    }), explain("Activation unavailable", "An authenticated controller connection and verified model mappings are required."));
}
function failover() {
  const switcher = el("div","segment",["presets","sessions"].map(name => {
    const control = button(label(name),()=>{failoverView=name;render();document.getElementById("failover-"+name)?.focus();},
      {id:"failover-"+name});
    control.setAttribute("aria-pressed", String(failoverView===name));
    return control;
  }));
  if (failoverView === "sessions") return [switcher,assignmentPanel()];
  const checkbox = el("input", "");
  checkbox.type = "checkbox";
  checkbox.checked = draft.routing.fallback_enabled;
  checkbox.onchange = () => {
    draft.routing.fallback_enabled = checkbox.checked;
    changed(); render(); document.getElementById("failover-toggle")?.focus();
  };
  checkbox.id = "failover-toggle";
  const singleWorker = el("input", "");
  singleWorker.id = "single-worker-toggle";
  singleWorker.type = "checkbox";
  singleWorker.checked = draft.routing.single_worker_fallback === true;
  singleWorker.disabled = !checkbox.checked;
  singleWorker.setAttribute("aria-describedby", "single-worker-help");
  singleWorker.onchange = () => {
    draft.routing.single_worker_fallback = singleWorker.checked;
    changed(); render(); document.getElementById("single-worker-toggle")?.focus();
  };
  const singleWorkerHelp = small("Fixture only. Assign this preset to the worker session to rehearse the handoff.");
  singleWorkerHelp.id = "single-worker-help";
  const quotaRules = editorPreset && el("fieldset", "stack",
    el("legend", "", "Muse quota in supervised trials"),
    small("The trial uses this preset version. It holds if the quota window is unknown."),
    [["five_hour", "Five-hour limit"], ["weekly", "Weekly limit"]].map(([windowName, title]) => {
      const current = draft.routing.muse_quota ?? museQuotaDefaults;
      const field = selectField(title, [["wait", "Wait for reset"], ["failover", "Switch to Codex if ready"]],
        current[windowName], value => {
          draft.routing.muse_quota = {...(draft.routing.muse_quota ?? museQuotaDefaults), [windowName]:value};
          changed();
          render();
          document.getElementById("muse-quota-" + windowName)?.focus();
        });
      const select = field.querySelector("select");
      select.id = "muse-quota-" + windowName;
      select.disabled = !checkbox.checked;
      return field;
    }));
  const initial = card(el("div", "between", el("h2", "", editorPreset ? "Preset policy" : "Policy draft"), button("Review changes", showDiff)),
    editorPreset ? small("Immutable saved version · " + (dirty ? "Local edits" : "Saved locally")) :
      small("Active r" + (view.active_revision ?? "–") + " · Controller draft r" +
      (view.draft_revision ?? "–") + (dirty ? " · Local edits" : baselineRevision ? " · Saved locally" : "")),
    el("div", "settings stack", el("label", "", checkbox, "Enable fallback"),
      el("div", "", el("label", "", singleWorker, "Use one worker when leaders run out of quota"), singleWorkerHelp)),
    el("div", "segment", roleButton("leader"), roleButton("worker")),
    el("ol", "rank-list", ranks().map(rankRow)),
    el("div", "settings stack", fields([["Failback", "Next safe boundary"], ["Concurrency", "1 leader / 1 worker"]]),
      button("Validate mapping", () => notify("Structure valid. " +
        ["leader", "worker"].flatMap(r => draft.roles[r].models).filter(row => row.enabled).length +
        " enabled models need live mapping evidence.")),
      button("Restore defaults", () => {
        draft = clone(defaults.policy); changed(); render(); document.getElementById("role-" + role)?.focus();
      })),
    quotaRules,
    explain("Live activation unavailable", "Existing Orca bots and Home Chats do not use these presets."));
  const simulationCard = card(el("h2", "", "Simulate route"),
    selectField("Fixture condition", [["healthy","All models ready"],["first_exhausted","First enabled model exhausted"],
      ["unknown","First enabled model unknown"],["all_exhausted","All models exhausted"],["no_work","No runnable work"]],
      simulation, value => { simulation = value; trace = null; }),
    el("div", "toolbar", button("Simulate", () => {
      trace = simulate(); render(); document.getElementById("simulate").focus();
    }, {cls:"primary", id:"simulate"}),
    !editorPreset && button("Save draft", saveDraft, {disabled: !ready || !dirty || busy}),
    button("Export JSON", () => textDialog("Export policy draft",
      "Copy this JSON to a file for manual import. The controller checks the expected draft revision.", JSON.stringify(draft, null, 2)))),
    trace && el("div", "stack", el("h3", "", trace.title),
      trace.items.map(([model, status]) => el("div", "between", el("span", "", model), pill(status)))));
  return [switcher, presetPanel(), initial, simulationCard];
}

function rulesChanged() {
  return JSON.stringify(savedRules) !== JSON.stringify(editRules);
}

async function loadRules(save = false) {
  if (rulesBusy) return;
  rulesBusy = true;
  rulesError = "";
  rulesNotice = "";
  renderKeepingFocus();
  try {
    const result = await host.plugin.request(save ? "route.configure" : "route.settings",
      save ? clone(editRules) : null, {timeoutMs: 10_000});
    if (!result?.settings) throw Error(result?.error || "Could not read routing settings.");
    catalogRules = result;
    savedRules = result.settings;
    editRules = clone(savedRules);
    if (save) rulesNotice = "Settings saved.";
  } catch (error) {
    rulesError = error.message || "Orca could not read routing settings.";
  } finally {
    rulesBusy = false;
    renderKeepingFocus();
  }
}

function routingEditor() {
  if (!editRules) return [line("Routing rules"), card(rulesError ? explain("Settings unavailable", rulesError) :
    small("Reading saved rules…"), rulesError && button("Retry", () => loadRules()))];
  const changed = () => { rulesNotice = ""; renderKeepingFocus(); };
  const presetNames = [...new Set([...catalogRules.presets.map(row => row.name), editRules.name])];
  const picker = selectField("Routing preset", presetNames.map(name => [name, name]), editRules.name, name => {
    const selected = catalogRules.presets.find(row => row.name === name);
    if (selected) editRules = {...clone(selected), revision:savedRules.revision};
    changed();
  });
  picker.querySelector("select").id = "preset-choice";
  function newPreset() {
    const input = el("input", "text-input");
    input.maxLength = 48;
    const error = small("");
    const modal = dialog("New routing preset", el("label", "", "Preset name", input),
      small("Start with the rules currently shown."), error, button("Create draft", () => {
        const name = input.value.trim();
        if (!name || presetNames.some(item => item.toLowerCase() === name.toLowerCase())) {
          error.textContent = "Choose a unique preset name."; input.focus(); return;
        }
        editRules.name = name; modal.close(); changed(); document.getElementById("preset-choice")?.focus();
      }, {cls:"primary"}));
    modal.lastElementChild.querySelector("button").textContent = "Cancel";
    input.focus();
  }
  const trigger = selectField("Start a worker when", Object.entries(catalogRules.triggers), editRules.trigger,
    value => { editRules.trigger = value; changed(); });
  trigger.querySelector("select").id = "trigger";
  const rows = editRules.workers.map((worker, index, all) => {
    const provider = providerNames[worker.agent];
    const toggle = el("input");
    toggle.type = "checkbox"; toggle.checked = worker.enabled; toggle.id = "enable-" + worker.agent;
    toggle.setAttribute("aria-label", "Enable " + provider);
    toggle.onchange = () => {worker.enabled = toggle.checked; changed();};
    const list = Object.entries(catalogRules.models[worker.agent]);
    const model = selectField(provider + " model", list, worker.model, value => {worker.model = value; changed();});
    model.querySelector("select").id = "model-" + worker.agent;
    function move(direction) {
      const next = index + direction;
      [all[index], all[next]] = [all[next], all[index]];
      changed();
      document.getElementById("enable-" + worker.agent)?.focus();
    }
    return el("li", "worker-rule", el("div", "rule-top",
      el("span", "rank-number", String(index + 1)), el("label", "agent-name", toggle, provider),
      el("div", "rank-actions",
        button("↑", () => move(-1), {name:"Move " + provider + " up",disabled:index === 0}),
        button("↓", () => move(1), {name:"Move " + provider + " down",disabled:index === all.length - 1}))),
      list.length > 1 ? model : small(list[0][1]));
  });
  const probe = el("input"); probe.id = "probe-muse"; probe.type = "checkbox"; probe.checked = editRules.probeMuse;
  probe.onchange = () => { editRules.probeMuse = probe.checked; changed(); };
  const dirtyRules = rulesChanged();
  const enabled = editRules.workers.some(row => row.enabled);
  const form = el("fieldset", "stack rules-form", card(el("div","between",el("h3", "", "Preset"),
    button("New preset", newPreset)), picker, trigger),
    card(el("h3", "", "Worker priority"), small("Orca starts the first enabled model with available quota. Workers use high effort."),
      el("ol", "workers", rows), el("label", "check-row", probe,
        "Allow one Muse attempt per 15 minutes when Orca reports Muse with no usage windows."),
      editRules.probeMuse && editRules.probeScope !== "missing-usage" &&
        el("p", "hint", "Saved before scoped probing. Save these rules again to allow the Muse attempt.")));
  form.disabled = rulesBusy;
  return [line("Routing rules", pill(dirtyRules ? "Unsaved changes" : savedRules.revision ? "Saved" : "Defaults", dirtyRules ? "warn" : "good")),
    form, !enabled && explain("Choose a worker", "Enable at least one model before saving."),
    rulesError && explain("Could not save settings", rulesError),
    el("div", "rule-footer", button(rulesBusy ? "Saving…" : "Save rules", () => loadRules(true),
      {cls:"primary", id:"save-rules",disabled:rulesBusy || !dirtyRules || !enabled}),
      rulesError ? button("Reload saved rules", () => loadRules()) :
      dirtyRules ? button("Discard changes", () => { editRules = clone(savedRules); changed(); }) :
      button("Choose a task", () => navigate("Tasks"))),
    rulesNotice && small(rulesNotice), small("Saved rules apply when you start or enable a task. Already armed tasks keep their rules.")];
}

async function updateRoute(method, input) {
  if (routeBusy) return;
  routeBusy = true;
  routeError = "";
  const onFailover = () => liveSource && page === "Tasks";
  if (onFailover()) renderKeepingFocus();
  const request = (name, data, timeoutMs = 25_000) =>
    host.plugin.request("route." + name, data ?? null, {timeoutMs});
  try {
    if (method === "load") {
      if (!savedRules || (!rulesChanged() && !rulesBusy)) await loadRules();
      const [state, recent] = await Promise.all([request("state"), request("runs")]);
      route = state;
      routeRuns = recent.runs;
      if (!routeInitialized && route.target) Object.assign(routeForm, route.target);
      routeInitialized = true;
      routeTasks = routeForm.run ? (await request("tasks", {run:routeForm.run})).tasks : [];
    } else if (method === "tasks") {
      routeTasks = (await request("tasks", {run:routeForm.run})).tasks;
    } else {
      const result = await request(method, input, 60_000);
      if (result.error) throw new Error(result.error);
      route = result;
    }
  } catch (error) {
    routeError = error instanceof Error ? error.message : "Orca could not verify failover.";
    if (method === "start") {
      try { route = await request("state"); } catch { /* Preserve the refresh action. */ }
    }
  } finally {
    routeBusy = false;
    if (onFailover()) renderKeepingFocus();
  }
}

function confirmRoute(method) {
  const target = {run:routeForm.run, task:routeForm.task, worktree:routeForm.worktree, revision:savedRules.revision};
  const manual = method === "start";
  const title = manual ? "Start one worker now?" : "Enable automatic failover?";
  const task = routeTasks.find(row => row.id === target.task)?.title || target.task;
  const modal = dialog(title,
    el("p", "", manual ? "Orca will start the first available worker in your saved order." :
      "Orca will check the saved trigger every minute for this task."),
    fields([["Preset", savedRules.name], ["Trigger", manual ? "Start now" : catalogRules.triggers[savedRules.trigger]],
      ["Worker order", savedRules.workers.filter(row => row.enabled).map(row => catalogRules.models[row.agent][row.model]).join(" → ")]]),
    fields([["Task", task], ["Worktree", target.worktree]]),
    button(manual ? "Start worker" : "Enable failover", () => {
      modal.close();
      return updateRoute(method, target);
    }, {cls:"primary"}));
  const cancel = modal.lastElementChild.querySelector("button");
  cancel.textContent = "Cancel";
  cancel.focus();
}

function liveFailover() {
  const path = el("input", "text-input");
  path.id = "route-worktree";
  path.value = routeForm.worktree;
  path.placeholder = "/path/to/worktree";
  path.autocomplete = "off";
  path.spellcheck = false;
  path.disabled = routeBusy;
  const options = (items, selected, placeholder) => [
    ["", placeholder], ...items.map(item => [item.id, item.title]),
    ...(selected && !items.some(item => item.id === selected) ?
      [[selected, route?.target?.task === selected ? route.target.title : selected]] : [])
  ];
  const runField = selectField("Orca run", options(routeRuns, routeForm.run, "Select a recent run"), routeForm.run, value => {
    routeForm.run = value;
    routeForm.task = "";
    routeTasks = [];
    if (value) updateRoute("tasks");
    else renderKeepingFocus();
  });
  const taskField = selectField("Ready task", options(routeTasks, routeForm.task,
    routeForm.run && !routeTasks.length ? "No tasks ready for first dispatch" : "Select a task"),
    routeForm.task, value => { routeForm.task = value; renderKeepingFocus(); });
  const runSelect = runField.querySelector("select");
  const taskSelect = taskField.querySelector("select");
  runSelect.id = "route-run";
  taskSelect.id = "route-task";
  runSelect.disabled = routeBusy;
  taskSelect.disabled = routeBusy || !routeForm.run;
  const start = button("Start worker now", () => confirmRoute("start"), {id:"route-start", cls:"primary"});
  const arm = button("Enable automatic failover", () => confirmRoute("arm"), {id:"route-arm"});
  const locked = route?.mode === "launching" || (["started", "unknown"].includes(route?.mode) &&
    route.target.run === routeForm.run && route.target.task === routeForm.task);
  function updateButtons() {
    const available = !!savedRules && !rulesChanged() && !rulesBusy && !routeBusy && !locked && routeTasks.some(row => row.id === routeForm.task) &&
      routeForm.worktree.startsWith("/");
    start.disabled = !available;
    arm.disabled = !available || (route?.mode === "armed" && ["run", "task", "worktree"].every(
      key => route.target[key] === routeForm[key]) && (route.target.revision ?? 0) === savedRules?.revision);
  }
  updateButtons();
  path.oninput = () => { routeForm.worktree = path.value; updateButtons(); };
  const stateNames = {off:"Off", armed:"Armed", paused:"Paused", launching:"Starting", started:"Started", unknown:"Check in Orca"};
  const routeStatus = card(
    el("div", "between", el("h2", "", "Failover status"),
      route && pill(stateNames[route.mode], route.mode === "unknown" ? "warn" : "")),
    el("p", "", route?.message || "Reading Orca’s failover settings…"),
    route?.target && fields([["Task", route.target.title], ["Worktree", route.target.worktree],
      ["Rules", (route.target.preset ?? "Default") + " · r" + (route.target.revision ?? 0)], ...(route.target.model ? [["Model", route.target.model]] : []), ...(route.receipt ? [["Dispatch", route.receipt]] : [])]),
    el("div", "toolbar", button("Refresh status", () => updateRoute("load"), {id:"route-refresh", disabled:routeBusy}),
      route?.mode === "armed" && button("Pause failover", () => updateRoute("pause"),
        {id:"route-pause", disabled:routeBusy})));
  routeStatus.setAttribute("aria-live", "polite");
  return [routeStatus, card(el("h2", "", "Task dispatch"),
    small("Choose a ready task and its registered worktree."),
    rulesChanged() && explain("Unsaved routing rules", "Save or discard your changes in Worker rules first."),
    rulesError && explain("Routing settings unavailable", rulesError),
    runField, taskField, el("label", "stack", el("span", "small", "Local worktree path"), path),
    routeError && explain("Failover needs attention", routeError),
    el("div", "toolbar", start, arm))];
}

async function refreshQuota() {
  if (quotaLoading) return;
  quotaLoading = true;
  quotaError = false;
  if (page === "Providers") {
    // Keep focus on the same control while the request runs.
    const control = document.getElementById("refresh-quota");
    if (control) control.textContent = "Reading quota…";
  }
  try {
    const response = await host.plugin.request("quota.read", null, {timeoutMs: 10_000});
    if (!Array.isArray(response)) throw new Error("Invalid quota response");
    quota = response;
  } catch {
    quota = null;
    quotaError = true;
  } finally {
    quotaLoading = false;
    if (page === "Providers" && liveSource) renderKeepingFocus();
  }
}
function liveProviderCards() {
  const windowTitles = {session:"Session", weekly:"Weekly", monthly:"Monthly", fableWeekly:"Fable weekly"};
  const copy = quotaError ? "Couldn’t read Orca’s account tracker. Refresh to try again." :
    "Quota from Orca’s account tracker.";
  return [line("Provider quota", button(quotaLoading ? "Reading quota…" : "Refresh", refreshQuota, {id:"refresh-quota"})),
    small(copy),
    ...Object.entries(providerNames).map(([provider, name]) => {
      const reading = quota?.find(row => row.provider === provider);
      const observed = reading?.observedAt;
      const ageMs = Date.now() - observed;
      const fresh = ageMs >= 0 && ageMs <= 300_000;
      const rows = reading?.status === "ok" && fresh ? Object.entries(reading.windows ?? {})
        .filter(([key, window]) => Object.hasOwn(windowTitles, key) &&
          Number.isFinite(window?.usedPercent) && (window.resetsAt == null || window.resetsAt > Date.now())) : [];
      const state = rows.length ? "Reported" : reading?.status === "error" ? "Tracker error" :
        reading?.status === "ok" && observed && !fresh ? "Stale" : "Unknown";
      return card(el("div", "between", el("h3", "", name), pill(state, state === "Tracker error" || state === "Stale" ? "warn" : "")),
        observed && small("Tracker updated " + timestamp(observed / 1000)),
        rows.map(([key, window]) => fields([[windowTitles[key], window.usedPercent + "% used"],
          ["Reset", timestamp(window.resetsAt == null ? null : window.resetsAt / 1000)]])),
        !rows.length && small(quotaLoading && !quota ? "Reading quota…" : "No current quota window was reported."));
    })];
}
function providers() {
  if (liveSource) return liveProviderCards();
  return [line("Provider observations", pill(imported ? "Imported snapshot" : "Fixture data", "mode")),
    small("Snapshots report known signals and their recorded scope. Missing usage is shown as unknown."),
    ...view.providers.map(p => card(
      el("div", "between", el("h3", "", providerNames[p.name] || label(p.name)), pill(p.models.length ? "Observed" : "Unknown")),
      fields([["Account", p.account], ["Source", p.source]]),
      p.models.length ? p.models.map(model => {
        const asOf = imported ? Date.now()/1000 : view.observed_ts;
        const status = model.expires <= asOf ? "Stale" : label(model.status);
        return details(model.alias || model.model, fields([["Availability", status], ["Observed", timestamp(model.observed)],
          ["Quota scope", model.scope || "Unknown"], ["Recheck", timestamp(model.reset)], ["Remaining", "Unknown"]]));
      }) : small("No scoped observation available.")))];
}
const showsActivity = () => page === "Overview" || page === "History";

async function refreshActivity() {
  if (activityLoading) return;
  activityLoading = true;
  activityError = false;
  if (liveSource && showsActivity()) renderKeepingFocus();
  try {
    const response = await host.plugin.request("activity.read", null, {timeoutMs:10_000});
    if (!Array.isArray(response?.workers)) throw new Error("Invalid activity response");
    activity = response;
  } catch {
    activity = null;
    activityError = true;
  } finally {
    activityLoading = false;
    if (liveSource && showsActivity()) renderKeepingFocus();
  }
}

function liveActivity(historyView = false) {
  const workers = activity?.workers;
  const copy = activityLoading ? "Reading Orca’s worker records…" : activityError ?
    "Couldn’t read Orca’s worker records." : !workers?.length ?
    "No local dispatches were returned." : activity.hasMore ?
    `Showing ${workers.length} local dispatches from the newest page. Older records are available in Orca.` :
    `Showing ${workers.length} local ${workers.length === 1 ? "dispatch" : "dispatches"}.`;
  const refresh = button("Refresh", refreshActivity, {id:"refresh-activity"});
  const content = historyView ? workers?.map(worker => el("article", "event",
    el("div", "between", el("h3", "", providerNames[worker.provider] || (worker.provider ? label(worker.provider) : "Worker")),
      pill(label(worker.dispatch), worker.dispatch === "failed" ? "warn" : "")),
    fields([["Terminal", label(worker.terminal)], ["Observed", timestamp(worker.observedAt == null ? null : worker.observedAt / 1000)]]))) :
    workers?.length > 0 && fields([["Dispatched", workers.filter(row => row.dispatch === "dispatched").length],
      ["Completed", workers.filter(row => row.dispatch === "completed").length],
      ["Failed", workers.filter(row => row.dispatch === "failed").length],
      ["Other", workers.filter(row => !["dispatched", "completed", "failed"].includes(row.dispatch)).length]]);
  return [card(el("div", "between", el("h2", "", "Orca worker activity"), refresh), small(copy), content,
    !historyView && workers?.length > 0 && wrap(button("View worker history", () => navigate("History")))),
    !historyView && card(el("h2", "", "Single-worker failover"),
      small("Start one Muse worker for a ready Orca task."),
      wrap(button("Set up failover", () => navigate("Failover"))))];
}

function refreshVisibleSource() {
  if (!liveSource || !hasHostBridge) return;
  if (page === "Routing" && !editRules) loadRules();
  if (page === "Providers") refreshQuota();
  if (page === "Tasks") updateRoute("load");
  if (showsActivity()) refreshActivity();
}

const titles = {
  launch_intent:"Launch requested", launch_claimed:"Execution accepted", continuation_held:"Continuation held",
  continuation_claimed:"Continuation claimed", fence_verified:"Old executor fenced", wait_started:"Wait started",
  action_intent:"Action recorded", action_unknown:"Action outcome unknown", route_held:"Route paused",
};
function history() {
  const dimensions = [["role", "Role"], ["bot", "Bot"], ["model", "Model"], ["reason", "Reason"], ["task", "Task"], ["host", "Host"], ["event", "Outcome"]];
  const enabled = Object.entries(filter).filter(([, value]) => value);
  const entries = view.history.filter(event => enabled.every(([field, value]) =>
    (field === "event" ? event.event : event.detail[field]) === value));
  return [card(el("div", "between", el("h2", "", "Delivery history"), pill(entries.length + " events")),
    el("fieldset", "filters", dimensions.map(([field, title]) => {
      const candidates = [...new Set(view.history.map(item => field === "event" ? item.event : item.detail[field]).filter(Boolean))].sort();
      return selectField(title, [["", {Role:"All roles",Bot:"All bots",Model:"All models",Reason:"All reasons",Outcome:"All outcomes",Host:"All hosts",Task:"All tasks"}[title]], ...candidates.map(value => [value, label(value)])],
        filter[field] || "", value => {
          filter[field] = value; render();
          document.querySelectorAll(".filters select")[dimensions.findIndex(([key]) => key === field)].focus();
        });
    }))),
    entries.length ? card(entries.map(event => el("article", "event",
      el("div", "between", el("h3", "", titles[event.event] || label(event.event)), small(timestamp(event.ts, false))),
      small([event.detail.bot, event.detail.model, event.detail.reason && label(event.detail.reason)].filter(Boolean).join(" · ") || event.target),
      details("Evidence receipt", fields([["Target", event.target], ["Previous model", event.detail.previous],
        ["Checkpoint", event.detail.checkpoint], ["Digest", event.digest]]))))) :
      card(el("h3", "", "No matching events"), small("Change filters to see more history."))];
}
function navigate(name) {
  if (name !== page) {
    page = name;
    render();
    root.querySelector("[aria-current=page]").focus();
    window.scrollTo(0, 0);
    refreshVisibleSource();
  }
}
function render() {
  const tab = name => {
    const control = button(rehearsal ? name : taskLabels[name], () => navigate(name));
    if (name === page) control.setAttribute("aria-current", "page");
    return control;
  };
  const nav = el("nav", "tabs", names.map(tab));
  nav.setAttribute("aria-label", rehearsal ? "Delivery Control" : "Task controls");
  const draw = liveSource ? {Routing:routingEditor, Tasks:liveFailover, Providers:liveProviderCards,
    History:() => liveActivity(true)} : {Overview:overview, Failover:failover, Providers:providers, History:history};
  if (rehearsal) {
    const mark = el("div", "mark", "⇄");
    mark.setAttribute("aria-hidden", "true");
    const header = el("header", "", el("div", "brand", mark,
      el("div", "brand-content", el("h1", "", "Delivery Control"),
        small((imported ? "Disconnected · Last observed" : "Controller sample") + " · " + timestamp(view.observed_ts))),
      pill("Controller rehearsal")), nav);
    root.replaceChildren(header, el("main", "", draw[page]()));
    return;
  }
  root.replaceChildren(nav, el("div", "task-content", hasHostBridge ? draw[page]() :
    card(el("h2", "", "Open in Orca"), small("Open Delivery Control in the Orca sidebar to dispatch tasks."))));
}

function renderKeepingFocus() {
  const active = document.activeElement;
  render();
  if (!root.isConnected || active?.isConnected) return;
  if (active?.id) document.getElementById(active.id)?.focus();
  if (active?.getAttribute("aria-current") === "page") root.querySelector("[aria-current=page]")?.focus();
}

(async () => {
  if (!rehearsal) return;
  try {
    const saved = await readLocal();
    if (saved?.version > 0 && saved?.policy?.roles?.leader?.models && saved.policy?.roles?.worker?.models) {
      if (!dirty) draft = saved.policy;
      baselineRevision = saved.version;
    }
    legacyDraft = clone(draft);
    ready = true;
  } catch {
    if (!liveSource) notify("Local draft storage is unavailable.");
  }
  try {
    catalog = checkedCatalog(await readLocal(presetKey));
    catalogReady = true;
  } catch (error) {
    if (!liveSource) notify("Preset catalog unavailable: " + error.message);
  }
  try {
    const cache = await readLocal(snapshotKey);
    if (cache?.snapshot && !imported) {
      view = readSnapshot(JSON.stringify(cache.snapshot));
      imported = true;
    }
  } catch {
    if (!liveSource) notify("The saved snapshot could not be opened.");
  }
  renderKeepingFocus();
})();

return {
  show() {
    render();
    refreshVisibleSource();
  }
};
