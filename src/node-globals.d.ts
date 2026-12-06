// The few Node APIs this package uses, so it builds without @types/node.
// Buffer is named in the public types as Playwright names it; consumers get it from Node's own types.

declare class Buffer extends Uint8Array {}

declare module 'node:util' {
  export function isDeepStrictEqual(a: unknown, b: unknown): boolean;
  export function inspect(value: unknown, options?: { depth?: number; breakLength?: number }): string;
}
