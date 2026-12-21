import { z } from 'zod';

/** `disabled` is the default and keeps the existing synchronous memory path unchanged. */
export const DeferredMemoryModeSchema = z.enum(['disabled', 'deferred']);

export const DeferredMemoryConfigSchema = z
  .object({
    mode: DeferredMemoryModeSchema.default('disabled'),
    /** Absolute path of the Python interpreter that runs the deferred journal. Required for `deferred`. */
    pythonPath: z.string().min(1).optional(),
  })
  .strict();

export type DeferredMemoryMode = z.infer<typeof DeferredMemoryModeSchema>;
export type DeferredMemoryConfig = z.infer<typeof DeferredMemoryConfigSchema>;
export type DeferredMemoryConfigInput = z.input<typeof DeferredMemoryConfigSchema>;
