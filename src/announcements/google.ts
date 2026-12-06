import { cleanText, toIsoDate, type RawAnnouncement } from "./classification.js";
import type { ProviderSource } from "./common.js";
import { markdownCodeValues, markdownLinks, markdownSections } from "./parsing.js";

const SOURCE_URL = "https://aistudio.google.com/docs/changelog";
const FETCH_URL = `${SOURCE_URL}.md`;
/** Links inside the Markdown alternate are site-relative (`/docs/models/...`). */
const LINK_BASE_URL = "https://aistudio.google.com/";

/** Trailing tag on date headings: `## December 4, 2026  {% id="12-04-2026" %}`. */
const HEADING_TAG = /\s*\{%\s*id="([^"]*)"\s*%\}\s*$/;
/** A top-level list entry; nested bullets are indented and so never match. */
const LIST_ITEM = /^(?:[*+-]|\d+\.)\s+/;
/** First bold span of an entry. It is the title when present and may wrap lines. */
const BOLD_SPAN = /\*\*([\s\S]+?)\*\*/;

/**
 * Parses the Markdown alternate of the Gemini API release notes.
 *
 * The docs moved to Google AI Studio, and the former ai.google.dev URL now
 * redirects to a client-rendered page whose HTML carries no entries at all.
 * That page advertises this `.md` representation through
 * `<link rel="alternate" type="text/markdown">`. Its shape is one
 * `## <date> {% id="mm-dd-yyyy" %}` heading per release day, each followed by
 * top-level list entries.
 */
export function parseGoogleChangelogMarkdown(markdown: string): RawAnnouncement[] {
  const sections = markdownSections(markdown, 2)
    .map((section) => {
      const dateText = cleanText(section.heading.replace(HEADING_TAG, ""), 80);
      const publishedAt = toIsoDate(dateText);
      if (!publishedAt) return undefined;
      return { id: HEADING_TAG.exec(section.heading)?.[1], dateText, publishedAt, body: section.body };
    })
    .filter((section): section is NonNullable<typeof section> => section !== undefined);
  if (sections.length === 0) throw new Error("Google Gemini changelog date sections were not found");

  const items: RawAnnouncement[] = [];
  for (const section of sections) {
    topLevelListItems(section.body).forEach((entry, entryIndex) => {
      const summary = plainText(entry, 600);
      if (!summary) return;
      const boldTitle = plainText(BOLD_SPAN.exec(entry)?.[1] ?? "", 180);
      const title = boldTitle || cleanText(summary.split(/[.!?](?:\s|$)/)[0] ?? summary, 180);
      const links = markdownLinks(entry, LINK_BASE_URL);
      // A model page is the canonical link for a release; any other link comes next.
      const href = links.find((link) => new URL(link).pathname.includes("/models/")) ?? links[0];
      const modelIdHints = markdownCodeValues(entry);
      const entryIdentity = modelIdHints.join("|") || href || title || String(entryIndex);
      items.push({
        key: `${section.id ?? section.dateText}/${entryIdentity}`,
        title,
        url: href ?? `${SOURCE_URL}#${section.id ?? "changelog"}`,
        publishedAt: section.publishedAt,
        summary,
        modelIdHints
      });
    });
  }
  if (items.length === 0) throw new Error("Google Gemini changelog entries were not found");
  return items;
}

/**
 * One entry per top-level list item. An item keeps its wrapped lines, nested
 * bullets, and blank-line-separated paragraphs. A non-list line at the left
 * margin (a group label such as `**API updates:**`) closes the current item
 * and is dropped: only list entries were announcements in the HTML version.
 */
function topLevelListItems(body: string): string[] {
  const items: string[] = [];
  let current: string[] | undefined;
  const closeCurrent = (): void => {
    const text = current?.join("\n").trim();
    if (text) items.push(text);
    current = undefined;
  };
  for (const line of body.split("\n")) {
    if (LIST_ITEM.test(line)) {
      closeCurrent();
      current = [line.replace(LIST_ITEM, "")];
    } else if (current && (line.trim() === "" || /^\s/.test(line))) {
      current.push(line);
    } else if (line.trim() !== "") {
      closeCurrent();
    }
  }
  closeCurrent();
  return items;
}

/**
 * Plain text of one entry. The shared stripMarkdown also deletes hyphens, which
 * are part of model ids here: `gemini-4-carbon` degraded to "gemini 4 carbon"
 * reads worse in the alert and makes id extraction report a bare "gemini 4"
 * as its own model. So only markup characters are dropped and hyphens stay.
 */
function plainText(markdown: string, maxLength: number): string {
  return cleanText(
    markdown
      .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
      .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
      // Nested list markers are structure, not text.
      .replace(/^[ \t]*(?:[*+-]|\d+\.)[ \t]+/gm, " ")
      // Dropped without a space, so "( `id` )" stays "(id)" and "Title**:" stays "Title:".
      .replace(/[`*]/g, "")
      .replace(/[|~]/g, " ")
      .replace(/\{%[^}]*%\}/g, " ")
      .replace(/<[^>]+>/g, " "),
    maxLength
  );
}

export const googleSource: ProviderSource = {
  id: "google",
  providerName: "Google",
  displayName: "Google Gemini API changelog",
  fetchUrl: FETCH_URL,
  accept: "text/markdown, text/plain;q=0.9",
  parse: parseGoogleChangelogMarkdown
};
