/**
 * Pure modal option builders for the interactive Diff Review modal (`/review`)
 * in the full-screen TUI Studio.
 */
import type { ReviewDiffContext, ReviewDiffFile } from "../../review.js";
import type { ModalOption } from "./viewport.js";

export interface ReviewModalState {
  ctx: ReviewDiffContext;
  selectedFile: ReviewDiffFile | null;
}

/** Builds top-level file list items for the interactive diff review modal. */
export function buildReviewFileOptions(ctx: ReviewDiffContext): ModalOption[] {
  const fileItems: ModalOption[] = ctx.files.map((f) => ({
    value: `file:${f.path}`,
    label: f.path.slice(-23),
    badge: `[+${f.added}/-${f.removed}]`,
    detail: f.path.length > 23 ? f.path : "Enter to inspect diff & actions",
  }));

  return [
    {
      value: "action:review_all",
      label: "◆ Ask Agent to Review All",
      badge: `[${ctx.files.length} file(s)]`,
      detail: "Run structured read-only AI code review on the full diff",
    },
    ...fileItems,
  ];
}

/** Builds per-file action & unified diff preview items. */
export function buildReviewFileDetailOptions(file: ReviewDiffFile): ModalOption[] {
  const actions: ModalOption[] = [
    {
      value: "file_action:review",
      label: "◆ Ask Agent to Review/Fix",
      badge: "[AI]",
      detail: `Review diff for ${file.path} and suggest/apply improvements`,
    },
    {
      value: "file_action:revert",
      label: "↺ Revert File to HEAD",
      badge: "[Undo]",
      detail: `Discard working-tree changes in ${file.path} (git checkout --)`,
    },
    {
      value: "file_action:back",
      label: "← Back to File List",
      badge: "[Esc]",
      detail: "Return to changed files overview",
    },
  ];

  const patchLines = (file.patch || "(no textual diff available)")
    .split(/\r?\n/)
    .slice(0, 120);

  const previewItems: ModalOption[] = patchLines.map((line, idx) => ({
    value: `diff:${idx}`,
    label: line.slice(0, 72) || " ",
  }));

  return [...actions, ...previewItems];
}
