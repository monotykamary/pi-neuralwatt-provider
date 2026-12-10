import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  __setConfigForTest,
  deriveFlexMultiplier,
  flexConsumedCostUsdEst,
  flexLiveTiers,
  flexTierDiscountPct,
  flexTierMultiplier,
  getPendingState,
  liveFlexQueueState,
  loadStreamRuntime,
  parseServiceTier,
  readEnergyFromTee,
  resetSessionState,
  resolveEffectiveServiceTier,
  resolveServiceTierSource,
  streamNeuralwatt,
  transformApiModel,
} from "../index";
import type { NeuralwattConfig } from "../index";
import { cleanModelForJson, transformModel } from "../scripts/update-models.js";
import { __resetStreamCalls, __setClamp, __streamCalls } from "@earendil-works/pi-ai/compat";

beforeAll(() => loadStreamRuntime());

const baseConfig: NeuralwattConfig = {
  energy: "widget",
  quota: "off",
  mcr: "widget",
  carbon: "widget",
  hideOnOtherProvider: true,
  api: "chat-completions",
  glyphs: "unicode",
};

const standardModel = {
  id: "glm-5.3",
  name: "GLM 5.3",
  provider: "neuralwatt",
  reasoning: true,
  flex: true,
  input: ["text"],
  compat: { supportsDeveloperRole: false, supportsReasoningEffort: true },
  cost: { input: 1.45, output: 4.5, cacheRead: 0.145, cacheWrite: 0 },
  contextWindow: 1048560,
  maxTokens: 1048560,
};

const context = {
  messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
};

function str(s: string): Uint8Array {
  return new TextEncoder().encode(s);
}

function makeStream(chunks: Uint8Array[]): ReadableStream<Uint8Array> {
  return new ReadableStream({
    pull(controller) {
      if (chunks.length === 0) controller.close();
      else controller.enqueue(chunks.shift()!);
    },
  });
}

describe("parseServiceTier & named flex tier multipliers", () => {
  it("parses standard/default aliases and named flex tiers", () => {
    expect(parseServiceTier("default")).toBe("default");
    expect(parseServiceTier("standard")).toBe("default");
    expect(parseServiceTier("auto")).toBe("default");
    expect(parseServiceTier("off")).toBe("default");
    expect(parseServiceTier("none")).toBe("default");
    expect(parseServiceTier("FLEX")).toBe("flex");
    expect(parseServiceTier(" flex-10 ")).toBe("flex-10");
    expect(parseServiceTier("flex-35")).toBe("flex-35");
    expect(parseServiceTier("flex-50")).toBe("flex-50");
  });

  it("rejects invalid or non-string values", () => {
    expect(parseServiceTier("")).toBeUndefined();
    expect(parseServiceTier("   ")).toBeUndefined();
    expect(parseServiceTier("flex-99")).toBeUndefined();
    expect(parseServiceTier("speed")).toBeUndefined();
    expect(parseServiceTier(42)).toBeUndefined();
    expect(parseServiceTier(null)).toBeUndefined();
  });

  it("returns exact documented multipliers and discounts per named tier", () => {
    expect(flexTierMultiplier("flex-10")).toBe(0.9);
    expect(flexTierDiscountPct("flex-10")).toBe(10);
    expect(flexConsumedCostUsdEst(0.009, "flex-10")).toBeCloseTo(0.01, 10);

    expect(flexTierMultiplier("flex-35")).toBe(0.65);
    expect(flexTierDiscountPct("flex-35")).toBe(35);
    expect(flexConsumedCostUsdEst(0.0065, "flex-35")).toBeCloseTo(0.01, 10);

    expect(flexTierMultiplier("flex-50")).toBe(0.5);
    expect(flexTierDiscountPct("flex-50")).toBe(50);
    expect(flexConsumedCostUsdEst(0.005, "flex-50")).toBeCloseTo(0.01, 10);

    // Plain flex / undefined fall back to effective plain-flex default (0.65 / 35%).
    expect(flexTierMultiplier("flex")).toBe(0.65);
    expect(flexTierDiscountPct(undefined)).toBe(35);
  });

  it("formats named tiers in flexLiveTiers while keeping default plain-flex output", () => {
    expect(flexLiveTiers(125, 50, undefined, "flex-50")).toEqual([
      "flex-50 −50% · queued 02:05",
      "flex-50 queued 02:05",
      "",
    ]);
    expect(flexLiveTiers(12, undefined, undefined, "flex-50")).toEqual([
      "flex-50 queued 00:12",
      "",
    ]);
  });

  it("counts named flex-suffixed models in deriveFlexMultiplier", () => {
    const m = deriveFlexMultiplier(
      { accounting_method: "energy", totals: { energy_kwh_consumed: 10, energy_kwh_charged: 9 } },
      { products: [{ requested_model: "glm-5.3-flex-50", energy_kwh: 2 }, { requested_model: "glm-5.3", energy_kwh: 8 }] },
    );
    expect(m).toBeCloseTo(0.5, 6);
  });
});

describe("streamNeuralwatt service_tier injection & header capture", () => {
  beforeEach(() => {
    __resetStreamCalls();
    resetSessionState();
    __setClamp((_m, level) => level);
    vi.unstubAllEnvs();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    __setConfigForTest(undefined);
    resetSessionState();
  });

  it("injects service_tier on chat-completions without changing model ID", async () => {
    __setConfigForTest({ ...baseConfig, serviceTier: "flex-50" });
    const stream = streamNeuralwatt(standardModel, context as any, { apiKey: "sk-test" } as any);
    expect(liveFlexQueueState()).toMatchObject({ streams: 1, tier: "flex-50" });
    stream.end();
    await vi.waitFor(() => expect(liveFlexQueueState()).toEqual({ streams: 0, startedAt: null }));

    expect(__streamCalls).toHaveLength(1);
    expect(__streamCalls[0].model.id).toBe("glm-5.3");
    expect(__streamCalls[0].options.timeoutMs).toBe(3_900_000);

    const onPayload = __streamCalls[0].options.onPayload;
    expect(onPayload).toEqual(expect.any(Function));
    const out = await onPayload({ model: "glm-5.3", stream: true, messages: [] }, standardModel);
    expect(out.model).toBe("glm-5.3");
    expect(out.service_tier).toBe("flex-50");
  });

  it("injects service_tier on the responses surface too", async () => {
    __setConfigForTest({ ...baseConfig, api: "responses", serviceTier: "flex-35" });
    const stream = streamNeuralwatt(standardModel, context as any, { apiKey: "sk-test" } as any);
    stream.end();

    expect(__streamCalls).toHaveLength(1);
    expect(__streamCalls[0].model.api).toBe("openai-responses");
    expect(__streamCalls[0].options.timeoutMs).toBeUndefined();
    const out = await __streamCalls[0].options.onPayload({ model: "glm-5.3", store: false }, standardModel);
    expect(out.service_tier).toBe("flex-35");
    expect(out.store).toBe(true);
  });

  it("preserves caller timeoutMs and lets caller onPayload observe or override service_tier", async () => {
    __setConfigForTest({ ...baseConfig, serviceTier: "flex-50" });
    const observed: unknown[] = [];
    const stream = streamNeuralwatt(standardModel, context as any, {
      apiKey: "sk-test",
      timeoutMs: 120_000,
      onPayload: (p: any) => {
        observed.push(p.service_tier);
        return { ...p, service_tier: "flex-10" };
      },
    } as any);
    stream.end();

    expect(__streamCalls[0].options.timeoutMs).toBe(120_000);
    const out = await __streamCalls[0].options.onPayload({ model: "glm-5.3" }, standardModel);
    expect(observed).toEqual(["flex-50"]);
    expect(out.service_tier).toBe("flex-10");
  });

  it("does not send service_tier or start flex ticker on -speed models", async () => {
    __setConfigForTest({ ...baseConfig, serviceTier: "flex-50" });
    const speedModel = { ...standardModel, id: "deepseek-v4.1-flash-speed" };
    const stream = streamNeuralwatt(speedModel, context as any, { apiKey: "sk-test" } as any);
    expect(liveFlexQueueState()).toEqual({ streams: 0, startedAt: null });
    stream.end();

    expect(__streamCalls[0].options.onPayload).toBeUndefined();
    expect(__streamCalls[0].options.timeoutMs).toBeUndefined();
  });

  it("does not start the live flex ticker for models with flex: false", async () => {
    __setConfigForTest({ ...baseConfig, serviceTier: "flex-50" });
    const noFlexModel = { ...standardModel, id: "gemma-4-31b", flex: false };
    const stream = streamNeuralwatt(noFlexModel, context as any, { apiKey: "sk-test" } as any);
    expect(liveFlexQueueState()).toEqual({ streams: 0, startedAt: null });
    stream.end();
  });

  it("captures authoritative X-NW-Service-Tier and X-NW-Flex-Tier headers in energyFetch", async () => {
    __setConfigForTest({ ...baseConfig, serviceTier: "flex-50" });
    const upstream = async () =>
      new Response(
        makeStream([
          str('data: {"id":"q","created":100,"choices":[{"index":0,"delta":{"content":"ok"}}],"service_tier":"flex"}\n\n'),
          str(': energy {"energy_joules":25}\n'),
          str(': cost {"request_cost_usd":0.005}\n'),
          str("data: [DONE]\n\n"),
        ]),
        {
          status: 200,
          headers: {
            "content-type": "text/event-stream",
            "x-nw-service-tier": "flex",
            "x-nw-flex-tier": "flex-50",
          },
        },
      );

    const stream = streamNeuralwatt(standardModel, context as any, { apiKey: "sk-test", fetch: upstream } as any);
    stream.end();
    const fetchWrapper = __streamCalls[0].options.fetch as typeof globalThis.fetch;
    const res = await fetchWrapper("https://api.neuralwatt.com/v1/chat/completions", {});
    // Drain SDK branch so tee can complete
    await res.text();
    await getPendingState().teeReader;

    const pending = getPendingState();
    expect(pending.pendingServiceTier).toBe("flex");
    expect(pending.pendingFlexTier).toBe("flex-50");
    expect(pending.pendingCostUsd).toBe(0.005);
  });

  it("reflects unenrolled downgrade (requested flex-50, served flex-35) via X-NW-Flex-Tier", async () => {
    await readEnergyFromTee(
      makeStream([
        str('data: {"id":"q","created":100,"choices":[{"index":0,"delta":{"content":"ok"}}],"service_tier":"flex"}\n\n'),
        str(': cost {"request_cost_usd":0.0065}\n'),
      ]),
      undefined,
      { serviceTier: "flex", flexTier: "flex-35" },
    );

    const pending = getPendingState();
    expect(pending.pendingServiceTier).toBe("flex");
    expect(pending.pendingFlexTier).toBe("flex-35");
  });
});

describe("/neuralwatt command, session replay, and precedence", () => {
  let home: string;
  let configPath: string;

  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), "nw-service-tier-"));
    vi.stubEnv("PI_CODING_AGENT_DIR", home);
    vi.stubEnv("NEURALWATT_SERVICE_TIER", "");
    configPath = path.join(home, "extensions", "neuralwatt.json");
    vi.resetModules();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    fs.rmSync(home, { recursive: true, force: true });
  });

  async function setup(initialFlags: Record<string, string> = {}) {
    const mod = await import("../index");
    mod.resetSessionState();
    const handlers = new Map<string, Function>();
    const commands = new Map<string, any>();
    const flags = new Map<string, any>();
    const appended: Array<{ type: string; data: any }> = [];
    const emitted: Array<{ event: string; payload: any }> = [];
    let widgetFactory: ((ui: any, theme: any) => any) | undefined;

    mod.default({
      on: (event: string, fn: Function) => handlers.set(event, fn),
      registerProvider: vi.fn(),
      registerCommand: (name: string, def: any) => commands.set(name, def),
      registerFlag: (name: string, def: any) => flags.set(name, def),
      getFlag: (name: string) => initialFlags[name],
      appendEntry: (type: string, data: any) => appended.push({ type, data }),
      events: { emit: (event: string, payload: any) => emitted.push({ event, payload }) },
    } as any);

    const notify = vi.fn();
    const select = vi.fn();
    const setWidget = vi.fn((_key: string, factory: any) => {
      widgetFactory = factory;
    });
    const setStatus = vi.fn();
    const theme = { fg: (_c: string, s: string) => s };
    const makeCtx = (overrides: Record<string, any> = {}) => ({
      mode: "rpc",
      hasUI: true,
      model: standardModel,
      sessionManager: { getBranch: () => [] },
      modelRegistry: { getApiKeyForProvider: async () => null },
      ui: { notify, select, setWidget, setStatus, theme },
      ...overrides,
    });

    const renderWidget = (width = 120) => widgetFactory?.({}, theme)?.render(width)?.[0]?.trim();

    return { mod, handlers, commands, flags, appended, emitted, notify, select, setWidget, makeCtx, renderWidget };
  }

  it("registers /neuralwatt with argument completions and --neuralwatt-service-tier flag", async () => {
    const { commands, flags } = await setup();
    expect(flags.has("neuralwatt-service-tier")).toBe(true);
    const cmd = commands.get("neuralwatt");
    expect(cmd).toBeDefined();

    expect(cmd.getArgumentCompletions("")?.map((i: any) => i.value)).toEqual(["service-tier", "status", "settings"]);
    expect(cmd.getArgumentCompletions("ser")?.map((i: any) => i.value)).toEqual(["service-tier"]);
    expect(cmd.getArgumentCompletions("service-tier f")?.map((i: any) => i.value)).toEqual([
      "service-tier flex",
      "service-tier flex-10",
      "service-tier flex-35",
      "service-tier flex-50",
    ]);
    expect(cmd.getArgumentCompletions("service-tier flex-50 ")?.map((i: any) => i.value)).toEqual([
      "service-tier flex-50 --save",
    ]);
  });

  it("sets session service_tier via /neuralwatt service-tier flex-50, shows it in widget, and persists branch entry", async () => {
    const { mod, commands, appended, notify, makeCtx, renderWidget } = await setup();
    const ctx = makeCtx();

    await commands.get("neuralwatt").handler("service-tier flex-50", ctx);

    expect(mod.resolveServiceTierSource()).toEqual({ tier: "flex-50", source: "session" });
    expect(mod.resolveEffectiveServiceTier()).toBe("flex-50");
    expect(appended).toEqual([{ type: "neuralwatt-service-tier", data: { service_tier: "flex-50" } }]);
    expect(renderWidget()).toBe("flex-50");
    expect(notify).toHaveBeenCalledWith(expect.stringContaining("prompt cache preserved"), "info");
    // Without --save, config file does not receive serviceTier.
    expect(fs.existsSync(configPath) ? JSON.parse(fs.readFileSync(configPath, "utf8")).serviceTier : undefined).toBeUndefined();
  });

  it("supports --save to persist default serviceTier and default to clear it", async () => {
    const { commands, makeCtx } = await setup();
    const ctx = makeCtx();

    await commands.get("neuralwatt").handler("service-tier flex-35 --save", ctx);
    expect(JSON.parse(fs.readFileSync(configPath, "utf8")).serviceTier).toBe("flex-35");

    await commands.get("neuralwatt").handler("service-tier default --save", ctx);
    expect(JSON.parse(fs.readFileSync(configPath, "utf8")).serviceTier).toBeUndefined();
  });

  it("opens interactive picker when /neuralwatt service-tier is called with no value", async () => {
    const { mod, commands, select, makeCtx } = await setup();
    select.mockResolvedValueOnce("flex-10 — Named Flex preview (10% off, up to 60s wait)");
    await commands.get("neuralwatt").handler("service-tier", makeCtx());
    expect(select).toHaveBeenCalledOnce();
    expect(mod.resolveEffectiveServiceTier()).toBe("flex-10");
  });

  it("reports clear errors on invalid tier and warns on non-flex / -flex / -speed models", async () => {
    const { mod, commands, notify, makeCtx } = await setup();

    await commands.get("neuralwatt").handler("service-tier bogus", makeCtx());
    expect(notify).toHaveBeenLastCalledWith(expect.stringContaining('Unknown service tier "bogus"'), "error");
    expect(mod.resolveEffectiveServiceTier()).toBeUndefined();

    await commands.get("neuralwatt").handler("service-tier flex-50", makeCtx({ model: { ...standardModel, id: "gemma-4-31b", flex: false } }));
    expect(notify).toHaveBeenLastCalledWith(expect.stringContaining("does not advertise Flex support"), "info");

    await commands.get("neuralwatt").handler("service-tier standard", makeCtx({ model: { ...standardModel, id: "glm-5.3-flex" } }));
    expect(notify).toHaveBeenLastCalledWith(expect.stringContaining("always runs on Flex"), "info");
  });

  it("follows precedence: session > flag > env > config > default, and replays across session_tree", async () => {
    fs.mkdirSync(path.dirname(configPath), { recursive: true });
    fs.writeFileSync(configPath, JSON.stringify({ energy: "widget", quota: "off", serviceTier: "flex-10" }));
    vi.stubEnv("NEURALWATT_SERVICE_TIER", "flex-35");

    const { mod, handlers, commands, makeCtx } = await setup({ "neuralwatt-service-tier": "flex-50" });

    // Before session_start: env beats config
    expect(mod.resolveServiceTierSource()).toEqual({ tier: "flex-35", source: "env" });

    // session_start loads CLI flag (beats env)
    await handlers.get("session_start")!({}, makeCtx());
    expect(mod.resolveServiceTierSource()).toEqual({ tier: "flex-50", source: "flag" });

    // Session override "default" beats flag/env/config
    await commands.get("neuralwatt").handler("service-tier default", makeCtx());
    expect(mod.resolveServiceTierSource()).toEqual({ tier: "default", source: "session" });
    expect(mod.resolveEffectiveServiceTier()).toBeUndefined();

    // Tree navigation replays branch's service-tier + named flex_tier telemetry
    await handlers.get("session_tree")!(
      {},
      makeCtx({
        sessionManager: {
          getBranch: () => [
            { type: "custom", customType: "neuralwatt-service-tier", data: { service_tier: "flex-50" } },
            {
              type: "custom",
              customType: "neuralwatt-energy",
              data: { energy_joules: 10, cost_usd: 0.005, service_tier: "flex", flex_tier: "flex-50", queue_seconds: 12 },
            },
          ],
        },
      }),
    );
    expect(mod.resolveServiceTierSource()).toEqual({ tier: "flex-50", source: "session" });
  });

  it("records flex_tier, named discount, and emits flexTier on turn_end", async () => {
    const { mod, handlers, appended, emitted, makeCtx, renderWidget } = await setup();
    const ctx = makeCtx();
    await handlers.get("session_start")!({}, ctx);

    await mod.readEnergyFromTee(
      makeStream([
        str('data: {"id":"q","created":100,"choices":[{"index":0,"delta":{}}]}\n\n'),
        str('data: {"id":"q","created":125,"choices":[{"index":0,"delta":{"content":"ok"}}],"service_tier":"flex"}\n\n'),
        str(': energy {"energy_joules":36}\n'),
        str(': cost {"request_cost_usd":0.005}\n'),
      ]),
      undefined,
      { serviceTier: "flex", flexTier: "flex-50" },
    );

    await handlers.get("turn_end")!({ turnIndex: 2, message: { role: "assistant", stopReason: "stop" } }, ctx);

    expect(appended).toHaveLength(1);
    expect(appended[0].data).toMatchObject({
      service_tier: "flex",
      flex_tier: "flex-50",
      flex_discount_pct_est: 50,
      queue_seconds: 25,
    });
    expect(appended[0].data.consumed_cost_usd_est).toBeCloseTo(0.01, 10);
    expect(emitted).toEqual([
      {
        event: "neuralwatt:turn-energy",
        payload: expect.objectContaining({
          costUsd: 0.005,
          energyJoules: 36,
          turnIndex: 2,
          serviceTier: "flex",
          flexTier: "flex-50",
          flexDiscountPctEst: 50,
        }),
      },
    ]);
    expect(renderWidget()).toContain("flex-50 −50% · queued ~25s");
  });
});

describe("catalog metadata parity (capabilities.flex + architecture.input_modalities)", () => {
  it("extracts flex capability and prefers architecture.input_modalities in both runtime and sync transforms", () => {
    const raw = {
      id: "glm-5.3",
      architecture: { input_modalities: ["text", "image"], output_modalities: ["text"] },
      metadata: {
        display_name: "GLM 5.3",
        pricing: { input_per_million: 1.45, output_per_million: 4.5, cached_input_per_million: 0.145 },
        capabilities: { flex: true, vision: false, reasoning: true, developer_role: false, reasoning_effort: true },
        limits: { max_context_length: 1048560, max_output_tokens: null, max_images: 20, max_images_total: 200 },
      },
    };
    const runtime = transformApiModel(raw)!;
    const synced = transformModel(raw);
    expect(runtime).toEqual(synced);
    expect(cleanModelForJson(runtime)).toEqual(runtime);
    expect(runtime.flex).toBe(true);
    expect(runtime.input).toEqual(["text", "image"]);
    expect(runtime.vision).toEqual({ maxImagesPerTurn: 20, maxImagesPerRequest: 200 });
  });
});
