import assert from "node:assert/strict";
import { test } from "node:test";
import { activitySnapshot, quotaSnapshot } from "../worker/quota.mjs";

test("allowlists quota fields and ignores invalid or failed observations", () => {
  const updatedAt = 1795979163937;
  const valid = {windowMinutes: 10080, usedPercent: 83, resetsAt: updatedAt + 3600000};
  const readings = quotaSnapshot({ok:true, result:{rateLimits:{
    codex:{provider:"codex", status:"ok", updatedAt, weekly:valid,
      session:{...valid, usedPercent:"83"}, unknownWindow:valid, error:"discard me"},
    claude:{provider:"claude", status:"error", updatedAt, weekly:valid},
    muse:{provider:"wrong", status:"ok", updatedAt, weekly:valid},
  }}});
  assert.deepEqual(readings, [
    {provider:"codex", observedAt:updatedAt, status:"ok", scope:"host-system", windows:{weekly:{
      usedPercent:83, minutes:10080, resetsAt:valid.resetsAt}}},
    {provider:"claude", observedAt:updatedAt, status:"error", scope:"host-system", windows:{}},
    {provider:"muse", observedAt:null, status:"unavailable", scope:"host-system", windows:{}},
  ]);
});

test("scopes a tracker row to the launch account only for the host system default", () => {
  const updatedAt = 1795979163937;
  const row = provider => ({provider, status:"ok", updatedAt});
  const scopes = Object.fromEntries(quotaSnapshot({ok:true, result:{
    codex:{accounts:[], activeAccountId:null, activeAccountIdsByRuntime:{host:null, wsl:null}},
    claude:{accounts:[{id:"a"}], activeAccountId:null, activeAccountIdsByRuntime:{host:"a"}},
    kimi:{accounts:[{id:"b"}], activeAccountId:"b"},
    rateLimits:{codex:row("codex"), claude:row("claude"), kimi:row("kimi"), grok:row("grok"), muse:row("muse"),
      codexTarget:{runtime:"host"}, grokTarget:{runtime:"wsl"}},
  }}).map(item => [item.provider, item.scope]));
  assert.deepEqual(scopes, {codex:"host-system", claude:"managed-account", kimi:"managed-account",
    grok:"remote-runtime", muse:"host-system"});
});

test("rejects missing quota envelopes without returning raw errors", () => {
  assert.throws(() => quotaSnapshot({ok:false, error:"discard me"}), /^Error: Orca account tracker is unavailable\.$/);
});

test("activity returns local dispatch metadata only", () => {
  const now = 1795979163937;
  const result = {scope:{source:"all"}, page:{hasMore:true}, workers:[
    {dispatchStatus:"dispatched", terminalState:"active", dispatchId:"discard-id", projection:{
      host:{kind:"local"}, provider:{id:"muse", model:"discard-model"}, evidence:{lastObservedAt:now}}},
    {dispatchStatus:"completed", projection:{host:{kind:"remote"}, provider:{id:"codex"}}},
    {dispatchStatus:"discard-text", projection:{host:{kind:"local"}, provider:{id:"discard-provider"}}},
  ]};
  assert.deepEqual(activitySnapshot({ok:true, result}, now), {observedAt:now, hasMore:true, workers:[
    {provider:"muse", dispatch:"dispatched", terminal:"active", observedAt:now},
    {provider:null, dispatch:null, terminal:null, observedAt:null},
  ]});
  assert.throws(() => activitySnapshot({ok:true, result:{...result, scope:{source:"bound"}}}), /activity is unavailable/);
});
