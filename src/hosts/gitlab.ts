// Task 11: the GitLab adapter, self-hosted included. Until then it throws "not built", and the
// contract suite skips it.
import { notBuilt, type MakeAdapter } from './adapter.ts'

export const gitlab: MakeAdapter = notBuilt
