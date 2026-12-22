// Helpers for scripts that run in a GitHub Actions step.

// Messages can contain untrusted text, such as branch names or git's output,
// which must not start a line or a `##[command]`, both of which the runner
// would obey. `command` is a trusted prefix, such as `::error::`.
export function log(message: string, command = "") {
  const escaped = message
    .replaceAll("%", "%25")
    .replaceAll("\r", "%0D")
    .replaceAll("\n", "%0A")
    .replaceAll("##[", "## [");
  console.log(command + escaped);
}

/** The value of a required environment variable. */
export function env(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set`);
  return value;
}
