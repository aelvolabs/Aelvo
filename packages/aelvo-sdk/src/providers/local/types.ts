import type { ProviderCapabilities, VerificationEvidence } from "../../contracts/capabilities.js";

export interface LocalServerHealth {
  readonly healthy: boolean;
  readonly status: string;
  readonly version?: string;
  readonly slotsTotal?: number;
  readonly slotsIdle?: number;
}

export interface LocalModelInfo {
  readonly providerId: string;
  readonly endpointOrigin: string;
  readonly modelId: string;
  readonly family?: string;
  readonly installed: boolean;
  readonly loaded: boolean;
  readonly sizeBytes?: number;
  readonly parameterSize?: string;
  readonly quantization?: string;
  readonly contextLength?: number;
  readonly capabilities: ProviderCapabilities;
  readonly serverVersion?: string;
  readonly evidence: VerificationEvidence;
  readonly rawMetadata?: Readonly<Record<string, unknown>>;
}

export interface LocalRunningModel {
  readonly modelId: string;
  readonly sizeBytes?: number;
  readonly sizeVramBytes?: number;
  readonly contextLength?: number;
  readonly expiresAt?: string;
  readonly processor?: string;
}

export interface LocalHardwareProfile {
  readonly totalSystemRamBytes?: number;
  readonly totalVramBytes?: number;
  readonly gpuName?: string;
  readonly cpuSummary?: string;
}

export interface LocalTimingMetadata {
  readonly loadDurationMs?: number;
  readonly promptEvalCount?: number;
  readonly promptEvalDurationMs?: number;
  readonly evalCount?: number;
  readonly evalDurationMs?: number;
  readonly totalDurationMs?: number;
  readonly promptTokensPerSec?: number;
  readonly evalTokensPerSec?: number;
}

export interface LocalLifecycleOperations {
  health(): Promise<LocalServerHealth>;
  listInstalled(): Promise<readonly LocalModelInfo[]>;
  listRunning?(): Promise<readonly LocalRunningModel[]>;
  inspectModel?(modelId: string): Promise<LocalModelInfo>;
  loadModel?(modelId: string, options?: { readonly keepAlive?: string | number }): Promise<void>;
  unloadModel?(modelId: string): Promise<void>;
}

/**
 * Extension point for future Mode C in-process native inference engines
 * (e.g. llama.cpp bindings or ONNX Runtime) without bundling native deps in core.
 */
export interface NativeLocalEngineAdapter {
  readonly engineId: string;
  initializeModel(modelPath: string, options?: Readonly<Record<string, unknown>>): Promise<void>;
  unloadModel(modelId: string): Promise<void>;
  getResourceUsage?(): Promise<{ readonly memoryBytes?: number; readonly vramBytes?: number }>;
}
