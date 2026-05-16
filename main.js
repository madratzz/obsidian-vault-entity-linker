const { Notice, Plugin, PluginSettingTab, Setting, normalizePath } = require("obsidian");

const DEFAULT_SETTINGS = {
  sourceRoot: "03 - Resources/Sources",
  entityRoot: "03 - Resources/Entities",
  debounceMs: 650,
  ignoreInitialIndexing: true,
  createEntityNotes: true,
};

const FIELD_RULES = {
  author: person(false),
  authors: person(true),
  channel: person(false),
  channels: person(true),
  host: person(false),
  hosts: person(true),
  guest: person(false),
  guests: person(true),
  creator: person(false),
  creators: person(true),
  director: person(false),
  directors: person(true),
  writer: person(false),
  writers: person(true),
  actor: person(false),
  actors: person(true),
  cast: person(true),
  designer: person(false),
  designers: person(true),
  artist: person(false),
  artists: person(true),
  illustrator: person(false),
  illustrators: person(true),
  narrator: person(false),
  narrators: person(true),
  translator: person(false),
  translators: person(true),
  uploader: person(false),
  uploaders: person(true),

  developer: organization(false),
  developers: organization(true),
  publisher: organization(false),
  publishers: organization(true),
  studio: organization(false),
  studios: organization(true),
  network: organization(false),
  networks: organization(true),
  channel_name: organization(false),

  platform: platform(true),
  platforms: platform(true),

  genre: genre(false),
  genres: genre(true),
  category: genre(false),
  categories: genre(true),
  mechanic: genre(false),
  mechanics: genre(true),
};

module.exports = class VaultEntityLinkerPlugin extends Plugin {
  async onload() {
    this.settings = await this.loadSettings();
    this.loadedAt = Date.now();
    this.processing = new Set();
    this.queued = new Map();
    this.addSettingTab(new VaultEntityLinkerSettingTab(this.app, this));

    this.addCommand({
      id: "normalize-active-note-entity-links",
      name: "Normalize entity links in active note",
      callback: async () => {
        const file = this.app.workspace.getActiveFile();
        if (!file) {
          new Notice("Open a source note first.");
          return;
        }
        const result = await this.processFile(file, { manual: true });
        new Notice(this.formatResultNotice(result));
      },
    });

    this.registerEvent(this.app.vault.on("create", (file) => {
      this.queueFile(file, { recentOnly: false });
    }));

    this.registerEvent(this.app.metadataCache.on("changed", (file) => {
      this.queueFile(file, { recentOnly: true });
    }));

    this.register(() => {
      for (const timer of this.queued.values()) {
        window.clearTimeout(timer);
      }
      this.queued.clear();
    });
  }

  queueFile(file, options = {}) {
    if (!this.isMarkdownFile(file) || !this.isSourcePath(file.path)) return;
    if (this.settings.ignoreInitialIndexing && options.recentOnly && file.stat && file.stat.mtime < this.loadedAt - 2000) return;
    if (this.queued.has(file.path)) window.clearTimeout(this.queued.get(file.path));

    const timer = window.setTimeout(() => {
      this.queued.delete(file.path);
      this.processFile(file).catch((error) => {
        console.error("Vault Entity Linker failed", error);
      });
    }, this.settings.debounceMs);

    this.queued.set(file.path, timer);
  }

  async processFile(file, options = {}) {
    if (!this.isMarkdownFile(file) || !this.isSourcePath(file.path)) {
      return { skipped: true, reason: "Not a source markdown note." };
    }
    if (this.processing.has(file.path)) {
      return { skipped: true, reason: "Already processing this note." };
    }

    const cache = this.app.metadataCache.getFileCache(file);
    const frontmatter = cache && cache.frontmatter ? cache.frontmatter : {};
    if (!this.isSourceNote(frontmatter)) {
      return { skipped: true, reason: "No source frontmatter found." };
    }

    const normalized = await this.buildNormalizedFields(frontmatter);
    if (Object.keys(normalized.fields).length === 0) {
      return { changed: false, created: normalized.created, fields: 0 };
    }

    this.processing.add(file.path);
    try {
      await this.app.fileManager.processFrontMatter(file, (fm) => {
        for (const [field, value] of Object.entries(normalized.fields)) {
          fm[field] = value;
        }
      });
    } finally {
      window.setTimeout(() => this.processing.delete(file.path), 1000);
    }

    return {
      changed: true,
      created: normalized.created,
      fields: Object.keys(normalized.fields).length,
    };
  }

  async buildNormalizedFields(frontmatter) {
    const fields = {};
    let created = 0;

    for (const [field, rule] of Object.entries(FIELD_RULES)) {
      if (!Object.prototype.hasOwnProperty.call(frontmatter, field)) continue;

      const original = frontmatter[field];
      const names = parseEntityNames(original);
      if (names.length === 0) continue;

      const links = [];
      for (const name of names) {
        const entity = await this.ensureEntityNote(name, rule);
        if (entity.created) created += 1;
        links.push(entity.link);
      }

      const nextValue = shouldUseList(original, rule, links)
        ? dedupeStrings(links)
        : links[0];

      if (!sameFrontmatterValue(original, nextValue)) {
        fields[field] = nextValue;
      }
    }

    return { fields, created };
  }

  async ensureEntityNote(name, rule) {
    const title = safeFileName(name);
    const folder = normalizePath(`${this.settings.entityRoot}/${rule.folder}`);
    const path = normalizePath(`${folder}/${title}.md`);
    await ensureFolder(this.app, folder);

    const existing = this.app.vault.getAbstractFileByPath(path);
    if (!existing && this.settings.createEntityNotes) {
      await this.app.vault.create(path, entityNoteContent({
        name,
        title,
        entityType: rule.entityType,
        tag: rule.tag,
      }));
      return { created: true, link: wikilink(title, name) };
    }

    return { created: false, link: wikilink(title, name) };
  }

  isMarkdownFile(file) {
    return file && file.extension === "md";
  }

  isSourcePath(path) {
    const sourceRoot = normalizePath(this.settings.sourceRoot).replace(/\/+$/g, "");
    return String(path || "").startsWith(`${sourceRoot}/`);
  }

  isSourceNote(frontmatter) {
    return frontmatter && (frontmatter.note_type === "source" || Boolean(frontmatter.source_type));
  }

  formatResultNotice(result) {
    if (!result || result.skipped) return result && result.reason ? result.reason : "No source note processed.";
    if (!result.changed) {
      return result.created ? `Created ${result.created} entity note(s).` : "Entity links already normalized.";
    }
    return `Normalized ${result.fields} field(s); created ${result.created} entity note(s).`;
  }

  async loadSettings() {
    return { ...DEFAULT_SETTINGS, ...((await this.loadData()) || {}) };
  }

  async saveSettings() {
    this.settings.sourceRoot = normalizeFolderSetting(this.settings.sourceRoot, DEFAULT_SETTINGS.sourceRoot);
    this.settings.entityRoot = normalizeFolderSetting(this.settings.entityRoot, DEFAULT_SETTINGS.entityRoot);
    this.settings.debounceMs = clampNumber(this.settings.debounceMs, 100, 5000, DEFAULT_SETTINGS.debounceMs);
    this.settings.ignoreInitialIndexing = Boolean(this.settings.ignoreInitialIndexing);
    this.settings.createEntityNotes = Boolean(this.settings.createEntityNotes);
    await this.saveData(this.settings);
  }
};

class VaultEntityLinkerSettingTab extends PluginSettingTab {
  constructor(app, plugin) {
    super(app, plugin);
    this.plugin = plugin;
  }

  display() {
    const { containerEl } = this;
    containerEl.empty();
    containerEl.createEl("h2", { text: "Vault Entity Linker" });

    new Setting(containerEl)
      .setName("Source root")
      .setDesc("Only notes under this vault-relative folder are normalized.")
      .addText((text) => text
        .setPlaceholder(DEFAULT_SETTINGS.sourceRoot)
        .setValue(this.plugin.settings.sourceRoot)
        .onChange(async (value) => {
          this.plugin.settings.sourceRoot = value;
          await this.plugin.saveSettings();
        }));

    new Setting(containerEl)
      .setName("Entity root")
      .setDesc("Entity notes are created under this vault-relative folder.")
      .addText((text) => text
        .setPlaceholder(DEFAULT_SETTINGS.entityRoot)
        .setValue(this.plugin.settings.entityRoot)
        .onChange(async (value) => {
          this.plugin.settings.entityRoot = value;
          await this.plugin.saveSettings();
        }));

    new Setting(containerEl)
      .setName("Debounce milliseconds")
      .setDesc("Delay before normalizing a changed note.")
      .addText((text) => text
        .setPlaceholder(String(DEFAULT_SETTINGS.debounceMs))
        .setValue(String(this.plugin.settings.debounceMs))
        .onChange(async (value) => {
          this.plugin.settings.debounceMs = Number.parseInt(value, 10);
          await this.plugin.saveSettings();
        }));

    new Setting(containerEl)
      .setName("Ignore initial indexing")
      .setDesc("Avoid rewriting old notes during Obsidian startup/indexing.")
      .addToggle((toggle) => toggle
        .setValue(Boolean(this.plugin.settings.ignoreInitialIndexing))
        .onChange(async (value) => {
          this.plugin.settings.ignoreInitialIndexing = value;
          await this.plugin.saveSettings();
        }));

    new Setting(containerEl)
      .setName("Create missing entity notes")
      .setDesc("When disabled, fields are still wikilinked but missing entity notes are not created.")
      .addToggle((toggle) => toggle
        .setValue(Boolean(this.plugin.settings.createEntityNotes))
        .onChange(async (value) => {
          this.plugin.settings.createEntityNotes = value;
          await this.plugin.saveSettings();
        }));
  }
}

function person(multi) {
  return { folder: "People", entityType: "person", tag: "entity/person", multi };
}

function organization(multi) {
  return { folder: "Organizations", entityType: "organization", tag: "entity/organization", multi };
}

function platform(multi) {
  return { folder: "Platforms", entityType: "platform", tag: "entity/platform", multi };
}

function genre(multi) {
  return { folder: "Genres", entityType: "genre", tag: "entity/genre", multi };
}

async function ensureFolder(app, folder) {
  const parts = normalizePath(folder).split("/");
  let current = "";

  for (const part of parts) {
    current = current ? `${current}/${part}` : part;
    if (!(await app.vault.adapter.exists(current))) {
      await app.vault.createFolder(current);
    }
  }
}

function entityNoteContent({ name, title, entityType, tag }) {
  const date = localDate();
  const aliases = title === name
    ? "[]"
    : `\n  - ${yamlString(name)}`;

  return `---\nnote_type: entity\nentity_type: ${entityType}\nstatus: active\ncreated: ${date}\nupdated: ${date}\ntags:\n  - entity\n  - ${tag}\naliases: ${aliases}\nrelated:\n---\n# ${name}\n\n## Context\n\n## Related Notes\n`;
}

function parseEntityNames(value) {
  const raw = flattenValues(value)
    .flatMap(splitEntityText)
    .map(cleanEntityName)
    .filter(Boolean);

  return dedupeStrings(raw);
}

function flattenValues(value) {
  if (value === undefined || value === null) return [];

  if (Array.isArray(value)) {
    return value.flatMap((item) => flattenValues(item));
  }

  if (typeof value === "object") {
    const nested = value.platform && value.platform.name;
    const direct = value.name || value.title || value.label || value.value || nested;
    return direct ? flattenValues(direct) : [];
  }

  const text = String(value).trim();
  if (!text) return [];

  const parsed = parseJsonLike(text);
  if (parsed !== null) return flattenValues(parsed);

  return [text];
}

function parseJsonLike(text) {
  if (!/^\s*[\[{]/.test(text)) return null;
  try {
    return JSON.parse(text);
  } catch (error) {
    return null;
  }
}

function splitEntityText(text) {
  const value = String(text || "").trim();
  if (!value) return [];

  const wikiLinks = Array.from(value.matchAll(/\[\[([^\]|#]+)(?:#[^\]|]+)?(?:\|([^\]]+))?\]\]/g));
  if (wikiLinks.length > 0) {
    return wikiLinks.map((match) => basename(match[1]));
  }

  const markdownLink = value.match(/^\[([^\]]+)\]\([^)]+\)$/);
  const plain = markdownLink ? markdownLink[1] : value;

  return plain
    .split(/\s*(?:,|;|\n)\s*/g)
    .map((part) => part.trim())
    .filter(Boolean);
}

function cleanEntityName(value) {
  let text = String(value || "")
    .replace(/&amp;/g, "&")
    .replace(/&quot;/g, "\"")
    .replace(/&#39;/g, "'")
    .replace(/^[-*]\s+/, "")
    .replace(/^["']|["']$/g, "")
    .replace(/\s+/g, " ")
    .trim();

  if (!text) return "";
  if (/^https?:\/\//i.test(text)) return "";
  if (text.includes("{{") || text.includes("}}") || text.includes("<%") || text.includes("%>")) return "";
  if (/^(?:n\/a|na|none|null|unknown|tbd|-|—)$/i.test(text)) return "";
  if (text.length > 140) return "";

  return text;
}

function shouldUseList(original, rule, links) {
  return Boolean(rule.multi) || Array.isArray(original) || links.length !== 1;
}

function sameFrontmatterValue(left, right) {
  return JSON.stringify(left) === JSON.stringify(right);
}

function dedupeStrings(values) {
  const seen = new Set();
  const result = [];
  for (const value of values) {
    const text = String(value || "").trim();
    const key = text.toLowerCase();
    if (!text || seen.has(key)) continue;
    seen.add(key);
    result.push(text);
  }
  return result;
}

function safeFileName(value) {
  return String(value || "Untitled")
    .replace(/[\\/:*?"<>|#^[\]]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 120) || "Untitled";
}

function wikilink(title, display) {
  return title === display ? `[[${title}]]` : `[[${title}|${display}]]`;
}

function basename(path) {
  return String(path || "")
    .split("/")
    .pop()
    .replace(/\.md$/i, "")
    .trim();
}

function yamlString(value) {
  return JSON.stringify(String(value || ""));
}

function localDate() {
  const now = new Date();
  const year = now.getFullYear();
  const month = String(now.getMonth() + 1).padStart(2, "0");
  const day = String(now.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

function normalizeFolderSetting(value, fallback) {
  return normalizePath(String(value || fallback || "").trim()).replace(/\/+$/g, "") || fallback;
}

function clampNumber(value, min, max, fallback) {
  const number = Number.parseInt(String(value), 10);
  if (!Number.isFinite(number)) return fallback;
  return Math.min(max, Math.max(min, number));
}
