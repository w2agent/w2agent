import { type HtmlNode, type HtmlQuery, type HtmlSelection, loadHtml } from "../shared/dom.js";
import { cutText } from "../shared/strings.js";
import { fieldText, jsonLength, withoutControls } from "./field-text.js";
import { normalizeFormMethod } from "./form-tools.js";
import { oneLine } from "./markdown-text.js";
import type { ExtractedForm, ExtractedFormField, PageMarkdown } from "./types.js";

/**
 * Markdown lines up to a total length in JSON. Nested lists, tables and articles repeat the text inside
 * them, so without a limit a small page can produce more text than fits in memory.
 */
class MarkdownLines {
  private readonly lines: string[] = [];
  constructor(
    public left: number,
    readonly budget: SiteBudget,
  ) {}

  get full(): boolean {
    return this.left < 0;
  }

  push(line: string): void {
    this.add(line, withoutFences);
  }

  /** The fence of a code block and the code in it. */
  pushCode(line: string): void {
    this.add(line, (text) => text);
  }

  private add(line: string, prepare: (text: string) => string): void {
    if (this.full) return;
    if (line.length <= this.left) {
      const kept = withoutControls(line);
      const text = prepare(kept);
      // Removed characters count too: nested elements can repeat a line that holds nothing else.
      const cost = jsonLength(text) + line.length - kept.length + 2;
      if (cost <= this.left) {
        this.left -= cost;
        this.lines.push(text);
        return;
      }
    }
    // The last text of the page: as much of a long block as fits, up to the end of a line or a word.
    let part = prepare(withoutControls(cutText(line, this.left)));
    for (let size = jsonLength(part); size > this.left; size = jsonLength(part)) {
      part = cutText(part, Math.min(part.length - 1, Math.floor((part.length * this.left) / size)));
    }
    const half = part.length / 2;
    const end = ["\n", " "].map((mark) => part.lastIndexOf(mark)).find((at) => at > half);
    if (end) part = part.slice(0, end);
    if (part.trim()) this.lines.push(part);
    this.left = -1;
  }

  /** Ends a block that was opened, also when the page is full. */
  close(line: string): void {
    this.lines.push(line);
    this.left -= line.length + 2;
  }

  toString(): string {
    return this.lines.join("\n");
  }
}

/** The longest fence that a code block keeps. */
const MAX_FENCE = 50;

/** Text that is not code cannot open a code block: that would take in the text and the pages after it. */
function withoutFences(text: string): string {
  return text.replace(/^([ \t>*+\-\d.)]*)(?=`{3}|~{3})/gm, "$1\\");
}

/** A cell without text takes time too. Tables that are not nested reach the text limit first. */
const CELL_COST = 10;

/** Twice the largest page the crawler reads. */
const MIN_MARKDOWN_LIMIT = 4_000_000;

/**
 * JSON bytes that all pages of a site may still add. Every generator keeps the pages in memory and
 * writes their text more than once, so a limit per page is not enough.
 */
export interface SiteBudget {
  markdown: number;
  forms: number;
  /** Pages that are not converted yet. A part of `markdown` is kept for each, so that none is lost. */
  pages: number;
  perPage: number;
  /** Characters of table cells that may be read. Each table reads those of the tables inside it. */
  cellText: number;
}

export function siteBudget(pages = 1): SiteBudget {
  const markdown = 15_000_000;
  const perPage = Math.floor(markdown / 2 / Math.max(1, pages));
  return { markdown, forms: 5_000_000, pages, perPage, cellText: 50_000_000 };
}

export function htmlToMarkdown(
  html: string,
  url: string,
  options: { htmlTruncated?: boolean } = {},
  budget: SiteBudget = siteBudget(),
): PageMarkdown {
  const { $, truncated } = loadHtml(html);

  const title = fieldText(oneLine($("title").first().text()) || oneLine($("h1").first().text()));

  const description = fieldText(oneLine($('meta[name="description"]').attr("content") ?? ""));

  // A password or required file input decides that a form is not offered as a tool. In a page that
  // was read in part, that input may be in the missing part.
  const forms = truncated || options.htmlTruncated ? undefined : extractForms($, budget);

  $("script, style, noscript, iframe, svg, template").remove();

  const mainContent = extractMainContent($);
  budget.pages = Math.max(0, budget.pages - 1);
  const shared = budget.markdown - budget.pages * budget.perPage;
  const limit = Math.min(
    Math.max(MIN_MARKDOWN_LIMIT, html.length * 2),
    Math.max(shared, Math.min(budget.markdown, budget.perPage)),
  );
  const markdown = convertToMarkdown($, mainContent, limit, budget);
  budget.markdown -= jsonLength(markdown) + jsonLength(title) + jsonLength(description);

  return { url, title, description, markdown, forms };
}

function groupByAttribute(
  $: HtmlQuery,
  selector: string,
  attribute: string,
): Map<string, HtmlNode[]> {
  const groups = new Map<string, HtmlNode[]>();
  $(selector).each((_, node) => {
    const value = $(node).attr(attribute);
    if (value === undefined) return;
    const group = groups.get(value);
    if (group) group.push(node);
    else groups.set(value, [node]);
  });
  return groups;
}

/**
 * What the forms of one page may add up to. Forms, controls and labels that share an id, and
 * nested forms, otherwise multiply: every field repeats the label, every form the controls.
 * A page over the limit gets no forms, because a form that was not read to its end may be a login.
 */
const MAX_FORM_DATA = 1_000_000;
/** Reading a control costs something even when it adds no field. */
const CONTROL_COST = 20;
/** Longest name, label, option or other value of a control. The tools repeat each up to ten times. */
const MAX_CONTROL_TEXT = 1_000;
const MAX_ACTION = 2_000;

/** A value that is cut would name something else, so one over the limit is left out. */
function wholeValue(value: string | undefined): string | undefined {
  return value && value.length > MAX_CONTROL_TEXT ? undefined : value;
}

function extractForms($: HtmlQuery, budget: SiteBudget): ExtractedForm[] | undefined {
  const limit = Math.min(MAX_FORM_DATA, budget.forms);
  let dataLeft = limit;
  const charge = (value: unknown) => {
    dataLeft -= Buffer.byteLength(JSON.stringify(value));
  };
  const forms: ExtractedForm[] = [];
  const controls = "input, select, textarea";
  const labelsById = groupByAttribute($, "label[for]", "for");
  // Controls outside the <form> that point at it with form="id" belong to it too.
  const controlsByForm = groupByAttribute($, controls, "form");
  const labelTexts = new Map<string, string>();
  const labelText = (id: string): string => {
    let text = labelTexts.get(id);
    if (text === undefined) {
      text = fieldText($(labelsById.get(id)).text().trim(), MAX_CONTROL_TEXT);
      labelTexts.set(id, text);
    }
    return text;
  };

  $("form").each((_, el) => {
    if (dataLeft < 0) return false;
    const $form = $(el);
    const action = $form.attr("action");
    if (!action || action.length > MAX_ACTION) return;
    const method = normalizeFormMethod($form.attr("method"));
    if (!method) return;

    const fields: ExtractedFormField[] = [];
    const byName = new Map<string, ExtractedFormField>();
    const optionSets = new Map<ExtractedFormField, Set<string>>();
    // Fields and options grow only through these two, so all of them count.
    const addField = (field: ExtractedFormField) => {
      charge(field);
      byName.set(field.name, field);
      fields.push(field);
    };
    const addOption = (field: ExtractedFormField, value: string) => {
      field.options ??= [];
      let known = optionSets.get(field);
      if (!known) {
        known = new Set(field.options);
        optionSets.set(field, known);
      }
      if (known.has(value)) return;
      known.add(value);
      charge(value);
      field.options.push(value);
    };
    let isWhole = true;
    let hasPassword = false;
    let hasRequiredFile = false;
    const formId = $form.attr("id");
    $form
      .find(controls)
      .add((formId && controlsByForm.get(formId)) || [])
      .each((_, input) => {
        dataLeft -= CONTROL_COST;
        if (dataLeft < 0) return false;
        const $input = $(input);
        const name = $input.attr("name");
        const type = (
          wholeValue($input.attr("type")) ||
          ($input.is("textarea") ? "textarea" : $input.is("select") ? "select" : "text")
        ).toLowerCase();
        if (type === "password") hasPassword = true;
        if (type === "file" && $input.attr("required") !== undefined) hasRequiredFile = true;
        if (!name || type === "hidden" || type === "submit") return;
        // The form does not work without this control, and its name cannot be cut.
        if (wholeValue(name) === undefined) {
          isWhole = false;
          return false;
        }

        const required = $input.attr("required") !== undefined;
        const value = wholeValue($input.attr("value") ?? "on");
        if (value === undefined && (type === "radio" || type === "checkbox")) {
          if (required) isWhole = false;
          return;
        }
        const existing = byName.get(name);
        if (existing) {
          if (value === undefined) return;
          if (existing.type === type && type === "radio") {
            addOption(existing, value);
            if (required) existing.required = true;
          } else if (existing.type === type && type === "checkbox") {
            if (!existing.options) {
              existing.options = existing.value !== undefined ? [existing.value] : [];
              delete existing.value;
              delete existing.label;
            }
            addOption(existing, value);
            if (required) existing.required = true;
          }
          return;
        }

        const field: ExtractedFormField = { name, type, required };

        if (type === "radio") {
          field.options = [value ?? "on"];
          addField(field);
          return;
        }
        if (type === "checkbox") field.value = value;

        const id = $input.attr("id");
        if (id) {
          const label = labelText(id);
          if (label) field.label = label;
        }
        if (!field.label) {
          const ariaLabel = $input.attr("aria-label");
          if (ariaLabel) field.label = fieldText(ariaLabel, MAX_CONTROL_TEXT);
        }

        if ($input.is("select")) {
          const options: string[] = [];
          $input.find("option").each((_, opt) => {
            // Many forms can share one select, and an option without a value adds nothing else.
            if (--dataLeft < 0) return false;
            const val = wholeValue($(opt).attr("value"));
            if (val) options.push(val);
          });
          if (options.length > 0) field.options = options;
        }

        const pattern = wholeValue($input.attr("pattern"));
        if (pattern) field.pattern = pattern;
        const min = wholeValue($input.attr("min"));
        if (min) field.min = min;
        const max = wholeValue($input.attr("max"));
        if (max) field.max = max;
        const maxlength = $input.attr("maxlength");
        if (maxlength) field.maxlength = parseInt(maxlength, 10);

        addField(field);
      });

    // A required file control disqualifies the form even when its name repeats or is missing.
    if (hasRequiredFile && !fields.some((f) => f.type === "file" && f.required)) {
      fields.push({ name: "", type: "file", required: true });
    }

    if (isWhole && fields.length > 0 && !hasPassword) {
      const formName = wholeValue($form.attr("name"));
      const ownId = wholeValue(formId);
      charge([action, ownId, formName]);
      forms.push({
        action,
        method,
        fields,
        ...(ownId ? { id: ownId } : {}),
        ...(formName ? { name: formName } : {}),
      });
    }
  });

  if (forms.length === 0 || dataLeft < 0) return undefined;
  budget.forms -= limit - dataLeft;
  return forms;
}

function extractMainContent($: HtmlQuery): HtmlSelection {
  const main = $("main");
  if (main.length > 0 && main.text().trim().length > 100) return main;

  const article = $("article");
  if (article.length > 0 && article.text().trim().length > 100) return article;

  const roleMain = $('[role="main"]');
  if (roleMain.length > 0 && roleMain.text().trim().length > 100) return roleMain;

  const body = $("body");
  if (body.length === 0) return $.root();

  let bestNode: HtmlSelection = body;
  let bestScore = 0;

  body.children().each((_, el: any) => {
    const $el = $(el);
    const tag = el.tagName?.toLowerCase() || "";

    if (["nav", "header", "footer", "aside"].includes(tag)) return;
    const id = ($el.attr("id") || "").toLowerCase();
    const cls = ($el.attr("class") || "").toLowerCase();
    if (/(nav|menu|sidebar|footer|header|cookie|banner|ad[s]?)\b/.test(`${id} ${cls}`)) return;

    const text = $el.text().trim();
    const textLen = text.length;
    if (textLen < 50) return;

    const htmlLen = ($el.html() || "").length || 1;
    const density = textLen / htmlLen;
    const score = textLen * density;

    if (score > bestScore) {
      bestScore = score;
      bestNode = $el;
    }
  });

  return bestNode;
}

function convertToMarkdown(
  $: HtmlQuery,
  root: HtmlSelection,
  limit: number,
  budget: SiteBudget,
): string {
  const lines = new MarkdownLines(limit, budget);
  processNode($, root, lines, 0);
  return lines
    .toString()
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function processNode(
  $: HtmlQuery,
  node: HtmlSelection,
  lines: MarkdownLines,
  listDepth: number,
): void {
  node.contents().each((_, child: any) => {
    if (lines.full) return false;
    if (child.type === "text") {
      const text = child.data || "";
      const trimmed = text.replace(/\s+/g, " ");
      if (trimmed.trim()) {
        lines.push(trimmed);
      }
      return;
    }

    if (child.type !== "tag") return;

    const tag = child.tagName?.toLowerCase() || "";
    const $el = $(child);

    switch (tag) {
      case "h1":
      case "h2":
      case "h3":
      case "h4":
      case "h5":
      case "h6": {
        const level = parseInt(tag[1], 10);
        const text = $el.text().trim();
        if (text) {
          lines.push("");
          lines.push(`${"#".repeat(level)} ${text}`);
          lines.push("");
        }
        break;
      }

      case "p": {
        const text = inlineContent($, $el);
        if (text.trim()) {
          lines.push("");
          lines.push(text.trim());
          lines.push("");
        }
        break;
      }

      case "br":
        lines.push("");
        break;

      case "hr":
        lines.push("");
        lines.push("---");
        lines.push("");
        break;

      case "blockquote": {
        const text = inlineContent($, $el);
        if (text.trim()) {
          lines.push("");
          for (const line of text.trim().split("\n")) {
            lines.push(`> ${line}`);
          }
          lines.push("");
        }
        break;
      }

      case "pre": {
        const code = $el.find("code");
        const lang = code.attr("class")?.match(/language-(\w+)/)?.[1] || "";
        // A fence that is cut or not closed would take in the pages after this one. This comes before
        // the text is read: a page can hold many blocks that do not fit, and they count for nothing.
        if (lines.left < MAX_FENCE + lang.length + 5) return false;
        // Control characters go first: one can hide a fence, or stand between two parts of it.
        const raw = code.length > 0 ? code.text() : $el.text();
        // Every run is matched whole. A pattern for long runs only would start again at each backtick.
        const text = withoutControls(raw).replace(/`+/g, (run) => run.slice(0, MAX_FENCE));
        // The text can show a fence itself. Only a longer one goes around it.
        const inner = text.match(/`{3,}/g) ?? [];
        const ticks = inner.reduce((most, run) => Math.max(most, run.length + 1), 3);
        lines.push("");
        lines.pushCode("`".repeat(ticks) + lang);
        // Removed characters count, as in push().
        lines.left -= raw.length - text.length;
        lines.pushCode(text);
        lines.close("`".repeat(ticks));
        lines.push("");
        break;
      }

      case "code": {
        if (!$el.parent("pre").length) {
          lines.push(`\`${$el.text()}\``);
        }
        break;
      }

      case "ul":
      case "ol": {
        lines.push("");
        let idx = 1;
        $el.children("li").each((_, li: any) => {
          if (lines.full) return false;
          const indent = "  ".repeat(listDepth);
          const prefix = tag === "ol" ? `${idx}. ` : "- ";
          const text = inlineContent($, $(li));
          if (text.trim()) {
            lines.push(indent + prefix + text.trim());
          }
          $(li)
            .children("ul, ol")
            .each((_, nested: any) => {
              processNode($, $(nested), lines, listDepth + 1);
            });
          idx++;
        });
        lines.push("");
        break;
      }

      case "table": {
        const rows: string[][] = [];
        let left = lines.left;
        $el.find("tr").each((_, tr: any) => {
          if (left < 0 || lines.budget.cellText < 0) return false;
          const cells: string[] = [];
          $(tr)
            .find("th, td")
            .each((_, cell: any) => {
              const raw = $(cell).text();
              lines.budget.cellText -= raw.length + CELL_COST;
              if (lines.budget.cellText < 0) return false;
              const text = cutText(raw.trim(), left);
              left -= text.length + 3;
              cells.push(text);
              if (left < 0) return false;
            });
          if (cells.length > 0) rows.push(cells);
        });

        if (rows.length > 0) {
          lines.push("");
          const maxCols = rows.reduce((max, r) => Math.max(max, r.length), 0);
          // One wide row pads all the others.
          const maxRows = Math.ceil(lines.left / (maxCols * 3));
          const normalized = rows.slice(0, Math.max(1, maxRows)).map((r) => {
            while (r.length < maxCols) r.push("");
            return r;
          });

          lines.push(`| ${normalized[0].join(" | ")} |`);
          lines.push(`| ${normalized[0].map(() => "---").join(" | ")} |`);
          for (let i = 1; i < normalized.length; i++) {
            lines.push(`| ${normalized[i].join(" | ")} |`);
          }
          lines.push("");
        }
        break;
      }

      case "img": {
        const alt = $el.attr("alt") || "";
        const src = $el.attr("src") || "";
        if (src) {
          lines.push(`![${alt}](${src})`);
        }
        break;
      }

      case "a":
        break;

      default:
        processNode($, $el, lines, listDepth);
        break;
    }
  });
}

function inlineContent($: HtmlQuery, el: HtmlSelection): string {
  let result = "";

  el.contents().each((_, child: any) => {
    if (child.type === "text") {
      result += (child.data || "").replace(/\s+/g, " ");
      return;
    }

    if (child.type !== "tag") return;

    const tag = child.tagName?.toLowerCase() || "";
    const $child = $(child);

    switch (tag) {
      case "a": {
        const href = $child.attr("href") || "";
        const text = $child.text().trim();
        if (href && text) {
          result += `[${text}](${href})`;
        } else if (text) {
          result += text;
        }
        break;
      }
      case "strong":
      case "b":
        result += `**${$child.text().trim()}**`;
        break;
      case "em":
      case "i":
        result += `*${$child.text().trim()}*`;
        break;
      case "code":
        result += `\`${$child.text()}\``;
        break;
      case "br":
        result += "\n";
        break;
      case "img": {
        const alt = $child.attr("alt") || "";
        const src = $child.attr("src") || "";
        if (src) result += `![${alt}](${src})`;
        break;
      }
      default:
        result += inlineContent($, $child);
        break;
    }
  });

  return result;
}
