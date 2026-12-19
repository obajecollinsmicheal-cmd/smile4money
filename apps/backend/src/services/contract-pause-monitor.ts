import {
  Account,
  BASE_FEE,
  Contract,
  Keypair,
  TransactionBuilder,
  rpc,
  scValToNative,
} from "@stellar/stellar-sdk";
import logger from "../logger.js";

export interface ContractPauseReader {
  isPaused(): Promise<boolean>;
}

export interface EscrowPauseReaderConfig {
  rpcUrl: string;
  networkPassphrase: string;
  contractId: string;
}

interface PauseMonitorLogger {
  error(context: object, message: string): void;
  info(context: object, message: string): void;
}

export function createEscrowPauseReader(
  config: EscrowPauseReaderConfig,
): ContractPauseReader {
  const url = new URL(config.rpcUrl);
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (url.protocol !== "https:" && !local) {
    throw new Error("Insecure RPC is only allowed on loopback");
  }
  const server = new rpc.Server(config.rpcUrl, {
    allowHttp: local,
    timeout: 10_000,
  });
  const contract = new Contract(config.contractId);

  return {
    async isPaused(): Promise<boolean> {
      const source = new Account(Keypair.random().publicKey(), "0");
      const transaction = new TransactionBuilder(source, {
        fee: BASE_FEE,
        networkPassphrase: config.networkPassphrase,
      })
        .addOperation(contract.call("is_paused"))
        .setTimeout(30)
        .build();
      const simulation = await server.simulateTransaction(transaction);
      if (!rpc.Api.isSimulationSuccess(simulation) || !simulation.result) {
        throw new Error("Unable to read escrow pause state");
      }
      const paused = scValToNative(simulation.result.retval);
      if (typeof paused !== "boolean") {
        throw new Error("Escrow pause state returned an invalid value");
      }
      return paused;
    },
  };
}

export class ContractPauseMonitor {
  private lastPaused: boolean | undefined;
  private inFlight: Promise<void> | undefined;

  constructor(
    private readonly reader: ContractPauseReader,
    private readonly alertLogger: PauseMonitorLogger = logger,
  ) {}

  async check(): Promise<void> {
    const paused = await this.reader.isPaused();
    if (paused && this.lastPaused !== true) {
      this.alertLogger.error(
        { contract: "escrow", state: "paused" },
        "contract_paused",
      );
    } else if (!paused && this.lastPaused === true) {
      this.alertLogger.info(
        { contract: "escrow", state: "unpaused" },
        "contract_unpaused",
      );
    }
    this.lastPaused = paused;
  }

  start(intervalMs: number): () => Promise<void> {
    const poll = () => {
      if (this.inFlight) return;
      this.inFlight = this.check()
        .catch((error) =>
          this.alertLogger.error({ error }, "contract_pause_monitor_failed"),
        )
        .finally(() => {
          this.inFlight = undefined;
        });
    };

    poll();
    const timer = setInterval(poll, intervalMs);
    timer.unref();
    return async () => {
      clearInterval(timer);
      await this.inFlight;
    };
  }
}
