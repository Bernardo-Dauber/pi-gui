import { lazy, Suspense } from "react";
import type { TerminalPanelProps } from "./terminal-panel";

const TerminalPanel = lazy(() =>
  import("./terminal-panel").then((module) => ({ default: module.TerminalPanel })),
);

export function LazyTerminalPanel(props: TerminalPanelProps) {
  return (
    <Suspense fallback={null}>
      <TerminalPanel {...props} />
    </Suspense>
  );
}
