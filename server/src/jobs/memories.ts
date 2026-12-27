// The memory capture job (spec 6.5): re-exports the shared memory store ingestion pass with a
// required lease store for CLI/cron runners.

import type { Doris } from '../db/doris.ts';
import type { LeaseStore } from '../db/leases.ts';
import {
  type CaptureFailed, type CaptureOptions, type CaptureReport, captureStores, MEMORY_JOB, type MemoryStore,
} from '../semantics/ingest/memory-store.ts';
import type { Load } from '../semantics/ingest/writer.ts';

export interface CaptureDeps { doris: Doris; db: string; load: Load; leases: LeaseStore; now?: () => Date }
export { type CaptureFailed, type CaptureOptions, type CaptureReport, captureStores, MEMORY_JOB, type MemoryStore };
