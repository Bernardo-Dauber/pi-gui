export function parseSocketArgument(argv: readonly string[]): string | undefined {
  const index = argv.indexOf("--socket");
  if (index !== -1) {
    const value = argv[index + 1];
    if (!value) throw new Error("--socket requires a path");
    return value;
  }
  const inline = argv.find((arg) => arg.startsWith("--socket="));
  if (inline) return inline.slice("--socket=".length);
  return undefined;
}
