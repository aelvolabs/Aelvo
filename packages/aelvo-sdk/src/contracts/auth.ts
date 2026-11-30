export type CredentialKind =
  | "api_key"
  | "bearer_token"
  | "oauth_token"
  | "custom_headers"
  | "signed_request"
  | "aws_sigv4"
  | "none";

export interface CredentialContext {
  readonly providerId: string;
  readonly endpointOrigin?: string;
  readonly operation: "generate" | "stream" | "embed" | "rerank" | "discover_models" | "health" | "realtime";
  readonly forceRefresh?: boolean;
}

export interface RequestSigningInput {
  readonly method: string;
  readonly url: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body?: string | Uint8Array;
}

export type RequestSigner = (
  input: RequestSigningInput,
) => Promise<Readonly<Record<string, string>>> | Readonly<Record<string, string>>;

export type ResolvedCredential =
  | { readonly kind: "api_key"; readonly apiKey: string; readonly expiresAtMs?: number }
  | { readonly kind: "bearer_token"; readonly token: string; readonly expiresAtMs?: number }
  | { readonly kind: "oauth_token"; readonly accessToken: string; readonly tokenType?: string; readonly expiresAtMs?: number }
  | { readonly kind: "custom_headers"; readonly headers: Readonly<Record<string, string>>; readonly expiresAtMs?: number }
  | { readonly kind: "signed_request"; readonly sign: RequestSigner; readonly expiresAtMs?: number }
  | {
      readonly kind: "aws_sigv4";
      readonly accessKeyId: string;
      readonly secretAccessKey: string;
      readonly sessionToken?: string;
      readonly expiresAtMs?: number;
    }
  | { readonly kind: "none" };

export type CredentialRotationListener = (providerId: string) => void | Promise<void>;

export interface CredentialResolver {
  resolve(context: CredentialContext): Promise<ResolvedCredential | undefined>;
  invalidate?(providerId: string, reason?: string): Promise<void> | void;
  onRotate?(listener: CredentialRotationListener): () => void;
}
