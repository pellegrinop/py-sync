export class SaveDebouncer {
    private readonly pending = new Map<string, ReturnType<typeof setTimeout>>();
    private readonly running = new Map<string, Promise<void>>();
    private disposed = false;

    constructor(private readonly delay: number) {}

    schedule(key: string, action: () => Promise<void>): void {
        if (this.disposed) {
            return;
        }
        const previous = this.pending.get(key);
        if (previous) {
            clearTimeout(previous);
        }
        const timer = setTimeout(async () => {
            await this.running.get(key)?.catch(() => {});
            if (this.pending.get(key) !== timer) {
                return;
            }
            this.pending.delete(key);
            const run = action();
            this.running.set(key, run);
            try {
                await run;
            } finally {
                this.running.delete(key);
            }
        }, this.delay);
        this.pending.set(key, timer);
    }

    dispose(): void {
        this.disposed = true;
        for (const timer of this.pending.values()) {
            clearTimeout(timer);
        }
        this.pending.clear();
    }
}
