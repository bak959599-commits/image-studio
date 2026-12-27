declare module "bun:test" {
  interface Matchers {
    not: Omit<Matchers, "not">;
    toBe(expected: unknown): void;
    toEqual(expected: unknown): void;
    toBeNull(): void;
    toThrow(expected?: string | RegExp): void;
    toBeGreaterThanOrEqual(expected: number): void;
    toBeLessThanOrEqual(expected: number): void;
    toBeGreaterThan(expected: number): void;
    toBeLessThan(expected: number): void;
    toContain(expected: unknown): void;
    toMatchObject(expected: object): void;
    toHaveProperty(name: string): void;
    toBeInstanceOf(expected: unknown): void;
    toBeTruthy(): void;
  }

  export function describe(name: string, callback: () => void): void;
  export function expect(actual: unknown): Matchers;
  export function test(name: string, callback: () => void | Promise<void>, timeoutMs?: number): void;
  export function beforeEach(callback: () => void): void;
  export function afterEach(callback: () => void): void;
  export const jest: { useFakeTimers(): void; useRealTimers(): void; clearAllTimers(): void; advanceTimersByTime(ms: number): void };
}
