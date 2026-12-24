const CACHEABLE_READ_TOOLS = new Set(["list_files", "read_file", "search_files", "search_code", "get_file_info"]);

/** Reuse identical read-only calls only for the duration of one chat send. */
export class RequestToolCache {
  private readonly entries = new Map<string, Promise<unknown>>();

  async execute(name: string, args: Record<string, unknown>, run: () => Promise<unknown>): Promise<unknown> {
    if (!CACHEABLE_READ_TOOLS.has(name)) return run();
    // Workspace tool schemas contain only scalar arguments.
    const key = JSON.stringify([name, Object.entries(args).sort(([a], [b]) => a.localeCompare(b))]);
    const existing = this.entries.get(key);
    if (existing) return existing;
    const pending = Promise.resolve().then(run);
    this.entries.set(key, pending);
    try {
      const result = await pending;
      if (result && typeof result === "object" && "error" in result) this.entries.delete(key);
      return result;
    } catch (error) {
      this.entries.delete(key);
      throw error;
    }
  }
}
