import { App, FuzzySuggestModal, Notice, Plugin, PluginSettingTab, Setting, TFile, moment, parseYaml, type SettingDefinitionItem } from "obsidian";
import { appendBody, fillPlaceholders, findRule, hasTitle, mergeProps, splitFrontmatter, updateTitlePlaceholders, type Rule } from "./template";

// Bases Templates: the New button in a base makes the note from a template chosen for that base, or for
// one view in it. Notes made any other way are left alone.

interface Settings {
  rules: Rule[];
  // Where the template picker looks first. Empty means every note in the vault.
  folder: string;
}

const DEFAULTS: Settings = { rules: [], folder: "Templates" };

// A note made within this many milliseconds of a click or key press inside a base counts as made by it.
const WINDOW = 3000;

interface TemplaterApi {
  write_template_to_file(template: TFile, file: TFile): Promise<void>;
}

export default class BasesTemplatesPlugin extends Plugin {
  settings: Settings = DEFAULTS;
  // The base (and view) the person last clicked or typed in, and when
  private lastBase: { base: string; view: string; at: number } | null = null;

  // Notes just made from a template with {{title}}, so the first rename can put the new name in the body
  private pendingTitles = new WeakMap<TFile, { title: string; template: string; format: (fmt: string) => string; ready: Promise<void> }>();

  async onload() {
    await this.loadSettings();
    this.addSettingTab(new BasesTemplatesTab(this.app, this));

    // Which base the person is using. Watched in the capture phase, so it is seen before the base acts on it.
    const note = (evt: UIEvent) => {
      // Only the latest click or key press counts, so a note made after using anything else is left alone
      this.lastBase = null;
      // A shortcut like Ctrl+N makes a note of its own, not one through the base
      if (evt.instanceOf(KeyboardEvent) && (evt.ctrlKey || evt.metaKey || evt.altKey)) return;
      const target = evt.target instanceof Node ? evt.target : null;
      if (!target) return;
      // A base embedded in a note with ![[Name.base]] sits inside that note's tab, not a base tab
      const embed = (target.instanceOf(Element) ? target : target.parentElement)?.closest(".bases-embed");
      if (embed) {
        if (embed.querySelector(".split-groups")) return;
        const [link, linkView = ""] = (embed.getAttribute("src") ?? "").split("#");
        const from = this.app.workspace.getActiveFile()?.path ?? "";
        const base = link ? this.app.metadataCache.getFirstLinkpathDest(link, from) : null;
        // The view picked in the embed's own menu, or the one named in the link
        const view = embed.querySelector(".bases-toolbar-views-menu")?.textContent?.trim() || linkView;
        if (base) this.lastBase = { base: base.path, view, at: Date.now() };
        return;
      }
      for (const leaf of this.app.workspace.getLeavesOfType("bases")) {
        if (!leaf.view.containerEl.contains(target)) continue;
        // Split groups views make their own notes from their own template, so they are left alone
        if (leaf.view.containerEl.querySelector(".split-groups")) return;
        const state = leaf.getViewState().state as { file?: string; viewName?: string } | undefined;
        if (state?.file) this.lastBase = { base: state.file, view: state.viewName ?? "", at: Date.now() };
        return;
      }
    };
    // Watched in every Obsidian window, not only the one in front when the plugin loads: after an update from
    // Settings, which has a window of its own, that one is the Settings window.
    const watched = new WeakSet<Window>();
    const watch = (win: Window) => {
      if (watched.has(win)) return;
      watched.add(win);
      this.registerDomEvent(win.document, "pointerdown", note, { capture: true });
      // On the window, so shortcuts like Ctrl+N are seen too: Obsidian handles them before they reach the document
      this.registerDomEvent(win, "keydown", note, { capture: true });
    };
    watch(this.app.workspace.containerEl.win);
    this.app.workspace.iterateAllLeaves((leaf) => watch(leaf.view.containerEl.win));
    this.registerEvent(this.app.workspace.on("window-open", (win) => watch(win.win)));

    this.app.workspace.onLayoutReady(() => {
      this.registerEvent(this.app.vault.on("create", (file) => {
        if (file instanceof TFile && file.extension === "md") void this.onCreate(file);
      }));
      this.registerEvent(this.app.vault.on("rename", (file, oldPath) => {
        if (file instanceof TFile && file.extension === "md") void this.onRename(file, oldPath);
      }));
    });

    this.addCommand({
      id: "choose-template-for-view",
      name: "Choose the template for this base view",
      checkCallback: (checking) => {
        const here = this.currentBase();
        if (!here) return false;
        if (!checking) new TemplatePicker(this, here.base, here.view).open();
        return true;
      },
    });
  }

  // The base open in the active tab, and which of its views is showing.
  currentBase(): { base: string; view: string } | null {
    const leaf = this.app.workspace.getMostRecentLeaf();
    if (!leaf || leaf.view.getViewType() !== "bases") return null;
    const state = leaf.getViewState().state as { file?: string; viewName?: string } | undefined;
    return state?.file ? { base: state.file, view: state.viewName ?? "" } : null;
  }

  private async onCreate(file: TFile) {
    const from = this.lastBase;
    if (!from || Date.now() - from.at > WINDOW) return;
    const rule = findRule(this.settings.rules, from.base, from.view);
    if (!rule) return;
    // Only a brand new note: anything that already has a body was not made by New
    if (splitFrontmatter(await this.app.vault.read(file)).body.trim()) return;
    const template = this.app.vault.getFileByPath(rule.template);
    if (!template) {
      new Notice(`Bases Templates: the template ${rule.template} was not found.`);
      return;
    }
    this.lastBase = null; // one note per click
    try {
      await this.apply(template, file);
    } catch (err) {
      new Notice(`Bases Templates could not fill in ${file.basename}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  private async onRename(file: TFile, oldPath: string) {
    const pending = this.pendingTitles.get(file);
    if (!pending) return;

    const oldName = oldPath.split("/").pop()?.replace(/\.md$/, "");
    if (oldName === file.basename) return;

    try {
      await pending.ready;
      if (this.pendingTitles.get(file) !== pending) return;
      this.pendingTitles.delete(file);
      if (file.basename === pending.title) return;
      const bodyFor = (title: string) => appendBody("", splitFrontmatter(fillPlaceholders(pending.template, title, pending.format)).body);
      const oldBody = bodyFor(pending.title);
      const newBody = bodyFor(file.basename);
      if (oldBody === newBody) return;
      await this.app.vault.process(file, (data) => updateTitlePlaceholders(data, oldBody, newBody));
    } catch (err) {
      this.pendingTitles.delete(file);
      new Notice(`Bases Templates could not update the title of ${file.basename}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  private async apply(template: TFile, file: TFile) {
    const text = await this.app.vault.read(template);
    // Templater syntax goes to Templater when it is installed; the base's own values are put back after.
    const plugins = (this.app as unknown as { plugins: { getPlugin(id: string): unknown } }).plugins;
    const templater = (plugins.getPlugin("templater-obsidian") as { templater?: TemplaterApi } | null)?.templater;
    if (text.includes("<%") && templater?.write_template_to_file) {
      const before = splitFrontmatter(await this.app.vault.read(file)).yaml;
      const kept = before ? (parseYaml(before) as Record<string, unknown>) ?? {} : {};
      await templater.write_template_to_file(template, file);
      await this.app.fileManager.processFrontMatter(file, (fm: Record<string, unknown>) => {
        Object.assign(fm, mergeProps(kept, fm));
      });
      return;
    }
    // Typed here so the check holds where moment's own types are not installed. One moment for the note,
    // so a later title update keeps the same date and time.
    const now = (moment as unknown as () => { format(fmt: string): string })();
    const format = (fmt: string) => now.format(fmt);
    const title = file.basename;
    const filled = fillPlaceholders(text, title, format);
    const { yaml, body } = splitFrontmatter(filled);

    const ready = Promise.resolve().then(async () => {
      if (yaml) {
        const props = (parseYaml(yaml) as Record<string, unknown> | null) ?? {};
        await this.app.fileManager.processFrontMatter(file, (fm: Record<string, unknown>) => {
          Object.assign(fm, mergeProps(fm, props));
        });
      }
      if (body.trim()) await this.app.vault.process(file, (data) => appendBody(data, body));
    });
    if (hasTitle(splitFrontmatter(text).body)) this.pendingTitles.set(file, { title, template: text, format, ready });

    try {
      await ready;
    } catch (err) {
      this.pendingTitles.delete(file);
      throw err;
    }
  }

  async setRule(base: string, view: string, template: string) {
    const rules = this.settings.rules.filter((r) => !(r.base === base && r.view === view));
    if (template) rules.push({ base, view, template });
    this.settings.rules = rules;
    await this.saveSettings();
  }

  async loadSettings() {
    const saved = ((await this.loadData()) ?? {}) as Partial<Settings>;
    this.settings = {
      rules: Array.isArray(saved.rules) ? saved.rules.filter((r) => r && typeof r.base === "string" && typeof r.template === "string").map((r) => ({ base: r.base, view: typeof r.view === "string" ? r.view : "", template: r.template })) : [],
      folder: typeof saved.folder === "string" ? saved.folder : DEFAULTS.folder,
    };
  }

  async saveSettings() {
    await this.saveData(this.settings);
  }

  // Notes to offer as templates: those in the templates folder, or every note if that folder is empty or missing.
  templateFiles(): TFile[] {
    const all = this.app.vault.getMarkdownFiles();
    const folder = this.settings.folder.replace(/\/+$/, "");
    const inFolder = folder ? all.filter((f) => f.path.startsWith(folder + "/")) : [];
    return (inFolder.length ? inFolder : all).sort((a, b) => a.path.localeCompare(b.path));
  }
}

// Picks a template for the base view that is open, from the command palette.
class TemplatePicker extends FuzzySuggestModal<TFile | null> {
  constructor(private plugin: BasesTemplatesPlugin, private base: string, private view: string) {
    super(plugin.app);
    this.setPlaceholder(`Template for New in ${view ? `the "${view}" view of ` : ""}${base}`);
  }

  getItems(): (TFile | null)[] {
    return [null, ...this.plugin.templateFiles()];
  }

  getItemText(item: TFile | null): string {
    return item ? item.path : "No template (a blank note, as before)";
  }

  onChooseItem(item: TFile | null): void {
    void this.plugin.setRule(this.base, this.view, item?.path ?? "").then(() => {
      new Notice(item ? `New in this view now uses ${item.basename}.` : "New in this view makes a blank note again.");
    });
  }
}

class BasesTemplatesTab extends PluginSettingTab {
  constructor(app: App, private plugin: BasesTemplatesPlugin) {
    super(app, plugin);
  }

  getSettingDefinitions(): SettingDefinitionItem[] {
    const plugin = this.plugin;
    const bases = () => this.app.vault.getFiles().filter((f) => f.extension === "base").map((f) => f.path).sort();
    const templates = () => plugin.templateFiles().map((f) => f.path);

    return [
      {
        name: "Templates folder",
        desc: "The template lists show the notes in this folder. Leave it empty to show every note.",
        control: { type: "folder", key: "folder" },
      },
      {
        type: "list",
        heading: "Template for each base",
        emptyState: "Each line picks the template a base uses when you press its button for a new note. Leave the view empty for every view in that base, and a line for one view wins over that. Quickest way: open the base and run the command to choose the template for this base view.",
        items: plugin.settings.rules.map((rule) => ({
          name: `Template for ${rule.base}`,
          render: (setting: Setting) => {
            // The dropdowns say which base, view and template, so no label
            setting.infoEl.remove();
            setting.addDropdown((d) => {
              for (const b of new Set([rule.base, ...bases()])) if (b) d.addOption(b, b);
              d.setValue(rule.base).onChange(async (v) => { rule.base = v; await plugin.saveSettings(); });
            });
            setting.addText((t) => t.setPlaceholder("Every view").setValue(rule.view).onChange(async (v) => {
              rule.view = v.trim();
              await plugin.saveSettings();
            }));
            setting.addDropdown((d) => {
              for (const p of new Set([rule.template, ...templates()])) if (p) d.addOption(p, p);
              d.setValue(rule.template).onChange(async (v) => { rule.template = v; await plugin.saveSettings(); });
            });
          },
        })),
        onDelete: (i) => {
          plugin.settings.rules.splice(i, 1);
          void plugin.saveSettings().then(() => this.update());
        },
        addItem: {
          name: "Add a line",
          action: () => {
            const b = bases(), t = templates();
            if (!b.length || !t.length) {
              new Notice("Add a base and a template note to your vault first.");
              return;
            }
            plugin.settings.rules.push({ base: b[0], view: "", template: t[0] });
            void plugin.saveSettings().then(() => this.update());
          },
        },
      },
    ];
  }
}
