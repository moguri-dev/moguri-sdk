// A service that fails before it publishes a connection, like one that cannot read its data key.
console.error("Generated earlier line that is not the cause.");
console.error("Generated startup failure: unlock the generated keyring, then start again.");
process.exitCode = 1;
