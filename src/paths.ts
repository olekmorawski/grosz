import { homedir } from 'node:os'
import { join } from 'node:path'

export const root = join(import.meta.dirname, '..')
/** Builds, tools and compiled helpers; safe to delete. */
export const cacheDir = process.env.GROSZ_CACHE?.replace(/^~/, homedir()) ?? join(root, '.cache')
