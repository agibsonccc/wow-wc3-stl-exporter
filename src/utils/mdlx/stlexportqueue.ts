export type StlExportQueueState = 'queued' | 'processing' | 'completed' | 'failed';

export interface StlExportQueueJob<T> {
  cancelRequested: boolean;
  createdAt: number;
  error: string;
  id: number;
  label: string;
  outputName: string;
  outputUrl: string;
  payload: T | null;
  settingsLabel: string;
  state: StlExportQueueState;
  status: string;
  warning: boolean;
}

type StlExportQueueRunner<T> = (job: StlExportQueueJob<T>) => Promise<void>;
type StlExportQueueListener<T> = (jobs: readonly StlExportQueueJob<T>[]) => void;
type StlExportQueueFailureListener<T> = (job: StlExportQueueJob<T>, error: Error) => void;

/**
 * A deliberately sequential queue for memory-heavy STL work. Each payload is
 * retained while waiting, processed once, and released immediately after the
 * job completes or fails so several large models do not accumulate cloned
 * geometry and output buffers in the browser.
 */
export default class StlExportQueue<T> {
  private entries: StlExportQueueJob<T>[] = [];
  private failureListener: StlExportQueueFailureListener<T>;
  private idleResolvers: (() => void)[] = [];
  private listener: StlExportQueueListener<T>;
  private nextId = 0;
  private runner: StlExportQueueRunner<T>;
  private running = false;
  private scheduled = false;

  activeJob: StlExportQueueJob<T> | null = null;

  constructor(
    runner: StlExportQueueRunner<T>,
    listener: StlExportQueueListener<T> = () => {},
    failureListener: StlExportQueueFailureListener<T> = () => {},
  ) {
    this.runner = runner;
    this.listener = listener;
    this.failureListener = failureListener;
  }

  get jobs(): readonly StlExportQueueJob<T>[] {
    return this.entries;
  }

  enqueue(payload: T, label: string, settingsLabel: string): StlExportQueueJob<T> {
    const job: StlExportQueueJob<T> = {
      cancelRequested: false,
      createdAt: Date.now(),
      error: '',
      id: ++this.nextId,
      label,
      outputName: '',
      outputUrl: '',
      payload,
      settingsLabel,
      state: 'queued',
      status: 'Waiting',
      warning: false,
    };

    this.entries.push(job);
    this.notify();
    this.schedule();

    return job;
  }

  setStatus(job: StlExportQueueJob<T>, status: string, warning = false): void {
    if (this.entries.includes(job)) {
      job.status = status;
      job.warning = warning;
      this.notify();
    }
  }

  requestCancel(id: number): boolean {
    const job = this.activeJob;

    if (!job || job.id !== id || job.state !== 'processing') {
      return false;
    }

    job.cancelRequested = true;
    job.status = 'Cancelling…';
    this.notify();

    return true;
  }

  remove(id: number): boolean {
    const index = this.entries.findIndex((job) => job.id === id);

    if (index === -1 || this.entries[index].state === 'processing') {
      return false;
    }

    this.entries[index].payload = null;
    this.entries.splice(index, 1);
    this.notify();
    this.resolveIdleIfNeeded();

    return true;
  }

  clearFinished(): void {
    this.entries = this.entries.filter((job) => {
      if (job.state === 'completed' || job.state === 'failed') {
        job.payload = null;
        return false;
      }

      return true;
    });
    this.notify();
  }

  whenIdle(): Promise<void> {
    if (!this.running && !this.scheduled && !this.entries.some((job) => job.state === 'queued')) {
      return Promise.resolve();
    }

    return new Promise((resolve) => this.idleResolvers.push(resolve));
  }

  private schedule(): void {
    if (!this.running && !this.scheduled) {
      this.scheduled = true;
      Promise.resolve().then(() => this.drain());
    }
  }

  private async drain(): Promise<void> {
    if (this.running) {
      return;
    }

    this.scheduled = false;
    this.running = true;

    try {
      let job = this.entries.find((entry) => entry.state === 'queued');

      while (job) {
        this.activeJob = job;
        job.state = 'processing';
        job.status = 'Starting';
        job.warning = false;
        this.notify();

        try {
          await this.runner(job);
          job.state = 'completed';

          if (job.status === 'Starting') {
            job.status = 'Ready';
          }
        } catch (reason) {
          const error = reason instanceof Error ? reason : new Error(`${reason}`);

          job.error = error.message;
          job.state = 'failed';
          job.status = `Failed · ${error.message}`;
          job.warning = false;
          this.failureListener(job, error);
        } finally {
          // The label/status history is cheap and useful. The frozen pose and
          // parser references are the expensive part and are no longer needed.
          job.payload = null;
          this.activeJob = null;
          this.notify();
        }

        job = this.entries.find((entry) => entry.state === 'queued');
      }
    } finally {
      this.running = false;
      this.notify();
      this.resolveIdleIfNeeded();

      if (this.entries.some((job) => job.state === 'queued')) {
        this.schedule();
      }
    }
  }

  private notify(): void {
    this.listener(this.entries);
  }

  private resolveIdleIfNeeded(): void {
    if (!this.running && !this.scheduled && !this.entries.some((job) => job.state === 'queued')) {
      const resolvers = this.idleResolvers.splice(0);

      for (const resolve of resolvers) {
        resolve();
      }
    }
  }
}
