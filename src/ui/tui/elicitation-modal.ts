/**
 * Pure modal option builders & state sync helpers for MCP Elicitation JSON Schema forms
 * in the full-screen TUI Studio.
 */
import type { McpElicitationFormRequest, McpElicitationFormResult } from "../../mcp-elicitation.js";
import type { FullScreenModalState, ModalOption } from "./viewport.js";

export interface PendingElicitationState {
  req: McpElicitationFormRequest;
  values: Record<string, string>;
  errors: Record<string, string>;
  resolve: (res: McpElicitationFormResult) => void;
}

/** Builds the renderable modal list items for an active MCP elicitation form. */
export function buildElicitationModalItems(
  req: McpElicitationFormRequest,
  values: Record<string, string>,
  errors: Record<string, string>,
): ModalOption[] {
  return [
    ...req.fields.map((field) => {
      const val = values[field.name] ?? "";
      const err = errors[field.name];
      const displayVal = val !== "" ? val : "(empty)";
      const reqMark = field.required ? "*" : "";
      const typeTag =
        field.type === "enum" && field.enumValues?.length
          ? `[${field.enumValues.join("|")}]`
          : `[${field.type}]`;
      return {
        value: `field:${field.name}`,
        label: `${field.title}${reqMark}: ${displayVal}`,
        badge: typeTag,
        detail: err ? `ERR: ${err}` : (field.description ?? ""),
      };
    }),
    {
      value: "action:submit",
      label: "✓ Submit Form",
      badge: "[Enter]",
      detail: "Validate and send values to MCP server",
    },
    {
      value: "action:decline",
      label: "✗ Decline Request",
      badge: "[Esc]",
      detail: "Decline MCP elicitation without sending data",
    },
  ];
}

/** Synchronizes modal rows and active input line with the selected field. */
export function syncElicitationModalState(
  modal: FullScreenModalState,
  form: PendingElicitationState,
): void {
  modal.items = buildElicitationModalItems(form.req, form.values, form.errors);
  const curItem = modal.items[modal.selectedIdx];
  if (curItem?.value.startsWith("field:")) {
    const fname = curItem.value.slice("field:".length);
    const fspec = form.req.fields.find((f) => f.name === fname);
    modal.filterLabel = fspec ? fspec.title : fname;
    modal.filter = form.values[fname] ?? "";
  } else {
    modal.filterLabel = "Action";
    modal.filter = "";
  }
}
