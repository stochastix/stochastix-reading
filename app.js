"use strict";

(function (globalScope) {
  /* =========================================================================
     Configuration (zero secrets, zero API keys, zero editable Sheet IDs)
     ========================================================================= */
  const CONFIG = Object.freeze({
    // Google Sheets File -> Share -> Publish to web -> Public_List (CSV) feed URL.
    // Falls back gracefully to data/fallback.json if offline or unreachable.
    PUBLISHED_CSV_URL:
      "https://docs.google.com/spreadsheets/d/e/2PACX-1vQlNucEw885tIYF9UyWPkJBAdwwYf_g9OyCxtb2FLS0J4DDnzTWtRfILgtoqKTM7QMzCtHBWppbpgzr/pub?gid=0&single=true&output=csv",
    FALLBACK_JSON_URL: "./data/fallback.json",
    FETCH_TIMEOUT_MS: 8000,
    TOAST_DURATION_MS: 2800,
  });

  // Exact Public_List CSV Schema Contract (Columns A-X)
  const SCHEMA_COLUMNS = Object.freeze([
    "item_id",
    "date_added",
    "title",
    "authors",
    "edition",
    "isbn_13",
    "isbn_10",
    "asin",
    "publisher",
    "publication_date",
    "canonical_links",
    "amazon_url",
    "google_books_url",
    "discovery_channel",
    "discovery_context",
    "discovery_url",
    "notes",
    "cover_image_url",
    "public_extra_images",
    "bought",
    "acquisition_status",
    "format",
    "reading_status",
    "tags",
  ]);

  const SVG_NS = "http://www.w3.org/2000/svg";
  const SLUG_RE = /^[a-z0-9-]+$/;

  /* =========================================================================
     1. Full RFC-4180 State-Machine CSV Parser
     ========================================================================= */

  /**
   * Parse an RFC-4180 CSV string into a 2D array of field strings.
   * Preserves commas, escaped double-quotes (""), and multiline values inside
   * quoted fields, and handles CRLF, LF, CR line endings and UTF-8 BOM.
   *
   * @param {string} input
   * @returns {string[][]}
   */
  function parseCSV(input) {
    if (typeof input !== "string" || input.length === 0) {
      return [];
    }

    // Strip leading UTF-8 BOM if present
    const text = input.charCodeAt(0) === 0xfeff ? input.slice(1) : input;

    const START_FIELD = 0;
    const IN_UNQUOTED = 1;
    const IN_QUOTED = 2;
    const AFTER_QUOTE = 3;

    let state = START_FIELD;
    let field = "";
    let row = [];
    const rows = [];

    for (let i = 0; i < text.length; i += 1) {
      const ch = text[i];

      if (state === START_FIELD) {
        if (ch === '"') {
          state = IN_QUOTED;
        } else if (ch === ",") {
          row.push("");
        } else if (ch === "\r") {
          if (text[i + 1] === "\n") i += 1;
          if (row.length > 0) {
            row.push("");
            rows.push(row);
            row = [];
          }
        } else if (ch === "\n") {
          if (row.length > 0) {
            row.push("");
            rows.push(row);
            row = [];
          }
        } else {
          field += ch;
          state = IN_UNQUOTED;
        }
      } else if (state === IN_UNQUOTED) {
        if (ch === ",") {
          row.push(field);
          field = "";
          state = START_FIELD;
        } else if (ch === "\r") {
          if (text[i + 1] === "\n") i += 1;
          row.push(field);
          rows.push(row);
          field = "";
          row = [];
          state = START_FIELD;
        } else if (ch === "\n") {
          row.push(field);
          rows.push(row);
          field = "";
          row = [];
          state = START_FIELD;
        } else {
          field += ch;
        }
      } else if (state === IN_QUOTED) {
        if (ch === '"') {
          if (text[i + 1] === '"') {
            field += '"';
            i += 1;
          } else {
            state = AFTER_QUOTE;
          }
        } else {
          field += ch;
        }
      } else if (state === AFTER_QUOTE) {
        if (ch === ",") {
          row.push(field);
          field = "";
          state = START_FIELD;
        } else if (ch === "\r") {
          if (text[i + 1] === "\n") i += 1;
          row.push(field);
          rows.push(row);
          field = "";
          row = [];
          state = START_FIELD;
        } else if (ch === "\n") {
          row.push(field);
          rows.push(row);
          field = "";
          row = [];
          state = START_FIELD;
        } else {
          // Tolerate stray characters after a closing quote without crashing
          field += ch;
          state = IN_UNQUOTED;
        }
      }
    }

    // Flush final field / row at EOF
    if (state === IN_UNQUOTED || state === IN_QUOTED || state === AFTER_QUOTE) {
      row.push(field);
      rows.push(row);
    } else if (state === START_FIELD && row.length > 0) {
      row.push("");
      rows.push(row);
    }

    // Filter completely empty rows
    return rows.filter((r) => r.some((cell) => cell.trim() !== ""));
  }

  /**
   * Convert RFC-4180 CSV text using Row 1 snake_case headers into normalized book records.
   *
   * @param {string} csvText
   * @returns {object[]}
   */
  function csvToBooks(csvText) {
    const matrix = parseCSV(csvText);
    if (matrix.length < 2) {
      return [];
    }

    const headerRow = matrix[0].map((h) => h.trim().toLowerCase());
    const headerIndex = new Map();
    headerRow.forEach((name, idx) => {
      if (name && !headerIndex.has(name)) {
        headerIndex.set(name, idx);
      }
    });

    // Require at least item_id and title columns to treat payload as valid Public_List CSV
    if (!headerIndex.has("item_id") || !headerIndex.has("title")) {
      throw new Error("CSV payload is missing required schema headers (item_id, title).");
    }

    const books = [];
    for (let r = 1; r < matrix.length; r += 1) {
      const cells = matrix[r];
      const record = {};
      for (let c = 0; c < SCHEMA_COLUMNS.length; c += 1) {
        const col = SCHEMA_COLUMNS[c];
        const idx = headerIndex.get(col);
        record[col] = idx !== undefined && idx < cells.length ? cells[idx] : "";
      }
      const normalized = normalizeBook(record);
      if (normalized) {
        books.push(normalized);
      }
    }
    return books;
  }

  /* =========================================================================
     2. Strict Security & URL Validation Helpers
     ========================================================================= */

  /**
   * Validate an image URL strictly: must parse via new URL() and use https: only.
   * Rejects http:, javascript:, data:, blob:, credentials, and malformed inputs.
   *
   * @param {unknown} raw
   * @returns {string|null}
   */
  function validateImageUrl(raw) {
    if (typeof raw !== "string") return null;
    const trimmed = raw.trim();
    if (!trimmed) return null;
    try {
      const parsed = new URL(trimmed);
      if (parsed.protocol !== "https:") return null;
      if (!parsed.hostname || parsed.username || parsed.password) return null;
      return parsed.href;
    } catch {
      return null;
    }
  }

  /**
   * Validate an outbound anchor URL via new URL().
   * Allows https: by default, and http: strictly when allowLegacyHttp is true
   * (reserved solely for legacy publisher canonical_links).
   *
   * @param {unknown} raw
   * @param {{ allowLegacyHttp?: boolean }} [options]
   * @returns {string|null}
   */
  function validateOutboundUrl(raw, options) {
    if (typeof raw !== "string") return null;
    const trimmed = raw.trim();
    if (!trimmed) return null;
    const allowLegacyHttp = Boolean(options && options.allowLegacyHttp);
    try {
      const parsed = new URL(trimmed);
      const protocolOk =
        parsed.protocol === "https:" ||
        (allowLegacyHttp && parsed.protocol === "http:");
      if (!protocolOk) return null;
      if (!parsed.hostname || parsed.username || parsed.password) return null;
      return parsed.href;
    } catch {
      return null;
    }
  }

  /**
   * Validate the configured Google Sheets published CSV URL against allowed hosts.
   *
   * @param {unknown} raw
   * @returns {string|null}
   */
  function validatePublishedCsvUrl(raw) {
    const href = validateOutboundUrl(raw, { allowLegacyHttp: false });
    if (!href) return null;
    try {
      const host = new URL(href).hostname.toLowerCase();
      if (host === "docs.google.com" || host.endsWith(".googleusercontent.com")) {
        return href;
      }
      return null;
    } catch {
      return null;
    }
  }

  function parsePipeUrls(raw, validator) {
    if (typeof raw !== "string" || !raw.trim()) return [];
    const seen = new Set();
    const out = [];
    for (const part of raw.split("|")) {
      const valid = validator(part);
      if (valid && !seen.has(valid)) {
        seen.add(valid);
        out.push(valid);
      }
    }
    return out;
  }

  /* =========================================================================
     3. Schema Normalization, Monogram & Notes Formatting
     ========================================================================= */

  function cleanText(value) {
    return typeof value === "string" ? value.trim() : "";
  }

  function cleanMultiline(value) {
    if (typeof value !== "string") return "";
    return value.replace(/\r\n/g, "\n").replace(/\r/g, "\n").trim();
  }

  function slugifyFallback(value) {
    return cleanText(value)
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "");
  }

  function extractYear(dateStr) {
    const match = cleanText(dateStr).match(/\b(\d{4})\b/);
    return match ? Number(match[1]) : null;
  }

  function computeMonogram(title) {
    const cleaned = cleanText(title).replace(/^["'“”‘’(\[]+/, "");
    if (!cleaned) return "BK";
    const words = cleaned.split(/\s+/).filter(Boolean);
    const skipArticles = new Set(["the", "a", "an"]);
    const significant =
      words.length > 1 && skipArticles.has(words[0].toLowerCase())
        ? words.slice(1)
        : words;
    const first = (significant[0] || words[0] || "B").replace(/[^A-Za-z0-9]/g, "");
    const second = (significant[1] || "").replace(/[^A-Za-z0-9]/g, "");
    if (first && second) {
      return (first[0] + second[0]).toUpperCase();
    }
    return (first.slice(0, 2) || "BK").toUpperCase();
  }

  function computeToneIndex(slug) {
    let hash = 0;
    for (let i = 0; i < slug.length; i += 1) {
      hash = (hash * 31 + slug.charCodeAt(i)) >>> 0;
    }
    return hash % 6;
  }

  function normalizeBook(raw) {
    if (!raw || typeof raw !== "object") return null;

    const title = cleanText(raw.title);
    if (!title) return null;

    const rawId = cleanText(raw.item_id).toLowerCase();
    const item_id = SLUG_RE.test(rawId) ? rawId : slugifyFallback(rawId || title);
    if (!item_id) return null;

    const authors = cleanText(raw.authors);
    const edition = cleanText(raw.edition);
    const isbn_13 = cleanText(raw.isbn_13);
    const isbn_10 = cleanText(raw.isbn_10);
    const asin = cleanText(raw.asin);
    const publisher = cleanText(raw.publisher);
    const publication_date = cleanText(raw.publication_date);
    const date_added = cleanText(raw.date_added);
    const discovery_channel = cleanText(raw.discovery_channel);
    const discovery_context = cleanText(raw.discovery_context);
    const notes = cleanMultiline(raw.notes);
    const boughtRaw = cleanText(raw.bought);
    const bought = boughtRaw.toLowerCase() === "yes" ? "Yes" : "No";

    const acqRaw = cleanText(raw.acquisition_status);
    let acquisition_status = "Wishlist";
    if (/^bought$/i.test(acqRaw) || (acqRaw === "" && bought === "Yes")) {
      acquisition_status = "Bought";
    } else if (/^borrowed$/i.test(acqRaw)) {
      acquisition_status = "Borrowed";
    } else if (/^wishlist$/i.test(acqRaw)) {
      acquisition_status = "Wishlist";
    }

    const fmtRaw = cleanText(raw.format);
    let format = "";
    if (/^physical$/i.test(fmtRaw)) format = "Physical";
    else if (/^kindle$/i.test(fmtRaw)) format = "Kindle";
    else if (/^audiobook$/i.test(fmtRaw)) format = "Audiobook";
    else if (fmtRaw) format = fmtRaw;

    const readRaw = cleanText(raw.reading_status);
    let reading_status = "To Read";
    if (/^reading$/i.test(readRaw)) reading_status = "Reading";
    else if (/^finished$/i.test(readRaw)) reading_status = "Finished";
    else if (/^to\s*read$/i.test(readRaw)) reading_status = "To Read";

    const tagSet = new Set();
    for (const part of cleanText(raw.tags).split(",")) {
      const t = part.trim().toLowerCase();
      if (t) tagSet.add(t);
    }
    const tag_list = Array.from(tagSet);

    const canonical_link_list = parsePipeUrls(raw.canonical_links, (u) =>
      validateOutboundUrl(u, { allowLegacyHttp: true })
    );
    const amazon_href = validateOutboundUrl(raw.amazon_url, { allowLegacyHttp: false });
    const google_books_href = validateOutboundUrl(raw.google_books_url, {
      allowLegacyHttp: false,
    });
    const discovery_href = validateOutboundUrl(raw.discovery_url, {
      allowLegacyHttp: false,
    });
    const cover_href = validateImageUrl(raw.cover_image_url);
    const extra_image_hrefs = parsePipeUrls(raw.public_extra_images, validateImageUrl);

    const publication_year = extractYear(publication_date);
    const search_haystack = [
      title,
      authors,
      notes,
      discovery_context,
      tag_list.join(" "),
    ]
      .join("\n")
      .toLowerCase();

    return {
      item_id,
      date_added,
      title,
      authors,
      edition,
      isbn_13,
      isbn_10,
      asin,
      publisher,
      publication_date,
      publication_year,
      canonical_links: cleanText(raw.canonical_links),
      canonical_link_list,
      amazon_url: cleanText(raw.amazon_url),
      amazon_href,
      google_books_url: cleanText(raw.google_books_url),
      google_books_href,
      discovery_channel,
      discovery_context,
      discovery_url: cleanText(raw.discovery_url),
      discovery_href,
      notes,
      cover_image_url: cleanText(raw.cover_image_url),
      cover_href,
      public_extra_images: cleanText(raw.public_extra_images),
      extra_image_hrefs,
      bought,
      acquisition_status,
      format,
      reading_status,
      tags: tag_list.join(", "),
      tag_list,
      search_haystack,
      monogram: computeMonogram(title),
      tone_index: computeToneIndex(item_id),
    };
  }

  /**
   * Parse multiline notes into structured paragraphs and quotations.
   *
   * @param {string} notes
   * @returns {{ type: "quote" | "paragraph", lines: string[] }[]}
   */
  function parseNotesBlocks(notes) {
    const cleaned = cleanMultiline(notes);
    if (!cleaned) return [];

    const chunks = cleaned.split(/\n[ \t]*\n+/);
    const blocks = [];

    for (const chunk of chunks) {
      const trimmed = chunk.trim();
      if (!trimmed) continue;

      const rawLines = trimmed.split("\n");
      const isBlockquoteSyntax = rawLines.every((line) => /^\s*>/.test(line));
      const isWrappedQuote =
        (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) ||
        (trimmed.startsWith("\u201c") && trimmed.endsWith("\u201d") && trimmed.length >= 2);

      if (isBlockquoteSyntax) {
        const lines = rawLines.map((line) => line.replace(/^\s*>\s?/, ""));
        blocks.push({ type: "quote", lines });
      } else if (isWrappedQuote) {
        blocks.push({ type: "quote", lines: rawLines });
      } else {
        blocks.push({ type: "paragraph", lines: rawLines });
      }
    }

    return blocks;
  }

  /* =========================================================================
     4. Filtering, Sorting, Deep-Link & Share Helpers
     ========================================================================= */

  function matchesStatusFilter(book, filterKey) {
    switch (filterKey) {
      case "to_buy":
        return (
          book.acquisition_status === "Wishlist" ||
          (book.bought === "No" && book.acquisition_status !== "Borrowed")
        );
      case "bought":
        return book.acquisition_status === "Bought" || book.bought === "Yes";
      case "borrowed":
        return book.acquisition_status === "Borrowed";
      case "reading":
        return book.reading_status === "Reading";
      case "finished":
        return book.reading_status === "Finished";
      case "all":
      default:
        return true;
    }
  }

  function filterAndSortBooks(books, state) {
    const tokens = cleanText(state.query)
      .toLowerCase()
      .split(/\s+/)
      .filter(Boolean);

    const filtered = books.filter((book) => {
      if (!matchesStatusFilter(book, state.filter)) return false;
      if (state.tag && !book.tag_list.includes(state.tag)) return false;
      if (tokens.length > 0) {
        for (let i = 0; i < tokens.length; i += 1) {
          if (!book.search_haystack.includes(tokens[i])) return false;
        }
      }
      return true;
    });

    const dir = state.sortDir === "asc" ? 1 : -1;
    const collator = new Intl.Collator(undefined, { sensitivity: "base", numeric: true });

    filtered.sort((a, b) => {
      let cmp = 0;
      if (state.sortBy === "date_added") {
        cmp = a.date_added.localeCompare(b.date_added);
      } else if (state.sortBy === "title") {
        cmp = collator.compare(a.title, b.title);
      } else if (state.sortBy === "authors") {
        cmp = collator.compare(a.authors, b.authors);
      } else if (state.sortBy === "publication_year") {
        const ay = a.publication_year;
        const by = b.publication_year;
        if (ay === null && by === null) cmp = 0;
        else if (ay === null) return 1;
        else if (by === null) return -1;
        else cmp = ay - by;
      }

      if (cmp !== 0) return cmp * dir;
      return collator.compare(a.title, b.title);
    });

    return filtered;
  }

  function extractItemIdFromHash(hash) {
    if (typeof hash !== "string") return null;
    const match = hash.match(/^#book\/([^/?#]+)$/);
    if (!match) return null;
    try {
      const decoded = decodeURIComponent(match[1]).trim().toLowerCase();
      return SLUG_RE.test(decoded) ? decoded : null;
    } catch {
      return null;
    }
  }

  function buildShareUrl(itemId, locationObj) {
    const loc = locationObj || window.location;
    return loc.origin + loc.pathname + "#book/" + encodeURIComponent(itemId);
  }

  function labelForCanonicalLink(href, index, total) {
    try {
      const host = new URL(href).hostname.replace(/^www\./i, "").toLowerCase();
      if (host === "openlibrary.org" || host.endsWith(".openlibrary.org")) {
        return "Open Library";
      }
      if (total === 1) return "Canonical Page";
      return host;
    } catch {
      return total === 1 ? "Canonical Page" : "Canonical Page " + (index + 1);
    }
  }

  function labelForAmazonLink(href) {
    try {
      const host = new URL(href).hostname.toLowerCase();
      if (host === "amazon.in" || host.endsWith(".amazon.in")) return "Amazon India";
      return "Amazon";
    } catch {
      return "Amazon";
    }
  }

  /* =========================================================================
     5. Safe DOM Construction Utilities (Strict createElement / textContent)
     ========================================================================= */

  function createSvgIcon(kind) {
    const svg = document.createElementNS(SVG_NS, "svg");
    svg.setAttribute("viewBox", "0 0 16 16");
    svg.setAttribute("width", "14");
    svg.setAttribute("height", "14");
    svg.setAttribute("aria-hidden", "true");

    if (kind === "share") {
      const points = [
        [12, 3.5],
        [4, 8],
        [12, 12.5],
      ];
      for (const [cx, cy] of points) {
        const c = document.createElementNS(SVG_NS, "circle");
        c.setAttribute("cx", String(cx));
        c.setAttribute("cy", String(cy));
        c.setAttribute("r", "1.75");
        c.setAttribute("fill", "none");
        c.setAttribute("stroke", "currentColor");
        c.setAttribute("stroke-width", "1.4");
        svg.appendChild(c);
      }
      const p = document.createElementNS(SVG_NS, "path");
      p.setAttribute("d", "M5.6 7.1l4.8-2.7M5.6 8.9l4.8 2.7");
      p.setAttribute("fill", "none");
      p.setAttribute("stroke", "currentColor");
      p.setAttribute("stroke-width", "1.4");
      svg.appendChild(p);
    } else if (kind === "external") {
      const p = document.createElementNS(SVG_NS, "path");
      p.setAttribute("d", "M6.5 3.5H4a1 1 0 0 0-1 1V12a1 1 0 0 0 1 1h7.5a1 1 0 0 0 1-1V9.5M9 3h4v4M13 3L7.5 8.5");
      p.setAttribute("fill", "none");
      p.setAttribute("stroke", "currentColor");
      p.setAttribute("stroke-width", "1.4");
      p.setAttribute("stroke-linecap", "round");
      p.setAttribute("stroke-linejoin", "round");
      svg.appendChild(p);
    } else if (kind === "notes") {
      const p = document.createElementNS(SVG_NS, "path");
      p.setAttribute("d", "M3.5 4h9M3.5 8h9M3.5 12h6");
      p.setAttribute("fill", "none");
      p.setAttribute("stroke", "currentColor");
      p.setAttribute("stroke-width", "1.4");
      p.setAttribute("stroke-linecap", "round");
      svg.appendChild(p);
    }

    return svg;
  }

  function createMonogramNode(book) {
    const box = document.createElement("div");
    box.className = "cover-monogram";
    box.dataset.tone = String(book.tone_index);
    box.setAttribute("aria-hidden", "true");

    const letters = document.createElement("span");
    letters.className = "cover-monogram-letters";
    letters.textContent = book.monogram;
    box.appendChild(letters);

    if (book.publication_year) {
      const yr = document.createElement("span");
      yr.className = "cover-monogram-year";
      yr.textContent = String(book.publication_year);
      box.appendChild(yr);
    }

    return box;
  }

  function createCoverNode(book, options) {
    const opts = options || {};
    const frame = document.createElement("div");
    frame.className = opts.extraClass ? "cover-frame " + opts.extraClass : "cover-frame";

    if (!book.cover_href) {
      frame.appendChild(createMonogramNode(book));
      return frame;
    }

    const img = document.createElement("img");
    img.className = "cover-img";
    img.src = book.cover_href;
    img.alt = opts.decorative ? "" : "Cover of " + book.title;
    img.width = opts.width || 54;
    img.height = opts.height || 81;
    img.loading = opts.eager ? "eager" : "lazy";
    img.decoding = "async";
    img.referrerPolicy = "no-referrer";

    const replaceWithMonogram = () => {
      if (img.parentNode === frame) {
        frame.replaceChildren(createMonogramNode(book));
      }
    };

    img.addEventListener("error", replaceWithMonogram, { once: true });
    // Open Library returns a 1x1 transparent GIF for missing covers
    img.addEventListener(
      "load",
      () => {
        if (img.naturalWidth <= 1 || img.naturalHeight <= 1) {
          replaceWithMonogram();
        }
      },
      { once: true }
    );

    frame.appendChild(img);
    return frame;
  }

  function createOwnershipBadge(book) {
    const badge = document.createElement("span");
    badge.className = "ownership-badge";

    const statusKey = book.acquisition_status.toLowerCase();
    badge.dataset.status = statusKey;

    const primary = document.createElement("span");
    primary.textContent = book.acquisition_status;
    badge.appendChild(primary);

    if (book.format && (book.acquisition_status === "Bought" || book.acquisition_status === "Borrowed")) {
      const sep = document.createElement("span");
      sep.setAttribute("aria-hidden", "true");
      sep.textContent = "\u00b7";
      badge.appendChild(sep);

      const fmt = document.createElement("span");
      fmt.className = "format-pill";
      fmt.textContent = book.format;
      badge.appendChild(fmt);
    }

    return badge;
  }

  function createReadingIndicator(book) {
    const indicator = document.createElement("span");
    indicator.className = "progress-indicator";
    indicator.dataset.reading = book.reading_status.toLowerCase().replace(/\s+/g, "-");

    const dot = document.createElement("span");
    dot.className = "progress-dot";
    dot.setAttribute("aria-hidden", "true");
    indicator.appendChild(dot);

    const text = document.createElement("span");
    text.textContent = book.reading_status;
    indicator.appendChild(text);

    return indicator;
  }

  function createExternalAnchor(href, label, isPrimary) {
    const a = document.createElement("a");
    a.className = "ext-link";
    a.href = href;
    a.target = "_blank";
    a.rel = "noopener noreferrer";
    if (isPrimary) {
      a.dataset.primary = "true";
    }

    const span = document.createElement("span");
    span.textContent = label;
    a.appendChild(span);
    a.appendChild(createSvgIcon("external"));
    return a;
  }

  /* =========================================================================
     6. Browser Application Controller
     ========================================================================= */

  function initBrowserApp() {
    const dom = {
      statTotal: document.getElementById("stat-total"),
      statReading: document.getElementById("stat-reading"),
      statFinished: document.getElementById("stat-finished"),
      sourceBadge: document.getElementById("source-badge"),
      searchInput: document.getElementById("search-input"),
      searchShortcut: document.getElementById("search-shortcut"),
      searchClear: document.getElementById("search-clear"),
      sortSelect: document.getElementById("sort-select"),
      sortDirBtn: document.getElementById("sort-dir-btn"),
      filterPills: document.getElementById("filter-pills"),
      tagStrip: document.getElementById("tag-strip"),
      resultsSummary: document.getElementById("results-summary"),
      resetFiltersBtn: document.getElementById("reset-filters-btn"),
      bookList: document.getElementById("book-list"),
      emptyState: document.getElementById("empty-state"),
      emptyResetBtn: document.getElementById("empty-reset-btn"),
      footerStatus: document.getElementById("footer-status"),
      drawer: document.getElementById("book-drawer"),
      drawerKicker: document.getElementById("drawer-kicker"),
      drawerBody: document.getElementById("drawer-body"),
      drawerShareBtn: document.getElementById("drawer-share-btn"),
      drawerShareLabel: document.getElementById("drawer-share-label"),
      drawerCloseBtn: document.getElementById("drawer-close-btn"),
      toast: document.getElementById("toast"),
      toastMessage: document.getElementById("toast-message"),
      toastClose: document.getElementById("toast-close"),
      srAnnouncer: document.getElementById("sr-announcer"),
    };

    const state = {
      books: [],
      bookById: new Map(),
      filter: "all",
      tag: "",
      query: "",
      sortBy: "date_added",
      sortDir: "desc",
      activeBookId: null,
      dataSource: "loading",
      toastTimer: null,
      drawerShareTimer: null,
      highlightTimer: null,
    };

    /* -----------------------------------------------------------------------
       Accessible Toast Notification (popover="manual" + graceful fallback)
       ----------------------------------------------------------------------- */

    const supportsPopover =
      typeof HTMLElement !== "undefined" &&
      typeof HTMLElement.prototype.showPopover === "function";

    function announceForScreenReaders(message) {
      if (typeof document.ariaNotify === "function") {
        try {
          document.ariaNotify(message);
          return;
        } catch {
          // Fall through to live region
        }
      }
      if (dom.srAnnouncer) {
        dom.srAnnouncer.textContent = "";
        window.requestAnimationFrame(() => {
          dom.srAnnouncer.textContent = message;
        });
      }
    }

    function hideToast() {
      if (state.toastTimer) {
        clearTimeout(state.toastTimer);
        state.toastTimer = null;
      }
      if (!dom.toast) return;
      if (supportsPopover) {
        if (dom.toast.matches(":popover-open")) {
          dom.toast.hidePopover();
        }
      } else {
        dom.toast.removeAttribute("data-open");
      }
    }

    function scheduleToastDismiss() {
      if (state.toastTimer) clearTimeout(state.toastTimer);
      state.toastTimer = window.setTimeout(() => {
        // Pause auto-dismiss while keyboard focus is inside the toast
        if (dom.toast && dom.toast.contains(document.activeElement)) {
          scheduleToastDismiss();
          return;
        }
        hideToast();
      }, CONFIG.TOAST_DURATION_MS);
    }

    function showToast(message) {
      if (!dom.toast || !dom.toastMessage) return;
      dom.toastMessage.textContent = message;
      announceForScreenReaders(message);

      if (supportsPopover) {
        // Re-promote to top of top-layer stack (even above an open modal drawer)
        if (dom.toast.matches(":popover-open")) {
          dom.toast.hidePopover();
        }
        dom.toast.showPopover();
      } else {
        dom.toast.setAttribute("data-open", "true");
      }

      scheduleToastDismiss();
    }

    if (dom.toastClose && !supportsPopover) {
      dom.toastClose.addEventListener("click", hideToast);
    }

    /* -----------------------------------------------------------------------
       Native Chrome Share & Clipboard Copy Fallback
       ----------------------------------------------------------------------- */

    async function copyToClipboard(text) {
      if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
        await navigator.clipboard.writeText(text);
        return true;
      }
      // Fallback for non-secure local preview contexts without navigator.clipboard
      const area = document.createElement("textarea");
      area.value = text;
      area.setAttribute("readonly", "");
      area.className = "sr-only";
      document.body.appendChild(area);
      area.select();
      let copied = false;
      try {
        copied = document.execCommand("copy");
      } finally {
        area.remove();
      }
      return copied;
    }

    async function shareBook(book, options) {
      const opts = options || {};
      const shareUrl = buildShareUrl(book.item_id);
      const authorPart = book.authors || "Unknown Author";
      const payload = {
        title: `${book.title} - ${authorPart}`,
        text: `${book.title} by ${authorPart}`,
        url: shareUrl,
      };

      if (typeof navigator.share === "function") {
        try {
          await navigator.share(payload);
          return;
        } catch (err) {
          if (err && err.name === "AbortError") {
            return;
          }
          // Fall through to clipboard copy on non-abort share failures
        }
      }

      try {
        const copied = await copyToClipboard(shareUrl);
        if (copied) {
          showToast("Link copied");
          if (opts.fromDrawer && dom.drawerShareLabel) {
            dom.drawerShareLabel.textContent = "Copied";
            if (state.drawerShareTimer) clearTimeout(state.drawerShareTimer);
            state.drawerShareTimer = window.setTimeout(() => {
              dom.drawerShareLabel.textContent = "Share";
            }, 1800);
          }
        } else {
          showToast("Could not copy link");
        }
      } catch {
        showToast("Could not copy link");
      }
    }

    /* -----------------------------------------------------------------------
       Modal Detail Drawer (<dialog>) with Top-Layer Exit & Light-Dismiss Fallbacks
       ----------------------------------------------------------------------- */

    function supportsNativeTopLayerExit() {
      return Boolean(window.CSS && typeof window.CSS.supports === "function" && window.CSS.supports("overlay", "auto"));
    }

    function resetUrlHash() {
      const cleanUrl = window.location.pathname + window.location.search;
      if (window.location.hash) {
        window.history.replaceState(null, "", cleanUrl);
      }
    }

    async function closeDrawer(options) {
      const opts = options || {};
      if (!dom.drawer || !dom.drawer.open) {
        if (!opts.preserveHash) resetUrlHash();
        state.activeBookId = null;
        return;
      }

      if (!supportsNativeTopLayerExit()) {
        if (dom.drawer.hasAttribute("data-closing")) return;
        dom.drawer.setAttribute("data-closing", "");
        const animations =
          typeof dom.drawer.getAnimations === "function"
            ? dom.drawer.getAnimations({ subtree: true })
            : [];
        if (animations.length > 0) {
          await Promise.race([
            Promise.allSettled(animations.map((a) => a.finished)),
            new Promise((resolve) => window.setTimeout(resolve, 400)),
          ]);
        }
        if (!dom.drawer.hasAttribute("data-closing")) return;
        dom.drawer.removeAttribute("data-closing");
      }

      dom.drawer.close();
      state.activeBookId = null;
      if (!opts.preserveHash) {
        resetUrlHash();
      }
    }

    function renderDrawerContent(book) {
      dom.drawerKicker.textContent = book.date_added
        ? "Added " + book.date_added
        : "Catalog Entry";
      dom.drawerShareLabel.textContent = "Share";
      dom.drawerShareBtn.setAttribute("aria-label", "Share " + book.title);

      const frag = document.createDocumentFragment();

      // 1. Hero header (cover + title + authors + edition + badges)
      const hero = document.createElement("div");
      hero.className = "drawer-hero";
      hero.appendChild(
        createCoverNode(book, {
          extraClass: "drawer-cover",
          width: 88,
          height: 132,
          eager: true,
        })
      );

      const headingGroup = document.createElement("div");
      headingGroup.className = "drawer-heading-group";

      // Level-1 heading inside modal dialog per accessibility guidance
      const h1 = document.createElement("h1");
      h1.id = "drawer-title";
      h1.className = "drawer-title";
      h1.textContent = book.title;
      headingGroup.appendChild(h1);

      if (book.authors) {
        const authorsEl = document.createElement("p");
        authorsEl.className = "drawer-authors";
        authorsEl.textContent = book.authors;
        headingGroup.appendChild(authorsEl);
      }

      if (book.edition) {
        const edEl = document.createElement("p");
        edEl.className = "drawer-edition";
        edEl.textContent = book.edition;
        headingGroup.appendChild(edEl);
      }

      const badges = document.createElement("div");
      badges.className = "drawer-badges";
      badges.appendChild(createOwnershipBadge(book));
      badges.appendChild(createReadingIndicator(book));
      headingGroup.appendChild(badges);

      hero.appendChild(headingGroup);
      frag.appendChild(hero);

      // 2. Outbound action links
      const outboundLinks = [];
      if (book.amazon_href) {
        outboundLinks.push({
          href: book.amazon_href,
          label: labelForAmazonLink(book.amazon_href),
          primary: true,
        });
      }
      if (book.google_books_href) {
        outboundLinks.push({
          href: book.google_books_href,
          label: "Google Books",
          primary: false,
        });
      }
      book.canonical_link_list.forEach((href, idx) => {
        outboundLinks.push({
          href,
          label: labelForCanonicalLink(href, idx, book.canonical_link_list.length),
          primary: false,
        });
      });
      if (book.discovery_href) {
        outboundLinks.push({
          href: book.discovery_href,
          label: "Discovery Source",
          primary: false,
        });
      }

      if (outboundLinks.length > 0) {
        const linkSection = document.createElement("section");
        linkSection.className = "drawer-section";

        const heading = document.createElement("h2");
        heading.className = "drawer-section-title";
        heading.textContent = "Links";
        linkSection.appendChild(heading);

        const linksRow = document.createElement("div");
        linksRow.className = "drawer-links";
        for (const link of outboundLinks) {
          linksRow.appendChild(createExternalAnchor(link.href, link.label, link.primary));
        }
        linkSection.appendChild(linksRow);
        frag.appendChild(linkSection);
      }

      // 3. Discovery Provenance
      if (book.discovery_channel || book.discovery_context) {
        const provSection = document.createElement("section");
        provSection.className = "drawer-section";

        const heading = document.createElement("h2");
        heading.className = "drawer-section-title";
        heading.textContent = "Discovery Provenance";
        provSection.appendChild(heading);

        const card = document.createElement("div");
        card.className = "provenance-card";

        if (book.discovery_channel) {
          const channel = document.createElement("span");
          channel.className = "provenance-channel";
          channel.textContent = book.discovery_channel;
          card.appendChild(channel);
        }

        if (book.discovery_context) {
          const ctx = document.createElement("p");
          ctx.className = "provenance-text";
          ctx.textContent = book.discovery_context;
          card.appendChild(ctx);
        }

        provSection.appendChild(card);
        frag.appendChild(provSection);
      }

      // 4. Notes & Quotations (omitted cleanly when empty)
      const noteBlocks = parseNotesBlocks(book.notes);
      if (noteBlocks.length > 0) {
        const notesSection = document.createElement("section");
        notesSection.className = "drawer-section";

        const heading = document.createElement("h2");
        heading.className = "drawer-section-title";
        heading.textContent = "Notes & Excerpts";
        notesSection.appendChild(heading);

        const notesWrap = document.createElement("div");
        notesWrap.className = "notes-content";

        for (const block of noteBlocks) {
          const container =
            block.type === "quote"
              ? document.createElement("blockquote")
              : document.createElement("p");
          container.className = block.type === "quote" ? "note-quote" : "note-paragraph";

          block.lines.forEach((line, idx) => {
            if (idx > 0) {
              container.appendChild(document.createElement("br"));
            }
            container.appendChild(document.createTextNode(line));
          });

          notesWrap.appendChild(container);
        }

        notesSection.appendChild(notesWrap);
        frag.appendChild(notesSection);
      }

      // 5. Optional Extra Images Gallery
      if (book.extra_image_hrefs.length > 0) {
        const gallerySection = document.createElement("section");
        gallerySection.className = "drawer-section";

        const heading = document.createElement("h2");
        heading.className = "drawer-section-title";
        heading.textContent = "Additional Images";
        gallerySection.appendChild(heading);

        const gallery = document.createElement("div");
        gallery.className = "extra-gallery";

        book.extra_image_hrefs.forEach((href, index) => {
          const fig = document.createElement("figure");
          fig.className = "extra-figure";

          const a = document.createElement("a");
          a.className = "extra-link";
          a.href = href;
          a.target = "_blank";
          a.rel = "noopener noreferrer";
          a.setAttribute(
            "aria-label",
            `Open image ${index + 1} for ${book.title} in a new tab`
          );

          const img = document.createElement("img");
          img.className = "extra-img";
          img.src = href;
          img.alt = `${book.title} — image ${index + 1}`;
          img.loading = "lazy";
          img.decoding = "async";
          img.referrerPolicy = "no-referrer";

          const removeBroken = () => {
            fig.remove();
            if (gallery.childElementCount === 0) {
              gallerySection.remove();
            }
          };

          img.addEventListener("error", removeBroken, { once: true });
          img.addEventListener(
            "load",
            () => {
              if (img.naturalWidth <= 1 || img.naturalHeight <= 1) {
                removeBroken();
              }
            },
            { once: true }
          );

          a.appendChild(img);
          fig.appendChild(a);
          gallery.appendChild(fig);
        });

        gallerySection.appendChild(gallery);
        frag.appendChild(gallerySection);
      }

      // 6. Full Bibliographic Metadata
      const bibEntries = [
        { label: "Publisher", value: book.publisher, mono: false },
        { label: "Published", value: book.publication_date, mono: true },
        { label: "Edition", value: book.edition, mono: false },
        { label: "ISBN-13", value: book.isbn_13, mono: true },
        { label: "ISBN-10", value: book.isbn_10, mono: true },
        { label: "ASIN", value: book.asin, mono: true },
        { label: "Date Added", value: book.date_added, mono: true },
        { label: "Bought", value: book.bought, mono: false },
      ].filter((entry) => entry.value);

      if (bibEntries.length > 0) {
        const bibSection = document.createElement("section");
        bibSection.className = "drawer-section";

        const heading = document.createElement("h2");
        heading.className = "drawer-section-title";
        heading.textContent = "Bibliographic Details";
        bibSection.appendChild(heading);

        const dl = document.createElement("dl");
        dl.className = "bib-grid";

        for (const entry of bibEntries) {
          const item = document.createElement("div");
          item.className = "bib-item";

          const dt = document.createElement("dt");
          dt.className = "bib-label";
          dt.textContent = entry.label;

          const dd = document.createElement("dd");
          dd.className = "bib-value";
          if (entry.mono) dd.dataset.mono = "true";
          dd.textContent = entry.value;

          item.appendChild(dt);
          item.appendChild(dd);
          dl.appendChild(item);
        }

        bibSection.appendChild(dl);
        frag.appendChild(bibSection);
      }

      // 7. Tags (clickable to filter shelf)
      if (book.tag_list.length > 0) {
        const tagSection = document.createElement("section");
        tagSection.className = "drawer-section";

        const heading = document.createElement("h2");
        heading.className = "drawer-section-title";
        heading.textContent = "Tags";
        tagSection.appendChild(heading);

        const tagsWrap = document.createElement("div");
        tagsWrap.className = "drawer-tags";

        for (const tag of book.tag_list) {
          const btn = document.createElement("button");
          btn.type = "button";
          btn.className = "drawer-tag-btn";
          btn.textContent = "#" + tag;
          btn.addEventListener("click", () => {
            state.tag = tag;
            closeDrawer();
            render();
          });
          tagsWrap.appendChild(btn);
        }

        tagSection.appendChild(tagsWrap);
        frag.appendChild(tagSection);
      }

      dom.drawerBody.replaceChildren(frag);
      dom.drawerBody.scrollTop = 0;
    }

    function openDrawerForBook(book, options) {
      const opts = options || {};
      if (!book || !dom.drawer) return;

      state.activeBookId = book.item_id;
      renderDrawerContent(book);

      if (opts.scrollToRow) {
        scrollToAndHighlightRow(book.item_id);
      }

      if (!opts.fromHash) {
        const targetHash = "#book/" + encodeURIComponent(book.item_id);
        if (window.location.hash !== targetHash) {
          window.history.replaceState(
            null,
            "",
            window.location.pathname + window.location.search + targetHash
          );
        }
      }

      dom.drawer.removeAttribute("data-closing");
      if (!dom.drawer.open) {
        dom.drawer.showModal();
      }
    }

    function scrollToAndHighlightRow(itemId) {
      const rows = dom.bookList.querySelectorAll(".book-row");
      let targetRow = null;
      for (const row of rows) {
        if (row.dataset.itemId === itemId) {
          targetRow = row;
          break;
        }
      }
      if (!targetRow) return;

      const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
      targetRow.scrollIntoView({
        behavior: reduced ? "auto" : "smooth",
        block: "center",
      });
      targetRow.dataset.highlight = "true";
      if (state.highlightTimer) clearTimeout(state.highlightTimer);
      state.highlightTimer = window.setTimeout(() => {
        delete targetRow.dataset.highlight;
      }, 2200);
    }

    function syncFromHash() {
      const itemId = extractItemIdFromHash(window.location.hash);
      if (!itemId) {
        if (dom.drawer && dom.drawer.open) {
          closeDrawer({ preserveHash: true });
        }
        return;
      }

      const book = state.bookById.get(itemId);
      if (!book) return;

      // Ensure row exists in the current list if possible so scroll-to-item lands cleanly
      const currentlyRendered = Array.from(dom.bookList.children).some(
        (el) => el.dataset && el.dataset.itemId === itemId
      );
      if (!currentlyRendered && (state.filter !== "all" || state.tag || state.query)) {
        state.filter = "all";
        state.tag = "";
        state.query = "";
        dom.searchInput.value = "";
        render();
      }

      openDrawerForBook(book, { fromHash: true, scrollToRow: true });
    }

    // Dialog controls & fallbacks
    dom.drawerCloseBtn.addEventListener("click", () => {
      closeDrawer();
    });

    dom.drawerShareBtn.addEventListener("click", () => {
      const book = state.activeBookId ? state.bookById.get(state.activeBookId) : null;
      if (book) shareBook(book, { fromDrawer: true });
    });

    dom.drawer.addEventListener("cancel", (event) => {
      if (!supportsNativeTopLayerExit()) {
        event.preventDefault();
        closeDrawer();
      }
    });

    dom.drawer.addEventListener("close", () => {
      dom.drawer.returnValue = "";
      state.activeBookId = null;
      resetUrlHash();
    });

    // Light-dismiss fallback for browsers without native <dialog closedby="any">
    if (!("closedBy" in HTMLDialogElement.prototype)) {
      const isOutsideDialog = (event, dialog) => {
        const r = dialog.getBoundingClientRect();
        return (
          event.clientX < r.left ||
          event.clientX > r.right ||
          event.clientY < r.top ||
          event.clientY > r.bottom
        );
      };
      let pressedOutside = false;
      dom.drawer.addEventListener("pointerdown", (event) => {
        pressedOutside = isOutsideDialog(event, dom.drawer);
      });
      dom.drawer.addEventListener("pointerup", (event) => {
        if (pressedOutside && isOutsideDialog(event, dom.drawer)) {
          closeDrawer();
        }
        pressedOutside = false;
      });
    }

    /* -----------------------------------------------------------------------
       Shelf Rendering (Pure DOM Nodes)
       ----------------------------------------------------------------------- */

    function updateMastheadAndCounts() {
      const total = state.books.length;
      let toBuy = 0;
      let bought = 0;
      let borrowed = 0;
      let reading = 0;
      let finished = 0;

      for (const b of state.books) {
        if (matchesStatusFilter(b, "to_buy")) toBuy += 1;
        if (matchesStatusFilter(b, "bought")) bought += 1;
        if (matchesStatusFilter(b, "borrowed")) borrowed += 1;
        if (matchesStatusFilter(b, "reading")) reading += 1;
        if (matchesStatusFilter(b, "finished")) finished += 1;
      }

      dom.statTotal.textContent = total === 1 ? "1 book" : `${total} books`;
      dom.statReading.textContent = `${reading} reading`;
      dom.statFinished.textContent = `${finished} finished`;

      const counts = {
        all: total,
        to_buy: toBuy,
        bought,
        borrowed,
        reading,
        finished,
      };

      const countEls = dom.filterPills.querySelectorAll("[data-count-for]");
      for (const el of countEls) {
        const key = el.dataset.countFor;
        if (Object.prototype.hasOwnProperty.call(counts, key)) {
          el.textContent = String(counts[key]);
        }
      }
    }

    function renderTagStrip() {
      const freq = new Map();
      for (const book of state.books) {
        for (const tag of book.tag_list) {
          freq.set(tag, (freq.get(tag) || 0) + 1);
        }
      }

      const sortedTags = Array.from(freq.entries()).sort((a, b) => {
        if (b[1] !== a[1]) return b[1] - a[1];
        return a[0].localeCompare(b[0]);
      });

      if (sortedTags.length === 0) {
        dom.tagStrip.hidden = true;
        dom.tagStrip.replaceChildren();
        return;
      }

      const frag = document.createDocumentFragment();
      const label = document.createElement("span");
      label.className = "tag-strip-label";
      label.textContent = "Tags";
      frag.appendChild(label);

      for (const [tag, count] of sortedTags) {
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "tag-chip";
        btn.dataset.tag = tag;
        btn.setAttribute("aria-pressed", String(state.tag === tag));
        btn.textContent = `#${tag} (${count})`;
        btn.addEventListener("click", () => {
          state.tag = state.tag === tag ? "" : tag;
          render();
        });
        frag.appendChild(btn);
      }

      dom.tagStrip.replaceChildren(frag);
      dom.tagStrip.hidden = false;
    }

    function createBookRow(book, index) {
      const li = document.createElement("li");
      li.className = "book-row";
      li.dataset.itemId = book.item_id;

      // Cover thumbnail (eager for first 4 above-the-fold items, lazy for rest)
      li.appendChild(
        createCoverNode(book, {
          width: 54,
          height: 81,
          eager: index < 4,
          decorative: true,
        })
      );

      // Editorial body column
      const body = document.createElement("div");
      body.className = "book-body";

      const titleHeading = document.createElement("h2");
      titleHeading.className = "book-title";

      const titleBtn = document.createElement("button");
      titleBtn.type = "button";
      titleBtn.className = "book-title-btn";
      titleBtn.textContent = book.title;
      titleBtn.addEventListener("click", (event) => {
        event.stopPropagation();
        openDrawerForBook(book);
      });
      titleHeading.appendChild(titleBtn);
      body.appendChild(titleHeading);

      if (book.authors) {
        const authors = document.createElement("p");
        authors.className = "book-authors";
        authors.textContent = book.authors;
        body.appendChild(authors);
      }

      const pubParts = [];
      if (book.publication_year) pubParts.push(String(book.publication_year));
      if (book.publisher) pubParts.push(book.publisher);
      if (pubParts.length > 0) {
        const pub = document.createElement("p");
        pub.className = "book-publine";
        pub.textContent = pubParts.join(" \u00b7 ");
        body.appendChild(pub);
      }

      const metaRow = document.createElement("div");
      metaRow.className = "book-meta-row";
      metaRow.appendChild(createOwnershipBadge(book));
      metaRow.appendChild(createReadingIndicator(book));

      if (book.notes) {
        const notesTag = document.createElement("span");
        notesTag.className = "notes-indicator";
        notesTag.title = "Has personal notes or excerpts";
        notesTag.appendChild(createSvgIcon("notes"));
        const notesLabel = document.createElement("span");
        notesLabel.textContent = "Notes";
        notesTag.appendChild(notesLabel);
        metaRow.appendChild(notesTag);
      }

      body.appendChild(metaRow);
      li.appendChild(body);

      // Quick Share trigger
      const shareBtn = document.createElement("button");
      shareBtn.type = "button";
      shareBtn.className = "row-share-btn";
      shareBtn.setAttribute("aria-label", `Share ${book.title}`);
      shareBtn.title = `Share ${book.title}`;
      shareBtn.appendChild(createSvgIcon("share"));
      shareBtn.addEventListener("click", (event) => {
        event.stopPropagation();
        shareBook(book);
      });
      li.appendChild(shareBtn);

      // Clicking anywhere on the row (outside Share button) opens the detail drawer
      li.addEventListener("click", (event) => {
        const selection = window.getSelection ? String(window.getSelection()) : "";
        if (selection) return;
        if (event.target.closest("button, a")) return;
        openDrawerForBook(book);
      });

      return li;
    }

    function updateControlStates() {
      const hasQuery = state.query.trim().length > 0;
      dom.searchClear.hidden = !hasQuery;
      dom.searchShortcut.hidden = hasQuery;

      const pills = dom.filterPills.querySelectorAll(".filter-pill");
      for (const pill of pills) {
        pill.setAttribute("aria-pressed", String(pill.dataset.filter === state.filter));
      }

      const tagBtns = dom.tagStrip.querySelectorAll(".tag-chip");
      for (const btn of tagBtns) {
        btn.setAttribute("aria-pressed", String(btn.dataset.tag === state.tag));
      }

      dom.sortSelect.value = state.sortBy;
      dom.sortDirBtn.dataset.dir = state.sortDir;
      dom.sortDirBtn.setAttribute(
        "aria-label",
        state.sortDir === "asc"
          ? "Sort ascending (click for descending)"
          : "Sort descending (click for ascending)"
      );
    }

    function render() {
      updateControlStates();

      const visible = filterAndSortBooks(state.books, state);
      const total = state.books.length;
      const isFiltered =
        state.filter !== "all" || state.tag !== "" || state.query.trim() !== "";

      dom.resetFiltersBtn.hidden = !isFiltered;

      if (total === 0) {
        dom.resultsSummary.textContent = "Catalog is empty";
      } else if (isFiltered) {
        const tagNote = state.tag ? ` in #${state.tag}` : "";
        dom.resultsSummary.textContent = `Showing ${visible.length} of ${total} books${tagNote}`;
      } else {
        dom.resultsSummary.textContent =
          total === 1 ? "1 book in library" : `${total} books in library`;
      }

      const frag = document.createDocumentFragment();
      visible.forEach((book, idx) => {
        frag.appendChild(createBookRow(book, idx));
      });

      dom.bookList.replaceChildren(frag);
      dom.bookList.setAttribute("aria-busy", "false");

      const showEmpty = visible.length === 0;
      dom.emptyState.hidden = !showEmpty;
      dom.bookList.hidden = showEmpty;
    }

    function resetFilters() {
      state.filter = "all";
      state.tag = "";
      state.query = "";
      dom.searchInput.value = "";
      render();
    }

    /* -----------------------------------------------------------------------
       Event Bindings
       ----------------------------------------------------------------------- */

    dom.searchInput.addEventListener("input", () => {
      state.query = dom.searchInput.value;
      render();
    });

    dom.searchClear.addEventListener("click", () => {
      state.query = "";
      dom.searchInput.value = "";
      dom.searchInput.focus();
      render();
    });

    dom.filterPills.addEventListener("click", (event) => {
      const btn = event.target.closest(".filter-pill");
      if (!btn || !btn.dataset.filter) return;
      state.filter = btn.dataset.filter;
      render();
    });

    dom.sortSelect.addEventListener("change", () => {
      const next = dom.sortSelect.value;
      state.sortBy = next;
      state.sortDir = next === "date_added" || next === "publication_year" ? "desc" : "asc";
      render();
    });

    dom.sortDirBtn.addEventListener("click", () => {
      state.sortDir = state.sortDir === "asc" ? "desc" : "asc";
      render();
    });

    dom.resetFiltersBtn.addEventListener("click", resetFilters);
    dom.emptyResetBtn.addEventListener("click", resetFilters);

    window.addEventListener("hashchange", syncFromHash);

    // Quick keyboard shortcut "/" to focus search when not typing in an input or modal
    document.addEventListener("keydown", (event) => {
      if (event.key !== "/" || event.ctrlKey || event.metaKey || event.altKey) return;
      if (dom.drawer && dom.drawer.open) return;
      const active = document.activeElement;
      if (
        active &&
        (active.tagName === "INPUT" ||
          active.tagName === "TEXTAREA" ||
          active.tagName === "SELECT" ||
          active.isContentEditable)
      ) {
        return;
      }
      event.preventDefault();
      dom.searchInput.focus();
      dom.searchInput.select();
    });

    /* -----------------------------------------------------------------------
       Data Loading: Live Published CSV with Graceful Fallback to fallback.json
       ----------------------------------------------------------------------- */

    async function fetchWithTimeout(url, timeoutMs) {
      const controller = new AbortController();
      const timer = window.setTimeout(() => controller.abort(), timeoutMs);
      try {
        const res = await fetch(url, {
          method: "GET",
          cache: "no-cache",
          credentials: "omit",
          signal: controller.signal,
        });
        if (!res.ok) {
          throw new Error(`HTTP ${res.status}`);
        }
        return res;
      } finally {
        clearTimeout(timer);
      }
    }

    async function loadCatalog() {
      const csvUrl = validatePublishedCsvUrl(CONFIG.PUBLISHED_CSV_URL);

      if (csvUrl) {
        try {
          const response = await fetchWithTimeout(csvUrl, CONFIG.FETCH_TIMEOUT_MS);
          const csvText = await response.text();
          const parsedBooks = csvToBooks(csvText);
          if (parsedBooks.length > 0) {
            return { books: parsedBooks, source: "live" };
          }
        } catch {
          // Gracefully fall back to bundled archive
        }
      }

      try {
        const response = await fetchWithTimeout(
          CONFIG.FALLBACK_JSON_URL,
          CONFIG.FETCH_TIMEOUT_MS
        );
        const payload = await response.json();
        const list = Array.isArray(payload)
          ? payload
          : payload && Array.isArray(payload.items)
          ? payload.items
          : [];
        const books = list.map(normalizeBook).filter(Boolean);
        return { books, source: "fallback" };
      } catch {
        return { books: [], source: "error" };
      }
    }

    function updateSourceIndicator(source) {
      state.dataSource = source;
      if (!dom.sourceBadge) return;
      dom.sourceBadge.dataset.source = source;
      if (source === "live") {
        dom.sourceBadge.textContent = "Live Sheet";
        dom.footerStatus.textContent =
          "Synced from published read-only CSV feed · Zero trackers · Static archive";
      } else if (source === "fallback") {
        dom.sourceBadge.textContent = "Offline Archive";
        dom.footerStatus.textContent =
          "Showing local fallback archive (data/fallback.json) · Zero trackers";
      } else {
        dom.sourceBadge.textContent = "Unavailable";
        dom.footerStatus.textContent = "Unable to load catalog feed or fallback archive.";
      }
    }

    loadCatalog().then(({ books, source }) => {
      state.books = books;
      state.bookById = new Map(books.map((b) => [b.item_id, b]));

      updateSourceIndicator(source);
      updateMastheadAndCounts();
      renderTagStrip();
      render();
      syncFromHash();
    });
  }

  // Export pure helpers for unit testing in Node.js while keeping zero runtime deps
  if (typeof module !== "undefined" && module.exports) {
    module.exports = {
      CONFIG,
      SCHEMA_COLUMNS,
      parseCSV,
      csvToBooks,
      normalizeBook,
      validateImageUrl,
      validateOutboundUrl,
      validatePublishedCsvUrl,
      parseNotesBlocks,
      filterAndSortBooks,
      extractItemIdFromHash,
      buildShareUrl,
      labelForCanonicalLink,
      labelForAmazonLink,
    };
  }

  if (typeof document !== "undefined") {
    if (document.readyState === "loading") {
      document.addEventListener("DOMContentLoaded", initBrowserApp, { once: true });
    } else {
      initBrowserApp();
    }
  }
})(typeof globalThis !== "undefined" ? globalThis : window);
