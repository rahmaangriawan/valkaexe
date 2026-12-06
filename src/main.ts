/**
 * Entry point of the compiled binary: one executable plays both roles.
 *
 *   palka-daemon daemon run   → the daemon (dashboard, API, gateway)
 *   palka-daemon <anything>   → the CLI
 *
 * Both modules start working on import, so only the one that is needed is loaded.
 */
const [command, sub] = process.argv.slice(2);

if (command === "daemon" && sub === "run") await import("./server/index.ts");
else await import("./cli.ts");

export {};
