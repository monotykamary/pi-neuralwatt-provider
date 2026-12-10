import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  readEnergyFromTee,
  renderBillingMismatchProbe,
  resetSessionState,
  turnListCostUsd,
} from "../index";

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

describe("turnListCostUsd (cached prompt tokens counted once)", () => {
  it("charges uncached prompt tokens at input rate and cached subset at cacheRead rate", () => {
    // Real-world turn from EXPLANATION.md (deepseek-v4.1-flash):
    // 314,780 prompt (313,344 cached) / 1,525 completion
    // rates: input $0.15/M, output $0.60/M, cacheRead $0.015/M
    // uncached = 1,436 -> 1,436 * 0.15 = 215.4
    // completion = 1,525 -> 1,525 * 0.60 = 915.0
    // cached = 313,344 -> 313,344 * 0.015 = 4700.16
    // total = 5830.56 / 1e6 = $0.00583056 (old buggy formula gave $0.05283216)
    const usd = turnListCostUsd(
      { prompt: 314_780, completion: 1_525, cachedInput: 313_344 },
      { input: 0.15, output: 0.6, cacheRead: 0.015 },
    );
    expect(usd).toBeCloseTo(0.00583056, 10);
  });

  it("clamps uncached prompt tokens to 0 when cachedInput exceeds prompt", () => {
    const usd = turnListCostUsd(
      { prompt: 100, completion: 50, cachedInput: 150 },
      { input: 1.0, output: 2.0, cacheRead: 0.1 },
    );
    // 0 * 1.0 + 50 * 2.0 + 150 * 0.1 = 115 / 1e6 = 0.000115
    expect(usd).toBeCloseTo(0.000115, 10);
  });

  it("handles zero cached tokens and completion-only turns", () => {
    expect(
      turnListCostUsd(
        { prompt: 1_000, completion: 500, cachedInput: 0 },
        { input: 2.0, output: 10.0, cacheRead: 0.2 },
      ),
    ).toBeCloseTo(0.007, 10);
    expect(
      turnListCostUsd(
        { prompt: 0, completion: 500, cachedInput: 0 },
        { input: 2.0, output: 10.0, cacheRead: 0.2 },
      ),
    ).toBeCloseTo(0.005, 10);
  });

  it("returns undefined for missing inputs or zero-token usage", () => {
    expect(turnListCostUsd(null, { input: 1, output: 2, cacheRead: 0.1 })).toBeUndefined();
    expect(turnListCostUsd({ prompt: 10, completion: 5 }, undefined)).toBeUndefined();
    expect(turnListCostUsd({ prompt: 0, completion: 0, cachedInput: 0 }, { input: 1, output: 2, cacheRead: 0.1 })).toBeUndefined();
  });
});

describe("renderBillingMismatchProbe", () => {
  it("subtracts cached tokens before applying the uncached input rate", () => {
    const script = renderBillingMismatchProbe({
      generatedAt: "2026-12-10T00:00:00.000Z",
      modelId: "deepseek-v4.1-flash",
      usageTokens: { prompt: 314_780, completion: 1_525, cachedInput: 313_344 },
      billedUsd: 0.00326,
      listUsd: 0.00583056,
    });
    expect(script).toContain("Math.max(0, (u.prompt_tokens ?? 0) - cached) * cost.input");
    expect(script).not.toContain("(u.prompt_tokens ?? 0) * cost.input");
  });
});

describe("turn_end list_cost_usd persistence", () => {
  beforeEach(() => {
    resetSessionState();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("records list_cost_usd with cached tokens counted once", async () => {
    const { default: init } = await import("../index");
    const handlers = new Map<string, Function>();
    const appended: Array<{ type: string; data: any }> = [];
    init({
      on: (event: string, fn: Function) => handlers.set(event, fn),
      registerProvider: vi.fn(),
      registerCommand: vi.fn(),
      appendEntry: (type: string, data: any) => appended.push({ type, data }),
      events: { emit: vi.fn() },
    } as any);

    await readEnergyFromTee(
      makeStream([
        str(
          'data: {"id":"c1","object":"chat.completion.chunk","created":100,"model":"deepseek-v4.1-flash","choices":[],"usage":{"prompt_tokens":314780,"completion_tokens":1525,"total_tokens":316305,"prompt_tokens_details":{"cached_tokens":313344}},"service_tier":"standard"}\n\n',
        ),
        str(': energy {"energy_joules":120.5}\n'),
        str(': cost {"request_cost_usd":0.00326}\n'),
        str("data: [DONE]\n\n"),
      ]),
    );

    await handlers.get("turn_end")!(
      { turnIndex: 1, message: { role: "assistant", stopReason: "stop" } },
      {
        hasUI: false,
        model: {
          id: "deepseek-v4.1-flash",
          provider: "neuralwatt",
          cost: { input: 0.15, output: 0.6, cacheRead: 0.015, cacheWrite: 0 },
        },
        ui: { setStatus: vi.fn(), setWidget: vi.fn(), notify: vi.fn(), theme: { fg: (_c: string, s: string) => s } },
      },
    );

    expect(appended).toHaveLength(1);
    expect(appended[0].type).toBe("neuralwatt-energy");
    expect(appended[0].data.list_cost_usd).toBeCloseTo(0.00583056, 9);
    expect(appended[0].data.cost_usd).toBe(0.00326);
  });
});
