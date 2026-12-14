// Task 12: the Bitbucket Cloud adapter. Until then it throws "not built", and the contract suite
// skips it.
import { notBuilt, type MakeAdapter } from './adapter.ts'

export const bitbucket: MakeAdapter = notBuilt
