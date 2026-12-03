import type {
  CredentialContext,
  CredentialResolver,
  ResolvedCredential,
} from "@aelvo/sdk/contracts";
import type { AelvoConfig } from "../../config/index.js";
import { isAelvoError } from "../../shared/errors/index.js";
import type { CredentialService } from "../../security/credentials/service.js";
import {
  GOOGLE_API_KEY_CREDENTIAL,
  resolveGoogleApiKey,
  type ProviderCredentialSource,
} from "../../security/credentials/provider.js";

export interface ProviderCredentialStatus {
  readonly providerId: string;
  readonly source: ProviderCredentialSource | "unauthenticated_local";
  readonly configured: boolean;
  readonly detail?: string;
}

const PROVIDER_CREDENTIAL_KEYS: Readonly<Record<string, string>> = {
  google: GOOGLE_API_KEY_CREDENTIAL,
  openai: "openai.api-key",
  anthropic: "anthropic.api-key",
  cohere: "cohere.api-key",
  azure: "azure.api-key",
  vertex: "vertex.oauth-token",
};

const PROVIDER_ENV_VARS: Readonly<Record<string, readonly string[]>> = {
  google: ["GEMINI_API_KEY", "GOOGLE_API_KEY"],
  openai: ["OPENAI_API_KEY"],
  anthropic: ["ANTHROPIC_API_KEY"],
  cohere: ["COHERE_API_KEY"],
  azure: ["AZURE_OPENAI_API_KEY"],
  vertex: ["GOOGLE_VERTEX_ACCESS_TOKEN"],
};

const LOCAL_PROVIDERS = new Set(["ollama", "llamacpp", "lmstudio", "vllm", "sglang"]);

/**
 * Bridges AELVO's OS-backed `CredentialService` and explicit environment
 * configuration to `@aelvo/sdk`'s `CredentialResolver` contract without
 * leaking secrets into logs, errors, catalogs, or frontend events.
 */
export class ApplicationCredentialBridge implements CredentialResolver {
  constructor(
    private readonly credentials: CredentialService,
    private readonly config: AelvoConfig,
    private readonly env: NodeJS.ProcessEnv = process.env,
  ) {}

  async resolve(context: CredentialContext): Promise<ResolvedCredential | undefined> {
    const providerId = context.providerId;
    if (providerId === "google") {
      const resolved = await resolveGoogleApiKey(this.credentials, this.config.apiKey);
      if (resolved.apiKey !== undefined) {
        return { kind: "api_key", apiKey: resolved.apiKey };
      }
      return undefined;
    }

    if (providerId === "bedrock") {
      const accessKeyId = await this.readSecret("bedrock.access-key-id", ["AWS_ACCESS_KEY_ID"]);
      const secretAccessKey = await this.readSecret("bedrock.secret-access-key", ["AWS_SECRET_ACCESS_KEY"]);
      const sessionToken = await this.readSecret("bedrock.session-token", ["AWS_SESSION_TOKEN"]);
      if (accessKeyId !== undefined && secretAccessKey !== undefined) {
        return {
          kind: "aws_sigv4",
          accessKeyId,
          secretAccessKey,
          ...(sessionToken === undefined ? {} : { sessionToken }),
        };
      }
      return undefined;
    }

    const storeKey = PROVIDER_CREDENTIAL_KEYS[providerId] ?? `${providerId}.api-key`;
    const envVars = PROVIDER_ENV_VARS[providerId] ?? [];
    const secret = await this.readSecret(storeKey, envVars);

    if (secret !== undefined) {
      if (providerId === "vertex") {
        return { kind: "oauth_token", accessToken: secret };
      }
      return { kind: "api_key", apiKey: secret };
    }

    if (LOCAL_PROVIDERS.has(providerId)) {
      return { kind: "none" };
    }

    return undefined;
  }

  async inspectStatus(providerId: string): Promise<ProviderCredentialStatus> {
    if (providerId === "google") {
      const resolved = await resolveGoogleApiKey(this.credentials, this.config.apiKey);
      return {
        providerId,
        source: resolved.source,
        configured: resolved.apiKey !== undefined,
        ...(resolved.detail === undefined ? {} : { detail: resolved.detail }),
      };
    }

    if (providerId === "bedrock") {
      const mat = await this.resolve({ providerId: "bedrock", operation: "generate" });
      return {
        providerId,
        source: mat !== undefined ? "store" : "none",
        configured: mat !== undefined,
      };
    }

    const envVars = PROVIDER_ENV_VARS[providerId] ?? [];
    for (const envName of envVars) {
      const v = this.env[envName];
      if (typeof v === "string" && v.trim().length > 0) {
        return { providerId, source: "environment", configured: true };
      }
    }

    const storeKey = PROVIDER_CREDENTIAL_KEYS[providerId] ?? `${providerId}.api-key`;
    try {
      await this.credentials.resolve(storeKey);
      return { providerId, source: "store", configured: true };
    } catch (error) {
      if (LOCAL_PROVIDERS.has(providerId)) {
        return { providerId, source: "unauthenticated_local", configured: true };
      }
      if (isAelvoError(error) && error.code === "CREDENTIAL_NOT_FOUND") {
        return { providerId, source: "none", configured: false };
      }
      return {
        providerId,
        source: "none",
        configured: false,
        detail: isAelvoError(error) ? `${error.code}: ${error.message}` : "Credential store lookup failed",
      };
    }
  }

  private async readSecret(storeKey: string, envVars: readonly string[]): Promise<string | undefined> {
    for (const envName of envVars) {
      const val = this.env[envName];
      if (typeof val === "string" && val.trim().length > 0) {
        return val.trim();
      }
    }
    try {
      return await this.credentials.resolve(storeKey);
    } catch {
      return undefined;
    }
  }
}
