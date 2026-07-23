/**
 * Drop the noisy "SQLite is an experimental feature" warning while keeping all
 * other process warnings. Imported first by the CLI entry, before node:sqlite is
 * ever loaded.
 */
process.removeAllListeners("warning");
process.on("warning", (w) => {
  if (w.name === "ExperimentalWarning" && /sqlite/i.test(w.message)) return;
  process.stderr.write(`${w.stack ?? `${w.name}: ${w.message}`}\n`);
});
