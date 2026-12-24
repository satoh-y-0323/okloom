#!/usr/bin/env node
import { main } from "./cli.ts";
import { searchProgramsInPathOnly } from "./git.ts";

searchProgramsInPathOnly();

process.exitCode = await main(process.argv.slice(2), process.version, {
  stdout: (text) => process.stdout.write(text),
  stderr: (text) => process.stderr.write(text),
});
