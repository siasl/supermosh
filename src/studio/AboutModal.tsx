import "./Studio.css";

import { Fragment, memo, type ReactNode, useEffect, useMemo } from "react";
import { Link } from "react-router-dom";

import readmeRaw from "../../README.md?raw";
import { CloseIcon } from "./Icons";

const REPO_URL = "https://github.com/siasl/supermosh#readme";

/** Parses inline Markdown (bold, inline code, links) into safe React nodes. */
const renderInline = (text: string): ReactNode[] => {
  const nodes: ReactNode[] = [];
  const tokenRe =
    /(\*\*[^*]+\*\*|`[^`]+`|\[[^\]]+\]\([^)]+\))/g;
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  let key = 0;

  while ((match = tokenRe.exec(text)) !== null) {
    if (match.index > lastIndex) {
      nodes.push(text.slice(lastIndex, match.index));
    }
    const token = match[0];
    if (token.startsWith("**") && token.endsWith("**")) {
      nodes.push(
        <strong key={key++}>{renderInline(token.slice(2, -2))}</strong>,
      );
    } else if (token.startsWith("`") && token.endsWith("`")) {
      nodes.push(
        <code key={key++} className="nle-readme-code nle-mono">
          {token.slice(1, -1)}
        </code>,
      );
    } else if (token.startsWith("[")) {
      const linkMatch = /^\[([^\]]+)\]\(([^)]+)\)$/.exec(token);
      if (linkMatch) {
        const [, label, rawHref] = linkMatch;
        const href = rawHref.startsWith("./")
          ? `https://github.com/siasl/supermosh/blob/nle-redesign/${rawHref.slice(2)}`
          : rawHref;
        nodes.push(
          <a
            key={key++}
            href={href}
            target="_blank"
            rel="noreferrer"
            className="nle-readme-link"
          >
            {renderInline(label)}
          </a>,
        );
      } else {
        nodes.push(token);
      }
    }
    lastIndex = match.index + token.length;
  }

  if (lastIndex < text.length) {
    nodes.push(text.slice(lastIndex));
  }
  return nodes;
};

type MarkdownBlock =
  | { type: "h1" | "h2" | "h3"; text: string }
  | { type: "quote"; text: string }
  | { type: "p"; text: string }
  | { type: "ul" | "ol"; items: string[] }
  | { type: "code"; content: string }
  | { type: "table"; headers: string[]; rows: string[][] };

const splitTableRow = (line: string): string[] =>
  line
    .trim()
    .replace(/^\|/, "")
    .replace(/\|$/, "")
    .split("|")
    .map((cell) => cell.trim());

const parseMarkdownBlocks = (raw: string): MarkdownBlock[] => {
  const lines = raw.replace(/\r\n/g, "\n").split("\n");
  const blocks: MarkdownBlock[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];
    const trimmed = line.trim();

    if (!trimmed) {
      i++;
      continue;
    }

    // Fenced code block
    if (trimmed.startsWith("```")) {
      const codeLines: string[] = [];
      i++;
      while (i < lines.length && !lines[i].trim().startsWith("```")) {
        codeLines.push(lines[i]);
        i++;
      }
      i++;
      blocks.push({ type: "code", content: codeLines.join("\n") });
      continue;
    }

    // Headings
    if (trimmed.startsWith("### ")) {
      blocks.push({ type: "h3", text: trimmed.slice(4) });
      i++;
      continue;
    }
    if (trimmed.startsWith("## ")) {
      blocks.push({ type: "h2", text: trimmed.slice(3) });
      i++;
      continue;
    }
    if (trimmed.startsWith("# ")) {
      blocks.push({ type: "h1", text: trimmed.slice(2) });
      i++;
      continue;
    }

    // Blockquote
    if (trimmed.startsWith("> ")) {
      const qLines: string[] = [];
      while (i < lines.length && lines[i].trim().startsWith("> ")) {
        qLines.push(lines[i].trim().slice(2));
        i++;
      }
      blocks.push({ type: "quote", text: qLines.join(" ") });
      continue;
    }

    // Table
    if (
      trimmed.startsWith("|") &&
      i + 1 < lines.length &&
      /^\|[\s:|-]+\|$/.test(lines[i + 1].trim())
    ) {
      const headers = splitTableRow(trimmed);
      i += 2;
      const rows: string[][] = [];
      while (i < lines.length && lines[i].trim().startsWith("|")) {
        rows.push(splitTableRow(lines[i]));
        i++;
      }
      blocks.push({ type: "table", headers, rows });
      continue;
    }

    // Unordered list
    if (/^[-*]\s+/.test(trimmed)) {
      const items: string[] = [];
      while (i < lines.length && /^\s*[-*]\s+/.test(lines[i])) {
        items.push(lines[i].trim().replace(/^[-*]\s+/, ""));
        i++;
      }
      blocks.push({ type: "ul", items });
      continue;
    }

    // Ordered list (with optional indented sub-bullets merged cleanly)
    if (/^\d+\.\s+/.test(trimmed)) {
      const items: string[] = [];
      while (i < lines.length) {
        const cur = lines[i];
        if (/^\d+\.\s+/.test(cur.trim())) {
          items.push(cur.trim().replace(/^\d+\.\s+/, ""));
          i++;
        } else if (/^\s+[-*]\s+/.test(cur) && items.length > 0) {
          items[items.length - 1] +=
            "\n" + cur.trim().replace(/^[-*]\s+/, "");
          i++;
        } else {
          break;
        }
      }
      blocks.push({ type: "ol", items });
      continue;
    }

    // Paragraph
    const pLines: string[] = [];
    while (
      i < lines.length &&
      lines[i].trim() !== "" &&
      !lines[i].trim().startsWith("#") &&
      !lines[i].trim().startsWith("> ") &&
      !lines[i].trim().startsWith("```") &&
      !lines[i].trim().startsWith("|") &&
      !/^[-*]\s+/.test(lines[i].trim()) &&
      !/^\d+\.\s+/.test(lines[i].trim())
    ) {
      pLines.push(lines[i].trim());
      i++;
    }
    blocks.push({ type: "p", text: pLines.join(" ") });
  }

  return blocks;
};

export const ReadmeContent = memo(function ReadmeContent() {
  const blocks = useMemo(() => parseMarkdownBlocks(readmeRaw), []);

  return (
    <article className="nle-readme">
      {blocks.map((block, idx) => {
        switch (block.type) {
          case "h1":
            return (
              <h1 key={idx} className="nle-readme-h1">
                {renderInline(block.text)}
              </h1>
            );
          case "h2":
            return (
              <h2 key={idx} className="nle-readme-h2">
                {renderInline(block.text)}
              </h2>
            );
          case "h3":
            return (
              <h3 key={idx} className="nle-readme-h3">
                {renderInline(block.text)}
              </h3>
            );
          case "quote":
            return (
              <blockquote key={idx} className="nle-readme-quote">
                {renderInline(block.text)}
              </blockquote>
            );
          case "p":
            return (
              <p key={idx} className="nle-readme-p">
                {renderInline(block.text)}
              </p>
            );
          case "code":
            return (
              <pre key={idx} className="nle-readme-pre nle-mono">
                <code>{block.content}</code>
              </pre>
            );
          case "ul":
            return (
              <ul key={idx} className="nle-readme-list">
                {block.items.map((item, j) => (
                  <li key={j}>{renderInline(item)}</li>
                ))}
              </ul>
            );
          case "ol":
            return (
              <ol key={idx} className="nle-readme-list nle-readme-ol">
                {block.items.map((item, j) => {
                  const [head, ...sub] = item.split("\n");
                  return (
                    <li key={j}>
                      {renderInline(head)}
                      {sub.length > 0 && (
                        <ul className="nle-readme-sublist">
                          {sub.map((s, k) => (
                            <li key={k}>{renderInline(s)}</li>
                          ))}
                        </ul>
                      )}
                    </li>
                  );
                })}
              </ol>
            );
          case "table":
            return (
              <div key={idx} className="nle-readme-table-wrap">
                <table className="nle-readme-table">
                  <thead>
                    <tr>
                      {block.headers.map((h, j) => (
                        <th key={j}>{renderInline(h)}</th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {block.rows.map((row, rIdx) => (
                      <tr key={rIdx}>
                        {row.map((cell, cIdx) => (
                          <td key={cIdx}>
                            <Fragment>{renderInline(cell)}</Fragment>
                          </td>
                        ))}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            );
        }
      })}
    </article>
  );
});

type AboutModalProps = {
  open: boolean;
  onClose: () => void;
};

export const AboutModal = memo(function AboutModal({
  open,
  onClose,
}: AboutModalProps) {
  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, onClose]);

  if (!open) return null;

  return (
    <div
      className="nle-modal-backdrop"
      role="presentation"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        className="nle-modal nle-modal-lg"
        role="dialog"
        aria-modal="true"
        aria-labelledby="about-modal-title"
      >
        <div className="nle-modal-header">
          <h2 id="about-modal-title" className="nle-modal-title">
            About Supermosh Studio
          </h2>
          <div className="nle-modal-header-actions">
            <a
              href={REPO_URL}
              target="_blank"
              rel="noreferrer"
              className="nle-btn nle-btn-xs"
            >
              Open on GitHub
            </a>
            <button
              type="button"
              className="nle-icon-btn"
              onClick={onClose}
              aria-label="Close about dialog"
            >
              <CloseIcon size={16} />
            </button>
          </div>
        </div>

        <div className="nle-modal-body nle-readme-scroll">
          <ReadmeContent />
        </div>
      </div>
    </div>
  );
});

export const AboutPage = () => (
  <div className="nle-shell nle-about-page">
    <header className="nle-topbar">
      <div className="nle-topbar-left">
        <Link to="/" className="nle-brand nle-brand-link">
          <span className="nle-brand-mark" aria-hidden="true" />
          <span>SUPERMOSH</span>
          <span className="nle-brand-sub">Studio</span>
        </Link>
      </div>
      <div className="nle-topbar-right">
        <a
          href={REPO_URL}
          target="_blank"
          rel="noreferrer"
          className="nle-btn nle-btn-sm"
        >
          Open on GitHub
        </a>
        <Link to="/" className="nle-btn nle-btn-sm nle-btn-primary">
          Open Editor
        </Link>
      </div>
    </header>
    <main className="nle-about-page-body">
      <div className="nle-about-card">
        <ReadmeContent />
      </div>
    </main>
  </div>
);
