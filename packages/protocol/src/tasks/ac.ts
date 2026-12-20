import type { ListItem, Nodes } from "mdast"
import { fromMarkdown } from "mdast-util-from-markdown"
import { gfmTaskListItemFromMarkdown } from "mdast-util-gfm-task-list-item"
import { toString } from "mdast-util-to-string"
import { gfmTaskListItem } from "micromark-extension-gfm-task-list-item"
import { acDoneFromLabels } from "./ac-label.ts"
import type { AcceptanceCriterion } from "./types.ts"

const AC_HEADING_RE = /^acceptance criteria$/i

/**
 * Parses checklist items under `## Acceptance criteria` and merges completion
 * state from the `ac` label and old `ac.<n>=done` labels (DESIGN §6.4, D37).
 * The section includes its subsections and ends at the next heading of equal or higher rank. Items are
 * numbered in document order. Reading the Markdown structure keeps checkboxes
 * in code, HTML comments, and quotes from shifting the numbers.
 */
export function parseAcceptanceCriteria(
  text: string,
  labels: Readonly<Record<string, string>>
): AcceptanceCriterion[] {
  const tree = fromMarkdown(text, {
    extensions: [gfmTaskListItem()],
    mdastExtensions: [gfmTaskListItemFromMarkdown()],
  })
  const items: AcceptanceCriterion[] = []
  const labelled = acDoneFromLabels(labels)

  function collect(node: Nodes): void {
    if (node.type === "blockquote") return
    if (node.type === "listItem" && typeof node.checked === "boolean") {
      const index = items.length + 1
      const labelDone = labelled.has(index)
      items.push({
        index,
        text: itemText(text, node),
        done: node.checked || labelDone,
      })
    }
    if ("children" in node) node.children.forEach(collect)
  }

  let sectionDepth: number | null = null
  for (const node of tree.children) {
    if (node.type === "heading") {
      if (sectionDepth === null) {
        if (AC_HEADING_RE.test(toString(node).trim())) {
          sectionDepth = node.depth
        }
      } else if (node.depth <= sectionDepth) {
        break
      }
    } else if (sectionDepth !== null) {
      collect(node)
    }
  }

  return items
}

/**
 * The Markdown source of a task item's text, on one line. It spans the
 * paragraph's children: the paragraph itself can start at the checkbox.
 */
function itemText(source: string, item: ListItem): string {
  const paragraph = item.children.find((child) => child.type === "paragraph")
  const start = paragraph?.children[0]?.position?.start.offset
  const end = paragraph?.children.at(-1)?.position?.end.offset
  return source
    .slice(start, end)
    .replace(/\s*[\r\n]\s*/g, " ")
    .trim()
}
