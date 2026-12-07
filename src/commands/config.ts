import {
  DEFAULT_ACP_CONFIG,
  normalizeAccountSource,
  normalizeProviderIdList,
  readAcpConfig,
  updateAcpConfig,
  writeAcpConfig,
} from "../core/config.js";
import { refreshModelsDevCache } from "../core/model-names.js";
import { JCODE_BIN, JCODE_DIR } from "../core/paths.js";
import { buildProviderRegistry, loadJcodeProviders, resolveProviderId } from "../core/providers.js";
import { clearModelCaches } from "./setup.js";

function printConfigSummary(): void {
  const cfg = readAcpConfig(JCODE_DIR, process.env);
  console.log(`Account Source:     ${cfg.accountSource} (auto | t3 | jcode)`);
  console.log(`models.dev Sync:    ${cfg.modelsDevSync ? "on" : "off"}`);
  console.log(
    `Enabled Providers:  ${cfg.enabledProviders.length > 0 ? cfg.enabledProviders.join(", ") : "(all authenticated)"}`
  );
  console.log(
    `Disabled Providers: ${cfg.disabledProviders.length > 0 ? cfg.disabledProviders.join(", ") : "(none)"}`
  );
  console.log(
    `Provider Order:     ${cfg.providerOrder.length > 0 ? cfg.providerOrder.join(", ") : "(default)"}`
  );
}

export async function runConfig(args: string[]): Promise<number> {
  const sub = (args[0] || "show").trim().toLowerCase();
  const rest = args.slice(1);

  if (sub === "show" || sub === "list" || sub === "status") {
    printConfigSummary();
    return 0;
  }

  if (sub === "source") {
    const val = normalizeAccountSource(rest[0]);
    if (!val) {
      console.error("Usage: jcode-t3code-acp config source <auto|t3|jcode>");
      return 1;
    }
    updateAcpConfig({ accountSource: val }, JCODE_DIR);
    clearModelCaches();
    console.log(`Account Source set to: ${val}`);
    return 0;
  }

  const registry = buildProviderRegistry(loadJcodeProviders(JCODE_BIN, process.env));

  if (sub === "enable") {
    const raw = rest[0];
    if (!raw) {
      console.error("Usage: jcode-t3code-acp config enable <provider>");
      return 1;
    }
    const id = resolveProviderId(raw, registry);
    const cur = readAcpConfig(JCODE_DIR, process.env);
    const disabledProviders = cur.disabledProviders.filter((p) => p !== id);
    const enabledProviders =
      cur.enabledProviders.length > 0
        ? normalizeProviderIdList([...cur.enabledProviders, id])
        : cur.enabledProviders;
    updateAcpConfig({ enabledProviders, disabledProviders }, JCODE_DIR);
    clearModelCaches();
    console.log(`Enabled provider: ${id}`);
    return 0;
  }

  if (sub === "disable") {
    const raw = rest[0];
    if (!raw) {
      console.error("Usage: jcode-t3code-acp config disable <provider>");
      return 1;
    }
    const id = resolveProviderId(raw, registry);
    const cur = readAcpConfig(JCODE_DIR, process.env);
    const disabledProviders = normalizeProviderIdList([...cur.disabledProviders, id]);
    const enabledProviders = cur.enabledProviders.filter((p) => p !== id);
    updateAcpConfig({ enabledProviders, disabledProviders }, JCODE_DIR);
    clearModelCaches();
    console.log(`Disabled provider: ${id}`);
    return 0;
  }

  if (sub === "only") {
    const ids = normalizeProviderIdList(
      rest
        .join(",")
        .split(/[,\s]+/)
        .filter(Boolean)
        .map((item) => resolveProviderId(item, registry))
    );
    if (ids.length === 0) {
      console.error("Usage: jcode-t3code-acp config only <id1,id2,...>");
      return 1;
    }
    updateAcpConfig({ enabledProviders: ids, disabledProviders: [] }, JCODE_DIR);
    clearModelCaches();
    console.log(`Provider allowlist set to: ${ids.join(", ")}`);
    return 0;
  }

  if (sub === "order") {
    const ids = normalizeProviderIdList(
      rest
        .join(",")
        .split(/[,\s]+/)
        .filter(Boolean)
        .map((item) => resolveProviderId(item, registry))
    );
    updateAcpConfig({ providerOrder: ids }, JCODE_DIR);
    clearModelCaches();
    console.log(`Provider order set to: ${ids.length > 0 ? ids.join(", ") : "(default)"}`);
    return 0;
  }

  if (sub === "models-dev") {
    const action = (rest[0] || "").trim().toLowerCase();
    if (action === "on" || action === "enable") {
      updateAcpConfig({ modelsDevSync: true }, JCODE_DIR);
      console.log("models.dev name sync: on");
      return 0;
    }
    if (action === "off" || action === "disable") {
      updateAcpConfig({ modelsDevSync: false }, JCODE_DIR);
      console.log("models.dev name sync: off");
      return 0;
    }
    if (action === "refresh") {
      const res = await refreshModelsDevCache({ jcodeDir: JCODE_DIR, env: process.env });
      if (!res) {
        console.error("Failed to refresh models.dev cache.");
        return 1;
      }
      console.log(`Refreshed models.dev cache (${Object.keys(res.names).length} entries).`);
      return 0;
    }
    console.error("Usage: jcode-t3code-acp config models-dev <on|off|refresh>");
    return 1;
  }

  if (sub === "reset") {
    writeAcpConfig(
      {
        ...DEFAULT_ACP_CONFIG,
        enabledProviders: [],
        disabledProviders: [],
        providerOrder: [],
      },
      JCODE_DIR
    );
    clearModelCaches();
    console.log("Reset ACP configuration to defaults.");
    return 0;
  }

  console.error(
    "Usage: jcode-t3code-acp config [show | source <auto|t3|jcode> | enable <id> | disable <id> | only <ids> | order <ids> | models-dev <on|off|refresh> | reset]"
  );
  return 1;
}
