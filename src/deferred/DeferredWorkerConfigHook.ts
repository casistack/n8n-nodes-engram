import { AsyncLocalStorage } from 'node:async_hooks';

/**
 * Inside a deferred worker scope, the native capture configuration is replaced by the admitted queued request (bound to
 * the same node context and actor). Outside a scope this is the identity function: the default capture path is
 * unchanged. Kept dependency-free so the native config reader can import it without cycles.
 */
export type DeferredWorkerConfigWrapper = (ctx: unknown, config: unknown) => unknown;

const wrappers = new AsyncLocalStorage<DeferredWorkerConfigWrapper>();

export function runWithDeferredWorkerConfig<T>(
  wrapper: DeferredWorkerConfigWrapper,
  fn: () => T,
): T {
  if (typeof wrapper !== 'function') throw new Error('deferred worker scope invalid');
  return wrappers.run(wrapper, fn);
}

export function wrapDeferredWorkerConfig<T>(ctx: unknown, config: T): T {
  const wrapper = wrappers.getStore();
  return wrapper === undefined ? config : (wrapper(ctx, config) as T);
}
