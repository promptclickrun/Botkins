// From desktop: node_modules/.bin/tsc --ignoreConfig --strict --allowJs --checkJs --noEmit
//   --skipLibCheck --target es2022 --module nodenext --types node test/fixtures/improvement-types.ts desktop/improvement/*.mjs
import type { output } from 'zod';
import type { IMPROVEMENT, command, linkPart, mutationResult, query, readResult } from '../../desktop/improvement/contract.mjs';
import type { ImprovementCalls, ImprovementPart } from '../../src/shared/improvement.js';

type Read = ImprovementCalls[typeof IMPROVEMENT.read];
type Mutate = ImprovementCalls[typeof IMPROVEMENT.mutate];
type Same<A, B> = [A, B] extends [B, A] ? true : false;
type Assert<T extends true> = T;
export type WireParity = [
  Assert<Same<ImprovementPart, output<typeof linkPart>>>,
  Assert<Same<Parameters<Read>, [output<typeof query>]>>,
  Assert<Same<ReturnType<Read>, output<typeof readResult>>>,
  Assert<Same<Parameters<Mutate>, [output<typeof command>]>>,
  Assert<Same<ReturnType<Mutate>, output<typeof mutationResult>>>,
];
