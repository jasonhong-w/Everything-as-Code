#!/usr/bin/env node
/**
 * Read-only UI snapshot wrapper (cwd-independent).
 * Usage: node <abs-path>/inspect-ui.mjs <url>
 * Prints the full snapshot JSON to stdout. Ambiguous pages stay inspectable:
 * E_AMBIGUOUS_TARGET is surfaced as a clear stderr notice, exit code remains 0.
 */

import { snapshotUrl } from '../../../../src/snapshot.js';

const url = process.argv[2];
if (!url) {
  console.error('Usage: inspect-ui.mjs <url>');
  process.exitCode = 2;
} else {
  try {
    const snapshot = await snapshotUrl(url);
    console.log(JSON.stringify(snapshot, null, 2));
    const count = (snapshot.elements || []).filter((e) => e.requiresDisambiguation).length;
    const ambiguousErrors = (snapshot.errors || []).filter((e) => e.rule === 'E_AMBIGUOUS_TARGET');
    if (count || ambiguousErrors.length) {
      console.error(`E_AMBIGUOUS_TARGET: ${count} element(s) require explicit disambiguation`);
    }
    const anchorFree = (snapshot.elements || []).filter((e) => e.suggestedStep?.anchor === 'none').length;
    if (anchorFree) {
      console.error(`W_NO_TEXT_ANCHOR: ${anchorFree} element(s) have no displayed-text anchor (anchor: none)`);
    }
  } catch (err) {
    console.error(`[${err?.name || 'Error'}/${err?.code ?? 1}] ${err?.message ?? err}`);
    if (err?.details?.hint) console.error(`Hint: ${err.details.hint}`);
    process.exitCode = err?.code ?? 1;
  }
}
