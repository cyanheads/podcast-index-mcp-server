/**
 * The part of Bun's SQLite driver this server uses. Declared here because the project
 * installs no Bun types, whose globals would shadow Node's.
 */
declare module 'bun:sqlite' {
  type Binding = string | number | bigint | null | Uint8Array;

  export class Statement {
    all(...params: Binding[]): unknown[];
    finalize(): void;
    get(...params: Binding[]): unknown;
    iterate(...params: Binding[]): IterableIterator<unknown>;
    run(...params: Binding[]): unknown;
  }

  export class Database {
    constructor(
      path: string,
      options: { create?: boolean; readonly?: boolean; readwrite?: boolean; strict?: boolean },
    );
    close(throwOnError?: boolean): void;
    exec(sql: string): void;
    prepare(sql: string): Statement;
  }
}
