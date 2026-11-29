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
    {provider:"codex", observedAt:updatedAt, status:"ok", windows:{weekly:{
      usedPercent:83, minutes:10080, resetsAt:valid.resetsAt}}},
    {provider:"claude", observedAt:updatedAt, status:"error", windows:{}},
    {provider:"muse", observedAt:null, status:"unavailable", windows:{}},
  ]);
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
