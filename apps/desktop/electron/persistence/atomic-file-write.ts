export type { AtomicReadResult } from "@pi-gui/pi-core/persistence/atomic-file-write";
export {
  readJsonWithBackup,
  writeFileAtomicDurable as writeFileAtomicQueued,
} from "@pi-gui/pi-core/persistence/atomic-file-write";
