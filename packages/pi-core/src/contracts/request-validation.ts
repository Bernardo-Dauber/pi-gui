import type { WorkspaceSessionTarget } from "./desktop-state.js";
import { decodeTaskWorkbenchTemplate, type SaveTaskWorkbenchTemplateInput } from "./workbench.js";

export function expectString(value: unknown, name: string): string {
  if (typeof value !== "string") {
    throw new TypeError(`${name} must be a string`);
  }
  return value;
}

export function expectNonEmptyString(value: unknown, name: string): string {
  const parsed = expectString(value, name).trim();
  if (!parsed) {
    throw new TypeError(`${name} must not be empty`);
  }
  return parsed;
}

export function expectOptionalString(value: unknown, name: string): string | undefined {
  return value === undefined ? undefined : expectString(value, name);
}

export function expectBoolean(value: unknown, name: string): boolean {
  if (typeof value !== "boolean") {
    throw new TypeError(`${name} must be a boolean`);
  }
  return value;
}

export function expectOptionalBoolean(value: unknown, name: string): boolean | undefined {
  return value === undefined ? undefined : expectBoolean(value, name);
}

export function expectOptionalNonEmptyString(value: unknown, name: string): string | undefined {
  return value === undefined ? undefined : expectNonEmptyString(value, name);
}

export function expectRecord(value: unknown, name: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new TypeError(`${name} must be an object`);
  }
  return value as Record<string, unknown>;
}

export function expectSessionTarget(value: unknown, name = "target"): WorkspaceSessionTarget {
  const record = expectRecord(value, name);
  return {
    workspaceId: expectNonEmptyString(record.workspaceId, `${name}.workspaceId`),
    sessionId: expectNonEmptyString(record.sessionId, `${name}.sessionId`),
  };
}

export function expectSaveTaskWorkbenchTemplateInput(
  value: unknown,
): SaveTaskWorkbenchTemplateInput {
  const input = expectRecord(value, "workbench save");
  if (Object.keys(input).some((key) => !["target", "template", "sequence"].includes(key))) {
    throw new TypeError("workbench save contains an unsupported field");
  }
  if (
    typeof input.sequence !== "number" ||
    !Number.isSafeInteger(input.sequence) ||
    input.sequence < 1
  ) {
    throw new TypeError("workbench sequence must be a positive safe integer");
  }
  return {
    target: expectSessionTarget(input.target),
    template: decodeTaskWorkbenchTemplate(input.template),
    sequence: input.sequence,
  };
}

export function expectWorkspaceFileListOptions(
  value: unknown,
): { readonly force?: boolean } | undefined {
  if (value === undefined) {
    return undefined;
  }
  const record = expectRecord(value, "options");
  return { force: expectOptionalBoolean(record.force, "options.force") };
}
