export {
  activateDeferredMemory,
  DeferredAdmissionGate,
  DEFERRED_PREFLIGHT_CACHE_MS,
  type DeferredMemoryActivation,
  type DeferredMemoryActivationInput,
} from './DeferredAdmission';
export {
  runDeferredPreflight,
  verifyDeferredPython,
  type DeferredPreflightResult,
  type DeferredPreflightCheck,
} from './DeferredPreflight';
export { DeferredMemoryUnavailableError, type VerifiedDeferredPython } from './DeferredPython';
export {
  checkDeferredDowngrade,
  exportDeferredStore,
  LifecycleLockBusyError,
  quarantineDeferredStore,
  recoverDeferredStore,
  restoreDeferredStore,
  verifyDeferredExport,
  type ExportManifest,
  type RecoveryOutcome,
} from './DeferredLifecycle';
