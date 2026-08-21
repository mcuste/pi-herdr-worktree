import { type HerdrExtensionApi, registerHerdrWorktreeTools } from "./tools.js";

export default function piHerdrWorktree(pi: HerdrExtensionApi): void {
  registerHerdrWorktreeTools(pi);
}
