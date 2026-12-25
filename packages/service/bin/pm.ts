/**
 * `acp-service pm …` — standalone hierarchical PM CLI (`acp-pm/v1`).
 * Delegates directly to the embedded `@1agents/acp-service/pm` module.
 */
import { runPmCli as runEmbeddedPmCli } from '@1agents/acp-service/pm';

export async function runPmCli(args: string[]): Promise<void> {
  const exitCode = await runEmbeddedPmCli(args);
  if (exitCode !== 0) process.exitCode = exitCode;
}
