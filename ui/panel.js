"use strict";
const root = document.getElementById("app");
const feedback = document.getElementById("feedback");
const defaults = JSON.parse(document.getElementById("defaults").textContent);
const host = window.orca;
const draftKey = "delivery-control-draft-v1";
const snapshotKey = "delivery-control-snapshot-v1";
const names = ["Overview", "Failover", "Providers", "History"];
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

let page = "Overview", role = "leader", view = defaults.fixture, imported = false;
let draft = clone(defaults.policy), baselineRevision = 0, dirty = false, ready = false, dragging = null;
let simulation = "healthy", trace = null, filter = {}, busy = false;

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
  const slots = el("div", "stack slot-grid", ["leader", "worker"].map(name => {
    const slot = view.slots.find(row => row.role === name);
    const isWaiting = ["fenced", "fence_pending", "suspended", "waiting", "unknown"].includes(slot?.state);
    const time = slot?.acquired == null ? null : Math.max(0, view.observed_ts - slot.acquired);
    return card(el("div", "between", el("h3", "", label(name)), pill(slot?.state ? label(slot.state) : "Standby", isWaiting ? "warn" : "")),
      el("p", "model", slot?.model || "Awaiting assignment"),
      fields([["Bot", slot?.bot], ["Context age", time == null ? "Unknown" : age(time) + " / 4h"],
        ["Provider", providerNames[slot?.provider]], ["Requested effort", slot?.effort ? label(slot.effort) : null]]),
      slot && details("Execution details", fields([["Effective model", slot.effective], ["Account", slot.account],
        ["Task", slot.task], ["Epoch", slot.epoch], ["Context", slot.context], ["Next eligible", slot.next_eligible], ["Last switch", slot.last_switch]])));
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
  return [top, line("Execution slots"), slots, recovery];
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
  if (busy || !ready || !dirty) return;
  busy = true;
  const pending = clone(draft);
  try {
    const current = await readLocal();
    if ((current?.version || 0) !== baselineRevision) throw new Error("Saved draft changed. Reload the panel before saving.");
    await writeLocal({ version: baselineRevision + 1, policy: pending });
    baselineRevision += 1;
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
  const checkbox = el("input", "");
  checkbox.type = "checkbox";
  checkbox.checked = draft.routing.fallback_enabled;
  checkbox.onchange = () => {
    draft.routing.fallback_enabled = checkbox.checked;
    changed(); render(); document.getElementById("failover-toggle")?.focus();
  };
  checkbox.id = "failover-toggle";
  const initial = card(el("div", "between", el("h2", "", "Policy draft"), button("Review changes", showDiff)),
    small("Active r" + (view.active_revision ?? "–") + " · Controller draft r" +
      (view.draft_revision ?? "–") + (dirty ? " · Local edits" : baselineRevision ? " · Saved locally" : "")),
    el("div", "segment", roleButton("leader"), roleButton("worker")),
    el("ol", "rank-list", ranks().map(rankRow)),
    el("div", "settings stack", el("label", "", checkbox, "Enable fallback"),
      fields([["Failback", "Next safe boundary"], ["Temporary limit", "Wait"], ["Concurrency", "1 leader / 1 worker"]]),
      button("Validate mapping", () => notify("Structure valid. " +
        ["leader", "worker"].flatMap(r => draft.roles[r].models).filter(row => row.enabled).length +
        " enabled models need live mapping evidence.")),
      button("Restore defaults", () => {
        draft = clone(defaults.policy); changed(); render(); document.getElementById("role-" + role)?.focus();
      })),
    explain("Live activation unavailable", "Save changes locally or export the draft for manual controller review."));
  const simulationCard = card(el("h2", "", "Simulate route"),
    selectField("Fixture condition", [["healthy","All models ready"],["first_exhausted","First enabled model exhausted"],
      ["unknown","First enabled model unknown"],["all_exhausted","All models exhausted"],["no_work","No runnable work"]],
      simulation, value => { simulation = value; trace = null; }),
    el("div", "toolbar", button("Simulate", () => {
      trace = simulate(); render(); document.getElementById("simulate").focus();
    }, {cls:"primary", id:"simulate"}),
    button("Save draft", saveDraft, {disabled: !ready || !dirty || busy}),
    button("Export JSON", () => textDialog("Export policy draft",
      "Copy this JSON to a file for manual import. The controller checks the expected draft revision.", JSON.stringify(draft, null, 2)))),
    trace && el("div", "stack", el("h3", "", trace.title),
      trace.items.map(([model, status]) => el("div", "between", el("span", "", model), pill(status)))));
  return [initial, simulationCard];
}
function providers() {
  return [line("Provider observations", pill("Fixture data", "mode")),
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
  }
}
function render() {
  const tab = name => {
    const control = button(name, () => navigate(name));
    if (name === page) control.setAttribute("aria-current", "page");
    return control;
  };
  const nav = el("nav", "tabs", names.map(tab));
  nav.setAttribute("aria-label", "Delivery Control");
  const source = imported ? "Disconnected · Last observed" : "Fixture preview";
  const header = el("header", "", el("div", "brand",
    el("div", "mark", "⇄"), el("div", "brand-content", el("h1", "", "Delivery Control"),
      small(source + " · " + timestamp(view.observed_ts))),
    pill("Dry run", "mode")), nav);
  header.querySelector(".mark").setAttribute("aria-hidden", "true");
  const draw = {Overview:overview, Failover:failover, Providers:providers, History:history};
  root.replaceChildren(header, el("main", "", draw[page]()));
}

render();
(async () => {
  try {
    const saved = await readLocal();
    if (saved?.version > 0 && saved?.policy?.roles?.leader?.models && saved.policy?.roles?.worker?.models) {
      if (!dirty) draft = saved.policy;
      baselineRevision = saved.version;
    }
    ready = true;
  } catch {
    notify("Local draft storage is unavailable.");
  }
  try {
    const cache = await readLocal(snapshotKey);
    if (cache?.snapshot && !imported) {
      view = readSnapshot(JSON.stringify(cache.snapshot));
      imported = true;
    }
  } catch {
    notify("The saved snapshot could not be opened.");
  }
  const current = document.activeElement?.getAttribute("aria-current");
  render();
  if (current === "page") root.querySelector("[aria-current=page]").focus();
})();
