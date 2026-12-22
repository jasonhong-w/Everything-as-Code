#!/usr/bin/env node
/**
 * Read-only pipeline validation wrapper (cwd-independent).
 * Usage: node <abs-path>/validate-pipeline.mjs <yaml|plan.json> [--human]
 * Defaults to a full JSON report; --human prints formatReport().
 */

import { validateFile, formatReport } from '../../../../src/validate.js';

const args = process.argv.slice(2);
const filePath = args.find((a) => !a.startsWith('--'));
const human = args.includes('--human');

if (!filePath) {
  console.error('Usage: validate-pipeline.mjs <yaml|plan.json> [--human]');
  process.exitCode = 2;
} else {
  const report = validateFile(filePath);
  console.log(human ? formatReport(report) : JSON.stringify(report, null, 2));
  process.exitCode = Math.max(...report.errors.map((d) => d.exitCode), 0);
}
