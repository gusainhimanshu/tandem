// All three adapters, by host kind. One that is not built yet throws "not built" when made.
import type { HostKind } from '../core/model.ts'
import type { MakeAdapter } from './adapter.ts'
import { bitbucket } from './bitbucket.ts'
import { github } from './github.ts'
import { gitlab } from './gitlab.ts'

export const adapters: Record<HostKind, MakeAdapter> = { github, gitlab, bitbucket }
