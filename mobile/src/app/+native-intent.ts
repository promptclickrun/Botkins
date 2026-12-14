import { recipeIntent } from "@/features/market/recipeIntent";
import { redirectSystemPath as demoIntent } from "@/features/pair/demoIntent";

export function redirectSystemPath(input: { path: string; initial: boolean }) {
  return recipeIntent(input.path) ?? demoIntent(input);
}
