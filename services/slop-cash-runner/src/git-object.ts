import { createHash } from "node:crypto";

export type GitObjectKind = "commit" | "tree" | "blob";
export interface GitObjectIdentity {
  readonly oid: string;
  readonly type: GitObjectKind;
  readonly bytes: number;
  readonly sha256: string;
}
export interface PreparedGitObject {
  readonly identity: GitObjectIdentity;
  readonly body: { readonly bytes: Buffer } | { readonly sourcePath: string };
}
export const sha256 = (bytes: Uint8Array | string) => createHash("sha256").update(bytes).digest("hex");
export const objectHeader = (kind: GitObjectKind, size: number) => Buffer.from(kind + " " + size + "\0");
export const gitId = (kind: GitObjectKind, bytes: Uint8Array) =>
  createHash("sha1").update(objectHeader(kind, bytes.byteLength)).update(bytes).digest("hex");
