import { z } from "zod";
import { AelvoError } from "../../shared/errors/index.js";
import type { Capability, ExecutionStrategy, ToolCategory } from "../../shared/contracts/index.js";
import type { AnyTool, ToolAvailabilityStatus, ToolDescriptor } from "./types.js";

const VALID_TOOL_NAME = /^[a-zA-Z0-9_.:-]{1,64}$/;

export interface ToolFilterOptions {
  category?: ToolCategory;
  tags?: readonly string[];
  capability?: Capability;
  strategy?: ExecutionStrategy;
  availableOnly?: boolean;
}

export interface ToolRegistryEntryStatus {
  name: string;
  category: ToolCategory;
  capability: Capability;
  available: boolean;
  reason?: string;
}

/**
 * Single authoritative registry for AELVO runtime tools.
 *
 * Enforces unique valid specifications, capability/platform/runtime availability
 * checks, lifecycle disable/enable, and safe descriptor generation so unavailable
 * capabilities are never advertised to models.
 */
export class ToolRegistry {
  private readonly tools = new Map<string, AnyTool>();
  private readonly disabledReasons = new Map<string, string>();

  register(tool: AnyTool): void {
    if (!VALID_TOOL_NAME.test(tool.name)) {
      throw new AelvoError("CONFIG_INVALID", `Invalid tool name: "${tool.name}"`);
    }
    if (tool.description.trim().length === 0) {
      throw new AelvoError("CONFIG_INVALID", `Tool "${tool.name}" must provide a non-empty description`);
    }
    if (tool.inputSchema === undefined || typeof tool.inputSchema.safeParse !== "function") {
      throw new AelvoError("CONFIG_INVALID", `Tool "${tool.name}" must define a valid Zod inputSchema`);
    }
    if (tool.timeoutMs !== undefined && (!Number.isFinite(tool.timeoutMs) || tool.timeoutMs <= 0)) {
      throw new AelvoError("CONFIG_INVALID", `Tool "${tool.name}" timeoutMs must be positive`);
    }
    if (tool.cacheTtlMs !== undefined && (!Number.isFinite(tool.cacheTtlMs) || tool.cacheTtlMs < 0)) {
      throw new AelvoError("CONFIG_INVALID", `Tool "${tool.name}" cacheTtlMs cannot be negative`);
    }
    if (tool.maxConcurrent !== undefined && (!Number.isInteger(tool.maxConcurrent) || tool.maxConcurrent < 1)) {
      throw new AelvoError("CONFIG_INVALID", `Tool "${tool.name}" maxConcurrent must be a positive integer`);
    }
    if (this.tools.has(tool.name)) {
      throw new AelvoError("CONFIG_INVALID", `Tool already registered: ${tool.name}`);
    }
    this.tools.set(tool.name, tool);
  }

  unregister(name: string): boolean {
    this.disabledReasons.delete(name);
    return this.tools.delete(name);
  }

  disable(name: string, reason = "Disabled at runtime"): void {
    this.get(name);
    this.disabledReasons.set(name, reason);
  }

  enable(name: string): void {
    this.get(name);
    this.disabledReasons.delete(name);
  }

  get(name: string): AnyTool {
    const tool = this.tools.get(name);
    if (tool === undefined) {
      throw new AelvoError("TOOL_NOT_FOUND", `Unknown tool: ${name}`);
    }
    return tool;
  }

  has(name: string): boolean {
    return this.tools.has(name);
  }

  count(): number {
    return this.tools.size;
  }

  availability(name: string): ToolAvailabilityStatus {
    const tool = this.get(name);
    const disabled = this.disabledReasons.get(name);
    if (disabled !== undefined) {
      return { available: false, reason: disabled };
    }
    if (tool.platforms !== undefined && !tool.platforms.includes(process.platform)) {
      return { available: false, reason: `Unsupported platform "${process.platform}" for tool "${name}"` };
    }
    if (tool.isAvailable !== undefined) {
      try {
        const result = tool.isAvailable();
        if (!result.available) {
          return {
            available: false,
            reason: result.reason ?? `Tool "${name}" is currently unavailable`,
          };
        }
      } catch (error) {
        return {
          available: false,
          reason: error instanceof Error ? error.message : String(error),
        };
      }
    }
    return { available: true };
  }

  names(): string[] {
    return [...this.tools.keys()].sort();
  }

  list(options: ToolFilterOptions = {}): AnyTool[] {
    return [...this.tools.values()]
      .filter((tool) => {
        if (options.category !== undefined && tool.category !== options.category) return false;
        if (options.capability !== undefined && tool.capability !== options.capability) return false;
        if (options.strategy !== undefined && !tool.supportedStrategies.includes(options.strategy)) return false;
        if (options.tags !== undefined && options.tags.length > 0) {
          if (!options.tags.every((tag) => tool.tags.includes(tag))) return false;
        }
        if (options.availableOnly === true && !this.availability(tool.name).available) return false;
        return true;
      })
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  availabilityReport(): ToolRegistryEntryStatus[] {
    return this.list().map((tool) => {
      const avail = this.availability(tool.name);
      return {
        name: tool.name,
        category: tool.category,
        capability: tool.capability,
        available: avail.available,
        ...(avail.reason === undefined ? {} : { reason: avail.reason }),
      };
    });
  }

  /**
   * Model-facing descriptors derived from the same Zod schema used to parse.
   * Defaults to excluding unavailable tools so models are not advertised disabled
   * or uncompiled native capabilities.
   */
  descriptors(options: { availableOnly?: boolean; filter?: ToolFilterOptions } = {}): ToolDescriptor[] {
    const availableOnly = options.availableOnly ?? true;
    return this.list({ ...(options.filter ?? {}), availableOnly }).map((tool) => ({
      name: tool.name,
      description: tool.description,
      parameters:
        tool.jsonInputSchema ??
        (z.toJSONSchema(tool.inputSchema, { io: "input" }) as Record<string, unknown>),
    }));
  }
}
