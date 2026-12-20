declare module "whalelife" {
  export type Permission = "off" | "ask" | "full";
  export interface Origin {
    plugin?: string;
    channel?: string;
    platform?: string;
    action?: string;
  }
  export interface ToolSession {
    id?: string;
    permission: Permission;
    signal?: AbortSignal;
    personaId?: string;
    origin?: Origin;
    channel?: string;
    account?: string;
    peer?: string;
    sender?: string;
    readonly transientContext?: boolean;
    [field: string]: unknown;
  }
  export interface PluginLogger {
    log(level: "debug" | "info" | "warn" | "error", message: string, extra?: unknown): void;
    debug(message: string, extra?: unknown): void;
    info(message: string, extra?: unknown): void;
    warn(message: string, extra?: unknown): void;
    error(message: string, extra?: unknown): void;
  }
  export interface PluginConfig {
    <T = Record<string, unknown>>(file?: string): T;
    read<T = Record<string, unknown>>(file?: string): Promise<T>;
    save<T>(file: string, value: T): Promise<void>;
  }
  export interface OptionalService<T> {
    readonly service: T;
    readonly signal: AbortSignal;
    effect<D extends (() => void | Promise<void>) | { dispose(): void | Promise<void> }>(
      setup: () => D,
    ): D;
  }
  export interface PluginHandlerContext {
    signal: AbortSignal;
  }
  export interface ToolDefinition<Arguments = Record<string, unknown>, Result = unknown> {
    name: string;
    description: string;
    schema: Record<string, unknown>;
    danger?: "safe" | "ask" | "full";
    origin?: { platform?: string; action?: string };
    run(args: Arguments, session: ToolSession): Result | Promise<Result>;
  }
  export interface PluginWeb {
    page(
      path: string,
      handler: (
        req: import("node:http").IncomingMessage,
        res: import("node:http").ServerResponse,
        context: PluginHandlerContext,
      ) => unknown | Promise<unknown>,
      entry?: { title: string; settings?: boolean; navigation?: boolean },
    ): () => void;
    api(
      path: string,
      handler: (
        req: import("node:http").IncomingMessage,
        res: import("node:http").ServerResponse,
        context: PluginHandlerContext,
      ) => unknown | Promise<unknown>,
    ): () => void;
  }
  export interface Context {
    readonly apiVersion: string;
    readonly signal: AbortSignal;
    readonly config: PluginConfig;
    readonly logger: PluginLogger;
    readonly web: PluginWeb;
    readonly effect: (setup: () => (() => void | Promise<void>) | { dispose(): void | Promise<void> }) => void;
    readonly tools: {
      register<Arguments = Record<string, unknown>, Result = unknown>(
        tool: ToolDefinition<Arguments, Result>,
      ): () => void;
    };
    readonly optional?: <T>(
      service: string,
      callback: (binding: OptionalService<T> | undefined) => void | Promise<void>,
    ) => () => void;
    readonly memory?: {
      recordExperience(
        sessionId: string,
        input: {
          event_id: string;
          outcome: "pending" | "succeeded" | "failed" | "denied";
          text: string;
          origin?: { platform?: string; action?: string };
          occurred_at?: string;
        },
      ): Promise<unknown>;
    };
    readonly sessions?: {
      current(): Promise<string>;
    };
  }
}
