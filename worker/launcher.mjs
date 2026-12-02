import { createHash } from "node:crypto";
// Discovery only. The Bot supervisor owns native start and stop operations.
export function createLauncher({ run: exec }) {
  async function discoverAgents() {
    try {
      const out = await exec(["agent", "installed", "--json"]);
      const rows = out?.result?.agents ?? out?.agents ?? [];
      return rows.filter(row => typeof row?.id === "string")
        .map(row => {
          const declared = Array.isArray(row.surfaces) ? row.surfaces : null;
          return { id: row.id, name: row.name ?? row.id, isDefault: row.default === true,
            surfaces: declared ? declared.filter(s => ["chat", "terminal"].includes(s)) : ["chat", "terminal"],
            surfaceSupport: declared ? "declared" : "checked_at_launch" };
        });
    } catch { return []; }
  }

  // Expose aliases and selection state. Model catalogs come from native readers.
  async function discoverAccounts() {
    try {
      const out = await exec(["account", "list", "--json"]);
      const result = out?.result ?? {};
      return Object.entries(result).filter(([, pool]) => Array.isArray(pool?.accounts))
        .flatMap(([provider, pool]) => {
          const active = pool.activeAccountIdsByRuntime?.host ?? pool.activeAccountId;
          const accounts = pool.accounts.map((account, i) => ({
            id: "managed-" + createHash("sha256").update(String(account.id)).digest("hex").slice(0, 16),
            name: "Managed account " + (i + 1), provider, active: account.id === active,
          }));
          return [{ id: "system", name: "System default", provider, active: active == null,
            auth: pool.systemDefault?.hasAuth === false ? "Sign-in required" :
              pool.systemDefault?.authKind === "oauth" && pool.systemDefault?.hasAuth ? "Native OAuth" : "Unverified" }, ...accounts];
        });
    } catch { return []; }
  }

  return { discoverAgents, discoverAccounts };
}
