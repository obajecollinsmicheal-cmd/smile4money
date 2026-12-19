import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ContractPauseMonitor,
  type ContractPauseReader,
} from "../../src/services/contract-pause-monitor.js";

describe("ContractPauseMonitor", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("alerts on pause transitions, suppresses repeats, and reports recovery", async () => {
    let paused = true;
    const reader: ContractPauseReader = {
      isPaused: vi.fn(async () => paused),
    };
    const alertLogger = {
      error: vi.fn(),
      info: vi.fn(),
    };
    const monitor = new ContractPauseMonitor(reader, alertLogger);

    await monitor.check();
    await monitor.check();
    expect(alertLogger.error).toHaveBeenCalledTimes(1);
    expect(alertLogger.error).toHaveBeenCalledWith(
      { contract: "escrow", state: "paused" },
      "contract_paused",
    );

    paused = false;
    await monitor.check();
    expect(alertLogger.info).toHaveBeenCalledWith(
      { contract: "escrow", state: "unpaused" },
      "contract_unpaused",
    );

    paused = true;
    await monitor.check();
    expect(alertLogger.error).toHaveBeenCalledTimes(2);
  });

  it("surfaces read failures without changing the last known state", async () => {
    const readState = vi
      .fn<ContractPauseReader["isPaused"]>()
      .mockResolvedValueOnce(false)
      .mockRejectedValueOnce(new Error("RPC unavailable"))
      .mockResolvedValueOnce(true);
    const reader = { isPaused: readState };
    const alertLogger = {
      error: vi.fn(),
      info: vi.fn(),
    };
    const monitor = new ContractPauseMonitor(reader, alertLogger);

    await monitor.check();
    await expect(monitor.check()).rejects.toThrow("RPC unavailable");
    await monitor.check();

    expect(alertLogger.error).toHaveBeenCalledTimes(1);
    expect(alertLogger.error).toHaveBeenCalledWith(
      { contract: "escrow", state: "paused" },
      "contract_paused",
    );
  });

  it("polls for state changes and stops cleanly", async () => {
    vi.useFakeTimers();
    let paused = false;
    const reader = { isPaused: vi.fn(async () => paused) };
    const alertLogger = {
      error: vi.fn(),
      info: vi.fn(),
    };
    const monitor = new ContractPauseMonitor(reader, alertLogger);
    const stop = monitor.start(1_000);

    await vi.advanceTimersByTimeAsync(0);
    paused = true;
    await vi.advanceTimersByTimeAsync(1_000);
    expect(alertLogger.error).toHaveBeenCalledOnce();

    await stop();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(reader.isPaused).toHaveBeenCalledTimes(2);
  });
});
