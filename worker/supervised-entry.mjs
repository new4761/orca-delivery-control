import activateRouting, * as routing from "./index.mjs";
import { startSupervisor } from "./supervisor.mjs";

let supervisor;

export default function activate(orca) {
  activateRouting(orca);
  supervisor = startSupervisor(snapshot => {
    const waiting = snapshot.tasks.some(task => task.status === "waiting_for_checkpoint");
    const checking = snapshot.tasks.some(task => task.status === "handoff_in_progress");
    const paused = snapshot.tasks.some(task => task.status === "paused");
    const text = checking ? "Delivery handoff" : waiting ? "Waiting for checkpoint" :
      paused ? "Delivery paused" : "Delivery supervisor";
    void orca.host.call("statusBar.update", {
      id: "delivery-supervisor", text, visible: snapshot.status === "observed",
      tooltip: "Automatic routing for enrolled Orca tasks",
    }).catch(() => {});
  });
  orca.panels.handle("supervisor.read", () => supervisor.read());
}

export async function deactivate() {
  supervisor?.stop();
  await routing.deactivate?.();
}
