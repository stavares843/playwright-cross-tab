// The Node APIs the tests use, so they type-check without @types/node.

interface NodeProcess {
  env: Record<string, string | undefined>;
  execPath: string;
  on(event: string, listener: (...args: any[]) => void): NodeProcess;
  off(event: string, listener: (...args: any[]) => void): NodeProcess;
}
declare var process: NodeProcess;
declare var require: (id: string) => any;
declare var __dirname: string;

declare module 'node:path' {
  export function join(...parts: string[]): string;
}

declare module 'node:child_process' {
  export function execFileSync(file: string, args: string[], options: { cwd?: string; encoding: 'utf8' }): string;
}

declare module 'node:events' {
  export class EventEmitter {
    on(event: string, listener: (...args: any[]) => void): this;
    off(event: string, listener: (...args: any[]) => void): this;
    emit(event: string, ...args: unknown[]): boolean;
    listenerCount(event: string): number;
  }
}

// What the specs leave on the page's window to read back.
interface Window {
  seen?: string[];
  clicks?: number;
}
