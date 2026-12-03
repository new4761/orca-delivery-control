// The panel projects the resident supervisor. Configuration writes use the existing revisioned store.
const expected = JSON.parse(document.getElementById("defaults").textContent);
const providerNames = { codex: "OpenAI", muse: "Meta", claude: "Anthropic" };
const harnessNames = { codex: "Codex", muse: "Muse Code", claude: "Claude Code" };
const harness = id => harnessNames[id] ?? id;
const shortBuild = value => value?.slice(0, 12) ?? "unreported";
const when = value => Number.isFinite(value) && value > 0 ? new Date(value).toLocaleString() : "unreported";
const between = (...children) => el("div", "between", children);
const pill = (text, kind = "") => el("span", "pill " + kind, text);
const disclosure = (title, ...body) => el("details", "gateway-details", el("summary", "", title), body);
const pair = (key, value) => el("div", "", el("dt", "", key), el("dd", "", value ?? "Unreported"));
const grid = (...pairs) => el("dl", "detail-grid", pairs);
const empty = (title, detail) => card(el("h3", "", title), small(detail));
let routeDetail = null, workerDetail = null, providerDetail = null;
let supervisor = null, connection = "Connecting", lastRead = null, inventory = null;
let supervisorFlight, discoveryFlight, checking = false, lookup = null, lookupSeq = 0, review = false;
let workerSearch = "", workerFilter = "all", reviewTask = "", reviewPin = "";
const enrolled = () => supervisor?.tasks ?? [];
const fresh = t => Number.isFinite(t) && Date.now() >= t && Date.now() - t <= 300_000;
const verifiedReport = () => ["observed", "not_enrolled"].includes(supervisor?.status) && fresh(supervisor.observedAt);
const scopedTasks = () => verifiedReport() ? enrolled() : [];
const agentRows = () => discovery?.agents ?? [];
const upstream = id => providerNames[id] ?? agentRows().find(a=>a.id === id)?.name ?? id;
function accountsFor(id) {
  const rows = (discovery?.accounts ?? []).filter(a => a.provider === id);
  if (rows.length) return rows;
  if (!agentRows().some(a => a.id === id)) return [];
  // Muse's own authenticated usage and catalog establish its system subscription.
  if (id === "muse" && reading(id)?.auth === "Native subscription")
    return [{ id: "system", name: "Native subscription", active: true, auth: "Native subscription" }];
  return [{ id: "system", name: "ADE default", active: null, auth: "Unverified" }];
}
const reading = id => discovery?.readings?.find(r => r.agent === id);
function health(r) {
  if (!r) return "Unknown";
  if (r.status === "unsupported") return "Unsupported";
  if (["native_read_incomplete","quota_read_unavailable"].includes(r.reason) && !r.observedAt) return "Unavailable";
  if (r.status === "auth_required") return "Auth required";
  if (r.observedAt && (!fresh(r.observedAt) || Object.values(r.windows ?? {}).some(w => w.reset_at && w.reset_at * 1000 <= Date.now()))) return "Stale";
  if (!r.observedAt) return "Unknown";
  return ({ ready: "Available", limited: "Limited" })[r.status] ?? "Unknown";
}
const tone = s => s === "Limited" || s === "Auth required" ? "warn" : s === "Available" ? "good" : "";
async function raw(method, args = null, timeoutMs = 12000) {
  if (!bridge?.request) throw Error("Open the panel in Orca.");
  return bridge.request(method, args, { timeoutMs });
}
function mayPaint() {
  return primaryTabs.includes(page) && !editor && !routeDetail && !review;
}
function loadSupervisor() {
  if (supervisorFlight) return supervisorFlight;
  supervisorFlight = (async () => {
    try {
      const r = await raw("supervisor.read");
      if (r?.contract !== 1 || r?.build !== expected.build || r?.version !== expected.version || !Array.isArray(r?.tasks)) {
        throw Error(r?.build ? "Loaded build mismatch · " + shortBuild(r.build) : "Incompatible supervisor.read");
      }
      supervisor = r; connection = "Connected"; lastRead = Date.now();
    } catch (e) {
      supervisor = null;
      connection = /unknown_method|no panel handler/.test(String(e?.message ?? e)) ? "supervisor.read unavailable" :
        /mismatch|Incompatible/.test(e.message) ? e.message : "Supervisor disconnected";
    }
  })().finally(() => { supervisorFlight = null; });
  return supervisorFlight;
}
function loadDiscovery() {
  if (discoveryFlight) return discoveryFlight;
  discoveryFlight = (async () => {
    const result = await raw("sessions.discovery", null, 45000);
    if (result?.result?.build !== expected.build) throw Error("Native discovery build mismatch.");
    discovery = result.result;
  })().catch(() => { discovery = null; }).finally(() => { discoveryFlight = null; });
  return discoveryFlight;
}
function updatePanel() {
  if (!mayPaint()) return;
  const focused = document.activeElement;
  const expanded = new Set(Array.from(app.querySelectorAll("details[open] > summary")).map(s=>s.textContent));
  const cursor = focused?.type === "search" ? focused.selectionStart : null;
  const elements = () => Array.from(app.querySelectorAll("button,input,summary,select,h2"));
  const name = e => e.getAttribute("aria-label") || e.textContent;
  const match = app.contains(focused) && { tag:focused.tagName, name:name(focused), index:elements().indexOf(focused) };
  render();
  for (const summary of app.querySelectorAll("details > summary")) {
    if (expanded.has(summary.textContent)) summary.parentElement.open = true;
  }
  if (match) {
    const candidates = elements();
    const target = candidates[match.index];
    if (target?.tagName === match.tag && name(target) === match.name) {
      target.focus({preventScroll:true});
      if (cursor !== null && target.type === "search") target.setSelectionRange(cursor,cursor);
    }
  }
}
async function refresh(manual = false) {
  if (!bridge?.request) { connection = "Supervisor disconnected"; render(); return; }
  const jobs = [loadSupervisor(), loadDiscovery(), raw("activity.read").then(r => { inventory = r; }).catch(() => { inventory = null; })];
  for (const j of jobs) j.then(updatePanel);
  await Promise.all(jobs);
  if (manual && primaryTabs.includes(page) && !editor) render();
}
function connectionStrip() {
  const labels = { not_enrolled: "No workers enrolled", runtime_unverified: "Runtime profile unverified",
    starting: "Resident starting", unavailable: "Ledger read failed", observed: enrolled().length + " enrolled" };
  return card(between(el("strong", "", supervisor ? "Supervisor connected" : connection),
    button("Refresh", () => refresh(true))),
    small(supervisor ? labels[supervisor.status] ?? "Unrecognized status" : "Build unverified"),
    disclosure("Connection details", grid(pair("Version", supervisor?.version ?? expected.version),
      pair("Build",supervisor?.build),pair("Last bridge read",when(lastRead)),
      pair("Observation",supervisor && fresh(supervisor.observedAt) ? "Fresh" : "Pending or stale"))));

}
function meter(label, w, detailed) {
  const amount = w?.used_percent;
  const bar = el("div", "meter", el("i"));
  if (Number.isFinite(amount)) bar.firstChild.style.width = Math.min(100, Math.max(0, amount)) + "%";
  if (amount >= 100) bar.classList.add("at-limit");
  return el("div", "quota-window", between(small(label), el("strong", "", Number.isFinite(amount) ? amount + "%" : "—")),
    bar, detailed && w && small(w.reset_at ? "Reset " + when(w.reset_at * 1000) : w.reset_label ?? "Reset unreported"));
}
function providerCard(id, detailed = false) {
  const r = reading(id), h = health(r), accounts = accountsFor(id), label = upstream(id);
  const system = accounts.find(a => a.id === "system");
  const source = r?.source ?? "No authoritative reader";
  const identity = row(el("span", "provider-mark", label.charAt(0)), el("div", "", el("h3", "", label),
    small(harness(id) + " · " + (system ? system.name : "Account unverified"))));
  const stats = r?.windows ?? {};
  const header = between(identity, row(pill(h,tone(h)), !detailed && el("span","chevron","›")));
  let open = header;
  if (!detailed) {
    open = button("", () => { providerDetail = id; renderFocus(); }, {label:"View " + label + " details"});
    open.className = "provider-open"; open.append(header);
  }
  return card(open, Object.keys(stats).length ? el("div", "window-grid",
    Object.entries(stats).map(([key,w]) => meter(({five_hour:"Five-hour",weekly:"Weekly"})[key] ?? key.replaceAll("_"," "),w,detailed))) :
    detailed && small(h === "Unsupported" ? "This ADE has no native quota reader." : "No matching usage observation"),
    detailed ? [grid(pair("Authentication", r?.auth ?? system?.auth), pair("ADE", harness(id)),
      pair("Quota scope",r?.group),pair("Evidence",source),pair("Observed",when(r?.observedAt))),
      system?.active === false && small("These windows cover the system CLI account."),
      el("h3", "", "Native accounts"), accounts.map(a => small(a.name + " · " + (a.active == null ? "selection unverified" : a.active ? "selected" : "inactive"))),
      el("h3", "", "Native model catalog"), r?.models?.length ?
        r.models.map(m => el("div", "catalog-row", el("code", "", m.id), small(m.efforts.join(" · ") || "Default effort"))) :
        small("Model and effort catalog unavailable.")] :
      null);
}
function goAdvanced(target) {
  page = target; editor = null; status(""); renderFocus();
  if (page === "Tasks") { taskViews ??= createTaskViews(taskContent, taskFeedback); taskViews.show(); }
}
function advanced() {
  const entries = [["Providers & models","Legacy registry"],["Workflows","Role workflows"],["History","Legacy journal"]];
  if (state?.adapterKind === "fixture") entries.push(["Overview","Fixture lab"]);
  return disclosure("Advanced configuration", row(entries.map(([target,label]) => button(label, () => goAdvanced(target)))),
    state && !state.legacy && button("Import legacy settings for review", () => execute("migrate", () => ({}), "Legacy settings retained.")),
    state?.legacy && disclosure("Imported legacy data",state.legacy.presets.map(p=>small(p.name + " · v" + p.revision)),
      state.legacy.reservation ? grid(pair("Recorded state",state.legacy.reservation.mode),
        pair("Recorded task",state.legacy.reservation.target?.task),pair("Dispatch receipt",
          typeof state.legacy.reservation.receipt === "string" ? state.legacy.reservation.receipt : null)) :
        small("No legacy reservation recorded.")));
}
function providersHome() {
  if (providerDetail) return [back("Providers", () => { providerDetail = null; }), heading("Provider details"),providerCard(providerDetail, true)];
  const rank = id => ({Limited:0,Available:1,Unsupported:3})[health(reading(id))] ?? 2;
  const ids = agentRows().map(a => a.id).sort((a,b) => rank(a)-rank(b));
  return [connectionStrip(), heading("Provider health"), ids.length > 0 && el("div","health-totals",["Available","Limited","Other"].map(label =>
      el("div","health-total",el("strong",tone(label),String(ids.filter(id => {
        const h = health(reading(id)); return label === "Other" ? !["Limited","Available"].includes(h) : h === label;
      }).length)),small(label)))), ids.length ? ids.map(id => providerCard(id)) :
    empty(discoveryFlight ? "Reading native providers…" : "Provider discovery unavailable", "Orca discovers installed ADEs and their native accounts."),
    disclosure("Installed ADEs · " + agentRows().length, agentRows().map(a => small(a.name + " · " + a.surfaces.join(" / ")))),
    scopedTasks().length > 0 && disclosure("Recent watched workers", scopedTasks().slice().sort((a,b)=>(b.history?.[0]?.at ?? 0)-(a.history?.[0]?.at ?? 0)).slice(0,5).map(t =>
      button("Item " + t.item + " · " + t.task, () => { page = "Workers"; workerDetail = t.task; renderFocus(); }))), advanced()];
}
function back(label, action) { return button("‹ " + label, () => { action(); renderFocus(); }); }
function renderFocus() { render(); app.querySelector("main h2")?.focus(); }
function stageOf(c) {
  if (c.native) return c.native;
  const d = get(state.config.deployments, {id:c.deployment,revision:c.revision});
  if (d?.native) return d.native;
  const account = state.config.accounts.find(a => a.id === d?.account);
  return {legacyLabel:d?.label, agent:c.agent ?? account?.provider ?? "", account:"system", model:d?.model ?? null, effort:c.effort ?? null, surface:c.surface ?? null};
}
const stageName = s => s.model ?? (s.legacyLabel ? s.legacyLabel + " · unmapped" : "Orca default model");
const chainChips = candidates => el("div", "chip-row", candidates.map((c,i) => {
  const s = stageOf(c);
  return [i > 0 && el("span", "chip-arrow", "→"), el("span","chip", harness(s.agent) + " · " + stageName(s))];
}));
function readiness(c) {
  const s = stageOf(c), a = agentRows().find(row => row.id === s.agent), acct = accountsFor(s.agent).find(v => v.id === s.account);
  const r = s.account === "system" ? reading(s.agent) : null, model = r?.models?.find(m => m.id === s.model);
  let issue;
  if (!c.enabled) issue = "Disabled";
  else if (!a) issue = "ADE unverified";
  else if (!["muse","codex"].includes(s.agent)) issue = "No supervised adapter for this ADE";
  else if (!acct?.active) issue = "Launch account unverified";
  else if (s.agent === "codex" && acct.auth !== "Native OAuth") issue = "Codex OAuth binding unverified";
  else if (!model) issue = "Exact native model unverified";
  else if (s.effort && !model.efforts.includes(s.effort)) issue = "Effort unavailable";
  else if (s.surface && !a.surfaces.includes(s.surface)) issue = "Surface unavailable";
  else if (s.surface) issue = "Bot worker-start inherits its surface";
  else if (s.agent === "codex" && (r.watchedModel !== s.model || r.watchedEffort !== s.effort))
    issue = "No Bot quota reader for this Codex model / effort";
  else if (s.agent === "muse" && !s.effort) issue = "Select an exact native effort";
  else if (c.notes) issue = "Bot enrollment accepts shared instructions only";
  return { issue, eligibility: issue ? "Configuration only" : health(r) === "Available" ? "Eligible target" : "Currently ineligible", group:r?.group, health:health(r), source:r?.source, time:r?.observedAt };
}
function blankStage() {
  const a = agentRows().find(row=>row.isDefault) ?? agentRows()[0];
  return {native:{agent:a?.id ?? "unselected",account:accountsFor(a?.id).find(x=>x.active)?.id ?? "system",
    model:null,effort:null,surface:null},enabled:true};
}
function openRoute(route, duplicate) {
  const value = route ? structuredClone(route) : {label:"", candidates:[blankStage()],instructions:"",unknown:"hold",retryLimit:1,recovery:"stay"};
  if (duplicate) { delete value.id; value.label += " copy"; }
  routeDetail = {value, previous:duplicate ? 0 : route?.revision ?? 0, node:null, check:false};
  renderFocus();
}
function workflowsHome() {
  if (!state) return empty("Workflows unavailable", "Connect to the plugin's configuration store.");
  // The top tab must render an open workflow editor (New workflow, Set up leader + workers).
  if (editor) return region();
  return versionsPage("workflow");
}
function presHome() {
  if (routeDetail) return routeEdit();
  if (editor?.kind === "archive") return region();
  if (!state) return empty("Presets unavailable", "Connect to the plugin's configuration store.");
  const routes = latest(state.config.routes).filter(r => r.candidates.every(c => {
    const d = get(state.config.deployments,{id:c.deployment,revision:c.revision});
    const a = state.config.accounts.find(a => a.id === d?.account);
    return state.config.providers.find(p => p.id === a?.provider)?.adapter !== "fixture";
  }));
  return [between(heading("Routing presets"), button("New preset", () => openRoute(), {primary:true})),
    !supervisor && small("A compatible supervisor bridge is required to save native revisions."),
    routes.map(r => {
      const pins = scopedTasks().filter(t => t.preset === r.id && t.preset_revision === r.revision).length;
      const draft = r.candidates.some(c => c.enabled && readiness(c).issue);
      return card(between(el("h3","",r.label),pill("v" + r.revision)), chainChips(r.candidates),
        small([draft ? "Configuration only" : "Native stages configured",r.instructions?.trim() ? "Dedicated instructions" : "No instructions",
          verifiedReport() ? pins + " enrolled" : "Enrollment unknown"].join(" · ")),
        row(button("Edit", () => openRoute(r), {label:"Edit " + r.label}),button("Duplicate", () => openRoute(r,true),{label:"Duplicate " + r.label}),
          button("Archive", () => { editor = {kind:"archive",type:"route",value:r}; renderFocus(); },{label:"Archive " + r.label})));
    }), !routes.length && empty("No routing presets", "Create a preset to choose a primary and ordered fallback stages.")];
}
function textArea(value, onInput, max) {
  const node = el("textarea"); node.value = value ?? ""; node.maxLength = max;
  node.oninput = () => onInput(node.value);return node;
}
function stagePicker(value, index) {
  const c = value.candidates[index], s = stageOf(c);
  function set(changes) {
    const {legacyLabel, ...native} = s;
    c.native = {...native,...changes}; render();
    app.querySelector('[data-focus="' + Object.keys(changes)[0] + '"]')?.focus();
  }
  const a = agentRows().find(a => a.id === s.agent), accounts = accountsFor(s.agent), r = s.account === "system" ? reading(s.agent) : null;
  const models = r?.models ?? [], model = models.find(m => m.id === s.model);
  function picker(label,key,choices,current,change,disabled = false) {
    if (current && !choices.some(([id]) => id === current)) choices = [...choices,[current,current + " · unverified"]];
    const ctrl = select(choices,current,change); ctrl.dataset.focus = key; ctrl.disabled = disabled; return field(label,ctrl);
  }
  function reposition(next) {
    value.candidates.splice(index,1);
    value.candidates.splice(next,0,c);
    routeDetail.node=next; renderFocus();
  }
  const enabled = input("checkbox");enabled.checked=c.enabled;enabled.onchange=()=>{c.enabled=enabled.checked;};
  return [back("Priority chain", () => { routeDetail.node = null; }),heading(index ? "Fallback " + index : "Primary stage"),
    card(picker("Agent development environment","agent",options(agentRows(),a=>a.id,a=>a.name),s.agent,id =>
      set({agent:id,account:accountsFor(id).find(a=>a.active)?.id ?? "system",model:null,effort:null,surface:null})),
      picker("Launch surface","surface",[["","Orca default"],...(a?.surfaces ?? []).map(x=>[x,x === "chat" ? "Chat" : "Terminal"])],s.surface ?? "",
        v=>set({surface:v || null})),
      picker("Provider / account","account",accounts.map(v=>[v.id,upstream(s.agent) + " · " + v.name + (v.active == null ? " · selection unverified" : v.active ? "" : " · inactive")]),s.account,
        v=>set({account:v,model:null,effort:null}), accounts.length < 2),
      picker("Native model","model",[["","Orca default"],...models.map(m=>[m.id,m.id])],s.model ?? "",
        v=>set({model:v || null,effort:null}), !models.length),
      picker("Reasoning effort","effort",[["","Orca default"],...(model?.efforts ?? []).map(e=>[e,e])],s.effort ?? "",
        v=>set({effort:v || null}), !model?.efforts.length),
      small("Orca controls authentication, Fast mode and permissions. Bot workers inherit the native surface."),
      a?.surfaceSupport === "checked_at_launch" && s.surface === "chat" && small("Orca verifies Chat support at launch."),
      disclosure("Advanced stage options",field("Stage instructions",textArea(c.notes,v=>{c.notes=v;},500)),field("Stage enabled",enabled)),
      row(button("Move up",()=>reposition(index-1),{disabled:index===0,label:"Move stage " + (index+1) + " up"}),
        button("Move down",()=>reposition(index+1),{disabled:index===value.candidates.length-1,label:"Move stage " + (index+1) + " down"}),
        button("Remove",()=>{value.candidates.splice(index,1);routeDetail.node=null;renderFocus();},
          {disabled:value.candidates.length===1,label:"Remove stage " + (index+1)})),
      button("Done", () => { routeDetail.node = null; renderFocus(); }, {primary:true}))];
}
function routeEdit() {
  const {value,previous,node} = routeDetail;
  if (node !== null) return stagePicker(value,node);
  const groups = value.candidates.filter(c => c.enabled).map(c=>readiness(c).group).filter(Boolean);
  const identities = value.candidates.filter(c=>c.enabled).map(c=>{
    const s=stageOf(c);return JSON.stringify([s.agent,s.model,s.effort]);
  });
  const title = previous ? "Edit preset" : "New preset";
  const save = async () => {
    if (busy) return;
    busy = true;
    try {
      await request("save",{kind:"route",previous,value:{...value,id:value.id ?? slug(value.label)}});
      state = await request("read"); routeDetail=null; renderFocus(); status("Preset revision saved. Existing pins are preserved.");
    } catch(e) {status(e.message,true);} finally {busy=false;}
  };
  return [back("Presets",()=>{routeDetail=null;}),heading(title),card(nameFields(value)),
    between(el("h3","","Priority chain"),small("First eligible stage")),
    value.candidates.map((c,i) => {
      const s=stageOf(c), edit=button("Edit",()=>{routeDetail.node=i;renderFocus();},{label:"Edit stage " + (i+1)});edit.classList.add("stage-edit");
      return card(between(el("strong","",i ? "Fallback " + i : "Primary"),edit),el("div","stage-model",stageName(s)),
        small(harness(s.agent) + " · " + (s.effort ?? "Default effort") + " · " + (s.surface ?? "Default surface") + (!c.enabled ? " · Disabled" : "")),
        small(readiness(c).eligibility));
    }),button("Add fallback",()=>{value.candidates.push(blankStage());routeDetail.node=value.candidates.length-1;renderFocus();}),
    new Set(groups).size < groups.length && small("Stages share a quota group. Exhaustion can affect both."),
    card(field("Dedicated instructions",textArea(value.instructions,v=>{value.instructions=v;},2000))),
    disclosure("Routing policy",small("Sequential priority · hold on unverified native ownership. Enrolled Bot failback follows its pinned policy (next task by default)."),
      field("Saved failback preference",select([["stay","Stay on fallback"],["manual","Manual"],["safe","At a safe boundary"]],value.recovery ?? "stay",v=>{value.recovery=v;})),
      small("Legacy unknown-quota preference · " + value.unknown + " · Retry limit " + value.retryLimit)),
    routeDetail.check && card(heading("Readiness check"),value.candidates.map((c,i)=>{
      const ev=readiness(c); return el("div","catalog-row",el("strong","","Stage " + (i+1) + " · " + ev.health),
        small([ev.issue ?? ev.eligibility,ev.group ?? "Scope unverified",ev.source,when(ev.time)].filter(Boolean).join(" · ")));
    }),new Set(identities).size < identities.length && small("Repeated agent, model and effort combinations require distinct profiles before Bot enrollment."),
      small("Enrollment requires the owning Bot's coordinator and a verified checkpoint.")),
    row(button("Check readiness",()=>{routeDetail.check=true;render();}),button("Save revision",save,{primary:true,disabled:!value.candidates.length || !supervisor}))];
}
function nextEligible(t) {
  return t.next_eligible ?? (t.reason === "no_eligible_profile" ? "None eligible" : "Unverified");
}
function protection(t) {
  if (t.status === "completed") return "Completed";
  if (t.reason === "native_ownership_unverified") return "Held · ownership unverified";
  if (t.reason === "worktree_reserved_by_other_writer") return "Held · worktree reserved by another enrolled writer";
  if (t.reason === "worktree_enrolled_twice") return "Held · worktree enrolled for more than one task";
  if (t.reason === "worktree_reservation_unverified") return "Held · worktree reservation could not be verified";
  if (t.reason === "native_refused") return "Held · Orca refused the operation; review with supervised-resolve";
  if (t.action) return "Handoff pending · verifying " + t.action;
  if (t.authority === "owning_coordinator" && t.owner)
    return t.checkpoint_ready ? "Protected at checkpoint" : "Watching · waiting for a safe checkpoint";
  if (t.authority === "coordinator_required") return "Monitor only · owning Bot coordinator required";
  return "Protection unverified";
}
function workerState(t) {
  if (t.action) return "Reconciling " + t.action;
  if (t.reason === "native_ownership_unverified" || (t.status === "running" && !t.owner)) return "Ownership unverified";
  if (t.reason === "source_quota_unverified") return "Source quota unverified";
  if (["worktree_reserved_by_other_writer", "worktree_enrolled_twice"].includes(t.reason)) return "Held · worktree overlap";
  if (t.reason === "worktree_reservation_unverified") return "Held · reservation unverified";
  return t.status.replaceAll("_"," ");
}
function workerPage(t) {
  const configText = p => p ? [harness(p.agent),p.model,p.effort ?? "Orca default"].join(" / ") : null;
  return [back("Workers",()=>{workerDetail=null;}), heading("Item " + t.item),
    card(between(el("h3","",t.preset + " v" + t.preset_revision),pill(workerState(t))), small("SQLite ledger and native ownership inspection · " + when(supervisor.observedAt)),
      grid(pair("Bot",t.bot),pair("Task",t.task),pair("Run",t.run),pair("Worktree",t.worktree_id))),
    card(el("h3","","Execution ownership"),grid(pair("Verified owner",t.owner ?? "Unverified or released"),pair("Intended target",t.desired),
      pair("Source dispatch",t.source),pair("Successor receipt",t.successor),pair("Fence / release",t.fenced),pair("Next eligible target",nextEligible(t)),pair("Pending operation",t.action),pair("Protection",protection(t)),
      pair("Failback policy",t.failback ?? "Unverified"),pair("Pending age",t.pending_age_seconds == null ? "—" : t.pending_age_seconds + "s"),pair("Route kind",t.route_kind ?? "—")),
      t.authority === "coordinator_required" && small("Only the owning Bot chat can stop this dispatch and retry its task."),
      t.reason && el("p","callout",t.reason)),
    card(el("h3","","Native launch"),grid(pair("Requested configuration",configText(t.requested)),pair("Effective at inspection",configText(t.effective)), pair("Intended configuration",configText(t.target_config)),
      pair("Requested surface","Orca default"),pair("Effective surface",t.surface)),small(t.effective?.group ?? "Quota group unverified")),
    card(el("h3","","Checkpoint"),grid(pair("Fingerprint",t.checkpoint),pair("Acknowledgement",t.adopted))),
    card(el("h3","","Ledger timeline"),(t.history ?? []).map(e=>el("div","catalog-row",
      el("strong","",e.status + (e.action ? " · " + e.action : "")),small(when(e.at)),small(e.reason ?? e.owner ?? e.target ?? "No owner recorded"))))];
}
let bots=[], items=[], botId="", itemNumber=null, pickerMessage="";
async function beginReview() {
  const seq=++lookupSeq;
  review=true; checking=true; lookup=null; bots=[]; items=[]; botId=""; itemNumber=null;
  pickerMessage="Reading local Bots…"; renderFocus();
  try {
    const rows=await raw("workers.bots");
    if (seq!==lookupSeq) return;
    bots=rows; pickerMessage=bots.length ? "" : "No local Bots available.";
  } catch { if(seq===lookupSeq) pickerMessage="Local Bot discovery unavailable."; }
  finally { if(seq===lookupSeq){checking=false;render();} }
}
async function chooseBot(id) {
  const seq=++lookupSeq;
  botId=id; items=[]; itemNumber=null; lookup=null; checking=!!id;
  pickerMessage=id ? "Reading work items…" : ""; render();
  if(!id) return;
  try {
    let cursor=null;
    const rows=[], seen=new Set();
    do {
      const page=await raw("workers.items",{bot:id,cursor},30000);
      if(seq!==lookupSeq)return;
      rows.push(...page.items); cursor=page.cursor;
      if(cursor && seen.has(cursor))throw Error("Repeated cursor");
      seen.add(cursor);
    } while(cursor);
    items=rows; pickerMessage=rows.length ? "" : "No work items for this Bot.";
  } catch {if(seq===lookupSeq)pickerMessage="Orca could not list this Bot's items.";}
  finally {if(seq===lookupSeq){checking=false;render();}}
}
async function chooseItem(value) {
  const seq=++lookupSeq, item=Number(value);
  itemNumber=value ? item : null; lookup=null; reviewTask=""; checking=!!value;
  pickerMessage=value ? "Reading linked workers…" : ""; render();
  if(!value)return;
  try {
    const result=await raw("workers.review",{item,bot:botId},30000);
    if(seq!==lookupSeq)return;
    if(result?.bot!==botId || result.item!==item || !Array.isArray(result.candidates))throw Error("Item unavailable");
    lookup=result;reviewTask=result.candidates[0]?.dispatch ?? "";pickerMessage="";
  } catch {if(seq===lookupSeq)pickerMessage="Orca could not verify this item's owner and linked workers.";}
  finally {if(seq===lookupSeq){checking=false;render();}}
}
function searchable(label, rows, current, change) {
  const choices=[["","Choose " + label.toLowerCase()],...rows];
  const choicesField=select(choices,String(current ?? ""),change);
  const search=input("search");search.placeholder="Filter " + label.toLowerCase();
  search.disabled=choicesField.disabled=!rows.length;
  search.oninput=()=>{
    const q=search.value.toLowerCase().trim();
    const visible=choices.filter(([id,name])=>!id || id===String(current) || name.toLowerCase().includes(q));
    choicesField.replaceChildren(...Array.from(select(visible,String(current ?? "")).children));
    choicesField.value=String(current ?? "");
  };
  return [field("Search " + label.toLowerCase(),search),field(label,choicesField)];
}
function enrollmentReview() {
  const selected=lookup?.candidates.find(c=>c.dispatch===reviewTask);
  const routes=state ? latest(state.config.routes).filter(r=>r.candidates.every(c=>!stageOf(c).agent.startsWith("fixture"))) : [];
  const selectedRoute=routes.find(r=>refKey(r)===reviewPin);
  const primary=selectedRoute?.candidates.find(c=>c.enabled);
  const stage=primary && stageOf(primary);
  const launch=selected?.launch;
  const matches=stage && launch && stage.agent===launch.agent && stage.model===launch.model && stage.effort===launch.effort;
  return [back("Workers",()=>{review=false;lookupSeq++;checking=false;}),heading("Review enrollment"),
    card(searchable("Bot",bots.map(b=>[b.id,b.name]),botId,chooseBot),
      botId && searchable("Work item",items.map(i=>[String(i.number),"#" + i.number + " · " + i.title]),itemNumber,chooseItem),
      pickerMessage && small(pickerMessage)),
    lookup && card(lookup.candidates.length ? field("Linked local task",select(lookup.candidates.map(c=>[c.dispatch,c.task]),reviewTask,v=>{reviewTask=v;render();})) :
      small("This item has no verifiable dispatched local worker."), selected && grid(pair("Run",selected.run),pair("Worktree",selected.worktree),pair("Dispatch",selected.dispatch),
        pair("Terminal ownership",selected.ownsTerminal ? "Native resource owned" : "Unverified"),
        pair("Checkpoint note",selected.checkpoint ?? "No checkpoint digest reported"),
        pair("Effective native launch",launch ? [launch.agent,launch.model,launch.effort].filter(Boolean).join(" / ") : null))),
    card(field("Pinned preset",select([["","Choose a revision"],...options(routes,refKey,version)],reviewPin,v=>{reviewPin=v;render();})),
      selectedRoute && selected && small(matches ? "Primary matches the native agent, model and effort." : "Primary does not match a verified native launch."),
      selectedRoute && selectedRoute.candidates.map((c,i)=>small("Stage " + (i+1) + " · " + (readiness(c).issue ?? readiness(c).health))),
      small("Exact task spec, checkpoint file and sole owner require supervisor verification."),
      el("p","callout","The resident has no delegated coordinator grant. Only the owning Bot chat can authorize native stop and same-task retry."),
      button("Enroll worker",null,{disabled:true}))];
}
function workersHome() {
  const tasks=scopedTasks();
  if (review) return enrollmentReview();
  if (workerDetail) {
    const t=tasks.find(t=>t.task===workerDetail);
    return t ? workerPage(t) : [back("Workers",()=>{workerDetail=null;}),empty("Worker readback unavailable","Refresh the supervisor to verify the current owner.")];
  }
  const search=input("search",workerSearch);search.placeholder="Bot, item or task";search.oninput=()=>{
    workerSearch=search.value; const list=document.getElementById("watched-list");list.replaceChildren(...matches());
  };
  function matches() {
    const filtered=tasks.filter(t=>[t.bot,t.item,t.task,t.preset].join(" ").toLowerCase().includes(workerSearch.toLowerCase()) &&
      (workerFilter==="all" || (workerFilter==="pending" ? t.action : t.reason)));
    return filtered.map(t=>card(between(el("h3","","Item " + t.item),pill(workerState(t))),small(t.bot + " · " + t.task),
      small(t.preset + " v" + t.preset_revision),
      grid(pair("Execution owner",t.owner ?? "Unverified or released"),pair("Next eligible target",nextEligible(t))),
      small(protection(t)),button("Inspect worker",()=>{workerDetail=t.task;renderFocus();}))).concat(filtered.length ? [] :
        empty(verifiedReport() ? (tasks.length ? "No matching workers" : "No enrolled workers") : "Supervision unverified",
          verifiedReport() ? "Only explicitly enrolled local Bot items appear here." : connection + " · " + (supervisor?.status ?? "No compatible snapshot")));
  }
  const list=el("div","stack",matches());list.id="watched-list";
  return [between(heading("Watched workers"),button("Review enrollment",beginReview)),
    el("div","worker-filters",field("Search workers",search),field("Show",select([["all","All states"],["pending","Pending effect"],["held","With reason"]],
      workerFilter,v=>{workerFilter=v;render();}))),list,heading("Execution events"),
    !verifiedReport() ? small("The supervisor ledger is unavailable.") : supervisor.events?.length ?
      supervisor.events.map(e=>el("div","catalog-row",el("strong","",e.status.replaceAll("_"," ") + (e.action ? " · " + e.action : "")),
        small(e.task + " · " + when(e.at)),small(e.reason ?? e.dispatch ?? e.owner ?? e.target ?? "No owner recorded"),
        e.request && small("Native request " + e.request))) : small("No recorded transitions in this profile."),
    disclosure("Local worker inventory",inventory?.workers ?
      [small("Orca worker-list · " + when(inventory.observedAt) + (inventory.hasMore ? " · First page" : "")),
        inventory.workers.map(w=>small((w.provider ?? "Unknown ADE") + " · " + (w.dispatch ?? "Unreported") + " · " + (w.terminal ?? "Unreported"))),
        !inventory.workers.length && small("No local dispatches returned.")] : small("Read-only inventory unavailable."))];
}
function render() {
  const primary=primaryTabs.includes(page);
  const tabs=el("nav","dc-tabs",primaryTabs.map(name=>{
    const tab=button(name,()=>{page=name;editor=null;routeDetail=null;providerDetail=null;workerDetail=null;review=false;
      lookupSeq++;checking=false;status("");renderFocus();});
    if(page===name)tab.setAttribute("aria-current","page");return tab;
  }));tabs.setAttribute("aria-label","Main navigation");
  let body;
  if (page==="Providers") body=providersHome();
  else if(page==="Presets") body=presHome();
  else if(page==="Workflows") body=workflowsHome();
  else if(page==="Workers") body=workersHome();
  else {
    const legacy=state?.adapterKind==="fixture" ? pages : ["Providers & models","Workflows","Routing presets","History"];
    body=[back("Advanced configuration",()=>{page="Providers";editor=null;}),field("Section",select(legacy.map(p=>[p,p]),page,goAdvanced)),region()];
  }
  const main=el("main","session-content" + (primary ? " gateway-content" : ""),body);
  const title=main.querySelector("h2");if(title)title.tabIndex=-1;
  app.replaceChildren(el("header","session-header",el("div","brand",el("span","mark","⇄"),el("h1","","Delivery Control")),tabs),main);
  feedback.hidden=false;
}
render();
if(bridge) {
  request("read").then(r=>{state=r;if(!routeDetail && !editor)render();}).catch(()=>status("Configuration store unavailable.",true));
  void refresh();
  const timer=setInterval(()=>{if(document.visibilityState==="visible")void refresh();},15000);
  window.addEventListener("pagehide",()=>clearInterval(timer),{once:true});
} else {connection="Supervisor disconnected";render();}
