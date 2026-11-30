import { createEngine } from "./engine.mjs";
import { createOrcaBridge } from "./orca.mjs";

/**
 * Worker boundary. The frame requests named operations; it never writes the
 * plugin store, supplies observations, or invokes the native CLI.
 */
export default function activate(orca) {
  const bridge = createOrcaBridge(orca.host);
  const engine = createEngine({ storage: orca.storage, bridge });
  /** @type {(keyof import("./contracts").Requests)[]} */
  const methods = ["read", "save", "archive", "assign", "pause", "resume", "prepare", "reconcile"];
  for (const name of methods) {
    orca.panels.handle("routing." + name, async input => {
      try {
        const result = await engine[name](input);
        return { result: result ?? null };
      } catch (error) {
        return { error: error instanceof Error ? error.message : "The routing request failed." };
      }
    });
  }
  orca.events.on("agent.status.changed", async payload => {
    if (!payload?.workspaceListId || !payload.paneKey) return;
    try {
      const event = await bridge.observe(payload);
      if (!event) return;
      if (!await engine.observe(event)) return;
      orca.panels.post("routing.changed", {});
    } catch {
      orca.log("Delivery Control could not verify an Orca status event.");
    }
  });
}
