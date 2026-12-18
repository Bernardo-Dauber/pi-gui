import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { lstat, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import type { TurnCaptureBoundary } from "@pi-gui/session-driver";
import {
  JsonRpcClientError,
  connect,
  startPiCoreServer,
  type PiCoreClient,
  type PiCoreServer,
} from "../dist/index.js";
import type { DesktopAppState } from "../dist/contracts/desktop-state.js";
import type {
  AvailableReview,
  ReviewFileResult,
  ReviewResult,
  TurnChangesResult,
} from "../dist/contracts/review.js";
import type { WorkspaceFilePreview } from "../dist/contracts/workspace-files.js";
import { TurnCheckpointStore } from "../dist/domain/review/checkpoint-store.js";

const execFileAsync = promisify(execFile);

async function git(cwd: string, ...args: string[]): Promise<string> {
  return (await execFileAsync("git", args, { cwd })).stdout;
}

async function withTempDir(run: (dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(path.join(tmpdir(), "pi-core-workspace-"));
  try {
    await run(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

interface ServerHandle {
  readonly server: PiCoreServer;
  readonly client: PiCoreClient;
}

async function launchServer(
  dir: string,
  checkpointStore?: TurnCheckpointStore,
): Promise<ServerHandle> {
  const dataDir = path.join(dir, "data");
  const agentDir = path.join(dir, "agent");
  await mkdir(dataDir, { recursive: true });
  await mkdir(agentDir, { recursive: true });
  const socketPath = path.join(dir, "pi-core.sock");
  const server = await startPiCoreServer({
    socketPath,
    dataDir,
    agentDir,
    ...(checkpointStore ? { checkpointStore } : {}),
    env: {
      ...process.env,
      PI_APP_USER_DATA_DIR: dataDir,
      PI_CODING_AGENT_DIR: agentDir,
    },
  });
  const client = await connect(socketPath);
  await client.hello();
  return { server, client };
}

async function expectRpcError(
  promise: Promise<unknown>,
  pattern: RegExp,
  code?: number,
): Promise<void> {
  await assert.rejects(promise, (error: unknown) => {
    assert.ok(error instanceof JsonRpcClientError, String(error));
    assert.match(error.message, pattern);
    if (code !== undefined) assert.equal(error.code, code);
    return true;
  });
}

async function createRepository(dir: string): Promise<string> {
  const repo = path.join(dir, "repo");
  await mkdir(repo, { recursive: true });
  await git(repo, "init", "-b", "trunk");
  await git(repo, "config", "user.name", "pi-core test");
  await git(repo, "config", "user.email", "pi-core@example.invalid");
  await writeFile(path.join(repo, "example.txt"), "base\n");
  await git(repo, "add", ".");
  await git(repo, "commit", "-m", "baseline");
  return repo;
}

async function workspaceWithSession(
  client: PiCoreClient,
  repo: string,
): Promise<{
  workspaceId: string;
  sessionId: string;
  target: { workspaceId: string; sessionId: string };
}> {
  const state = await client.addWorkspace(repo);
  const workspaceId = state.selectedWorkspaceId;
  assert.ok(workspaceId);
  const created = (await client.request("pi-gui:create-session", {
    workspaceId,
  })) as DesktopAppState;
  const sessionId = created.selectedSessionId;
  assert.ok(sessionId);
  return { workspaceId, sessionId, target: { workspaceId, sessionId } };
}

function availableReview(result: ReviewResult): AvailableReview {
  if (result.state !== "available") {
    assert.fail(`${result.code}: ${result.message}`);
  }
  return result;
}

function availableFile(result: ReviewFileResult) {
  if (result.state !== "available") {
    assert.fail(`${result.code}: ${result.message}`);
  }
  return result;
}

await test("workspace and git worktree lifecycle over the Unix socket", async () => {
  await withTempDir(async (dir) => {
    const repo = await createRepository(dir);
    const { server, client } = await launchServer(dir);
    try {
      let state = await client.addWorkspace(repo);
      const workspaceId = state.selectedWorkspaceId;
      assert.ok(workspaceId);
      assert.equal(state.workspaces.length, 1);
      assert.equal((await client.listWorkspaces()).workspaces.length, 1);

      state = await client.renameWorkspace(workspaceId, "Renamed repo");
      assert.equal(
        state.workspaces.find((workspace) => workspace.id === workspaceId)?.name,
        "Renamed repo",
      );
      state = await client.syncCurrentWorkspace();
      assert.equal(state.selectedWorkspaceId, workspaceId);

      state = await client.createWorktree({ workspaceId });
      const linked = state.workspaces.find((workspace) => workspace.kind === "worktree");
      assert.ok(linked, JSON.stringify(state.workspaces));
      assert.equal(linked.rootWorkspaceId, workspaceId);
      assert.equal((await lstat(linked.path)).isDirectory(), true);
      assert.match(
        await git(repo, "worktree", "list", "--porcelain"),
        new RegExp(linked.path.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")),
      );

      const listed = await client.listWorktrees(workspaceId);
      const entry = listed.worktrees.find(
        (worktree) => worktree.kind === "linked" && worktree.path === linked.path,
      );
      assert.ok(entry, JSON.stringify(listed));
      assert.equal(entry.workspaceId, workspaceId);

      state = await client.removeWorktree({ workspaceId, worktreeId: entry.worktreeId });
      assert.equal(
        state.workspaces.some((workspace) => workspace.kind === "worktree"),
        false,
      );
      await assert.rejects(lstat(linked.path), /ENOENT/);
      const afterRemoval = await client.listWorktrees(workspaceId);
      assert.equal(
        afterRemoval.worktrees.some((worktree) => worktree.path === linked.path),
        false,
      );

      state = await client.removeWorkspace(workspaceId);
      assert.equal(state.workspaces.length, 0);
    } finally {
      await client.close();
      await server.close();
    }
  });
});

await test("workspace files preview, truncation, binary handling, and path escapes", async () => {
  await withTempDir(async (dir) => {
    const workspacePath = path.join(dir, "workspace");
    await mkdir(path.join(workspacePath, "src"), { recursive: true });
    await writeFile(path.join(workspacePath, "README.md"), "hello workspace\n");
    await writeFile(path.join(workspacePath, "src", "app.ts"), "export const value = 1;\n");
    await writeFile(path.join(workspacePath, "binary.bin"), Buffer.from([1, 0, 2]));
    const largeContent = "a".repeat(200 * 1024 + 100);
    await writeFile(path.join(workspacePath, "large.txt"), largeContent);
    const outside = path.join(dir, "outside-secret.txt");
    await writeFile(outside, "top secret\n");
    await symlink(outside, path.join(workspacePath, "link.txt"));

    const { server, client } = await launchServer(dir);
    try {
      const state = await client.addWorkspace(workspacePath);
      const workspaceId = state.selectedWorkspaceId;
      const files = await client.listWorkspaceFiles(workspaceId, { force: true });
      assert.deepEqual(
        [...files].sort(),
        ["README.md", "binary.bin", "large.txt", "link.txt", "src/app.ts"].sort(),
      );

      const preview = (await client.readWorkspaceFile(
        workspaceId,
        "README.md",
      )) as WorkspaceFilePreview;
      assert.deepEqual(preview, {
        path: "README.md",
        content: "hello workspace\n",
        truncated: false,
        binary: false,
        sizeBytes: 16,
      });

      const large = await client.readWorkspaceFile(workspaceId, "large.txt");
      assert.equal(large.truncated, true);
      assert.equal(large.binary, false);
      assert.equal(large.content.length, 200 * 1024);
      assert.equal(large.sizeBytes, 200 * 1024 + 100);

      const binary = await client.readWorkspaceFile(workspaceId, "binary.bin");
      assert.equal(binary.binary, true);
      assert.equal(binary.content, "");
      assert.equal(binary.truncated, false);
      assert.equal(binary.sizeBytes, 3);

      await expectRpcError(
        client.readWorkspaceFile(workspaceId, "../outside-secret.txt"),
        /Path escapes workspace/,
      );
      await expectRpcError(
        client.readWorkspaceFile(workspaceId, "link.txt"),
        /Path escapes workspace/,
      );
      await expectRpcError(
        client.getFileDiff(workspaceId, "../outside-secret.txt"),
        /Path escapes workspace/,
      );
      await expectRpcError(
        client.stageFile(workspaceId, "../outside-secret.txt"),
        /Path escapes workspace/,
      );

      assert.deepEqual(await client.listWorkspaceFiles(path.join(dir, "missing")), []);
      await expectRpcError(
        client.readWorkspaceFile(path.join(dir, "missing"), "README.md"),
        /Unknown workspace/,
      );
    } finally {
      await client.close();
      await server.close();
    }
  });
});

await test("changed files, diffs, staging, reviewed marks, and review scopes", async () => {
  await withTempDir(async (dir) => {
    const repo = await createRepository(dir);
    const { server, client } = await launchServer(dir);
    try {
      const { workspaceId, target } = await workspaceWithSession(client, repo);

      await git(repo, "switch", "-c", "feature");
      await writeFile(path.join(repo, "example.txt"), "feature\n");
      await git(repo, "commit", "-am", "feature");
      await writeFile(path.join(repo, "example.txt"), "staged\n");
      await git(repo, "add", "example.txt");
      await writeFile(path.join(repo, "example.txt"), "working\n");
      await writeFile(path.join(repo, "untracked.txt"), "new\n");

      const changed = await client.getChangedFiles(workspaceId);
      if (changed.state !== "available") throw new Error(changed.error.message);
      assert.deepEqual(changed.files.map((file) => file.path).sort(), [
        "example.txt",
        "untracked.txt",
      ]);
      assert.match(await client.getFileDiff(workspaceId, "example.txt"), /\+working/);
      assert.match(await client.getFileDiff(workspaceId, "untracked.txt"), /\+new/);

      const uncommitted = availableReview(
        await client.getReview({
          target,
          checkoutId: workspaceId,
          scope: { kind: "uncommitted" },
        }),
      );
      assert.deepEqual(uncommitted.scope, { kind: "uncommitted" });
      assert.deepEqual(uncommitted.files.map((file) => file.path).sort(), [
        "example.txt",
        "untracked.txt",
      ]);
      const uncommittedExample = uncommitted.files.find((file) => file.path === "example.txt");
      assert.ok(uncommittedExample);
      const uncommittedPatch = availableFile(
        await client.getReviewFile({
          reviewId: uncommitted.reviewId,
          fileId: uncommittedExample.id,
        }),
      );
      assert.match(uncommittedPatch.patch, /-feature/);
      assert.match(uncommittedPatch.patch, /\+working/);

      const staged = availableReview(
        await client.getReview({
          target,
          checkoutId: workspaceId,
          scope: { kind: "staged" },
        }),
      );
      assert.deepEqual(
        staged.files.map((file) => file.path),
        ["example.txt"],
      );
      const stagedFile = staged.files[0]!;
      const stagedPatch = availableFile(
        await client.getReviewFile({ reviewId: staged.reviewId, fileId: stagedFile.id }),
      );
      assert.match(stagedPatch.patch, /-feature/);
      assert.match(stagedPatch.patch, /\+staged/);

      const unstaged = availableReview(
        await client.getReview({
          target,
          checkoutId: workspaceId,
          scope: { kind: "unstaged" },
        }),
      );
      assert.deepEqual(unstaged.files.map((file) => file.path).sort(), [
        "example.txt",
        "untracked.txt",
      ]);
      const unstagedExample = unstaged.files.find((file) => file.path === "example.txt");
      assert.ok(unstagedExample);
      const unstagedPatch = availableFile(
        await client.getReviewFile({
          reviewId: unstaged.reviewId,
          fileId: unstagedExample.id,
        }),
      );
      assert.match(unstagedPatch.patch, /-staged/);
      assert.match(unstagedPatch.patch, /\+working/);

      const branch = availableReview(
        await client.getReview({
          target,
          checkoutId: workspaceId,
          scope: { kind: "branch", baseRef: "trunk" },
        }),
      );
      assert.deepEqual(branch.scope, { kind: "branch", baseRef: "trunk" });
      assert.deepEqual(
        branch.files.map((file) => file.path),
        ["example.txt"],
      );
      const branchFile = branch.files[0]!;
      const branchPatch = availableFile(
        await client.getReviewFile({ reviewId: branch.reviewId, fileId: branchFile.id }),
      );
      assert.match(branchPatch.patch, /-base/);
      assert.match(branchPatch.patch, /\+feature/);

      await expectRpcError(
        client.getReview({
          target,
          checkoutId: workspaceId,
          scope: { kind: "uncommitted" },
          extra: true,
        } as never),
        /Invalid review request/,
        -32602,
      );
      const expired = await client.getReviewFile({ reviewId: "missing", fileId: "file" });
      assert.deepEqual(expired, {
        state: "unavailable",
        code: "review-expired",
        message: "This comparison expired. Refresh to review current changes.",
      });

      await writeFile(path.join(repo, "stage-me.txt"), "stage me\n");
      await client.stageFile(workspaceId, "stage-me.txt");
      const stagedByProtocol = await client.getChangedFiles(workspaceId);
      assert.equal(stagedByProtocol.state, "available");
      if (stagedByProtocol.state === "available") {
        const entry = stagedByProtocol.files.find((file) => file.path === "stage-me.txt");
        assert.equal(entry?.staged, true);
      }

      const reviewForMark = availableReview(
        await client.getReview({
          target,
          checkoutId: workspaceId,
          scope: { kind: "uncommitted" },
        }),
      );
      const markFile = reviewForMark.files.find((file) => file.path === "stage-me.txt");
      assert.ok(markFile);
      assert.equal(markFile.reviewed, false);
      const marked = await client.setReviewFileReviewed({
        reviewId: reviewForMark.reviewId,
        fileId: markFile.id,
        reviewed: true,
      });
      assert.deepEqual(marked, {
        state: "available",
        reviewId: reviewForMark.reviewId,
        fileId: markFile.id,
        reviewed: true,
      });
      const refreshed = availableReview(
        await client.getReview({
          target,
          checkoutId: workspaceId,
          scope: { kind: "uncommitted" },
        }),
      );
      assert.equal(refreshed.files.find((file) => file.path === "stage-me.txt")?.reviewed, true);

      const unstagedResult = await client.changeReviewFileStage({
        reviewId: reviewForMark.reviewId,
        fileId: markFile.id,
        action: "unstage",
      });
      assert.deepEqual(unstagedResult, { state: "applied" });
      const afterUnstage = await client.getChangedFiles(workspaceId);
      if (afterUnstage.state === "available") {
        const entry = afterUnstage.files.find((file) => file.path === "stage-me.txt");
        assert.equal(entry?.status, "untracked");
        assert.equal(entry?.staged, false);
      }
      const restageReview = availableReview(
        await client.getReview({
          target,
          checkoutId: workspaceId,
          scope: { kind: "uncommitted" },
        }),
      );
      const restageFile = restageReview.files.find((file) => file.path === "stage-me.txt");
      assert.ok(restageFile);
      assert.deepEqual(
        await client.changeReviewFileStage({
          reviewId: restageReview.reviewId,
          fileId: restageFile.id,
          action: "stage",
        }),
        { state: "applied" },
      );

      const staleReview = availableReview(
        await client.getReview({
          target,
          checkoutId: workspaceId,
          scope: { kind: "uncommitted" },
        }),
      );
      const staleFile = staleReview.files.find((file) => file.path === "example.txt");
      assert.ok(staleFile);
      await writeFile(path.join(repo, "example.txt"), "changed after review\n");
      assert.deepEqual(
        await client.getReviewFile({ reviewId: staleReview.reviewId, fileId: staleFile.id }),
        {
          state: "stale",
          code: "file-changed",
          message: "The file or index changed. Refresh the review before continuing.",
        },
      );
      assert.deepEqual(
        await client.setReviewFileReviewed({
          reviewId: staleReview.reviewId,
          fileId: staleFile.id,
          reviewed: true,
        }),
        {
          state: "stale",
          code: "file-changed",
          message: "The file or index changed. Refresh the review before continuing.",
        },
      );
    } finally {
      await client.close();
      await server.close();
    }
  });
});

await test("turn checkpoints, turn review, immutable file reads, and turn changes over the socket", async () => {
  await withTempDir(async (dir) => {
    const repo = await createRepository(dir);
    const dataDir = path.join(dir, "data");
    const checkpoints = new TurnCheckpointStore(dataDir, { timeoutMs: 10_000 });
    const { server, client } = await launchServer(dir, checkpoints);
    try {
      const { workspaceId, target } = await workspaceWithSession(client, repo);
      const signal = new AbortController().signal;
      const anchor = {
        checkpointId: "turn-one",
        beforeEntryId: null,
        startedAt: "2026-09-22T12:00:00.000Z",
      };
      const base = {
        sessionRef: target,
        workspace: { workspaceId, path: repo },
        runtimeGeneration: "generation-one",
        runId: "run-one",
      };
      await writeFile(path.join(repo, "turn.txt"), "before\n");
      const opening: TurnCaptureBoundary = {
        ...base,
        timestamp: anchor.startedAt,
        opening: anchor,
      };
      await checkpoints.recordBoundary(opening, signal);
      await writeFile(path.join(repo, "turn.txt"), "after\n");
      const closing: TurnCaptureBoundary = {
        ...base,
        timestamp: "2026-09-22T12:00:01.000Z",
        closing: {
          ...anchor,
          userEntryIds: ["user-turn"],
          assistantEntryIds: ["assistant-turn"],
          lastEntryId: "assistant-turn",
          outcome: "completed",
          reason: "settled",
        },
      };
      await checkpoints.recordBoundary(closing, signal);

      const turnChanges = (await client.getTurnChanges({ target })) as TurnChangesResult;
      assert.deepEqual(turnChanges, {
        state: "available",
        turns: [
          {
            checkpointId: "turn-one",
            checkoutId: workspaceId,
            entryIds: ["user-turn", "assistant-turn"],
            files: [{ path: "turn.txt", lines: { added: 1, removed: 1 } }],
          },
        ],
      });

      const latestTurn = availableReview(
        await client.getReview({
          target,
          checkoutId: workspaceId,
          scope: { kind: "turn" },
        }),
      );
      assert.deepEqual(latestTurn.scope, { kind: "turn", checkpointId: "turn-one" });
      assert.equal(typeof latestTurn.capturedAt, "string");
      const turnFile = latestTurn.files.find((file) => file.path === "turn.txt");
      assert.ok(turnFile);
      const turnPatch = availableFile(
        await client.getReviewFile({
          reviewId: latestTurn.reviewId,
          fileId: turnFile.id,
        }),
      );
      assert.match(turnPatch.patch, /-before/);
      assert.match(turnPatch.patch, /\+after/);

      await writeFile(path.join(repo, "turn.txt"), "later working edit\n");
      const immutablePatch = availableFile(
        await client.getReviewFile({
          reviewId: latestTurn.reviewId,
          fileId: turnFile.id,
        }),
      );
      assert.equal(immutablePatch.patch, turnPatch.patch);
      assert.deepEqual(
        await client.changeReviewFileStage({
          reviewId: latestTurn.reviewId,
          fileId: turnFile.id,
          action: "stage",
        }),
        {
          state: "unavailable",
          code: "read-only-comparison",
          message: "Staging is available only for Uncommitted, Staged and Unstaged changes.",
        },
      );

      assert.deepEqual(
        await client.getReview({
          target,
          checkoutId: workspaceId,
          scope: { kind: "turn", checkpointId: "missing" },
        }),
        {
          state: "unavailable",
          code: "checkpoint-unavailable",
          message: "No captured turn exists for this task and checkout.",
        },
      );
    } finally {
      await client.close();
      await server.close();
    }
  });
});
