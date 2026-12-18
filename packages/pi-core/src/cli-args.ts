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

export function parseDataDirArgument(argv: readonly string[]): string | undefined {
  const index = argv.indexOf("--data-dir");
  if (index !== -1) {
    const value = argv[index + 1];
    if (!value) throw new Error("--data-dir requires a path");
    return value;
  }
  const inline = argv.find((arg) => arg.startsWith("--data-dir="));
  if (inline) return inline.slice("--data-dir=".length);
  const userDataIndex = argv.indexOf("--user-data-dir");
  if (userDataIndex !== -1) {
    const value = argv[userDataIndex + 1];
    if (!value) throw new Error("--user-data-dir requires a path");
    return value;
  }
  const userDataInline = argv.find((arg) => arg.startsWith("--user-data-dir="));
  if (userDataInline) return userDataInline.slice("--user-data-dir=".length);
  return undefined;
}
